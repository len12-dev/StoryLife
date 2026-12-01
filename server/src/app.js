import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import cors from '@fastify/cors';
import { createReadStream, createWriteStream, existsSync, unlinkSync } from 'node:fs';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform, Readable } from 'node:stream';
import { join, resolve } from 'node:path';
import { openDb } from './db.js';
import { hashPassword, verifyPassword, createSession, userFromRequest, sha256 } from './auth.js';
import { buildArchive } from './archive.js';
import { checkTarget, FORWARD_REQ, FORWARD_RES } from './proxy.js';
import { createModerator } from './moderation.js';

const GB = 1024 ** 3;

export function buildApp(opts = {}) {
  const env = process.env;
  const cfg = {
    dataDir: opts.dataDir ?? env.DATA_DIR ?? './data',
    webDir: opts.webDir ?? env.WEB_DIR,
    quota: Number(opts.quota ?? env.DEFAULT_QUOTA_BYTES ?? 15 * GB),
    archiveEvery: Number(opts.archiveEvery ?? env.ARCHIVE_EVERY_BYTES ?? 3 * GB),
    maxUpload: Number(opts.maxUpload ?? env.MAX_UPLOAD_BYTES ?? 1 * GB),
    allowRegistration: String(opts.allowRegistration ?? env.ALLOW_REGISTRATION ?? 'true') !== 'false',
    admins: String(opts.admins ?? env.ADMIN_USERNAMES ?? '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean),
    reportThreshold: Number(opts.reportThreshold ?? env.MODERATION_REPORT_THRESHOLD ?? 3),
    // answers /auth/salt for unknown accounts without revealing that they don't exist
    saltSecret: opts.saltSecret ?? env.SALT_SECRET ?? randomBytes(32).toString('hex'),
    moderation: {
      hashlist: opts.hashlist ?? env.MODERATION_HASHLIST,
      webhook: opts.moderationWebhook ?? env.MODERATION_WEBHOOK_URL,
      webhookToken: env.MODERATION_WEBHOOK_TOKEN,
      default: opts.moderationDefault ?? env.MODERATION_DEFAULT ?? 'ok'
    }
  };
  const db = openDb(cfg.dataDir);
  const app = Fastify({ logger: opts.logger ?? true, trustProxy: true, bodyLimit: 1024 * 1024 });
  const moderator = createModerator(cfg.moderation, app.log);
  app.addHttpMethod('PROPFIND', { hasBody: true });
  app.addHttpMethod('MKCOL', { hasBody: true });
  const mediaPath = (id) => join(cfg.dataDir, 'media', id);
  const isAdmin = (u) => !!u && cfg.admins.includes(u.username.toLowerCase());

  app.register(cors, { origin: true, exposedHeaders: ['content-range', 'etag'] });
  app.register(multipart, { limits: { fileSize: cfg.maxUpload, files: 1, fields: 10 } });
  // WebDAV/S3 bodies for the proxy arrive raw
  app.addContentTypeParser('*', (req, payload, done) => done(null, payload));

  const auth = (req, reply) => {
    const u = userFromRequest(db, req);
    if (!u) { reply.code(401).send({ error: 'unauthorized' }); return null; }
    return u;
  };
  const storyOut = (s) => ({
    id: s.id, type: s.type, size: s.size, caption: s.caption, visibility: s.visibility, encrypted: !!s.encrypted,
    moderation: s.moderation, createdAt: s.created_at, author: s.username, mediaUrl: `/api/v1/media/${s.id}`
  });

  // ---------- Friends graph: a friend is a mutual follow ----------
  const FRIENDS = `SELECT a.followee_id AS id FROM follows a
    JOIN follows b ON b.follower_id = a.followee_id AND b.followee_id = a.follower_id WHERE a.follower_id = ?`;
  const friendIds = (uid) => db.prepare(FRIENDS).all(uid).map((r) => r.id);
  /** ids whose shared stories `uid` can see: friends + friends of friends (not self) */
  function circle(uid) {
    const set = new Set(friendIds(uid));
    for (const f of [...set]) for (const ff of friendIds(f)) set.add(ff);
    set.delete(uid);
    return set;
  }
  function canView(viewer, story) {
    if (viewer && viewer.id === story.user_id) return true;
    if (isAdmin(viewer) && story.visibility === 'public') return true;
    if (story.visibility !== 'public' || story.moderation !== 'ok' || !viewer) return false;
    return circle(viewer.id).has(story.user_id);
  }

  async function moderate(story, log) {
    const verdict = await moderator.scan(mediaPath(story.id), story.type, story.sha256);
    db.prepare('UPDATE stories SET moderation = ? WHERE id = ?').run(verdict, story.id);
    if (verdict !== 'ok') log.warn({ story: story.id, verdict }, 'story held by moderation');
  }

  app.register(async (api) => {
    api.get('/health', async () => ({ ok: true }));

    // ---------- Accounts ----------
    // The password never reaches the server: the client derives (PBKDF2, salt from here)
    //  - an auth key, sent as "password"
    //  - an encryption key that wraps the user's story key (wrappedKey), stored opaque here.
    api.get('/auth/salt', async (req) => {
      const login = String(req.query.login || '');
      const u = db.prepare('SELECT kdf_salt FROM users WHERE username = ? OR email = ?').get(login, login);
      return { salt: u ? u.kdf_salt : createHmac('sha256', cfg.saltSecret).update(login.toLowerCase()).digest('base64').slice(0, 24) };
    });

    api.post('/auth/register', {
      schema: { body: { type: 'object', required: ['username', 'email', 'password', 'salt', 'wrappedKey'], properties: {
        username: { type: 'string', pattern: '^[a-zA-Z0-9_.]{3,30}$' },
        email: { type: 'string', format: 'email', maxLength: 254 },
        password: { type: 'string', minLength: 32, maxLength: 200 },
        salt: { type: 'string', minLength: 16, maxLength: 64 },
        wrappedKey: { type: 'string', minLength: 16, maxLength: 512 } } } }
    }, async (req, reply) => {
      if (!cfg.allowRegistration) return reply.code(403).send({ error: 'registration_closed' });
      const { username, email, password, salt, wrappedKey } = req.body;
      try {
        const { lastInsertRowid } = db.prepare(
          'INSERT INTO users (username, email, password, kdf_salt, wrapped_key, quota_bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        ).run(username, email, await hashPassword(password), salt, wrappedKey, cfg.quota, Date.now());
        return reply.code(201).send({ token: createSession(db, lastInsertRowid), wrappedKey });
      } catch (e) {
        if (String(e.code).startsWith('SQLITE_CONSTRAINT')) return reply.code(409).send({ error: 'already_exists' });
        throw e;
      }
    });

    api.post('/auth/login', {
      schema: { body: { type: 'object', required: ['login', 'password'], properties: {
        login: { type: 'string' }, password: { type: 'string' } } } }
    }, async (req, reply) => {
      const u = db.prepare('SELECT * FROM users WHERE username = ? OR email = ?').get(req.body.login, req.body.login);
      if (!u || !(await verifyPassword(req.body.password, u.password))) return reply.code(401).send({ error: 'invalid_credentials' });
      return { token: createSession(db, u.id), wrappedKey: u.wrapped_key, username: u.username };
    });

    api.post('/auth/logout', async (req, reply) => {
      const h = req.headers.authorization || '';
      if (h.startsWith('Bearer ')) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(h.slice(7)));
      return reply.code(204).send();
    });

    api.get('/me', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      return {
        username: u.username, email: u.email, admin: isAdmin(u),
        storage: { usedBytes: u.used_bytes, quotaBytes: u.quota_bytes,
          nextArchiveInBytes: Math.max(0, cfg.archiveEvery - u.uploaded_since_archive) }
      };
    });

    // ---------- Stories ----------
    api.post('/stories', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const part = await req.file();
      if (!part) return reply.code(400).send({ error: 'file_required' });
      const f = (k) => part.fields[k]?.value;
      const visibility = f('visibility') === 'public' ? 'public' : 'private';
      // Private stories must arrive encrypted (opaque bytes); the real media type is a field.
      const encrypted = visibility === 'private';
      const type = encrypted ? String(f('mime') || '') : part.mimetype;
      if (encrypted && part.mimetype !== 'application/octet-stream') return reply.code(400).send({ error: 'private_must_be_encrypted' });
      if (!/^(image|video)\/[\w.+-]+$/.test(type)) return reply.code(415).send({ error: 'unsupported_type' });
      const id = /^[a-z0-9]{6,40}$/.test(f('id') || '') ? f('id') : Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      if (db.prepare('SELECT 1 FROM stories WHERE id = ?').get(id)) return reply.code(409).send({ error: 'already_exists' });
      const caption = String(f('caption') || '').slice(0, 500);
      const createdAt = Number(f('createdAt')) || Date.now();

      const room = u.quota_bytes - u.used_bytes;
      const hash = createHash('sha256');
      let size = 0;
      const meter = new Transform({ transform(chunk, _e, cb) {
        size += chunk.length; hash.update(chunk);
        cb(size > room ? Object.assign(new Error('quota'), { quota: true }) : null, chunk);
      } });
      try {
        await pipeline(part.file, meter, createWriteStream(mediaPath(id)));
        if (part.file.truncated) throw Object.assign(new Error('too large'), { tooLarge: true });
      } catch (e) {
        if (existsSync(mediaPath(id))) unlinkSync(mediaPath(id));
        if (e.quota) return reply.code(507).send({ error: 'quota_exceeded', quotaBytes: u.quota_bytes, usedBytes: u.used_bytes });
        if (e.tooLarge || e.code === 'FST_REQ_FILE_TOO_LARGE') return reply.code(413).send({ error: 'file_too_large' });
        throw e;
      }
      const digest = hash.digest('hex');
      if (moderator.isKnownBad(digest)) {
        unlinkSync(mediaPath(id));
        req.log.warn({ user: u.username, sha256: digest }, 'upload matched blocklist');
        return reply.code(451).send({ error: 'content_blocked' });
      }
      const story = { id, user_id: u.id, type, size, caption, visibility, created_at: createdAt,
        encrypted: encrypted ? 1 : 0, sha256: digest, moderation: encrypted ? 'ok' : 'pending' };
      db.prepare(`INSERT INTO stories (id, user_id, type, size, caption, visibility, created_at, encrypted, sha256, moderation)
        VALUES (@id, @user_id, @type, @size, @caption, @visibility, @created_at, @encrypted, @sha256, @moderation)`).run(story);
      const after = db.prepare('UPDATE users SET used_bytes = used_bytes + ?, uploaded_since_archive = uploaded_since_archive + ? WHERE id = ? RETURNING uploaded_since_archive')
        .get(size, size, u.id);
      if (!encrypted) await moderate(story, req.log);
      let archiveId = null;
      if (after.uploaded_since_archive >= cfg.archiveEvery) archiveId = buildArchive(db, cfg.dataDir, u.id, req.log);
      const saved = db.prepare('SELECT s.*, ? AS username FROM stories s WHERE id = ?').get(u.username, id);
      return reply.code(201).send({ story: storyOut(saved), archiveId });
    });

    api.get('/stories', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
      return db.prepare('SELECT s.*, ? AS username FROM stories s WHERE user_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT 100')
        .all(u.username, u.id, before).map(storyOut);
    });

    api.patch('/stories/:id', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const s = db.prepare('SELECT * FROM stories WHERE id = ? AND user_id = ?').get(req.params.id, u.id);
      if (!s) return reply.code(404).send({ error: 'not_found' });
      // Visibility can't be flipped server-side: private bytes are encrypted, shared ones are scanned.
      const caption = typeof req.body?.caption === 'string' ? req.body.caption.slice(0, 500) : s.caption;
      db.prepare('UPDATE stories SET caption = ? WHERE id = ?').run(caption, s.id);
      return storyOut({ ...s, caption, username: u.username });
    });

    api.delete('/stories/:id', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const s = db.prepare('SELECT * FROM stories WHERE id = ? AND user_id = ?').get(req.params.id, u.id);
      if (!s) return reply.code(404).send({ error: 'not_found' });
      db.prepare('DELETE FROM stories WHERE id = ?').run(s.id);
      db.prepare('UPDATE users SET used_bytes = MAX(0, used_bytes - ?) WHERE id = ?').run(s.size, u.id);
      if (existsSync(mediaPath(s.id))) unlinkSync(mediaPath(s.id));
      return reply.code(204).send();
    });

    api.get('/media/:id', async (req, reply) => {
      const s = db.prepare('SELECT * FROM stories WHERE id = ?').get(req.params.id);
      if (!s || !canView(userFromRequest(db, req), s)) return reply.code(404).send({ error: 'not_found' });
      reply.header('content-type', s.encrypted ? 'application/octet-stream' : s.type).header('content-length', s.size)
        .header('cache-control', 'private, max-age=3600');
      return reply.send(createReadStream(mediaPath(s.id)));
    });

    api.post('/stories/:id/report', {
      schema: { body: { type: 'object', required: ['reason'], properties: {
        reason: { type: 'string', enum: ['illegal', 'child_safety', 'violence', 'harassment', 'nudity', 'spam', 'other'] } } } }
    }, async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const s = db.prepare('SELECT * FROM stories WHERE id = ?').get(req.params.id);
      if (!s || !canView(u, s) || s.user_id === u.id) return reply.code(404).send({ error: 'not_found' });
      db.prepare('INSERT OR IGNORE INTO reports (story_id, reporter_id, reason, created_at) VALUES (?, ?, ?, ?)')
        .run(s.id, u.id, req.body.reason, Date.now());
      const { n } = db.prepare('SELECT COUNT(*) AS n FROM reports WHERE story_id = ? AND resolved = 0').get(s.id);
      // child-safety reports hide the story immediately; others after N reports
      if (req.body.reason === 'child_safety' || n >= cfg.reportThreshold) {
        db.prepare("UPDATE stories SET moderation = 'review' WHERE id = ? AND moderation = 'ok'").run(s.id);
      }
      return reply.code(202).send({ ok: true });
    });

    // ---------- Social ----------
    const findUser = (name) => db.prepare('SELECT * FROM users WHERE username = ?').get(name);

    api.get('/users/:username', async (req, reply) => {
      const target = findUser(req.params.username);
      if (!target) return reply.code(404).send({ error: 'not_found' });
      const me = userFromRequest(db, req);
      const rel = (a, b) => !!db.prepare('SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?').get(a, b);
      const following = me ? rel(me.id, target.id) : false;
      const followsYou = me ? rel(target.id, me.id) : false;
      const visible = me && (me.id === target.id || circle(me.id).has(target.id));
      const stories = visible ? db.prepare(`SELECT s.*, ? AS username FROM stories s WHERE user_id = ? AND visibility = 'public' AND moderation = 'ok'
        ORDER BY created_at DESC LIMIT 100`).all(target.username, target.id).map(storyOut) : [];
      return { username: target.username, friends: friendIds(target.id).length, following, followsYou,
        friend: following && followsYou, stories };
    });

    api.put('/users/:username/follow', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const t = findUser(req.params.username);
      if (!t) return reply.code(404).send({ error: 'not_found' });
      if (t.id === u.id) return reply.code(400).send({ error: 'cannot_follow_self' });
      db.prepare('INSERT OR IGNORE INTO follows (follower_id, followee_id, created_at) VALUES (?, ?, ?)').run(u.id, t.id, Date.now());
      return reply.code(204).send();
    });

    api.delete('/users/:username/follow', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const t = findUser(req.params.username);
      if (t) db.prepare('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?').run(u.id, t.id);
      return reply.code(204).send();
    });

    api.get('/friends', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const name = db.prepare('SELECT username FROM users WHERE id = ?');
      const requests = db.prepare(`SELECT us.username FROM follows f JOIN users us ON us.id = f.follower_id
        WHERE f.followee_id = ? AND NOT EXISTS (SELECT 1 FROM follows g WHERE g.follower_id = ? AND g.followee_id = f.follower_id)`).all(u.id, u.id);
      return { friends: friendIds(u.id).map((id) => name.get(id).username), requests: requests.map((r) => r.username) };
    });

    api.get('/feed', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const ids = [...circle(u.id)];
      if (!ids.length) return [];
      const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
      return db.prepare(`SELECT s.*, us.username FROM stories s JOIN users us ON us.id = s.user_id
        WHERE s.user_id IN (${ids.map(() => '?').join(',')}) AND s.visibility = 'public' AND s.moderation = 'ok' AND s.created_at < ?
        ORDER BY s.created_at DESC LIMIT 50`).all(...ids, before).map(storyOut);
    });

    // ---------- Moderation (admins = ADMIN_USERNAMES) ----------
    api.get('/admin/queue', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      if (!isAdmin(u)) return reply.code(403).send({ error: 'forbidden' });
      return db.prepare(`SELECT s.*, us.username,
          (SELECT json_group_array(reason) FROM reports r WHERE r.story_id = s.id AND r.resolved = 0) AS reports
        FROM stories s JOIN users us ON us.id = s.user_id
        WHERE s.visibility = 'public' AND (s.moderation IN ('pending','review')
          OR EXISTS (SELECT 1 FROM reports r WHERE r.story_id = s.id AND r.resolved = 0))
        ORDER BY s.created_at`).all().map((s) => ({ ...storyOut(s), reports: JSON.parse(s.reports) }));
    });

    api.post('/admin/stories/:id/:decision', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      if (!isAdmin(u)) return reply.code(403).send({ error: 'forbidden' });
      const verdict = { approve: 'ok', block: 'blocked' }[req.params.decision];
      if (!verdict) return reply.code(400).send({ error: 'bad_decision' });
      const s = db.prepare("SELECT * FROM stories WHERE id = ? AND visibility = 'public'").get(req.params.id);
      if (!s) return reply.code(404).send({ error: 'not_found' });
      db.prepare('UPDATE stories SET moderation = ? WHERE id = ?').run(verdict, s.id);
      db.prepare('UPDATE reports SET resolved = 1 WHERE story_id = ?').run(s.id);
      if (verdict === 'blocked') await moderator.learn(mediaPath(s.id), s.type, `storylife-admin story=${s.id}`);
      req.log.warn({ admin: u.username, story: s.id, sha256: s.sha256, verdict }, 'moderation decision');
      return { id: s.id, moderation: verdict, sha256: s.sha256 };
    });

    // ---------- Automatic archives (zip every N GB uploaded) ----------
    api.get('/archives', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      return db.prepare('SELECT id, size, story_count AS storyCount, status, created_at AS createdAt FROM archives WHERE user_id = ? ORDER BY id DESC')
        .all(u.id).map((a) => ({ ...a, downloadUrl: `/api/v1/archives/${a.id}/download` }));
    });

    api.post('/archives', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const id = buildArchive(db, cfg.dataDir, u.id, req.log);
      return id ? reply.code(202).send({ id }) : reply.code(204).send();
    });

    api.get('/archives/:id/download', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const a = db.prepare('SELECT * FROM archives WHERE id = ? AND user_id = ?').get(req.params.id, u.id);
      if (!a) return reply.code(404).send({ error: 'not_found' });
      if (a.status !== 'ready') return reply.code(409).send({ error: 'not_ready', status: a.status });
      reply.header('content-type', 'application/zip').header('content-length', a.size)
        .header('content-disposition', `attachment; filename="storylife-${u.username}-${a.id}.zip"`);
      return reply.send(createReadStream(join(cfg.dataDir, 'archives', a.file)));
    });

    // ---------- Cloud proxy (so the PWA can reach WebDAV/S3 without CORS) ----------
    api.route({
      method: ['GET', 'PUT', 'DELETE', 'PROPFIND', 'MKCOL', 'HEAD'],
      url: '/proxy',
      handler: async (req, reply) => {
        const u = auth(req, reply); if (!u) return;
        const target = await checkTarget(req.headers['x-target-url']);
        const headers = {};
        for (const [k, v] of Object.entries(req.headers)) {
          const key = k.startsWith('x-forward-') ? k.slice(10) : null;
          if (key && (FORWARD_REQ.includes(key) || key.startsWith('x-amz-'))) headers[key] = v;
        }
        const hasBody = !['GET', 'HEAD', 'DELETE'].includes(req.method);
        const res = await fetch(target, {
          method: req.method, headers, redirect: 'manual',
          body: hasBody ? req.body : undefined, duplex: hasBody ? 'half' : undefined
        });
        reply.code(res.status);
        for (const h of FORWARD_RES) { const v = res.headers.get(h); if (v) reply.header(h, v); }
        return reply.send(res.body ? Readable.fromWeb(res.body) : '');
      }
    });
  }, { prefix: '/api/v1' });

  if (cfg.webDir) app.register(fastifyStatic, { root: resolve(cfg.webDir), wildcard: true });

  app.addHook('onClose', () => db.close());
  return app;
}

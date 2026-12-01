import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import cors from '@fastify/cors';
import { createReadStream, createWriteStream, existsSync, unlinkSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform, Readable } from 'node:stream';
import { join, resolve } from 'node:path';
import { openDb } from './db.js';
import { hashPassword, verifyPassword, createSession, userFromRequest, sha256 } from './auth.js';
import { buildArchive } from './archive.js';
import { checkTarget, FORWARD_REQ, FORWARD_RES } from './proxy.js';

const GB = 1024 ** 3;

export function buildApp(opts = {}) {
  const cfg = {
    dataDir: opts.dataDir ?? process.env.DATA_DIR ?? './data',
    webDir: opts.webDir ?? process.env.WEB_DIR,
    quota: Number(opts.quota ?? process.env.DEFAULT_QUOTA_BYTES ?? 15 * GB),
    archiveEvery: Number(opts.archiveEvery ?? process.env.ARCHIVE_EVERY_BYTES ?? 3 * GB),
    maxUpload: Number(opts.maxUpload ?? process.env.MAX_UPLOAD_BYTES ?? 1 * GB),
    allowRegistration: (opts.allowRegistration ?? process.env.ALLOW_REGISTRATION ?? 'true') !== 'false'
  };
  const db = openDb(cfg.dataDir);
  const app = Fastify({ logger: opts.logger ?? true, trustProxy: true, bodyLimit: 1024 * 1024 });
  app.addHttpMethod('PROPFIND', { hasBody: true });
  app.addHttpMethod('MKCOL', { hasBody: true });
  const mediaPath = (id) => join(cfg.dataDir, 'media', id);

  app.register(cors, { origin: true, exposedHeaders: ['content-range', 'etag'] });
  app.register(multipart, { limits: { fileSize: cfg.maxUpload, files: 1, fields: 10 } });
  // WebDAV/S3 bodies for the proxy arrive raw
  app.addContentTypeParser('*', (req, payload, done) => done(null, payload));

  const auth = (req, reply) => {
    const u = userFromRequest(db, req);
    if (!u) { reply.code(401).send({ error: 'unauthorized' }); return null; }
    return u;
  };
  const publicUser = (u) => ({ username: u.username, createdAt: u.created_at });
  const storyOut = (s) => ({
    id: s.id, type: s.type, size: s.size, caption: s.caption, visibility: s.visibility,
    createdAt: s.created_at, author: s.username, mediaUrl: `/api/v1/media/${s.id}`
  });

  app.register(async (api) => {
    api.get('/health', async () => ({ ok: true }));

    // ---------- Accounts ----------
    api.post('/auth/register', {
      schema: { body: { type: 'object', required: ['username', 'email', 'password'], properties: {
        username: { type: 'string', pattern: '^[a-zA-Z0-9_.]{3,30}$' },
        email: { type: 'string', format: 'email', maxLength: 254 },
        password: { type: 'string', minLength: 8, maxLength: 200 } } } }
    }, async (req, reply) => {
      if (!cfg.allowRegistration) return reply.code(403).send({ error: 'registration_closed' });
      const { username, email, password } = req.body;
      try {
        const { lastInsertRowid } = db.prepare(
          'INSERT INTO users (username, email, password, quota_bytes, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(username, email, await hashPassword(password), cfg.quota, Date.now());
        return reply.code(201).send({ token: createSession(db, lastInsertRowid) });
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
      return { token: createSession(db, u.id) };
    });

    api.post('/auth/logout', async (req, reply) => {
      const h = req.headers.authorization || '';
      if (h.startsWith('Bearer ')) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(h.slice(7)));
      return reply.code(204).send();
    });

    api.get('/me', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      return {
        username: u.username, email: u.email,
        storage: { usedBytes: u.used_bytes, quotaBytes: u.quota_bytes,
          nextArchiveInBytes: Math.max(0, cfg.archiveEvery - u.uploaded_since_archive) }
      };
    });

    // ---------- Stories (default StoryLife storage) ----------
    api.post('/stories', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const part = await req.file();
      if (!part) return reply.code(400).send({ error: 'file_required' });
      const type = part.mimetype;
      if (!/^(image|video)\//.test(type)) return reply.code(415).send({ error: 'unsupported_type' });
      const f = (k) => part.fields[k]?.value;
      const id = /^[a-z0-9]{6,40}$/.test(f('id') || '') ? f('id') : Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      if (db.prepare('SELECT 1 FROM stories WHERE id = ?').get(id)) return reply.code(409).send({ error: 'already_exists' });
      const visibility = f('visibility') === 'public' ? 'public' : 'private';
      const caption = String(f('caption') || '').slice(0, 500);
      const createdAt = Number(f('createdAt')) || Date.now();

      const room = u.quota_bytes - u.used_bytes;
      let size = 0;
      const meter = new Transform({ transform(chunk, _e, cb) {
        size += chunk.length;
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
      db.prepare('INSERT INTO stories (id, user_id, type, size, caption, visibility, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, u.id, type, size, caption, visibility, createdAt);
      const after = db.prepare('UPDATE users SET used_bytes = used_bytes + ?, uploaded_since_archive = uploaded_since_archive + ? WHERE id = ? RETURNING uploaded_since_archive')
        .get(size, size, u.id);
      let archiveId = null;
      if (after.uploaded_since_archive >= cfg.archiveEvery) archiveId = buildArchive(db, cfg.dataDir, u.id, req.log);
      return reply.code(201).send({ story: storyOut({ id, type, size, caption, visibility, created_at: createdAt, username: u.username }), archiveId });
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
      const b = req.body || {};
      const visibility = b.visibility === 'public' || b.visibility === 'private' ? b.visibility : s.visibility;
      const caption = typeof b.caption === 'string' ? b.caption.slice(0, 500) : s.caption;
      db.prepare('UPDATE stories SET visibility = ?, caption = ? WHERE id = ?').run(visibility, caption, s.id);
      return storyOut({ ...s, visibility, caption, username: u.username });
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
      if (!s) return reply.code(404).send({ error: 'not_found' });
      if (s.visibility !== 'public') {
        const u = userFromRequest(db, req);
        if (!u || u.id !== s.user_id) return reply.code(404).send({ error: 'not_found' });
      }
      reply.header('content-type', s.type).header('content-length', s.size)
        .header('cache-control', s.visibility === 'public' ? 'public, max-age=31536000, immutable' : 'private, max-age=3600');
      return reply.send(createReadStream(mediaPath(s.id)));
    });

    // ---------- Social: profiles, follows, public feed ----------
    const findUser = (name) => db.prepare('SELECT * FROM users WHERE username = ?').get(name);

    api.get('/users/:username', async (req, reply) => {
      const target = findUser(req.params.username);
      if (!target) return reply.code(404).send({ error: 'not_found' });
      const me = userFromRequest(db, req);
      const counts = db.prepare(`SELECT
        (SELECT COUNT(*) FROM follows WHERE followee_id = ?) AS followers,
        (SELECT COUNT(*) FROM follows WHERE follower_id = ?) AS following`).get(target.id, target.id);
      const stories = db.prepare(`SELECT s.*, ? AS username FROM stories s WHERE user_id = ? AND visibility = 'public'
        ORDER BY created_at DESC LIMIT 100`).all(target.username, target.id).map(storyOut);
      const following = me ? !!db.prepare('SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?').get(me.id, target.id) : false;
      return { ...publicUser(target), ...counts, following, stories };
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

    api.get('/feed', async (req, reply) => {
      const u = auth(req, reply); if (!u) return;
      const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
      return db.prepare(`SELECT s.*, us.username FROM stories s
        JOIN follows f ON f.followee_id = s.user_id AND f.follower_id = ?
        JOIN users us ON us.id = s.user_id
        WHERE s.visibility = 'public' AND s.created_at < ?
        ORDER BY s.created_at DESC LIMIT 50`).all(u.id, before).map(storyOut);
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

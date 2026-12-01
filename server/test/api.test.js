import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const listFile = join(mkdtempSync(join(tmpdir(), 'hl-')), 'hashes.txt');
writeFileSync(listFile, createHash('sha256').update(Buffer.alloc(10, 9)).digest('hex') + '\n');
process.env.TEST_HASHLIST = listFile;
import { buildApp } from '../src/app.js';
import { isPrivate } from '../src/proxy.js';

let app;
const PW = 'a'.repeat(64); // client-derived auth key
const H = (t) => ({ authorization: `Bearer ${t}` });
before(async () => {
  app = buildApp({ dataDir: mkdtempSync(join(tmpdir(), 'sl-')), logger: false, quota: 1000, archiveEvery: 300,
    admins: 'admin', reportThreshold: 2, hashlist: process.env.TEST_HASHLIST });
  await app.ready();
});
after(() => app.close());

const register = async (username) => {
  const r = await app.inject({ method: 'POST', url: '/api/v1/auth/register',
    payload: { username, email: `${username}@example.com`, password: PW, salt: 'c2FsdHNhbHRzYWx0c2FsdA==', wrappedKey: 'opaque-wrapped-key-data' } });
  assert.equal(r.statusCode, 201);
  return r.json().token;
};

function upload(token, bytes, visibility = 'public', fill = 7) {
  const b = '----sl';
  const enc = visibility === 'private';
  const body = Buffer.concat([
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="visibility"\r\n\r\n${visibility}\r\n`),
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="caption"\r\n\r\nhello\r\n`),
    Buffer.from(enc ? `--${b}\r\nContent-Disposition: form-data; name="mime"\r\n\r\nimage/jpeg\r\n` : ''),
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a"\r\nContent-Type: ${enc ? 'application/octet-stream' : 'image/jpeg'}\r\n\r\n`),
    Buffer.alloc(bytes, fill), Buffer.from(`\r\n--${b}--\r\n`)
  ]);
  return app.inject({ method: 'POST', url: '/api/v1/stories', payload: body,
    headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${b}` } });
}

test('accounts, stories, quota, archive, follow, feed', async () => {
  const alice = await register('alice');
  const bob = await register('bob');

  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { login: 'alice@example.com', password: PW } });
  assert.equal(login.statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { login: 'alice', password: 'nope' } })).statusCode, 401);

  const s1 = await upload(alice, 200);
  assert.equal(s1.statusCode, 201);
  const priv = await upload(alice, 200, 'private');
  assert.equal(priv.statusCode, 201);
  assert.ok(priv.json().archiveId, 'archive is triggered once 300 bytes were uploaded');

  assert.equal((await upload(alice, 700)).statusCode, 507, 'quota is enforced');
  const me = (await app.inject({ url: '/api/v1/me', headers: { authorization: `Bearer ${alice}` } })).json();
  assert.equal(me.storage.usedBytes, 400);

  // private media hidden from others, public visible
  const privId = priv.json().story.id;
  assert.equal((await app.inject({ url: `/api/v1/media/${privId}` })).statusCode, 404);
  assert.equal((await app.inject({ url: `/api/v1/media/${privId}?token=${alice}` })).statusCode, 200);
  assert.equal((await app.inject({ url: `/api/v1/media/${s1.json().story.id}` })).statusCode, 404, "shared stories are not public to anonymous");

  // friends = mutual follow
  const follow = (t, who) => app.inject({ method: 'PUT', url: `/api/v1/users/${who}/follow`, headers: H(t) });
  const feedOf = async (t) => (await app.inject({ url: '/api/v1/feed', headers: H(t) })).json();
  await follow(bob, 'alice');
  assert.deepEqual(await feedOf(bob), [], 'one-way follow is not friendship');
  assert.equal((await app.inject({ url: `/api/v1/media/${s1.json().story.id}?token=${bob}` })).statusCode, 404);
  await follow(alice, 'bob');
  assert.deepEqual((await feedOf(bob)).map((s) => s.visibility), ['public']);
  // friend of friend sees it, a stranger doesn't
  const dave = await register('dave');
  await follow(dave, 'bob'); await follow(bob, 'dave');
  assert.equal((await feedOf(dave)).length, 1);
  const eve = await register('eve');
  assert.equal((await feedOf(eve)).length, 0);
  assert.equal((await app.inject({ url: `/api/v1/media/${s1.json().story.id}?token=${eve}` })).statusCode, 404);

  // reports: 2 reports hide the story, admin can restore
  const sid = s1.json().story.id;
  await app.inject({ method: 'POST', url: `/api/v1/stories/${sid}/report`, headers: H(bob), payload: { reason: 'spam' } });
  assert.equal((await feedOf(dave)).length, 1);
  await app.inject({ method: 'POST', url: `/api/v1/stories/${sid}/report`, headers: H(dave), payload: { reason: 'spam' } });
  assert.equal((await feedOf(dave)).length, 0, 'hidden after threshold');
  const admin = await register('admin');
  assert.equal((await app.inject({ url: '/api/v1/admin/queue', headers: H(bob) })).statusCode, 403);
  const queue = (await app.inject({ url: '/api/v1/admin/queue', headers: H(admin) })).json();
  assert.deepEqual(queue[0].reports, ['spam', 'spam']);
  await app.inject({ method: 'POST', url: `/api/v1/admin/stories/${sid}/approve`, headers: H(admin) });
  assert.equal((await feedOf(dave)).length, 1);

  // archive becomes downloadable
  let archives;
  for (let i = 0; i < 50; i++) {
    archives = (await app.inject({ url: '/api/v1/archives', headers: { authorization: `Bearer ${alice}` } })).json();
    if (archives[0]?.status === 'ready') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(archives[0].status, 'ready');
  assert.equal(archives[0].storyCount, 2);
  const dl = await app.inject({ url: archives[0].downloadUrl, headers: { authorization: `Bearer ${alice}` } });
  assert.equal(dl.statusCode, 200);
  assert.equal(dl.rawPayload.subarray(0, 2).toString(), 'PK');

  // delete frees quota
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/stories/${privId}`, headers: { authorization: `Bearer ${alice}` } })).statusCode, 204);
  const me2 = (await app.inject({ url: '/api/v1/me', headers: { authorization: `Bearer ${alice}` } })).json();
  assert.equal(me2.storage.usedBytes, 200);
});

test('proxy refuses internal targets', async () => {
  const t = await register('carol');
  // private uploads must be encrypted
  const b = '--x'; const bad = Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="visibility"\r\n\r\nprivate\r\n--${b}\r\nContent-Disposition: form-data; name="file"; filename="a"\r\nContent-Type: image/jpeg\r\n\r\nxx\r\n--${b}--\r\n`);
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/stories', payload: bad, headers: { ...H(t), 'content-type': `multipart/form-data; boundary=${b}` } })).statusCode, 400);
  // blocklisted hash is refused
  assert.equal((await upload(t, 10, 'public', 9)).statusCode, 451);
  for (const url of ['http://example.com/', 'https://127.0.0.1/', 'https://localhost/']) {
    const r = await app.inject({ method: 'GET', url: '/api/v1/proxy', headers: { authorization: `Bearer ${t}`, 'x-target-url': url } });
    assert.ok([400, 403].includes(r.statusCode), `${url} -> ${r.statusCode}`);
  }
  assert.ok(isPrivate('10.0.0.1') && isPrivate('::ffff:192.168.1.1') && !isPrivate('8.8.8.8'));
});

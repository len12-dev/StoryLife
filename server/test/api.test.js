import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import { isPrivate } from '../src/proxy.js';

let app;
before(async () => {
  app = buildApp({ dataDir: mkdtempSync(join(tmpdir(), 'sl-')), logger: false, quota: 1000, archiveEvery: 300 });
  await app.ready();
});
after(() => app.close());

const register = async (username) => {
  const r = await app.inject({ method: 'POST', url: '/api/v1/auth/register',
    payload: { username, email: `${username}@example.com`, password: 'password123' } });
  assert.equal(r.statusCode, 201);
  return r.json().token;
};

function upload(token, bytes, visibility = 'public') {
  const b = '----sl';
  const body = Buffer.concat([
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="visibility"\r\n\r\n${visibility}\r\n`),
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="caption"\r\n\r\nhello\r\n`),
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
    Buffer.alloc(bytes, 7), Buffer.from(`\r\n--${b}--\r\n`)
  ]);
  return app.inject({ method: 'POST', url: '/api/v1/stories', payload: body,
    headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/form-data; boundary=${b}` } });
}

test('accounts, stories, quota, archive, follow, feed', async () => {
  const alice = await register('alice');
  const bob = await register('bob');

  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { login: 'alice@example.com', password: 'password123' } });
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
  assert.equal((await app.inject({ url: `/api/v1/media/${s1.json().story.id}` })).statusCode, 200);

  // follow + feed only contains public stories
  assert.equal((await app.inject({ method: 'PUT', url: '/api/v1/users/alice/follow', headers: { authorization: `Bearer ${bob}` } })).statusCode, 204);
  const feed = (await app.inject({ url: '/api/v1/feed', headers: { authorization: `Bearer ${bob}` } })).json();
  assert.deepEqual(feed.map((s) => s.visibility), ['public']);
  const profile = (await app.inject({ url: '/api/v1/users/alice' })).json();
  assert.equal(profile.followers, 1);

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
  for (const url of ['http://example.com/', 'https://127.0.0.1/', 'https://localhost/']) {
    const r = await app.inject({ method: 'GET', url: '/api/v1/proxy', headers: { authorization: `Bearer ${t}`, 'x-target-url': url } });
    assert.ok([400, 403].includes(r.statusCode), `${url} -> ${r.statusCode}`);
  }
  assert.ok(isPrivate('10.0.0.1') && isPrivate('::ffff:192.168.1.1') && !isPrivate('8.8.8.8'));
});

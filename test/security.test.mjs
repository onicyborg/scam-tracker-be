import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { io } from 'socket.io-client';
import { authRateLimitStorage } from '../dist/src/core/rate-limit.js';
import { attachSocket } from '../dist/src/socket.js';
import { boot, origin } from './helpers.mjs';

let t;
// Supertest connects over loopback, standing in for the host Nginx in front of the API.
before(async () => { t = await boot({ trustedProxyIps: ['127.0.0.1', '::1', '::ffff:127.0.0.1'] }); });
after(async () => { await t?.close(); });

test('API responses carry security headers and unknown routes answer one plain shape', async () => {
  const stats = await t.api.get('/api/v1/stats').expect(200);
  assert.equal(stats.headers['x-content-type-options'], 'nosniff');
  assert.equal(stats.headers['x-frame-options'], 'DENY');
  assert.equal(stats.headers['referrer-policy'], 'no-referrer');
  assert.match(stats.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(stats.headers['x-powered-by'], undefined);
  const missing = await t.api.get('/api/v1/admin').expect(404);
  assert.deepEqual(missing.body, { code: 'NOT_FOUND' });
  assert.doesNotMatch(missing.text, /Cannot GET/);
});

test('the checker limit counts each visitor separately behind the trusted proxy', async () => {
  const check = ip => t.api.post('/api/v1/checks').set('Origin', origin).set('X-Forwarded-For', ip).send({});
  for (let i = 0; i < 60; i++) assert.notEqual((await check('198.51.100.7')).status, 429);
  assert.equal((await check('198.51.100.7')).status, 429);
  assert.notEqual((await check('203.0.113.9')).status, 429);
});

test('auth rate limits live in Redis and reset only when the window ends', async () => {
  const storage = authRateLimitStorage(t.wiring.redis);
  const rule = { window: 10, max: 2 };
  assert.deepEqual(await storage.consume('198.51.100.7|/sign-in/email', rule), { allowed: true, retryAfter: null });
  assert.deepEqual(await storage.consume('198.51.100.7|/sign-in/email', rule), { allowed: true, retryAfter: null });
  const blocked = await storage.consume('198.51.100.7|/sign-in/email', rule);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfter > 0 && blocked.retryAfter <= 10);
  assert.equal((await storage.consume('203.0.113.9|/sign-in/email', rule)).allowed, true);
});

test('joining a report room follows report visibility and sees the session cookie', async () => {
  const server = createServer();
  const seen = [];
  const socket = attachSocket(server, origin, async (code, headers) => { seen.push(headers.cookie); return code === 'STQZMAM4'; });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = io('http://127.0.0.1:' + server.address().port, { transports: ['websocket'], extraHeaders: { Cookie: 'session=synthetic' } });
  try {
    assert.equal(await client.emitWithAck('join', 'STQZMAM4'), true);
    assert.equal(await client.emitWithAck('join', 'STTHWD6Z'), false);
    assert.deepEqual(seen, ['session=synthetic', 'session=synthetic']);
  } finally {
    client.close();
    socket.close();
    server.close();
  }
});

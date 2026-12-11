import assert from 'node:assert/strict';
import { test } from 'node:test';
import request from 'supertest';
import { createApps } from './app';
import { readConfig } from './config';
import { checkerPaths } from '../contracts/checker-v1';

test('Express JSON, internal isolation and OpenAPI', async () => {
  const { publicApp, internalApp, openApi } = await createApps({
    ready: async () => {},
    enqueue: async id => id,
  });
  try {
    await Promise.all([publicApp.init(), internalApp.init()]);
    const publicHttp = request(publicApp.getHttpServer());
    const internalHttp = request(internalApp.getHttpServer());
    const response = await publicHttp.post('/api/v1/foundation/echo').send({ message: 'synthetic' }).expect(200);
    assert.equal(response.body.message, 'synthetic');
    assert.equal(response.body.requestId, response.headers['x-request-id']);
    await publicHttp.post('/api/v1/foundation/echo').send({ message: '' }).expect(400);
    await publicHttp.get('/internal/health/ready').expect(404);
    await publicHttp.post('/internal/foundation/smoke').expect(404);
    await internalHttp.get('/internal/health/ready').expect(200);
    const smoke = await internalHttp.post('/internal/foundation/smoke').expect(201);
    assert.equal(smoke.body.requestId, smoke.body.jobId);
    for (const path of ['/api/v1/foundation/echo', ...Object.values(checkerPaths)]) assert(openApi.paths[path]);
    assert(!Object.keys(openApi.paths).some(path => path.startsWith('/internal')));
    const submit = openApi.paths['/api/v1/reports/{id}/submit'].post;
    assert(submit?.parameters?.some(parameter => 'name' in parameter && parameter.name === 'Idempotency-Key'));
    assert(openApi.paths['/api/v1/evidence/{id}/content'].put);
  } finally {
    await Promise.all([publicApp.close(), internalApp.close()]);
  }
});

test('configuration error lists names without supplied values', () => {
  assert.throws(() => readConfig({ DATABASE_URL: 'secret-value' }), /^Error: Invalid configuration: DATABASE_URL, REDIS_URL$/);
});

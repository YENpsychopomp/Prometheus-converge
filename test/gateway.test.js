import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { startFakeProm } from '../tools/fake-prom.js';
import { createServer } from '../src/server.js';

let fakes = [];
let app;
let base;
let dir;

before(async () => {
  fakes = [
    await startFakeProm({ port: 0, name: 'alpha', latencyMs: 1, jitterMs: 1 }),
    await startFakeProm({ port: 0, name: 'beta', latencyMs: 1, jitterMs: 1, auth: { username: 'u', password: 'p' } }),
  ];
  const [a, b] = fakes.map((s) => s.address().port);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'converge-test-'));
  app = await createServer({ configFile: path.join(dir, 'config.json') });
  await app.store.addEndpoint({ name: 'alpha', url: `http://127.0.0.1:${a}`, tags: ['prod'] });
  await app.store.addEndpoint({ name: 'beta', url: `http://127.0.0.1:${b}`, tags: ['dev'], auth: { type: 'basic', username: 'u', password: 'p' } });
  await app.store.addEndpoint({ name: 'gone', url: 'http://127.0.0.1:1', tags: ['dev'] });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  app.server.close();
  app.health.stop();
  for (const f of fakes) f.close();
  await fs.rm(dir, { recursive: true, force: true });
});

const get = (p, init) => fetch(base + p, init).then(async (r) => ({ status: r.status, body: await r.json() }));

test('instant query merges series and adds the source label', async () => {
  const { status, body } = await get('/api/v1/query?query=up');
  assert.equal(status, 200);
  assert.equal(body.status, 'success');
  const sources = new Set(body.data.result.map((s) => s.metric.source));
  assert.deepEqual([...sources].sort(), ['alpha', 'beta']);
  assert.ok(body.warnings.some((w) => w.startsWith('[gone]')), 'unreachable endpoint is reported as a warning');
});

test('POST form queries work (Grafana default)', async () => {
  const { body } = await get('/api/v1/query', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ query: 'sum(up)' }),
  });
  assert.equal(body.data.result.length, 2);
});

test('source matchers route the query', async () => {
  const { body } = await get('/api/v1/query?query=' + encodeURIComponent('up{source="beta", job="node"}') );
  assert.ok(body.data.result.length > 0);
  assert.ok(body.data.result.every((s) => s.metric.source === 'beta' && s.metric.job === 'node'));
  assert.equal(body.warnings, undefined, 'the unreachable endpoint was not asked');
});

test('tag paths select a group', async () => {
  const { body } = await get('/g/prod/api/v1/query?query=up');
  assert.ok(body.data.result.every((s) => s.metric.source === 'alpha'));
});

test('range query and trace', async () => {
  const end = Math.floor(Date.now() / 1000);
  const { body } = await get(`/api/v1/query_range?query=node_load1&start=${end - 600}&end=${end}&step=60`, { headers: { 'x-converge-trace': '1' } });
  assert.equal(body.data.resultType, 'matrix');
  assert.equal(body.converge.trace.length, 3);
  assert.equal(body.converge.trace.find((t) => t.endpoint === 'gone').ok, false);
});

test('syntax errors are passed through as 400 when every endpoint rejects them', async () => {
  app.store.endpoints.find((e) => e.name === 'gone').enabled = false;
  const { status, body } = await get('/api/v1/query?query=' + encodeURIComponent('sum(rate(up[5m])'));
  app.store.endpoints.find((e) => e.name === 'gone').enabled = true;
  assert.equal(status, 400);
  assert.equal(body.errorType, 'bad_data');
});

test('label values for the source label list endpoints', async () => {
  const { body } = await get('/api/v1/label/source/values');
  assert.deepEqual(body.data, ['alpha', 'beta', 'gone']);
  const labels = await get('/api/v1/labels');
  assert.ok(labels.body.data.includes('source'));
  assert.ok(labels.body.data.includes('job'));
});

test('series match[] with source matcher', async () => {
  const { body } = await get('/api/v1/series?match[]=' + encodeURIComponent('up{source="alpha"}'));
  assert.ok(body.data.length > 0);
  assert.ok(body.data.every((s) => s.source === 'alpha' && s.__name__ === 'up'));
});

test('raw proxy to a single endpoint uses its credentials', async () => {
  const r = await fetch(base + '/p/beta/api/v1/status/buildinfo');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-converge-served-by'), 'beta');
});

test('buildinfo for Grafana', async () => {
  const { body } = await get('/api/v1/status/buildinfo');
  assert.equal(body.status, 'success');
  assert.match(body.data.version, /^\d+\.\d+/);
});

test('admin API never returns secrets', async () => {
  const { body } = await get('/api/converge/endpoints');
  const beta = body.find((e) => e.name === 'beta');
  assert.equal(beta.auth.password, '••••••');
  // Updating with the mask keeps the stored password.
  await get(`/api/converge/endpoints/${beta.id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...beta, description: 'x' }) });
  assert.equal(app.store.findByName('beta').auth.password, 'p');
});

test('connection test reports steps', async () => {
  const { body } = await get('/api/converge/endpoints/test', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: `http://127.0.0.1:${fakes[1].address().port}`, auth: { type: 'basic', username: 'u', password: 'wrong' } }),
  });
  assert.equal(body.ok, false);
  assert.equal(body.steps.find((s) => s.id === 'auth').ok, false);
});

test('validation errors name the field', async () => {
  const { status, body } = await get('/api/converge/endpoints', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'bad name', url: 'ftp://x' }) });
  assert.equal(status, 400);
  assert.ok(body.fields.name && body.fields.url);
});

test('delete can be undone', async () => {
  const ep = app.store.findByName('gone');
  await get(`/api/converge/endpoints/${ep.id}`, { method: 'DELETE' });
  assert.equal(app.store.findByName('gone'), undefined);
  const { status } = await get(`/api/converge/endpoints/${ep.id}/restore`, { method: 'POST' });
  assert.equal(status, 200);
  assert.ok(app.store.findByName('gone'));
});

test('self metrics', async () => {
  const text = await fetch(base + '/metrics').then((r) => r.text());
  assert.match(text, /converge_upstream_requests_total\{endpoint="alpha",outcome="success"\}/);
});

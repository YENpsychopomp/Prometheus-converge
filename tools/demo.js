#!/usr/bin/env node
// Demo: four fake Prometheus servers (one slow, one needing a password, one with a
// failing target) plus one unreachable address, all behind the gateway.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProm } from './fake-prom.js';
import { createServer } from '../src/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await startFakeProm({ port: 19091, name: 'prod-taipei', latencyMs: 18, version: '2.53.1' });
await startFakeProm({ port: 19092, name: 'prod-tokyo', latencyMs: 140, jitterMs: 120, version: '2.51.2', downInstance: 'prod-tokyo-node-b:9100' });
await startFakeProm({ port: 19093, name: 'staging', latencyMs: 9, version: '3.0.1', auth: { username: 'grafana', password: 'demo-pass' } });
await startFakeProm({ port: 19094, name: 'edge-lab', latencyMs: 1900, jitterMs: 300, version: '2.45.0' });

const { server, store } = await createServer({ configFile: process.env.CONVERGE_CONFIG || path.join(ROOT, 'data', 'demo-config.json') });
if (!store.endpoints.length) {
  await store.addEndpoint({ name: 'prod-taipei', url: 'http://127.0.0.1:19091', tags: ['prod', 'apac'], description: '台北機房主要叢集' });
  await store.addEndpoint({ name: 'prod-tokyo', url: 'http://127.0.0.1:19092', tags: ['prod', 'apac'], description: '東京機房' });
  await store.addEndpoint({ name: 'staging', url: 'http://127.0.0.1:19093', tags: ['staging'], auth: { type: 'basic', username: 'grafana', password: 'demo-pass' } });
  await store.addEndpoint({ name: 'edge-lab', url: 'http://127.0.0.1:19094', tags: ['lab'], description: '實驗室，回應很慢' });
  await store.addEndpoint({ name: 'dr-site', url: 'http://127.0.0.1:19099', tags: ['dr'], description: '備援站，目前離線' });
}
const port = Number(process.env.PORT || 9095);
server.listen(port, '127.0.0.1', () => console.log(`Demo running: http://localhost:${port}/`));

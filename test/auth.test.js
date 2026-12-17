import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createServer } from '../src/server.js';

test('admin API requires the token when CONVERGE_ADMIN_TOKEN is set; query API stays open', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'converge-auth-'));
  const app = await createServer({ configFile: path.join(dir, 'c.json'), adminToken: 's3cret' });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const info = await fetch(`${base}/api/converge/info`).then((r) => r.json());
    assert.equal(info.authRequired, true);
    assert.equal(info.authorized, false);
    assert.equal((await fetch(`${base}/api/converge/endpoints`)).status, 401);
    assert.equal((await fetch(`${base}/api/converge/endpoints`, { headers: { 'x-converge-token': 'wrong' } })).status, 401);
    assert.equal((await fetch(`${base}/api/converge/endpoints`, { headers: { authorization: 'Bearer s3cret' } })).status, 200);
    assert.equal((await fetch(`${base}/api/v1/query?query=up`)).status, 200);
  } finally {
    app.server.close();
    app.health.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

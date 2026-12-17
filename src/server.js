#!/usr/bin/env node
// Prometheus Converge: one URL in front of many Prometheus servers, plus a web console.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ConfigStore, ValidationError, publicEndpoint, validateEndpoint } from './config.js';
import { Gateway, readBody } from './gateway.js';
import { HealthMonitor, testEndpoint } from './health.js';
import { Metrics } from './metrics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const VERSION = '1.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
};

export async function createServer({
  configFile = process.env.CONVERGE_CONFIG || path.join(ROOT, 'data', 'config.json'),
  adminToken = process.env.CONVERGE_ADMIN_TOKEN || '',
  seed = process.env.CONVERGE_ENDPOINTS || '',
  log = process.env.CONVERGE_LOG === '1',
} = {}) {
  const store = await new ConfigStore(configFile).load();
  await store.seedFromEnv(seed);
  const metrics = new Metrics();
  const health = new HealthMonitor(store, metrics);
  const gateway = new Gateway({ store, health, metrics });
  const trash = new Map(); // id -> { ep, index, at } for undoing deletes

  const send = (res, status, body, headers = {}) => {
    const isText = typeof body === 'string';
    res.writeHead(status, {
      'content-type': isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    });
    res.end(isText ? body : JSON.stringify(body));
  };

  const tokenOk = (req) => {
    if (!adminToken) return true;
    const given = (req.headers['x-converge-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '')).toString();
    const a = Buffer.from(given);
    const b = Buffer.from(adminToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  const jsonBody = async (req) => {
    const buf = await readBody(req, 4 * 1024 * 1024);
    if (!buf.length) return {};
    try { return JSON.parse(buf.toString('utf8')); }
    catch { throw Object.assign(new Error('請求內容不是合法的 JSON'), { status: 400 }); }
  };

  const endpointView = (ep) => ({ ...publicEndpoint(ep), health: health.snapshot(ep) });

  async function promApi(req, res, apiPath, { tag } = {}) {
    const url = new URL(req.url, 'http://x');
    let params = new URLSearchParams(url.search);
    if (req.method === 'POST') {
      const ct = req.headers['content-type'] || '';
      const body = await readBody(req);
      if (ct.includes('application/x-www-form-urlencoded') || !ct) {
        for (const [k, v] of new URLSearchParams(body.toString('utf8'))) params.append(k, v);
      }
    }
    // Endpoint subset: header or query parameter (handy as a Grafana custom query parameter).
    const names = [
      ...String(req.headers['x-converge-endpoints'] || '').split(','),
      ...params.getAll('converge_endpoints').flatMap((v) => v.split(',')),
    ].map((s) => s.trim()).filter(Boolean);
    params.delete('converge_endpoints');
    const trace = req.headers['x-converge-trace'] === '1';

    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const candidates = gateway.candidates({ tag, names });
    const out = await gateway.handle({ method: req.method === 'POST' ? 'POST' : 'GET', apiPath, params, candidates, trace, signal: ac.signal });
    send(res, out.status, out.body, { 'access-control-allow-origin': '*', ...(out.headers || {}) });
    return out.status;
  }

  async function adminApi(req, res, sub) {
    if (sub === '/info' && req.method === 'GET') {
      return send(res, 200, { name: 'Prometheus Converge', version: VERSION, authRequired: Boolean(adminToken), authorized: tokenOk(req), startedAt: metrics.started });
    }
    if (!tokenOk(req)) return send(res, 401, { error: '需要管理權杖（CONVERGE_ADMIN_TOKEN）' });

    let m;
    if (sub === '/overview' && req.method === 'GET') {
      return send(res, 200, {
        settings: store.settings,
        endpoints: store.endpoints.map(endpointView),
        traffic: metrics.traffic(),
        startedAt: metrics.started,
        now: Date.now(),
      });
    }
    if (sub === '/endpoints' && req.method === 'GET') return send(res, 200, store.endpoints.map(endpointView));
    if (sub === '/endpoints' && req.method === 'POST') {
      const ep = await store.addEndpoint(await jsonBody(req));
      health.check(ep);
      return send(res, 201, endpointView(ep));
    }
    if (sub === '/endpoints/test' && req.method === 'POST') {
      const draft = await jsonBody(req);
      const prev = draft.id ? store.getEndpoint(draft.id) : null;
      const ep = validateEndpoint({ ...draft, name: draft.name || 'draft' }, prev, []);
      const result = await testEndpoint(ep, Math.min(ep.timeoutMs || store.settings.timeoutMs, 10000));
      return send(res, 200, result);
    }
    if (sub === '/endpoints/reorder' && req.method === 'POST') {
      const { ids } = await jsonBody(req);
      await store.reorder(Array.isArray(ids) ? ids : []);
      return send(res, 200, store.endpoints.map(endpointView));
    }
    if ((m = /^\/endpoints\/([\w-]+)$/.exec(sub))) {
      const id = m[1];
      if (req.method === 'PUT' || req.method === 'PATCH') {
        const ep = await store.updateEndpoint(id, await jsonBody(req));
        if (!ep) return send(res, 404, { error: '找不到這個端點' });
        if (ep.enabled) health.check(ep);
        return send(res, 200, endpointView(ep));
      }
      if (req.method === 'DELETE') {
        const index = store.endpoints.findIndex((e) => e.id === id);
        const ep = await store.removeEndpoint(id);
        if (!ep) return send(res, 404, { error: '找不到這個端點' });
        trash.set(id, { ep, index, at: Date.now() });
        for (const [k, v] of trash) if (Date.now() - v.at > 10 * 60000) trash.delete(k);
        return send(res, 200, { removed: id });
      }
    }
    if ((m = /^\/endpoints\/([\w-]+)\/restore$/.exec(sub)) && req.method === 'POST') {
      const t = trash.get(m[1]);
      if (!t) return send(res, 404, { error: '已超過可復原的時間' });
      const ep = await store.restoreEndpoint(t.ep, t.index);
      trash.delete(m[1]);
      health.check(ep);
      return send(res, 200, endpointView(ep));
    }
    if ((m = /^\/endpoints\/([\w-]+)\/check$/.exec(sub)) && req.method === 'POST') {
      const ep = store.getEndpoint(m[1]);
      if (!ep) return send(res, 404, { error: '找不到這個端點' });
      await health.check(ep);
      return send(res, 200, endpointView(ep));
    }
    if (sub === '/settings') {
      if (req.method === 'GET') return send(res, 200, store.settings);
      if (req.method === 'PUT') {
        const s = await store.updateSettings(await jsonBody(req));
        health.start();
        return send(res, 200, s);
      }
    }
    if (sub === '/export' && req.method === 'GET') {
      return send(res, 200, store.exportConfig(), { 'content-disposition': 'attachment; filename="converge-config.json"' });
    }
    if (sub === '/import' && req.method === 'POST') {
      const r = await store.importConfig(await jsonBody(req));
      return send(res, 200, r);
    }
    return send(res, 404, { error: `找不到 ${req.method} /api/converge${sub}` });
  }

  async function serveStatic(req, res, pathname) {
    let rel = decodeURIComponent(pathname);
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(PUBLIC)) return send(res, 403, 'Forbidden');
    let data;
    let ext = path.extname(file);
    try {
      data = await fs.readFile(file);
    } catch {
      if (ext && ext !== '.html') return send(res, 404, 'Not found');
      data = await fs.readFile(path.join(PUBLIC, 'index.html'));
      ext = '.html';
    }
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      ...(ext === '.html' ? { 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' } : {}),
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  const server = http.createServer(async (req, res) => {
    const t0 = performance.now();
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    let route = 'static';
    let code = 200;
    try {
      let m;
      if (req.method === 'OPTIONS' && (p.startsWith('/api/v1/') || p.startsWith('/g/'))) {
        route = 'cors';
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type, x-converge-endpoints, x-converge-trace',
          'access-control-max-age': '86400',
        });
        res.end();
      } else if (p === '/-/healthy' || p === '/-/ready') {
        route = 'probe';
        send(res, 200, p === '/-/healthy' ? 'Prometheus Converge is Healthy.\n' : 'Prometheus Converge is Ready.\n');
      } else if (p === '/metrics') {
        route = 'metrics';
        send(res, 200, metrics.render(), { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' });
      } else if (p.startsWith('/api/v1/')) {
        route = 'prometheus_api';
        code = await promApi(req, res, p);
      } else if ((m = /^\/g\/([^/]+)(\/api\/v1\/.*)$/.exec(p))) {
        route = 'prometheus_api';
        code = await promApi(req, res, m[2], { tag: decodeURIComponent(m[1]) });
      } else if ((m = /^\/p\/([^/]+)(\/.*)?$/.exec(p))) {
        route = 'proxy';
        const ep = store.findByName(decodeURIComponent(m[1]));
        if (!ep) { code = 404; send(res, 404, { status: 'error', errorType: 'not_found', error: `沒有名為「${decodeURIComponent(m[1])}」的端點` }); }
        else if (!ep.enabled) { code = 503; send(res, 503, { status: 'error', errorType: 'unavailable', error: `端點「${ep.name}」已停用` }); }
        else await gateway.proxy(req, res, ep, m[2] || '/', url.search);
      } else if (p.startsWith('/api/converge/') || p === '/api/converge') {
        route = 'admin';
        await adminApi(req, res, p.slice('/api/converge'.length) || '/');
        code = res.statusCode;
      } else if (req.method === 'GET' || req.method === 'HEAD') {
        await serveStatic(req, res, p);
      } else {
        code = 405;
        send(res, 405, 'Method not allowed');
      }
    } catch (err) {
      code = err.status || 500;
      if (!res.headersSent) {
        if (err instanceof ValidationError) send(res, 400, { error: err.message, fields: err.fields });
        else send(res, code, { status: 'error', errorType: code >= 500 ? 'internal' : 'bad_data', error: err.message });
      } else res.destroy();
      if (code >= 500) console.error(err);
    } finally {
      const ms = performance.now() - t0;
      metrics.request(route, code, ms);
      if (log) console.log(`${req.method} ${req.url} ${code} ${ms.toFixed(1)}ms`);
    }
  });

  health.start();
  health.checkAll();
  server.on('close', () => health.stop());
  return { server, store, health, metrics };
}

// Run directly.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 9095);
  const host = process.env.HOST || '0.0.0.0';
  const { server, store } = await createServer();
  server.listen(port, host, () => {
    const shown = host === '0.0.0.0' ? 'localhost' : host;
    console.log(`Prometheus Converge ${VERSION}`);
    console.log(`  Console:          http://${shown}:${port}/`);
    console.log(`  Unified endpoint: http://${shown}:${port}   (use as a Prometheus data source)`);
    console.log(`  Endpoints loaded: ${store.endpoints.length}`);
    if (!process.env.CONVERGE_ADMIN_TOKEN) console.log('  Note: CONVERGE_ADMIN_TOKEN is not set; the console is open to anyone who can reach it.');
  });
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

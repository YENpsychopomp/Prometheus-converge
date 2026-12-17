#!/usr/bin/env node
// A small fake Prometheus server for demos and tests. It speaks the real HTTP API
// shapes and evaluates a tiny subset of PromQL (selectors, sum/avg/max/min/count by,
// rate) over synthetic, deterministic data.
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) / 4294967295;
}

function buildCatalog(name, instances) {
  const series = [];
  const add = (metric, labels, base, amp, period, kind = 'gauge') => series.push({ metric, labels: { __name__: metric, ...labels }, base, amp, period, kind });
  const jobs = { prometheus: [`${name}-prom:9090`], node: instances.map((i) => `${i}:9100`), api: instances.slice(0, 2).map((i) => `${i}:8080`) };
  for (const [job, insts] of Object.entries(jobs)) for (const inst of insts) add('up', { job, instance: inst }, 1, 0, 0);
  for (const inst of jobs.node) {
    add('node_load1', { job: 'node', instance: inst }, 1.2 + hash(inst) * 2, 0.8, 600);
    add('node_memory_MemAvailable_bytes', { job: 'node', instance: inst }, 6e9 + hash(inst + 'm') * 4e9, 9e8, 1800);
    add('node_cpu_utilisation', { job: 'node', instance: inst }, 0.35 + hash(inst + 'c') * 0.3, 0.15, 900);
  }
  for (const inst of jobs.api) {
    for (const code of ['200', '404', '500']) {
      const base = code === '200' ? 120 : code === '404' ? 8 : 1.5;
      add('http_requests_total', { job: 'api', instance: inst, method: 'GET', code }, base * (0.7 + hash(inst + code)), base * 0.3, 1200, 'counter');
    }
    add('http_request_duration_seconds_sum', { job: 'api', instance: inst }, 18, 6, 700, 'counter');
  }
  add('prometheus_tsdb_head_series', { job: 'prometheus', instance: jobs.prometheus[0] }, 180000 + hash(name) * 900000, 12000, 3600);
  add('prometheus_tsdb_head_samples_appended_total', { job: 'prometheus', instance: jobs.prometheus[0] }, 12000 + hash(name + 's') * 40000, 2000, 900, 'counter');
  add('go_goroutines', { job: 'prometheus', instance: jobs.prometheus[0] }, 140, 25, 300);
  return series;
}

const META = {
  up: { type: 'gauge', help: 'Whether the scrape target is reachable.', unit: '' },
  node_load1: { type: 'gauge', help: '1m load average.', unit: '' },
  node_memory_MemAvailable_bytes: { type: 'gauge', help: 'Memory available in bytes.', unit: 'bytes' },
  node_cpu_utilisation: { type: 'gauge', help: 'Share of CPU time in use.', unit: 'ratio' },
  http_requests_total: { type: 'counter', help: 'Total HTTP requests handled.', unit: '' },
  http_request_duration_seconds_sum: { type: 'counter', help: 'Total time spent serving requests.', unit: 'seconds' },
  prometheus_tsdb_head_series: { type: 'gauge', help: 'Total number of series in the head block.', unit: '' },
  prometheus_tsdb_head_samples_appended_total: { type: 'counter', help: 'Total number of appended samples.', unit: '' },
  go_goroutines: { type: 'gauge', help: 'Number of goroutines that currently exist.', unit: '' },
};

/** Per-second rate for counters, raw value for gauges, at unix time t. */
function sample(s, t, { rate = false, downInstance } = {}) {
  if (s.metric === 'up') return s.labels.instance === downInstance ? 0 : 1;
  const seed = hash(JSON.stringify(s.labels));
  const wave = s.period ? Math.sin((t / s.period) * 2 * Math.PI + seed * 6.28) : 0;
  const noise = (hash(`${s.labels.instance}${Math.floor(t / 15)}${s.metric}`) - 0.5) * 0.25;
  const v = Math.max(0, s.base + s.amp * (wave + noise));
  if (s.kind === 'counter' && !rate) return Math.round(s.base * 86400 * 3 + t * s.base) % 1e12;
  return v;
}

function parseMatchers(body) {
  const out = [];
  const re = /([a-zA-Z_][a-zA-Z0-9_]*)\s*(=~|!~|!=|=)\s*"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(body || ''))) out.push({ name: m[1], op: m[2], value: m[3].replace(/\\(.)/g, '$1') });
  return out;
}

function matchLabels(labels, matchers) {
  return matchers.every(({ name, op, value }) => {
    const v = labels[name] ?? '';
    const re = new RegExp(`^(?:${value})$`);
    return op === '=' ? v === value : op === '!=' ? v !== value : op === '=~' ? re.test(v) : !re.test(v);
  });
}

function selectSeries(catalog, expr) {
  const m = /([a-zA-Z_:][a-zA-Z0-9_:]*)?\s*\{([^}]*)\}|([a-zA-Z_:][a-zA-Z0-9_:]*)/.exec(expr);
  const names = new Set(catalog.map((s) => s.metric));
  // Find the first identifier that is a known metric.
  const idRe = /([a-zA-Z_:][a-zA-Z0-9_:]*)\s*(\{([^}]*)\})?/g;
  let hit;
  while ((hit = idRe.exec(expr))) {
    if (names.has(hit[1])) return catalog.filter((s) => matchLabels(s.labels, [{ name: '__name__', op: '=', value: hit[1] }, ...parseMatchers(hit[3])]));
  }
  const bare = /\{([^}]*)\}/.exec(expr);
  if (bare) {
    const ms = parseMatchers(bare[1]);
    if (ms.length) return catalog.filter((s) => matchLabels(s.labels, ms));
  }
  return m ? [] : [];
}

function evaluate(catalog, query, t, opts) {
  const q = query.trim();
  if (/^-?\d+(\.\d+)?$/.test(q)) return { type: 'scalar', value: Number(q) };
  let depth = 0;
  for (const c of q) { if (c === '(') depth++; if (c === ')') depth--; if (depth < 0) break; }
  if (depth !== 0) throw Object.assign(new Error(`1:${q.length + 1}: parse error: unclosed left parenthesis`), { status: 400 });
  if (/[{,]\s*[a-zA-Z_]+\s*=\s*[^"\s'`]/.test(q)) throw Object.assign(new Error('parse error: unexpected identifier in label matching, expected string'), { status: 400 });

  const sel = selectSeries(catalog, q);
  const isRate = /\b(rate|irate|increase)\s*\(/.test(q);
  let points = sel.map((s) => {
    const labels = { ...s.labels };
    if (isRate) delete labels.__name__;
    return { labels, v: sample(s, t, { rate: isRate, downInstance: opts.downInstance }) * (/\bincrease\s*\(/.test(q) ? 300 : 1) };
  });

  const agg = /^(sum|avg|max|min|count)\s*(?:(by|without)\s*\(([^)]*)\))?\s*\(/.exec(q) || /^(sum|avg|max|min|count)\s*\(.*\)\s*(by|without)\s*\(([^)]*)\)\s*$/.exec(q);
  if (agg) {
    const [, fn, mode, list] = agg;
    const keys = (list || '').split(',').map((s) => s.trim()).filter(Boolean);
    const groups = new Map();
    for (const p of points) {
      const g = {};
      if (mode === 'by') for (const k of keys) { if (p.labels[k] != null) g[k] = p.labels[k]; }
      if (mode === 'without') for (const [k, v] of Object.entries(p.labels)) if (k !== '__name__' && !keys.includes(k)) g[k] = v;
      const key = JSON.stringify(g);
      if (!groups.has(key)) groups.set(key, { labels: g, vals: [] });
      groups.get(key).vals.push(p.v);
    }
    points = [...groups.values()].map(({ labels, vals }) => ({
      labels,
      v: fn === 'sum' ? vals.reduce((a, b) => a + b, 0) : fn === 'avg' ? vals.reduce((a, b) => a + b, 0) / vals.length
        : fn === 'max' ? Math.max(...vals) : fn === 'min' ? Math.min(...vals) : vals.length,
    }));
  }
  const cmp = /(==|!=|>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)\s*\)?\s*$/.exec(q);
  if (cmp && !agg) {
    const n = Number(cmp[2]);
    const f = { '==': (a) => a === n, '!=': (a) => a !== n, '>': (a) => a > n, '<': (a) => a < n, '>=': (a) => a >= n, '<=': (a) => a <= n }[cmp[1]];
    points = points.filter((p) => f(p.v));
  }
  return { type: 'vector', points };
}

function summary(catalog, t, opts) {
  const ups = catalog.filter((s) => s.metric === 'up');
  const down = ups.filter((s) => s.labels.instance === opts.downInstance).length;
  const head = catalog.find((s) => s.metric === 'prometheus_tsdb_head_series');
  const app = catalog.find((s) => s.metric === 'prometheus_tsdb_head_samples_appended_total');
  const res = [{ metric: { k: 'up' }, value: [t, String(ups.length - down)] }];
  if (down) res.push({ metric: { k: 'down' }, value: [t, String(down)] });
  res.push({ metric: { k: 'series' }, value: [t, String(Math.round(sample(head, t)))] });
  res.push({ metric: { k: 'ingest' }, value: [t, String(sample(app, t, { rate: true }).toFixed(1))] });
  return res;
}

const fmt = (v) => (Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(10))));

export function startFakeProm({ port, name, latencyMs = 5, jitterMs = 10, version = '2.53.1', auth = null, instances, downInstance = null, flaky = 0 }) {
  const insts = instances || [`${name}-node-a`, `${name}-node-b`, `${name}-node-c`];
  const catalog = buildCatalog(name, insts);
  const opts = { downInstance };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let params = url.searchParams;
    if (req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      params = new URLSearchParams([...params, ...new URLSearchParams(Buffer.concat(chunks).toString())]);
    }
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (auth) {
      const expected = 'Basic ' + Buffer.from(`${auth.username}:${auth.password}`).toString('base64');
      if (req.headers.authorization !== expected) { res.writeHead(401, { 'www-authenticate': 'Basic' }); return res.end('Unauthorized'); }
    }
    await new Promise((r) => setTimeout(r, latencyMs + Math.random() * jitterMs));
    if (flaky && Math.random() < flaky) return send(503, { status: 'error', errorType: 'unavailable', error: 'temporarily overloaded' });

    const p = url.pathname;
    const now = Date.now() / 1000;
    try {
      if (p === '/-/ready' || p === '/-/healthy') { res.writeHead(200); return res.end('Prometheus Server is Ready.\n'); }
      if (p === '/api/v1/status/buildinfo') return send(200, { status: 'success', data: { version, revision: 'fake', branch: 'HEAD', buildUser: 'fake', buildDate: '20240101', goVersion: 'go1.22' } });
      if (p === '/api/v1/query') {
        const q = params.get('query') || '';
        const t = Number(params.get('time')) || now;
        if (q.includes('label_replace(count(up == 1)')) return send(200, { status: 'success', data: { resultType: 'vector', result: summary(catalog, t, opts) } });
        const r = evaluate(catalog, q, t, opts);
        if (r.type === 'scalar') return send(200, { status: 'success', data: { resultType: 'scalar', result: [t, fmt(r.value)] } });
        return send(200, { status: 'success', data: { resultType: 'vector', result: r.points.map((x) => ({ metric: x.labels, value: [t, fmt(x.v)] })) } });
      }
      if (p === '/api/v1/query_range') {
        const q = params.get('query') || '';
        const start = Number(params.get('start'));
        const end = Number(params.get('end'));
        const step = Math.max(1, parseFloat(params.get('step')) || 15);
        if (!Number.isFinite(start) || !Number.isFinite(end)) return send(400, { status: 'error', errorType: 'bad_data', error: 'invalid parameter "start"' });
        if ((end - start) / step > 11000) return send(400, { status: 'error', errorType: 'bad_data', error: 'exceeded maximum resolution of 11,000 points per timeseries. Try decreasing the query resolution (?step=XX)' });
        const series = new Map();
        for (let t = Math.ceil(start / step) * step; t <= end; t += step) {
          const r = evaluate(catalog, q, t, opts);
          const pts = r.type === 'scalar' ? [{ labels: {}, v: r.value }] : r.points;
          for (const x of pts) {
            const k = JSON.stringify(x.labels);
            if (!series.has(k)) series.set(k, { metric: x.labels, values: [] });
            series.get(k).values.push([t, fmt(x.v)]);
          }
        }
        return send(200, { status: 'success', data: { resultType: 'matrix', result: [...series.values()] } });
      }
      if (p === '/api/v1/series') {
        const ms = params.getAll('match[]');
        const out = new Map();
        for (const m of ms) for (const s of selectSeries(catalog, m)) out.set(JSON.stringify(s.labels), s.labels);
        return send(200, { status: 'success', data: [...out.values()] });
      }
      if (p === '/api/v1/labels') {
        const set = new Set();
        for (const s of catalog) Object.keys(s.labels).forEach((k) => set.add(k));
        return send(200, { status: 'success', data: [...set].sort() });
      }
      const lv = /^\/api\/v1\/label\/([^/]+)\/values$/.exec(p);
      if (lv) {
        const set = new Set();
        const ms = params.getAll('match[]');
        const pool = ms.length ? ms.flatMap((m) => selectSeries(catalog, m)) : catalog;
        for (const s of pool) if (s.labels[lv[1]] != null) set.add(s.labels[lv[1]]);
        return send(200, { status: 'success', data: [...set].sort() });
      }
      if (p === '/api/v1/metadata') {
        const data = {};
        for (const [k, v] of Object.entries(META)) data[k] = [v];
        return send(200, { status: 'success', data });
      }
      if (p === '/api/v1/targets') {
        const active = catalog.filter((s) => s.metric === 'up').map((s) => ({
          discoveredLabels: { __address__: s.labels.instance },
          labels: { job: s.labels.job, instance: s.labels.instance },
          scrapePool: s.labels.job,
          scrapeUrl: `http://${s.labels.instance}/metrics`,
          lastError: s.labels.instance === downInstance ? 'connection refused' : '',
          lastScrape: new Date().toISOString(),
          lastScrapeDuration: 0.012,
          health: s.labels.instance === downInstance ? 'down' : 'up',
        }));
        return send(200, { status: 'success', data: { activeTargets: active, droppedTargets: [] } });
      }
      if (p === '/api/v1/rules') return send(200, { status: 'success', data: { groups: [] } });
      if (p === '/api/v1/alerts') return send(200, { status: 'success', data: { alerts: [] } });
      if (p === '/metrics') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(`# fake\nup 1\n`); }
      return send(404, { status: 'error', errorType: 'not_found', error: `unknown path ${p}` });
    } catch (err) {
      return send(err.status || 500, { status: 'error', errorType: err.status === 400 ? 'bad_data' : 'internal', error: err.message });
    }
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 19091);
  const name = process.argv[3] || `fake-${port}`;
  await startFakeProm({ port, name });
  console.log(`fake Prometheus "${name}" on http://127.0.0.1:${port}`);
}

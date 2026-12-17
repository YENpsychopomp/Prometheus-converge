// The unified Prometheus API: fans a request out to the selected endpoints and merges the answers.
import { request, openRequest, httpError, UpstreamError } from './upstream.js';
import { extractSourceMatchers, endpointMatches } from './promql.js';
import * as merge from './merge.js';

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host']);

// How each Prometheus API path is merged. `empty` is the answer when no endpoint is selected.
const FANOUT_ROUTES = {
  '/api/v1/query': { kind: 'query', empty: () => ({ resultType: 'vector', result: [] }) },
  '/api/v1/query_range': { kind: 'query', empty: () => ({ resultType: 'matrix', result: [] }) },
  '/api/v1/series': { kind: 'series', empty: () => [] },
  '/api/v1/labels': { kind: 'labels', empty: () => [] },
  '/api/v1/metadata': { kind: 'metadata', empty: () => ({}) },
  '/api/v1/query_exemplars': { kind: 'exemplars', empty: () => [] },
  '/api/v1/targets': { kind: 'targets', empty: () => ({ activeTargets: [], droppedTargets: [] }) },
  '/api/v1/rules': { kind: 'rules', empty: () => ({ groups: [] }) },
  '/api/v1/alerts': { kind: 'alerts', empty: () => ({ alerts: [] }) },
};

// Paths answered by one endpoint (the first selected one), because they describe a single server.
const SINGLE_ROUTES = [/^\/api\/v1\/status\/(config|flags|runtimeinfo|tsdb|walreplay)$/, /^\/api\/v1\/(format_query|parse_query)$/, /^\/api\/v1\/targets\/metadata$/];

export function readBody(req, limit = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export class Gateway {
  constructor({ store, health, metrics }) {
    this.store = store;
    this.health = health;
    this.metrics = metrics;
  }

  /** Endpoints a request may use, before PromQL routing hints are applied. */
  candidates({ tag, names }) {
    let eps = this.store.enabledEndpoints();
    if (tag) eps = eps.filter((e) => e.tags.includes(tag));
    if (names?.length) eps = eps.filter((e) => names.includes(e.name));
    return eps;
  }

  /** Build per-endpoint parameters, lifting source-label matchers out of PromQL. */
  plan(params, candidates) {
    const label = this.store.settings.sourceLabel;
    const plan = new Map();
    const q = params.get('query');
    const qInfo = q != null ? extractSourceMatchers(q, label) : null;
    const matchList = params.getAll('match[]');
    const mInfos = matchList.map((m) => extractSourceMatchers(m, label));
    for (const ep of candidates) {
      if (qInfo && !endpointMatches(qInfo.selectors, ep.name)) continue;
      const p = new URLSearchParams(params);
      if (qInfo) p.set('query', qInfo.query);
      if (matchList.length) {
        const own = mInfos.filter((mi) => endpointMatches(mi.selectors, ep.name)).map((mi) => mi.query);
        if (!own.length) continue;
        p.delete('match[]');
        for (const m of own) p.append('match[]', m);
      }
      plan.set(ep, p);
    }
    return plan;
  }

  async call(ep, { method, path, params, signal }) {
    const timeoutMs = ep.timeoutMs || this.store.settings.timeoutMs;
    const t0 = performance.now();
    try {
      const useBody = method === 'POST';
      const res = await request(ep, {
        method: useBody ? 'POST' : 'GET',
        path,
        params: useBody ? undefined : params,
        body: useBody ? params.toString() : undefined,
        headers: useBody ? { 'content-type': 'application/x-www-form-urlencoded' } : {},
        timeoutMs,
        signal,
      });
      if (res.status >= 300 || !res.json || res.json.status !== 'success') {
        const err = httpError(res);
        this.metrics?.upstream(ep.name, false, res.ms);
        return { ep, ok: false, ms: res.ms, status: res.status, error: err.message, kind: err.kind, errorType: res.json?.errorType };
      }
      this.metrics?.upstream(ep.name, true, res.ms);
      return { ep, ok: true, ms: res.ms, status: res.status, json: res.json };
    } catch (err) {
      const ms = performance.now() - t0;
      this.metrics?.upstream(ep.name, false, ms);
      const e = err instanceof UpstreamError ? err : new UpstreamError('network', err.message);
      return { ep, ok: false, ms, error: e.message, kind: e.kind };
    }
  }

  /**
   * Handle a Prometheus API request against a set of candidate endpoints.
   * `apiPath` is e.g. /api/v1/query. Returns { status, body, headers }.
   */
  async handle({ method, apiPath, params, candidates, trace, signal }) {
    const settings = this.store.settings;
    const label = settings.sourceLabel;
    const opts = { label, inject: settings.injectSourceLabel };

    if (apiPath === '/api/v1/status/buildinfo') {
      const versions = candidates.map((e) => this.health?.get(e.id)?.version).filter(Boolean);
      return ok({
        version: merge.minVersion(versions) || '2.53.0',
        revision: 'prometheus-converge',
        branch: 'converge',
        buildUser: 'prometheus-converge',
        buildDate: '',
        goVersion: 'n/a',
      });
    }

    // Label values for the synthetic source label are answered locally.
    const lv = /^\/api\/v1\/label\/([^/]+)\/values$/.exec(apiPath);
    if (lv && opts.inject && decodeURIComponent(lv[1]) === label) {
      const plan = this.plan(params, candidates);
      return ok([...plan.keys()].map((e) => e.name).sort());
    }

    const route = FANOUT_ROUTES[apiPath] || (lv ? { kind: 'labelValues', empty: () => [] } : null);

    if (!route && SINGLE_ROUTES.some((re) => re.test(apiPath))) {
      const ep = candidates[0];
      if (!ep) return promError(503, 'unavailable', '沒有可用的端點');
      const r = await this.call(ep, { method, path: apiPath, params, signal });
      if (!r.ok) return promError(r.status || 502, r.errorType || 'unavailable', `[${ep.name}] ${r.error}`);
      return { status: 200, body: { ...r.json, warnings: [...(r.json.warnings || []), `此資訊僅來自端點「${ep.name}」`] }, headers: { 'x-converge-served-by': ep.name } };
    }
    if (!route) {
      return promError(404, 'not_found', `統一入口不支援 ${apiPath}。如需直接存取單一伺服器，請改用 /p/<端點名稱>${apiPath}`);
    }

    const plan = this.plan(params, candidates);
    const warnings = [];
    if (!plan.size) {
      warnings.push(candidates.length ? '查詢條件沒有對應到任何端點' : '尚未設定任何啟用中的端點');
      const body = { status: 'success', data: route.empty(), warnings };
      if (trace) body.converge = { trace: [] };
      return { status: 200, body };
    }

    // Label value requests are always GET upstream (that API has no POST form).
    const upstreamMethod = lv ? 'GET' : method;
    const results = await Promise.all([...plan].map(([ep, p]) => this.call(ep, { method: upstreamMethod, path: apiPath, params: p, signal })));
    const good = results.filter((r) => r.ok);
    const bad = results.filter((r) => !r.ok);

    if (!good.length || (bad.length && !settings.partialResponse)) {
      // A PromQL mistake fails identically everywhere: report it as the client's error, once.
      const clientErr = bad.find((r) => r.status === 400 || r.status === 422);
      if (clientErr && bad.every((r) => r.status === clientErr.status)) {
        return withTrace(promError(clientErr.status, clientErr.errorType || 'bad_data', clientErr.error), trace, results, null);
      }
      const msg = bad.map((r) => `[${r.ep.name}] ${r.error}`).join('；');
      return withTrace(promError(502, 'unavailable', good.length ? `部分端點失敗且未允許部分結果：${msg}` : `所有端點都無法回應：${msg}`), trace, results, null);
    }

    for (const r of bad) warnings.push(`[${r.ep.name}] ${r.error}`);
    const infos = [];
    for (const r of good) {
      for (const w of r.json.warnings || []) warnings.push(`[${r.ep.name}] ${w}`);
      for (const w of r.json.infos || []) infos.push(`[${r.ep.name}] ${w}`);
    }

    let data;
    switch (route.kind) {
      case 'query': data = merge.mergeQuery(good, opts, warnings); break;
      case 'series': data = merge.mergeSeries(good, opts); break;
      case 'labels': data = merge.mergeStrings(good, opts.inject ? [label] : []); break;
      case 'labelValues': data = merge.mergeStrings(good); break;
      case 'metadata': data = merge.mergeMetadata(good); break;
      case 'exemplars': data = merge.mergeExemplars(good, opts); break;
      case 'targets': data = merge.mergeTargets(good, opts); break;
      case 'rules': data = merge.mergeRules(good, opts); break;
      case 'alerts': data = merge.mergeAlerts(good, opts); break;
    }
    const body = { status: 'success', data };
    if (warnings.length) body.warnings = warnings;
    if (infos.length) body.infos = infos;
    return withTrace({ status: 200, body }, trace, results, route.kind);
  }

  /** Transparent reverse proxy to a single endpoint: /p/<name>/<anything>. */
  async proxy(req, res, ep, rest, search) {
    const body = ['GET', 'HEAD'].includes(req.method) ? null : await readBody(req);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(k) && k !== 'authorization' && k !== 'cookie' && !k.startsWith('x-converge')) headers[k] = v;
    }
    const timeoutMs = ep.timeoutMs || this.store.settings.timeoutMs;
    const t0 = performance.now();
    try {
      const up = await openRequest(ep, { method: req.method, path: rest || '/', params: new URLSearchParams(search), body, headers, timeoutMs });
      const outHeaders = {};
      for (const [k, v] of Object.entries(up.headers)) if (!HOP_BY_HOP.has(k)) outHeaders[k] = v;
      outHeaders['x-converge-served-by'] = ep.name;
      res.writeHead(up.statusCode, outHeaders);
      up.pipe(res);
      up.on('end', () => this.metrics?.upstream(ep.name, up.statusCode < 400, performance.now() - t0));
    } catch (err) {
      this.metrics?.upstream(ep.name, false, performance.now() - t0);
      const e = promError(502, 'unavailable', `[${ep.name}] ${err.message}`);
      res.writeHead(e.status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(e.body));
    }
  }
}

function ok(data) {
  return { status: 200, body: { status: 'success', data } };
}

function promError(status, errorType, error) {
  return { status, body: { status: 'error', errorType, error } };
}

function countItems(kind, json) {
  const d = json?.data;
  if (!d) return 0;
  if (kind === 'query') return Array.isArray(d.result) ? d.result.length : 1;
  if (kind === 'targets') return d.activeTargets?.length || 0;
  if (kind === 'rules') return d.groups?.length || 0;
  if (kind === 'alerts') return d.alerts?.length || 0;
  if (Array.isArray(d)) return d.length;
  return Object.keys(d).length;
}

function withTrace(out, trace, results, kind) {
  if (!trace) return out;
  out.body.converge = {
    trace: results.map((r) => ({
      endpoint: r.ep.name,
      id: r.ep.id,
      color: r.ep.color,
      ok: r.ok,
      ms: Math.round(r.ms * 10) / 10,
      status: r.status ?? null,
      items: r.ok ? countItems(kind, r.json) : 0,
      error: r.ok ? null : r.error,
      kind: r.ok ? null : r.kind,
    })),
  };
  return out;
}

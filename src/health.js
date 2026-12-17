// Background health checks: reachability, latency history, version and a few headline numbers.
import { request, httpError, UpstreamError } from './upstream.js';

const HISTORY = 60;

// One instant query returns all headline numbers, tagged by the "k" label.
const SUMMARY_QUERY = [
  'label_replace(count(up == 1), "k", "up", "", "")',
  'label_replace(count(up == 0), "k", "down", "", "")',
  'label_replace(sum(prometheus_tsdb_head_series), "k", "series", "", "")',
  'label_replace(sum(rate(prometheus_tsdb_head_samples_appended_total[5m])), "k", "ingest", "", "")',
].join(' or ');

/**
 * Run the connection test used by the UI. Each step is reported separately so the
 * person can see exactly where a setup breaks.
 */
export async function testEndpoint(ep, timeoutMs = 8000) {
  const steps = [];
  const step = (id, label, ok, detail, ms) => steps.push({ id, label, ok, detail, ms: ms == null ? null : Math.round(ms) });
  let version = null;
  let summary = null;

  // 1. Reachability + auth, via the build info API.
  try {
    const r = await request(ep, { path: '/api/v1/status/buildinfo', timeoutMs });
    if (r.status === 401 || r.status === 403) {
      step('connect', '連線', true, `${r.status === 401 ? '401' : '403'}：伺服器有回應`, r.ms);
      step('auth', '驗證', false, httpError(r).message, null);
      return { ok: false, steps };
    }
    step('connect', '連線', true, `HTTP ${r.status}`, r.ms);
    step('auth', '驗證', true, ep.auth?.type && ep.auth.type !== 'none' ? '憑證已接受' : '不需驗證', null);
    if (r.status === 200 && r.json?.data?.version) {
      version = r.json.data.version;
    }
  } catch (err) {
    step('connect', '連線', false, err.message, null);
    return { ok: false, steps };
  }

  // 2. The query API, which is what the gateway actually uses.
  try {
    const r = await request(ep, { path: '/api/v1/query', params: new URLSearchParams({ query: SUMMARY_QUERY }), timeoutMs });
    if (r.status !== 200 || r.json?.status !== 'success') {
      step('query', '查詢 API', false, httpError(r).message, r.ms);
      return { ok: false, steps };
    }
    summary = readSummary(r.json);
    step('query', '查詢 API', true, `查詢成功，耗時 ${Math.round(r.ms)} ms`, r.ms);
  } catch (err) {
    step('query', '查詢 API', false, err.message, null);
    return { ok: false, steps };
  }

  step('version', '版本', true, version ? `Prometheus ${version}` : '伺服器未提供版本（可能是相容實作，例如 Thanos 或 VictoriaMetrics）', null);
  const targets = summary.up + summary.down;
  step('targets', '抓取目標', true, targets ? `${summary.up} 個正常、${summary.down} 個異常` : '這台伺服器沒有 up 指標，可能沒有設定抓取目標', null);
  return { ok: true, steps, version, summary };
}

function readSummary(json) {
  const out = { up: 0, down: 0, series: null, ingest: null };
  for (const s of json?.data?.result || []) {
    const v = Number(s.value?.[1]);
    if (Number.isFinite(v)) out[s.metric?.k] = v;
  }
  return out;
}

export class HealthMonitor {
  constructor(store, metrics) {
    this.store = store;
    this.metrics = metrics;
    this.state = new Map(); // id -> state
    this.timer = null;
    this.running = false;
    store.onChange(() => this._sync());
  }

  get(id) { return this.state.get(id); }

  _sync() {
    const ids = new Set(this.store.endpoints.map((e) => e.id));
    for (const id of this.state.keys()) if (!ids.has(id)) this.state.delete(id);
    // Pick up interval changes and probe new endpoints right away.
    const fresh = this.store.endpoints.filter((e) => e.enabled && !this.state.get(e.id)?.checkedAt);
    for (const ep of fresh) this.check(ep);
    this.start();
  }

  start() {
    clearInterval(this.timer);
    const sec = this.store.settings.healthIntervalSec;
    this.timer = setInterval(() => this.checkAll(), sec * 1000);
    this.timer.unref?.();
  }

  stop() { clearInterval(this.timer); }

  async checkAll() {
    if (this.running) return;
    this.running = true;
    try { await Promise.all(this.store.enabledEndpoints().map((ep) => this.check(ep))); }
    finally { this.running = false; }
  }

  _entry(id) {
    let s = this.state.get(id);
    if (!s) {
      s = { status: 'unknown', history: [], version: null, summary: null, error: null, checkedAt: null, lastOkAt: null, ms: null };
      this.state.set(id, s);
    }
    return s;
  }

  async check(ep) {
    const s = this._entry(ep.id);
    const timeoutMs = Math.min(ep.timeoutMs || this.store.settings.timeoutMs, 10000);
    const t0 = performance.now();
    let ok = false;
    let ms = null;
    try {
      if (!s.version || s.history.length % 20 === 0) {
        const b = await request(ep, { path: '/api/v1/status/buildinfo', timeoutMs }).catch(() => null);
        if (b?.status === 200 && b.json?.data?.version) s.version = b.json.data.version;
      }
      const r = await request(ep, { path: '/api/v1/query', params: new URLSearchParams({ query: SUMMARY_QUERY }), timeoutMs });
      ms = r.ms;
      if (r.status === 200 && r.json?.status === 'success') {
        ok = true;
        s.summary = readSummary(r.json);
        s.error = null;
      } else {
        s.error = httpError(r).message;
      }
    } catch (err) {
      ms = performance.now() - t0;
      s.error = err instanceof UpstreamError ? err.message : String(err.message || err);
    }
    const now = Date.now();
    s.checkedAt = now;
    s.ms = ms;
    if (ok) s.lastOkAt = now;
    s.status = !ok ? 'down' : ms > this.store.settings.slowThresholdMs ? 'slow' : 'up';
    s.history.push({ t: now, ms: Math.round(ms ?? 0), ok });
    if (s.history.length > HISTORY) s.history.shift();
    this.metrics?.endpointHealth(ep.name, ok, ms);
    return s;
  }

  /** Snapshot for the UI. */
  snapshot(ep) {
    if (!ep.enabled) return { status: 'disabled', history: [], version: this.state.get(ep.id)?.version ?? null };
    const s = this._entry(ep.id);
    const okCount = s.history.filter((h) => h.ok).length;
    return {
      status: s.status,
      ms: s.ms == null ? null : Math.round(s.ms),
      version: s.version,
      summary: s.summary,
      error: s.error,
      checkedAt: s.checkedAt,
      lastOkAt: s.lastOkAt,
      availability: s.history.length ? okCount / s.history.length : null,
      history: s.history,
    };
  }
}

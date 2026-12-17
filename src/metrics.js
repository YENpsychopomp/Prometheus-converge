// The gateway's own metrics, exposed at /metrics in Prometheus text format,
// plus a per-minute traffic ring used by the overview page.

const BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

export class Metrics {
  constructor() {
    this.started = Date.now();
    this.requests = new Map(); // "route|code" -> count
    this.upstreamCount = new Map(); // "endpoint|outcome" -> count
    this.upstreamHist = new Map(); // endpoint -> { buckets[], sum, count }
    this.health = new Map(); // endpoint -> { up, ms }
    this.minutes = []; // [{ t, requests, errors, ms }]
  }

  _minute() {
    const t = Math.floor(Date.now() / 60000) * 60000;
    let last = this.minutes[this.minutes.length - 1];
    if (!last || last.t !== t) {
      last = { t, requests: 0, errors: 0, ms: 0 };
      this.minutes.push(last);
      if (this.minutes.length > 60) this.minutes.shift();
    }
    return last;
  }

  request(route, code, ms) {
    const k = `${route}|${code}`;
    this.requests.set(k, (this.requests.get(k) || 0) + 1);
    if (route === 'prometheus_api') {
      const m = this._minute();
      m.requests++;
      m.ms += ms;
      if (code >= 400) m.errors++;
    }
  }

  upstream(endpoint, ok, ms) {
    const k = `${endpoint}|${ok ? 'success' : 'error'}`;
    this.upstreamCount.set(k, (this.upstreamCount.get(k) || 0) + 1);
    let h = this.upstreamHist.get(endpoint);
    if (!h) { h = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 }; this.upstreamHist.set(endpoint, h); }
    const s = (ms || 0) / 1000;
    BUCKETS.forEach((b, i) => { if (s <= b) h.buckets[i]++; });
    h.sum += s;
    h.count++;
  }

  endpointHealth(endpoint, ok, ms) {
    this.health.set(endpoint, { up: ok ? 1 : 0, ms: ms ?? 0 });
  }

  traffic() {
    const now = Math.floor(Date.now() / 60000) * 60000;
    const byT = new Map(this.minutes.map((m) => [m.t, m]));
    const out = [];
    for (let i = 29; i >= 0; i--) {
      const t = now - i * 60000;
      const m = byT.get(t);
      out.push({ t, requests: m?.requests || 0, errors: m?.errors || 0, avgMs: m?.requests ? Math.round(m.ms / m.requests) : null });
    }
    return out;
  }

  render() {
    const esc = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
    const lines = [];
    lines.push('# HELP converge_up Whether the gateway is running.', '# TYPE converge_up gauge', 'converge_up 1');
    lines.push('# HELP converge_start_time_seconds Start time of the gateway.', '# TYPE converge_start_time_seconds gauge', `converge_start_time_seconds ${this.started / 1000}`);
    lines.push('# HELP converge_http_requests_total Requests handled by the gateway.', '# TYPE converge_http_requests_total counter');
    for (const [k, v] of this.requests) {
      const [route, code] = k.split('|');
      lines.push(`converge_http_requests_total{route="${esc(route)}",code="${code}"} ${v}`);
    }
    lines.push('# HELP converge_upstream_requests_total Requests sent to Prometheus endpoints.', '# TYPE converge_upstream_requests_total counter');
    for (const [k, v] of this.upstreamCount) {
      const [ep, outcome] = k.split('|');
      lines.push(`converge_upstream_requests_total{endpoint="${esc(ep)}",outcome="${outcome}"} ${v}`);
    }
    lines.push('# HELP converge_upstream_request_duration_seconds Latency of requests to Prometheus endpoints.', '# TYPE converge_upstream_request_duration_seconds histogram');
    for (const [ep, h] of this.upstreamHist) {
      BUCKETS.forEach((b, i) => lines.push(`converge_upstream_request_duration_seconds_bucket{endpoint="${esc(ep)}",le="${b}"} ${h.buckets[i]}`));
      lines.push(`converge_upstream_request_duration_seconds_bucket{endpoint="${esc(ep)}",le="+Inf"} ${h.count}`);
      lines.push(`converge_upstream_request_duration_seconds_sum{endpoint="${esc(ep)}"} ${h.sum}`);
      lines.push(`converge_upstream_request_duration_seconds_count{endpoint="${esc(ep)}"} ${h.count}`);
    }
    lines.push('# HELP converge_endpoint_up Result of the last health check (1 = reachable).', '# TYPE converge_endpoint_up gauge');
    for (const [ep, h] of this.health) lines.push(`converge_endpoint_up{endpoint="${esc(ep)}"} ${h.up}`);
    lines.push('# HELP converge_endpoint_probe_seconds Duration of the last health check.', '# TYPE converge_endpoint_probe_seconds gauge');
    for (const [ep, h] of this.health) lines.push(`converge_endpoint_probe_seconds{endpoint="${esc(ep)}"} ${h.ms / 1000}`);
    return lines.join('\n') + '\n';
  }
}

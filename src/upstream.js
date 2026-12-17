// HTTP client for talking to one Prometheus endpoint: auth, TLS, timeouts, gzip.
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';

const agents = {
  http: new http.Agent({ keepAlive: true, maxSockets: 64 }),
  https: new https.Agent({ keepAlive: true, maxSockets: 64 }),
  httpsInsecure: new https.Agent({ keepAlive: true, maxSockets: 64, rejectUnauthorized: false }),
};

const MAX_BODY = 512 * 1024 * 1024;

export class UpstreamError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.kind = kind; // timeout | network | tls | dns | http | auth | parse | aborted
    Object.assign(this, extra);
  }
}

export function authHeaders(ep) {
  const h = {};
  if (ep.auth?.type === 'basic') {
    h.authorization = 'Basic ' + Buffer.from(`${ep.auth.username}:${ep.auth.password || ''}`).toString('base64');
  } else if (ep.auth?.type === 'bearer') {
    h.authorization = `Bearer ${ep.auth.token}`;
  }
  for (const [k, v] of Object.entries(ep.headers || {})) h[k.toLowerCase()] = v;
  return h;
}

export function joinUrl(base, p, params) {
  const u = new URL(base);
  u.pathname = (u.pathname.replace(/\/+$/, '') + '/' + p.replace(/^\/+/, '')).replace(/\/{2,}/g, '/');
  if (params) u.search = params.toString();
  return u;
}

/**
 * Low-level request returning the raw upstream response as a stream.
 * Used by both buffered calls and the transparent /p/<name> proxy.
 */
export function openRequest(ep, { method = 'GET', path = '/', params, body, headers = {}, timeoutMs, signal }) {
  const url = joinUrl(ep.url, path, params);
  const isHttps = url.protocol === 'https:';
  const mod = isHttps ? https : http;
  const agent = isHttps ? (ep.tlsSkipVerify ? agents.httpsInsecure : agents.https) : agents.http;
  const reqHeaders = { 'user-agent': 'prometheus-converge/1.0', ...headers, ...authHeaders(ep) };
  if (body != null) reqHeaders['content-length'] = Buffer.byteLength(body);

  return new Promise((resolve, reject) => {
    const req = mod.request(url, { method, headers: reqHeaders, agent, signal });
    const timer = setTimeout(() => {
      req.destroy(new UpstreamError('timeout', `超過 ${timeoutMs} ms 未回應`));
    }, timeoutMs);
    req.on('response', (res) => {
      clearTimeout(timer);
      // Keep a body timeout as well: slow bodies are still bounded by the same budget.
      const bodyTimer = setTimeout(() => res.destroy(new UpstreamError('timeout', `回應內容超過 ${timeoutMs} ms 未傳完`)), timeoutMs);
      res.on('close', () => clearTimeout(bodyTimer));
      resolve(res);
    });
    req.on('error', (err) => { clearTimeout(timer); reject(classify(err)); });
    if (body != null) req.end(body); else req.end();
  });
}

/** Buffered request: returns { status, headers, text, json, ms }. Never rejects on HTTP status. */
export async function request(ep, opts) {
  const t0 = performance.now();
  const res = await openRequest(ep, { ...opts, headers: { 'accept-encoding': 'gzip', accept: 'application/json', ...(opts.headers || {}) } });
  const chunks = [];
  let size = 0;
  let stream = res;
  const enc = res.headers['content-encoding'];
  if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
  else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
  try {
    for await (const c of stream) {
      size += c.length;
      if (size > MAX_BODY) throw new UpstreamError('http', '回應過大（超過 512 MB）');
      chunks.push(c);
    }
  } catch (err) {
    throw err instanceof UpstreamError ? err : classify(err);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let json = null;
  if ((res.headers['content-type'] || '').includes('json') || /^\s*[{[]/.test(text)) {
    try { json = JSON.parse(text); } catch { /* leave null */ }
  }
  return { status: res.statusCode, headers: res.headers, text, json, ms: performance.now() - t0 };
}

function classify(err) {
  if (err instanceof UpstreamError) return err;
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return new UpstreamError('aborted', '查詢已取消');
  const code = err.code || '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new UpstreamError('dns', `找不到主機（${code}）`, { code });
  if (code === 'ECONNREFUSED') return new UpstreamError('network', '連線被拒絕：主機有回應，但該連接埠沒有服務在聽', { code });
  if (code === 'ECONNRESET' || code === 'EPIPE') return new UpstreamError('network', '連線被對方中斷', { code });
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return new UpstreamError('network', '網路無法到達該主機', { code });
  if (code === 'ETIMEDOUT') return new UpstreamError('timeout', '建立連線逾時', { code });
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code + ' ' + err.message)) {
    return new UpstreamError('tls', `TLS 憑證驗證失敗（${code || err.message}）。若為自簽憑證，可開啟「略過 TLS 驗證」`, { code });
  }
  return new UpstreamError('network', err.message || String(err), { code });
}

/** Turn a non-2xx Prometheus response into a readable error. */
export function httpError(res) {
  const s = res.status;
  const promErr = res.json?.error;
  if (s === 401) return new UpstreamError('auth', '驗證失敗（401）：帳密或 Token 不正確', { status: s });
  if (s === 403) return new UpstreamError('auth', '沒有權限（403）', { status: s });
  if (s === 404) return new UpstreamError('http', '找不到 API（404）：網址可能少了路徑前綴，例如 /prometheus', { status: s });
  if (promErr) return new UpstreamError('http', promErr, { status: s, errorType: res.json.errorType });
  const snippet = res.text.replace(/\s+/g, ' ').slice(0, 160);
  return new UpstreamError('http', `HTTP ${s}${snippet ? `：${snippet}` : ''}`, { status: s });
}

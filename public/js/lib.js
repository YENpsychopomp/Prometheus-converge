// Small shared helpers: escaping, formatting, API calls, toasts, dialogs, drawers.

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export const icon = (name, cls = '') => `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

// The console may live under a sub-path (e.g. https://host/converge/ behind nginx).
// All requests use paths relative to the page, and the unified URL includes that sub-path.
export const unifiedUrl = () => new URL('.', location.href).href.replace(/\/$/, '');

// ── Formatting ───────────────────────────────────────────
const nf = new Intl.NumberFormat('zh-TW');
export function fmtNum(n, digits = 0) {
  if (n == null || !Number.isFinite(n)) return '—';
  return nf.format(Number(n.toFixed(digits)));
}
export function fmtSI(n, digits = 1) {
  if (n == null || !Number.isFinite(n)) return { v: '—', u: '' };
  const a = Math.abs(n);
  const units = [[1e12, 'T'], [1e9, 'G'], [1e6, 'M'], [1e3, 'k']];
  for (const [d, u] of units) if (a >= d) return { v: (n / d).toFixed(a / d >= 100 ? 0 : digits), u };
  return { v: a >= 100 || Number.isInteger(n) ? String(Math.round(n)) : n.toFixed(digits), u: '' };
}
export function fmtSIText(n, digits = 1) { const { v, u } = fmtSI(n, digits); return v + u; }
export function fmtMs(ms) {
  if (ms == null) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 1)} s`;
  return `${Math.round(ms)} ms`;
}
export function timeAgo(t) {
  if (!t) return '尚未檢查';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 5) return '剛剛';
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分鐘前`;
  return `${Math.floor(s / 3600)} 小時前`;
}
export function fmtTime(t, withSeconds = false) {
  const d = new Date(t);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}${withSeconds ? ':' + p(d.getSeconds()) : ''}`;
}

export const STATUS_TEXT = { up: '正常', slow: '緩慢', down: '無法連線', disabled: '已停用', unknown: '檢查中' };
export const statusBadge = (s) => `<span class="status status-${esc(s)}">${STATUS_TEXT[s] || s}</span>`;

// ── API ──────────────────────────────────────────────────
export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error || `HTTP ${status}`);
    this.status = status;
    this.body = body;
    this.fields = body?.fields;
  }
}

export function token() { return localStorage.getItem('converge.token') || ''; }

export async function api(path, { method = 'GET', body, headers = {}, signal } = {}) {
  const h = { ...headers };
  if (token()) h['x-converge-token'] = token();
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { error: text }; }
  if (res.status === 401 && path.startsWith('api/converge')) window.dispatchEvent(new CustomEvent('converge:unauthorized'));
  if (!res.ok) throw new ApiError(res.status, json);
  return json;
}

// ── Toasts ───────────────────────────────────────────────
export function toast(message, { type = 'ok', action, onAction, timeout = 5000 } = {}) {
  const root = $('.toasts');
  const el = document.createElement('div');
  el.className = `toast is-${type}`;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.innerHTML = `${icon(type === 'error' ? 'alert' : 'check')}<span class="toast-msg">${esc(message)}</span>${action ? `<button type="button">${esc(action)}</button>` : ''}<button type="button" aria-label="關閉通知" class="toast-x">${icon('x')}</button>`;
  root.appendChild(el);
  let timer;
  const close = () => {
    clearTimeout(timer);
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 200);
  };
  const arm = () => { timer = setTimeout(close, timeout); };
  el.addEventListener('mouseenter', () => clearTimeout(timer));
  el.addEventListener('mouseleave', arm);
  if (action) el.querySelector('button:not(.toast-x)').addEventListener('click', () => { onAction?.(); close(); });
  el.querySelector('.toast-x').addEventListener('click', close);
  arm();
  return close;
}

export async function copyText(text, label = '已複製') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = Object.assign(document.createElement('textarea'), { value: text });
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(label);
}

// ── Confirm dialog ───────────────────────────────────────
export function confirmDialog({ title, body, confirm = '確定', cancel = '取消', danger = false }) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'dialog';
    d.innerHTML = `<div class="dialog-inner"><h2>${esc(title)}</h2>${body ? `<p>${esc(body)}</p>` : ''}
      <div class="dialog-actions"><button class="btn" data-v="0">${esc(cancel)}</button><button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-v="1">${esc(confirm)}</button></div></div>`;
    document.body.appendChild(d);
    const done = (v) => { d.close(); d.remove(); resolve(v); };
    d.addEventListener('click', (e) => {
      const b = e.target.closest('[data-v]');
      if (b) done(b.dataset.v === '1');
      else if (e.target === d) done(false);
    });
    d.addEventListener('cancel', (e) => { e.preventDefault(); done(false); });
    d.showModal();
    d.querySelector('[data-v="1"]').focus();
  });
}

// ── Drawer ───────────────────────────────────────────────
let openDrawer = null;
export function isDrawerOpen() { return Boolean(openDrawer); }

/**
 * Open a side drawer. `render(el)` fills it. `beforeClose()` may return false to keep it open.
 * Focus is trapped inside and returned to the opener when it closes.
 */
export function drawer({ title, render, beforeClose, labelledBy = 'drawer-title' }) {
  closeDrawer(true);
  const root = $('#drawer-root');
  const opener = document.activeElement;
  root.innerHTML = `<div class="drawer-backdrop"></div>
    <section class="drawer" role="dialog" aria-modal="true" aria-labelledby="${labelledBy}">
      <header class="drawer-head"><h2 class="drawer-title" id="drawer-title">${esc(title)}</h2>
        <button class="icon-btn" type="button" data-close aria-label="關閉（Esc）">${icon('x')}</button></header>
      <div class="drawer-content" style="display:contents"></div>
    </section>`;
  const el = $('.drawer', root);
  const state = {
    el,
    setTitle: (t) => { $('#drawer-title', root).textContent = t; },
    close: async (force = false) => {
      if (!force && beforeClose && (await beforeClose()) === false) return;
      el.classList.add('is-closing');
      $('.drawer-backdrop', root).classList.add('is-closing');
      openDrawer = null;
      document.removeEventListener('keydown', onKey, true);
      setTimeout(() => { if (!openDrawer) root.innerHTML = ''; opener?.focus?.(); }, 200);
    },
  };
  const onKey = (e) => {
    if (e.key === 'Escape' && !document.querySelector('dialog[open]')) { e.preventDefault(); state.close(); }
    if (e.key === 'Tab') {
      const f = $$('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])', el).filter((x) => !x.disabled && x.offsetParent !== null);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  };
  document.addEventListener('keydown', onKey, true);
  $('.drawer-backdrop', root).addEventListener('click', () => state.close());
  $('[data-close]', el).addEventListener('click', () => state.close());
  render($('.drawer-content', el), state);
  openDrawer = state;
  requestAnimationFrame(() => (el.querySelector('[autofocus]') || el.querySelector('input, button'))?.focus());
  return state;
}

export function closeDrawer(force = false) { openDrawer?.close(force); }

/** Replace a container's HTML while keeping keyboard focus on the "same" element. */
export function morph(container, html) {
  const a = document.activeElement;
  let key = null;
  if (a && container.contains(a)) {
    const attrs = ['data-edit', 'data-check', 'data-id', 'data-toggle', 'data-test', 'data-delete', 'aria-label'];
    const own = attrs.filter((n) => a.hasAttribute(n)).map((n) => `[${n}="${CSS.escape(a.getAttribute(n))}"]`).join('');
    const row = a.closest('[data-id]');
    key = (row && row !== a ? `[data-id="${CSS.escape(row.dataset.id)}"] ` : '') + (own || a.tagName.toLowerCase());
  }
  container.innerHTML = html;
  if (key) { try { container.querySelector(key)?.focus(); } catch { /* selector edge case */ } }
}

export function setBusy(btn, busy) {
  btn.classList.toggle('is-busy', busy);
  btn.disabled = busy;
  btn.setAttribute('aria-busy', String(busy));
}

/** Latency sparkline + failure ticks from health history. */
export function sparkline(history, w = 96, h = 26) {
  if (!history?.length) return `<svg viewBox="0 0 ${w} ${h}" aria-hidden="true"><line x1="0" x2="${w}" y1="${h - 2}" y2="${h - 2}" stroke="var(--line)" stroke-dasharray="2 3"/></svg>`;
  const pts = history.slice(-40);
  const max = Math.max(50, ...pts.map((p) => p.ms));
  const step = pts.length > 1 ? w / (pts.length - 1) : w;
  const xy = pts.map((p, i) => [i * step, h - 3 - (p.ms / max) * (h - 6)]);
  const line = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
  const area = `${line}L${xy[xy.length - 1][0].toFixed(1)},${h}L0,${h}Z`;
  const fails = pts.map((p, i) => (p.ok ? '' : `<rect class="spark-fail" x="${(i * step - 1).toFixed(1)}" y="${h - 4}" width="2.5" height="4" rx="1"/>`)).join('');
  return `<svg viewBox="0 0 ${w} ${h}" aria-hidden="true" preserveAspectRatio="none"><path class="spark-area" d="${area}"/><path class="spark-line" d="${line}"/>${fails}</svg>`;
}

export function availabilityBar(history, n = 20) {
  const pts = (history || []).slice(-n);
  const pad = Array(Math.max(0, n - pts.length)).fill('<i class="n"></i>').join('');
  return `<span class="avail-bar" aria-hidden="true">${pad}${pts.map((p) => `<i class="${p.ok ? '' : 'f'}"></i>`).join('')}</span>`;
}

/** Render label set like Prometheus does, highlighting the source label. */
export function labelSet(metric, sourceLabel) {
  const name = metric.__name__ || '';
  const rest = Object.entries(metric).filter(([k]) => k !== '__name__').sort(([a], [b]) => (a === sourceLabel ? -1 : b === sourceLabel ? 1 : a.localeCompare(b)));
  const inner = rest.map(([k, v]) => `<span class="${k === sourceLabel ? 'src' : 'ln'}">${esc(k)}=</span><span class="${k === sourceLabel ? 'src' : 'lv'}">"${esc(v)}"</span>`).join('<span class="ln">, </span>');
  return `<span class="series-label">${esc(name)}${rest.length || !name ? `<span class="ln">{</span>${inner}<span class="ln">}</span>` : ''}</span>`;
}

export function labelText(metric) {
  const name = metric.__name__ || '';
  const rest = Object.entries(metric).filter(([k]) => k !== '__name__').map(([k, v]) => `${k}="${v}"`).join(', ');
  return `${name}${rest || !name ? `{${rest}}` : ''}`;
}

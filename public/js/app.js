// App shell: routing, shared data, theme, keyboard shortcuts, sign-in.
import { $, $$, api, esc, icon, copyText, unifiedUrl, isDrawerOpen } from './lib.js';
import * as overview from './views/overview.js';
import * as endpoints from './views/endpoints.js';
import * as query from './views/query.js';
import * as settings from './views/settings.js';

const VIEWS = { overview, endpoints, query, settings };
const TITLES = { overview: '總覽', endpoints: '端點', query: '查詢', settings: '接入與設定' };

// ── Shared data (overview payload), polled while the tab is visible ──
export const store = {
  data: null,
  error: null,
  subs: new Set(),
  timer: null,
  subscribe(fn) { this.subs.add(fn); if (this.data) fn(this.data); return () => this.subs.delete(fn); },
  async refresh() {
    try {
      this.data = await api('/api/converge/overview');
      this.error = null;
    } catch (err) {
      this.error = err;
    }
    for (const fn of this.subs) fn(this.data, this.error);
    return this.data;
  },
  start() {
    clearInterval(this.timer);
    this.timer = setInterval(() => { if (document.visibilityState === 'visible') this.refresh(); }, 5000);
  },
};
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') store.refresh(); });

// ── Router ──
let current = null;
function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  const name = VIEWS[path] ? path : 'overview';
  return { name, params: new URLSearchParams(qs || '') };
}

function render() {
  const { name, params } = parseHash();
  if (current?.name === name && current.view.update) { current.view.update(params); return; }
  current?.unmount?.();
  const el = $('#view');
  el.innerHTML = '';
  const view = VIEWS[name];
  const unmount = view.mount(el, { store, params, navigate });
  current = { name, view, unmount };
  document.title = `${TITLES[name]} · Converge`;
  $$('.nav a').forEach((a) => (a.dataset.route === name ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  window.scrollTo(0, 0);
}

export function navigate(path) {
  if (location.hash !== `#${path}`) location.hash = path; else render();
}

// ── Theme ──
function effectiveTheme() {
  const t = document.documentElement.dataset.theme;
  if (t) return t;
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function syncThemeIcon() {
  const btn = $('[data-theme-toggle]');
  const dark = effectiveTheme() === 'dark';
  btn.innerHTML = icon(dark ? 'sun' : 'moon');
  btn.setAttribute('aria-label', dark ? '切換為淺色' : '切換為深色');
  btn.title = btn.getAttribute('aria-label');
}
$('[data-theme-toggle]').addEventListener('click', () => {
  const next = effectiveTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem('converge.theme', next);
  syncThemeIcon();
  window.dispatchEvent(new CustomEvent('converge:theme'));
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { syncThemeIcon(); window.dispatchEvent(new CustomEvent('converge:theme')); });

// ── Rail ──
$('[data-unified-url]').textContent = unifiedUrl().replace(/^https?:\/\//, '');
$('[data-copy-url]').addEventListener('click', () => copyText(unifiedUrl(), '已複製統一入口網址'));
$('[data-shortcuts]').addEventListener('click', () => $('#shortcuts-dialog').showModal());

// ── Keyboard shortcuts ──
let gPending = 0;
document.addEventListener('keydown', (e) => {
  const t = e.target;
  const typing = t.closest?.('input, textarea, select, [contenteditable="true"]');
  if (typing || e.metaKey || e.ctrlKey || e.altKey || isDrawerOpen() || document.querySelector('dialog[open]')) return;
  const k = e.key.toLowerCase();
  if (gPending && Date.now() - gPending < 1200) {
    gPending = 0;
    const map = { o: '/overview', e: '/endpoints', q: '/query', s: '/settings' };
    if (map[k]) { e.preventDefault(); navigate(map[k]); }
    return;
  }
  if (k === 'g') { gPending = Date.now(); return; }
  if (e.key === '?') { e.preventDefault(); $('#shortcuts-dialog').showModal(); return; }
  if (k === 'n') { e.preventDefault(); navigate('/endpoints?new=1'); return; }
  if (e.key === '/') { e.preventDefault(); if (parseHash().name !== 'query') navigate('/query'); setTimeout(() => $('.q-editor textarea')?.focus(), 30); }
});

// ── Sign-in when CONVERGE_ADMIN_TOKEN is set ──
function renderLogin(message) {
  current?.unmount?.();
  current = null;
  const el = $('#view');
  el.innerHTML = `<div class="login"><form class="panel" novalidate>
    <div>${icon('lock')}</div>
    <h1 class="page-title">輸入管理權杖</h1>
    <p class="page-lede">這台 Converge 設有 <code>CONVERGE_ADMIN_TOKEN</code>。輸入權杖後才能管理端點；權杖只存在這個瀏覽器。</p>
    <div class="field"><label for="tok">管理權杖</label><input class="input mono" id="tok" type="password" autocomplete="current-password" required>
    <div class="error" role="alert">${message ? esc(message) : ''}</div></div>
    <button class="btn btn-primary" type="submit">登入</button></form></div>`;
  $('form', el).addEventListener('submit', async (e) => {
    e.preventDefault();
    localStorage.setItem('converge.token', $('#tok').value.trim());
    await boot();
  });
  $('#tok').focus();
}
window.addEventListener('converge:unauthorized', () => renderLogin('權杖不正確或已變更，請重新輸入。'));

async function boot() {
  let info;
  try { info = await api('/api/converge/info'); }
  catch { info = { authRequired: false, authorized: true }; }
  $('[data-version]').textContent = info.version ? `v${info.version}` : '';
  if (info.authRequired && !info.authorized) return renderLogin(localStorage.getItem('converge.token') ? '權杖不正確，請重新輸入。' : '');
  await store.refresh();
  store.start();
  render();
}

window.addEventListener('hashchange', render);
syncThemeIcon();
boot();

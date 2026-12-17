// Persistent configuration: endpoints + gateway settings, stored as one JSON file.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const SECRET_MASK = '••••••';

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const TAG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$/;
const LABEL_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const SENSITIVE_HEADER_RE = /auth|token|key|secret|cookie|password/i;

// Colours handed to new endpoints, chosen to stay distinct on both themes.
export const ENDPOINT_COLORS = [
  '#4F46E5', '#0EA5A4', '#E8590C', '#C2255C', '#2F9E44',
  '#7048E8', '#1C7ED6', '#D9480F', '#5C940D', '#AE3EC9',
];

export const DEFAULT_SETTINGS = Object.freeze({
  sourceLabel: 'source',
  injectSourceLabel: true,
  partialResponse: true,
  timeoutMs: 15000,
  healthIntervalSec: 15,
  slowThresholdMs: 1500,
});

export class ValidationError extends Error {
  constructor(fields) {
    super(Object.values(fields)[0] || 'Invalid input');
    this.fields = fields;
    this.status = 400;
  }
}

export class ConfigStore {
  constructor(file) {
    this.file = file;
    this.data = { version: 1, settings: { ...DEFAULT_SETTINGS }, endpoints: [] };
    this.listeners = new Set();
    this._writing = Promise.resolve();
  }

  async load() {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.data = {
        version: 1,
        settings: { ...DEFAULT_SETTINGS, ...(raw.settings || {}) },
        endpoints: (raw.endpoints || []).map((e, i) => normalizeStored(e, i)),
      };
    } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`Cannot read config ${this.file}: ${err.message}`);
      await this.save();
    }
    return this;
  }

  /** Seed endpoints from CONVERGE_ENDPOINTS="name=url,name2=url2" when the config is empty. */
  async seedFromEnv(spec) {
    if (!spec || this.data.endpoints.length) return;
    for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
      const i = part.indexOf('=');
      if (i < 1) continue;
      await this.addEndpoint({ name: part.slice(0, i).trim(), url: part.slice(i + 1).trim() });
    }
  }

  save() {
    // Serialise writes and replace the file atomically.
    this._writing = this._writing.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
      await fs.rename(tmp, this.file);
    });
    return this._writing;
  }

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _emit() { for (const fn of this.listeners) fn(this.data); }

  get settings() { return this.data.settings; }
  get endpoints() { return this.data.endpoints; }
  enabledEndpoints() { return this.data.endpoints.filter((e) => e.enabled); }
  getEndpoint(id) { return this.data.endpoints.find((e) => e.id === id); }
  findByName(name) { return this.data.endpoints.find((e) => e.name === name); }

  async addEndpoint(input) {
    const ep = validateEndpoint(input, null, this.data.endpoints);
    ep.id = crypto.randomUUID();
    ep.createdAt = new Date().toISOString();
    if (!ep.color) ep.color = pickColor(this.data.endpoints);
    this.data.endpoints.push(ep);
    await this.save();
    this._emit();
    return ep;
  }

  async updateEndpoint(id, input) {
    const idx = this.data.endpoints.findIndex((e) => e.id === id);
    if (idx < 0) return null;
    const prev = this.data.endpoints[idx];
    const ep = validateEndpoint({ ...publicEndpoint(prev), ...input }, prev, this.data.endpoints);
    Object.assign(ep, { id: prev.id, createdAt: prev.createdAt, color: ep.color || prev.color });
    this.data.endpoints[idx] = ep;
    await this.save();
    this._emit();
    return ep;
  }

  async removeEndpoint(id) {
    const idx = this.data.endpoints.findIndex((e) => e.id === id);
    if (idx < 0) return null;
    const [removed] = this.data.endpoints.splice(idx, 1);
    await this.save();
    this._emit();
    return removed;
  }

  /** Put a previously removed endpoint back (undo). Keeps id and secrets. */
  async restoreEndpoint(ep, index) {
    if (this.getEndpoint(ep.id) || this.findByName(ep.name)) throw new ValidationError({ name: `名稱「${ep.name}」已被使用` });
    const at = Math.max(0, Math.min(index ?? this.data.endpoints.length, this.data.endpoints.length));
    this.data.endpoints.splice(at, 0, ep);
    await this.save();
    this._emit();
    return ep;
  }

  async reorder(ids) {
    const byId = new Map(this.data.endpoints.map((e) => [e.id, e]));
    const next = ids.map((id) => byId.get(id)).filter(Boolean);
    for (const e of this.data.endpoints) if (!next.includes(e)) next.push(e);
    this.data.endpoints = next;
    await this.save();
    this._emit();
  }

  async updateSettings(input) {
    const s = { ...this.data.settings };
    const errors = {};
    if ('sourceLabel' in input) {
      const v = String(input.sourceLabel || '').trim();
      if (!LABEL_RE.test(v) || v.startsWith('__')) errors.sourceLabel = '標籤名稱只能包含英數字與底線，且不可用 __ 開頭';
      else s.sourceLabel = v;
    }
    for (const k of ['injectSourceLabel', 'partialResponse']) if (k in input) s[k] = Boolean(input[k]);
    const nums = { timeoutMs: [500, 300000], healthIntervalSec: [5, 3600], slowThresholdMs: [50, 60000] };
    for (const [k, [min, max]] of Object.entries(nums)) {
      if (!(k in input)) continue;
      const n = Number(input[k]);
      if (!Number.isFinite(n) || n < min || n > max) errors[k] = `請輸入 ${min} 到 ${max} 之間的數字`;
      else s[k] = Math.round(n);
    }
    if (Object.keys(errors).length) throw new ValidationError(errors);
    this.data.settings = s;
    await this.save();
    this._emit();
    return s;
  }

  /** Import endpoints by name: existing ones are updated (masked secrets kept), new ones added. */
  async importConfig(doc) {
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.endpoints)) {
      throw new ValidationError({ file: '檔案格式不正確：找不到 endpoints 陣列' });
    }
    let added = 0, updated = 0;
    if (doc.settings) await this.updateSettings(doc.settings);
    for (const raw of doc.endpoints) {
      const existing = this.findByName(raw.name);
      if (existing) { await this.updateEndpoint(existing.id, raw); updated++; }
      else { await this.addEndpoint(raw); added++; }
    }
    return { added, updated };
  }

  exportConfig() {
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: this.data.settings,
      endpoints: this.data.endpoints.map((e) => {
        const { id, createdAt, ...rest } = publicEndpoint(e);
        return rest;
      }),
    };
  }
}

function pickColor(existing) {
  const used = new Set(existing.map((e) => e.color));
  return ENDPOINT_COLORS.find((c) => !used.has(c)) || ENDPOINT_COLORS[existing.length % ENDPOINT_COLORS.length];
}

function normalizeStored(e, i) {
  return {
    id: e.id || crypto.randomUUID(),
    name: e.name,
    url: e.url,
    enabled: e.enabled !== false,
    tags: Array.isArray(e.tags) ? e.tags : [],
    description: e.description || '',
    timeoutMs: e.timeoutMs || null,
    tlsSkipVerify: Boolean(e.tlsSkipVerify),
    auth: e.auth || { type: 'none' },
    headers: e.headers || {},
    color: e.color || ENDPOINT_COLORS[i % ENDPOINT_COLORS.length],
    createdAt: e.createdAt || new Date().toISOString(),
  };
}

function keepSecret(next, prev) {
  return next === SECRET_MASK ? prev ?? '' : next ?? '';
}

export function validateEndpoint(input, prev, all) {
  const errors = {};
  const name = String(input.name ?? '').trim();
  if (!NAME_RE.test(name)) errors.name = '名稱需為 1–63 個英數字、點、底線或連字號，並以英數字開頭';
  else if (all.some((e) => e.name === name && e.id !== prev?.id)) errors.name = `名稱「${name}」已被使用`;

  let url = String(input.url ?? '').trim();
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) throw new Error();
    u.hash = '';
    url = u.toString().replace(/\/+$/, '');
    if (u.search) errors.url = '網址不可包含查詢參數';
  } catch {
    errors.url = '請輸入完整的 http:// 或 https:// 網址';
  }

  const tags = [...new Set((Array.isArray(input.tags) ? input.tags : String(input.tags || '').split(','))
    .map((t) => String(t).trim()).filter(Boolean))];
  const badTag = tags.find((t) => !TAG_RE.test(t));
  if (badTag) errors.tags = `標籤「${badTag}」只能使用英數字、點、底線或連字號`;

  let timeoutMs = input.timeoutMs === '' || input.timeoutMs == null ? null : Number(input.timeoutMs);
  if (timeoutMs != null && (!Number.isFinite(timeoutMs) || timeoutMs < 200 || timeoutMs > 300000)) {
    errors.timeoutMs = '逾時需介於 200 到 300000 毫秒';
  }

  const a = input.auth || { type: 'none' };
  const pa = prev?.auth || {};
  let auth;
  if (a.type === 'basic') {
    auth = { type: 'basic', username: String(a.username || ''), password: keepSecret(a.password, pa.password) };
    if (!auth.username) errors['auth.username'] = '請輸入帳號';
  } else if (a.type === 'bearer') {
    auth = { type: 'bearer', token: keepSecret(a.token, pa.token) };
    if (!auth.token) errors['auth.token'] = '請輸入 Token';
  } else {
    auth = { type: 'none' };
  }

  const headers = {};
  const rawHeaders = input.headers || {};
  const entries = Array.isArray(rawHeaders) ? rawHeaders.map((h) => [h.key, h.value]) : Object.entries(rawHeaders);
  for (const [k, v] of entries) {
    const key = String(k || '').trim();
    if (!key) continue;
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(key)) { errors.headers = `標頭名稱「${key}」不合法`; continue; }
    headers[key] = keepSecret(String(v ?? ''), prev?.headers?.[key]);
  }

  const color = input.color && /^#[0-9a-fA-F]{6}$/.test(input.color) ? input.color : null;

  if (Object.keys(errors).length) throw new ValidationError(errors);
  return {
    name,
    url,
    enabled: input.enabled !== false,
    tags,
    description: String(input.description || '').slice(0, 200),
    timeoutMs: timeoutMs == null ? null : Math.round(timeoutMs),
    tlsSkipVerify: Boolean(input.tlsSkipVerify),
    auth,
    headers,
    color,
  };
}

/** Endpoint as shown to the UI: secrets replaced by a mask. */
export function publicEndpoint(e) {
  const auth = { type: e.auth?.type || 'none' };
  if (auth.type === 'basic') { auth.username = e.auth.username; auth.password = e.auth.password ? SECRET_MASK : ''; }
  if (auth.type === 'bearer') auth.token = e.auth.token ? SECRET_MASK : '';
  const headers = {};
  for (const [k, v] of Object.entries(e.headers || {})) headers[k] = SENSITIVE_HEADER_RE.test(k) && v ? SECRET_MASK : v;
  return {
    id: e.id, name: e.name, url: e.url, enabled: e.enabled, tags: e.tags, description: e.description,
    timeoutMs: e.timeoutMs, tlsSkipVerify: e.tlsSkipVerify, auth, headers, color: e.color, createdAt: e.createdAt,
  };
}

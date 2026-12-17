// Time-series line chart on canvas, with crosshair tooltip and per-series highlight.
import { esc, fmtSIText } from './lib.js';

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function niceStep(range, target) {
  const raw = range / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
}

const TIME_STEPS = [15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800, 604800].map((s) => s * 1000);

function fmtTick(t, span) {
  const d = new Date(t);
  const p = (x) => String(x).padStart(2, '0');
  if (span > 2 * 86400000) return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  return `${p(d.getHours())}:${p(d.getMinutes())}${span < 300000 ? ':' + p(d.getSeconds()) : ''}`;
}

export function formatValue(v) {
  if (v == null || !Number.isFinite(v)) return String(v);
  const a = Math.abs(v);
  if (a !== 0 && (a < 0.001)) return v.toExponential(2);
  if (a < 1000) return String(Number(v.toPrecision(4)));
  return fmtSIText(v, 2);
}

export class TimeChart {
  constructor(root) {
    this.root = root;
    root.innerHTML = `<div class="chart"><canvas></canvas><div class="chart-tip" hidden></div></div>`;
    this.box = root.querySelector('.chart');
    this.canvas = root.querySelector('canvas');
    this.tip = root.querySelector('.chart-tip');
    this.series = [];
    this.hidden = new Set();
    this.focus = null;
    this.hoverT = null;
    this.ro = new ResizeObserver(() => this.render());
    this.ro.observe(this.box);
    this.canvas.addEventListener('mousemove', (e) => this.onMove(e));
    this.canvas.addEventListener('mouseleave', () => { this.hoverT = null; this.tip.hidden = true; this.render(); });
    this.onTheme = () => this.render();
    window.addEventListener('converge:theme', this.onTheme);
  }

  destroy() { this.ro.disconnect(); window.removeEventListener('converge:theme', this.onTheme); }

  setData(series, { start, end }) {
    this.series = series;
    this.start = start;
    this.end = end;
    this.hidden = new Set();
    this.times = [...new Set(series.flatMap((s) => s.points.map((p) => p[0])))].sort((a, b) => a - b);
    this.render();
  }

  setHidden(hidden) { this.hidden = hidden; this.render(); }
  setFocus(i) { this.focus = i; this.render(); }

  visible() { return this.series.map((s, i) => ({ s, i })).filter(({ i }) => !this.hidden.has(i)); }

  layout() {
    const w = this.box.clientWidth;
    const h = this.box.clientHeight;
    const vis = this.visible();
    let min = Infinity, max = -Infinity;
    for (const { s } of vis) for (const [, v] of s.points) { if (Number.isFinite(v)) { if (v < min) min = v; if (v > max) max = v; } }
    if (!Number.isFinite(min)) { min = 0; max = 1; }
    if (min === max) { const pad = Math.abs(min) * 0.1 || 1; min -= pad; max += pad; }
    if (min > 0 && min / (max - min) < 0.4) min = 0;
    const step = niceStep(max - min, Math.max(3, Math.floor(h / 60)));
    const y0 = Math.floor(min / step) * step;
    const y1 = Math.ceil(max / step) * step;
    const ticks = [];
    for (let v = y0; v <= y1 + step / 2; v += step) ticks.push(Number(v.toPrecision(12)));
    const ctx = this.canvas.getContext('2d');
    ctx.font = `500 11px ${css('--mono')}`;
    const left = Math.ceil(Math.max(...ticks.map((t) => ctx.measureText(formatValue(t)).width))) + 18;
    return { w, h, left, right: 12, top: 12, bottom: 28, y0, y1, ticks };
  }

  render() {
    const c = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const L = this.layout();
    c.width = Math.round(L.w * dpr);
    c.height = Math.round(L.h * dpr);
    const ctx = c.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, L.w, L.h);
    const pw = L.w - L.left - L.right;
    const ph = L.h - L.top - L.bottom;
    const span = this.end - this.start || 1;
    const X = (t) => L.left + ((t - this.start) / span) * pw;
    const Y = (v) => L.top + ph - ((v - L.y0) / (L.y1 - L.y0 || 1)) * ph;
    this.L = { ...L, pw, ph, X, Y };

    const grid = css('--line-2');
    const axis = css('--ink-3');
    ctx.font = `500 11px ${css('--mono')}`;
    ctx.fillStyle = axis;
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const t of L.ticks) {
      const y = Math.round(Y(t)) + 0.5;
      ctx.beginPath(); ctx.moveTo(L.left, y); ctx.lineTo(L.w - L.right, y); ctx.stroke();
      ctx.fillText(formatValue(t), L.left - 10, y);
    }
    const tstep = TIME_STEPS.find((s) => span / s <= Math.max(3, Math.floor(pw / 110))) || TIME_STEPS.at(-1);
    const tz = new Date().getTimezoneOffset() * 60000;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (let t = Math.ceil((this.start - tz) / tstep) * tstep + tz; t <= this.end; t += tstep) {
      const x = Math.round(X(t)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, L.top); ctx.lineTo(x, L.top + ph); ctx.stroke();
      ctx.fillText(fmtTick(t, span), x, L.top + ph + 9);
    }

    // Lines. Break where samples are missing for more than ~2 steps.
    const gap = (this.times.length > 1 ? Math.min(...this.times.slice(1).map((t, i) => t - this.times[i])) : span) * 2.5;
    const vis = this.visible();
    const draw = ({ s, i }) => {
      const dim = this.focus != null && this.focus !== i;
      ctx.strokeStyle = s.color;
      ctx.globalAlpha = dim ? 0.12 : 1;
      ctx.lineWidth = this.focus === i ? 2.4 : 1.5;
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let prev = null;
      for (const [t, v] of s.points) {
        if (!Number.isFinite(v)) { prev = null; continue; }
        const x = X(t), y = Y(v);
        if (prev == null || t - prev > gap) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        prev = t;
      }
      ctx.stroke();
      if (s.points.length === 1) { ctx.fillStyle = s.color; ctx.beginPath(); ctx.arc(X(s.points[0][0]), Y(s.points[0][1]), 2.5, 0, 7); ctx.fill(); }
    };
    vis.filter(({ i }) => i !== this.focus).forEach(draw);
    vis.filter(({ i }) => i === this.focus).forEach(draw);
    ctx.globalAlpha = 1;

    if (this.hoverT != null) {
      const x = Math.round(X(this.hoverT)) + 0.5;
      ctx.strokeStyle = css('--ink-3');
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(x, L.top); ctx.lineTo(x, L.top + ph); ctx.stroke();
      ctx.setLineDash([]);
      for (const { s } of vis) {
        const p = s.points.find((q) => q[0] === this.hoverT);
        if (!p || !Number.isFinite(p[1])) continue;
        ctx.fillStyle = s.color;
        ctx.strokeStyle = css('--surface');
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(X(p[0]), Y(p[1]), 3.5, 0, 7); ctx.fill(); ctx.stroke();
      }
    }
  }

  onMove(e) {
    if (!this.L || !this.times.length) return;
    const r = this.canvas.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    const { left, pw } = this.L;
    if (mx < left || mx > left + pw) { this.hoverT = null; this.tip.hidden = true; this.render(); return; }
    const t = this.start + ((mx - left) / pw) * (this.end - this.start);
    let best = this.times[0];
    for (const x of this.times) if (Math.abs(x - t) < Math.abs(best - t)) best = x;
    this.hoverT = best;
    this.render();

    const rows = this.visible()
      .map(({ s }) => ({ s, p: s.points.find((q) => q[0] === best) }))
      .filter((r) => r.p && Number.isFinite(r.p[1]))
      .sort((a, b) => b.p[1] - a.p[1]);
    const nearest = rows.reduce((acc, r) => {
      const d = Math.abs(this.L.Y(r.p[1]) - my);
      return d < acc.d ? { d, r } : acc;
    }, { d: Infinity, r: null }).r;
    const show = rows.slice(0, 10);
    if (nearest && !show.includes(nearest)) show[show.length - 1] = nearest;
    const d = new Date(best);
    this.tip.innerHTML = `<div class="chart-tip-time">${d.toLocaleString('zh-TW', { hour12: false })}</div>${show.map((r) => `
      <div class="chart-tip-row" style="${r === nearest ? 'font-weight:700' : ''}"><i class="swatch" style="background:${r.s.color}"></i><span>${esc(r.s.short)}</span><b>${formatValue(r.p[1])}</b></div>`).join('')}
      ${rows.length > show.length ? `<div class="chart-tip-more">另有 ${rows.length - show.length} 條</div>` : ''}`;
    this.tip.hidden = false;
    const tw = this.tip.offsetWidth;
    const th = this.tip.offsetHeight;
    let x = mx + 16;
    if (x + tw > this.box.clientWidth) x = mx - tw - 16;
    let y = Math.min(Math.max(0, my - th / 2), this.box.clientHeight - th);
    this.tip.style.left = `${Math.max(0, x)}px`;
    this.tip.style.top = `${y}px`;
  }
}

// ── Colours ───────────────────────────────────────────────
const PALETTE = ['#4F46E5', '#0EA5A4', '#E8590C', '#C2255C', '#2F9E44', '#7048E8', '#1C7ED6', '#D9480F', '#5C940D', '#AE3EC9', '#0B7285', '#E67700'];

function hexToHsl(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
  }
  return [h, s * 100, l * 100];
}

/**
 * Colour series. With several sources, each source keeps its endpoint colour family
 * so you can tell where a line came from at a glance.
 */
export function colorSeries(list, sourceLabel, endpointColors) {
  const sources = new Set(list.map((s) => s.metric[sourceLabel]).filter(Boolean));
  if (sources.size <= 1) return list.map((s, i) => PALETTE[i % PALETTE.length]);
  const counters = new Map();
  return list.map((s) => {
    const src = s.metric[sourceLabel];
    const base = endpointColors[src] || '#64748B';
    const k = counters.get(src) || 0;
    counters.set(src, k + 1);
    const [h, sat, l] = hexToHsl(base);
    const dl = [0, 12, -10, 22, -18][k % 5];
    const dh = Math.floor(k / 5) * 14 * (k % 2 ? 1 : -1);
    return `hsl(${(h + dh + 360) % 360} ${Math.min(95, sat)}% ${Math.max(22, Math.min(72, l + dl))}%)`;
  });
}

// Overview: the confluence (every endpoint flowing into one URL), headline figures,
// what needs attention, gateway traffic and per-endpoint health.
import { $, esc, icon, morph, fmtSI, fmtNum, fmtMs, timeAgo, statusBadge, sparkline, availabilityBar, copyText, unifiedUrl, api, toast, fmtTime } from '../lib.js';

export function mount(el, { store, navigate }) {
  const url = unifiedUrl();
  const [proto, rest] = url.split('://');
  el.innerHTML = `<div class="page">
    <section class="hero" aria-labelledby="hero-title">
      <div class="hero-intro">
        <div>
          <p class="hero-kicker" id="hero-title" data-kicker>所有 Prometheus，一個網址</p>
          <button class="hero-url" type="button" data-copy title="複製網址">
            <span class="hero-url-text"><span class="proto">${esc(proto)}://</span>${esc(rest).replace(/\//g, '<wbr>/')}</span>
            <span class="copy-mark">${icon('copy')}</span>
          </button>
        </div>
        <div class="page-actions">
          <a class="btn" href="#/query">${icon('query')}開始查詢</a>
          <a class="btn btn-primary" href="#/endpoints?new=1">${icon('plus')}新增端點</a>
        </div>
      </div>
      <div class="confluence" data-cf></div>
      <div class="figures" data-figures aria-live="polite"></div>
    </section>

    <div class="section split">
      <section aria-labelledby="att-title">
        <div class="section-head"><h2 class="section-title" id="att-title">需要注意</h2></div>
        <div class="panel table-wrap" data-attention></div>
      </section>
      <section aria-labelledby="traffic-title">
        <div class="section-head"><h2 class="section-title" id="traffic-title">統一入口流量</h2><span class="section-note">最近 30 分鐘</span></div>
        <div class="panel panel-pad" data-traffic></div>
      </section>
    </div>

    <section class="section" aria-labelledby="health-title">
      <div class="section-head"><h2 class="section-title" id="health-title">端點健康</h2><span class="section-note" data-checked></span></div>
      <div class="panel table-wrap" data-health></div>
    </section>
  </div>`;

  const copyBtn = $('[data-copy]', el);
  copyBtn.addEventListener('click', () => {
    copyText(url, '已複製統一入口網址');
    copyBtn.classList.add('is-copied');
    $('.copy-mark', copyBtn).innerHTML = icon('check');
    setTimeout(() => { copyBtn.classList.remove('is-copied'); $('.copy-mark', copyBtn).innerHTML = icon('copy'); }, 1600);
  });

  const cf = $('[data-cf]', el);
  let cfSig = '';
  let last = null;

  const draw = (data, force = false) => {
    if (!data) return;
    last = data;
    const eps = data.endpoints.filter((e) => e.enabled);
    const sig = confluenceSignature(eps, cf.clientWidth);
    if (force || sig !== cfSig) { cfSig = sig; cf.innerHTML = confluence(eps, cf.clientWidth, data.endpoints.length); bindConfluence(cf, navigate); }
    else updateMeta(cf, eps);
    $('[data-kicker]', el).textContent = eps.length ? `${eps.length} 台 Prometheus，一個網址` : '所有 Prometheus，一個網址';
    $('[data-figures]', el).innerHTML = figures(data);
    morph($('[data-attention]', el), attention(data));
    $('[data-traffic]', el).innerHTML = traffic(data.traffic);
    morph($('[data-health]', el), healthTable(data.endpoints));
    const latest = Math.max(0, ...data.endpoints.map((e) => e.health.checkedAt || 0));
    $('[data-checked]', el).textContent = latest ? `最後檢查：${timeAgo(latest)}，每 ${data.settings.healthIntervalSec} 秒自動更新` : '';
  };

  el.addEventListener('click', async (e) => {
    const row = e.target.closest('[data-edit]');
    const check = e.target.closest('[data-check]');
    if (check) {
      e.stopPropagation();
      check.classList.add('is-busy');
      try { await api(`api/converge/endpoints/${check.dataset.check}/check`, { method: 'POST' }); await store.refresh(); toast('已重新檢查'); }
      catch (err) { toast(err.message, { type: 'error' }); }
      return;
    }
    if (row) navigate(`/endpoints?edit=${row.dataset.edit}`);
  });
  el.addEventListener('keydown', (e) => {
    const row = e.target.closest('tr[data-edit]');
    if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); navigate(`/endpoints?edit=${row.dataset.edit}`); }
  });

  const unsub = store.subscribe((d) => draw(d));
  const ro = new ResizeObserver(() => last && draw(last));
  ro.observe(cf);
  const onTheme = () => last && draw(last, true);
  window.addEventListener('converge:theme', onTheme);
  return () => { unsub(); ro.disconnect(); window.removeEventListener('converge:theme', onTheme); };
}

// ── Confluence diagram ───────────────────────────────────

const ROW = 54;

function streamWidth(ep) {
  const s = ep.health.summary?.series;
  if (!s) return 2.5;
  return Math.max(2, Math.min(9, 1 + (Math.log10(s + 1) - 2) * 1.6));
}
function flowDuration(ep) {
  const ms = ep.health.ms ?? 300;
  return Math.max(2.2, Math.min(16, 2.2 + ms / 120));
}
function metaText(ep) {
  const h = ep.health;
  if (h.status === 'down') return h.error ? truncate(h.error.split(/[：:（(]/)[0], 14) : '無法連線';
  if (h.status === 'unknown') return '檢查中';
  const parts = [fmtMs(h.ms)];
  if (h.version) parts.push(`v${h.version}`);
  return parts.join('  ');
}
const truncate = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function confluenceSignature(eps, w) {
  return Math.round(w / 20) + '|' + eps.map((e) => [e.id, e.name, e.color, e.health.status, streamWidth(e).toFixed(0), flowDuration(e).toFixed(0)].join(':')).join(',');
}

function confluence(eps, width, total) {
  const W = Math.max(320, width || 900);
  const narrow = W < 640;
  const labelW = narrow ? 128 : 220;
  if (!eps.length) {
    const H = 150;
    const my = H / 2;
    const mx = W - 60;
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="尚未設定端點">
      <path d="M${labelW},${my} L${mx},${my}" class="cf-stream" stroke="var(--line)" stroke-width="2" stroke-dasharray="4 8"/>
      <text class="cf-empty" x="0" y="${my + 5}">${total ? '所有端點都已停用' : '你的第一台 Prometheus'}</text>
      <circle cx="${mx}" cy="${my}" r="7" class="cf-merge"/><circle cx="${mx}" cy="${my}" r="7" class="cf-merge-ring"/>
      <line x1="${mx + 7}" y1="${my}" x2="${W}" y2="${my}" class="cf-trunk" stroke-width="3"/>
    </svg>`;
  }
  const H = Math.max(160, eps.length * ROW + 30);
  const my = H / 2;
  const x0 = labelW;
  const mx = W - (narrow ? 34 : 70);
  const span = mx - x0;
  const top = (H - (eps.length - 1) * ROW) / 2;
  const totalW = eps.reduce((a, e) => a + (e.health.status === 'down' ? 0 : streamWidth(e)), 0);

  const groups = eps.map((ep, i) => {
    const y = top + i * ROW;
    const w = streamWidth(ep);
    const st = ep.health.status;
    const d = `M${x0},${y} C${x0 + span * 0.52},${y} ${mx - span * 0.34},${my} ${mx},${my}`;
    const color = st === 'down' ? 'var(--down)' : st === 'unknown' ? 'var(--off)' : ep.color;
    const stream = `<path class="cf-stream ${st === 'down' ? 'cf-down' : ''}" d="${d}" stroke="${color}" stroke-width="${st === 'down' ? 1.6 : w}" opacity="${st === 'down' ? '' : 0.9}"/>`;
    const flow = st === 'up' || st === 'slow'
      ? `<path class="cf-flow" d="${d}" stroke="${color}" stroke-width="${w + 4}" style="animation-duration:${flowDuration(ep).toFixed(1)}s;animation-delay:-${(i * 0.37).toFixed(2)}s"/>`
      : '';
    const node = st === 'up' ? `<circle cx="${x0}" cy="${y}" r="5.5" fill="${color}"/>`
      : st === 'slow' ? `<rect x="${x0 - 5}" y="${y - 5}" width="10" height="10" rx="1.5" fill="var(--slow)" transform="rotate(45 ${x0} ${y})"/>`
      : st === 'down' ? `<rect x="${x0 - 6}" y="${y - 2}" width="12" height="4" rx="1" fill="var(--down)"/>`
      : `<circle cx="${x0}" cy="${y}" r="5" fill="none" stroke="var(--off)" stroke-width="1.6"/>`;
    const label = `${ep.name}，${({ up: '正常', slow: '緩慢', down: '無法連線', unknown: '檢查中' })[st] || st}`;
    return `<g class="cf-group" data-id="${esc(ep.id)}">${stream}${flow}
      <g class="cf-node" tabindex="0" role="link" aria-label="${esc(label)}，開啟設定" data-edit-node="${esc(ep.id)}">
        <rect class="cf-hit" x="0" y="${y - 22}" width="${x0 + 12}" height="44"/>
        <text x="0" y="${y - 1}">${esc(truncate(ep.name, narrow ? 12 : 22))}</text>
        <text class="cf-meta" x="0" y="${y + 16}" data-meta="${esc(ep.id)}">${esc(metaText(ep))}</text>
        ${node}
      </g></g>`;
  }).join('');

  const trunkW = Math.max(3, Math.min(14, totalW * 0.6));
  const live = eps.filter((e) => e.health.status === 'up' || e.health.status === 'slow').length;
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${eps.length} 個端點匯流到統一入口，其中 ${live} 個可連線">
    ${groups}
    <line x1="${mx}" y1="${my}" x2="${W - 2}" y2="${my}" class="cf-trunk" stroke-width="${trunkW.toFixed(1)}"/>
    <circle cx="${mx}" cy="${my}" r="${(trunkW / 2 + 5).toFixed(1)}" class="cf-merge-ring"/>
    <circle cx="${mx}" cy="${my}" r="${(trunkW / 2 + 4).toFixed(1)}" class="cf-merge"/>
  </svg>`;
}

function updateMeta(cf, eps) {
  for (const ep of eps) {
    const t = cf.querySelector(`[data-meta="${CSS.escape(ep.id)}"]`);
    if (t) t.textContent = metaText(ep);
  }
}

function bindConfluence(cf, navigate) {
  for (const g of cf.querySelectorAll('.cf-group')) {
    g.addEventListener('mouseenter', () => { cf.classList.add('is-focusing'); g.classList.add('is-focus'); });
    g.addEventListener('mouseleave', () => { cf.classList.remove('is-focusing'); g.classList.remove('is-focus'); });
    const node = g.querySelector('[data-edit-node]');
    node.addEventListener('focus', () => { cf.classList.add('is-focusing'); g.classList.add('is-focus'); });
    node.addEventListener('blur', () => { cf.classList.remove('is-focusing'); g.classList.remove('is-focus'); });
    const go = () => navigate(`/endpoints?edit=${node.dataset.editNode}`);
    node.addEventListener('click', go);
    node.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } });
  }
}

// ── Figures ──────────────────────────────────────────────

function sum(eps, key) {
  let total = 0, any = false;
  for (const e of eps) { const v = e.health.summary?.[key]; if (Number.isFinite(v)) { total += v; any = true; } }
  return any ? total : null;
}

function figures(data) {
  const eps = data.endpoints.filter((e) => e.enabled);
  const reach = eps.filter((e) => e.health.status === 'up' || e.health.status === 'slow');
  const slow = eps.filter((e) => e.health.status === 'slow').length;
  const down = eps.filter((e) => e.health.status === 'down').length;
  const tUp = sum(reach, 'up');
  const tDown = sum(reach, 'down') || 0;
  const series = fmtSI(sum(reach, 'series'));
  const ingest = fmtSI(sum(reach, 'ingest'));
  const reqs = data.traffic.reduce((a, m) => a + m.requests, 0);
  const errs = data.traffic.reduce((a, m) => a + m.errors, 0);
  const msList = data.traffic.filter((m) => m.avgMs != null);
  const avg = msList.length ? msList.reduce((a, m) => a + m.avgMs * m.requests, 0) / Math.max(1, msList.reduce((a, m) => a + m.requests, 0)) : null;

  const reachSub = !eps.length ? '尚未設定' : down ? `<span class="figure-alert">${down} 台無法連線</span>` : slow ? `${slow} 台回應緩慢` : '全部正常';
  return `
    <div class="figure"><div class="figure-value">${reach.length}<small>/ ${eps.length}</small></div><div class="figure-label">可連線端點</div><div class="figure-sub">${reachSub}</div></div>
    <div class="figure"><div class="figure-value">${fmtNum(tUp)}</div><div class="figure-label">正常的抓取目標</div><div class="figure-sub">${tDown ? `<span class="figure-alert">${fmtNum(tDown)} 個異常</span>` : tUp == null ? '—' : '沒有異常目標'}</div></div>
    <div class="figure"><div class="figure-value">${series.v}<small>${series.u}</small></div><div class="figure-label">時序數量</div><div class="figure-sub">各端點 head series 加總</div></div>
    <div class="figure"><div class="figure-value">${ingest.v}<small>${ingest.u}/s</small></div><div class="figure-label">寫入樣本速率</div><div class="figure-sub">最近 5 分鐘平均</div></div>
    <div class="figure"><div class="figure-value">${fmtNum(reqs)}</div><div class="figure-label">經由統一入口的查詢</div><div class="figure-sub">${reqs ? `平均 ${fmtMs(avg)}${errs ? `，<span class="figure-alert">${errs} 次失敗</span>` : ''}` : '最近 30 分鐘'}</div></div>`;
}

// ── Attention ────────────────────────────────────────────

function attention(data) {
  const items = [];
  for (const ep of data.endpoints) {
    const h = ep.health;
    if (!ep.enabled) continue;
    if (h.status === 'down') items.push({ sev: 'down', ep, title: `${ep.name} 無法連線`, text: h.error || '健康檢查失敗', since: h.lastOkAt ? `上次正常：${timeAgo(h.lastOkAt)}` : '啟動後尚未成功過' });
    else if (h.status === 'slow') items.push({ sev: 'slow', ep, title: `${ep.name} 回應緩慢`, text: `健康檢查耗時 ${fmtMs(h.ms)}，超過 ${fmtMs(data.settings.slowThresholdMs)} 的門檻`, since: '' });
    if (h.summary?.down) items.push({ sev: 'slow', ep, title: `${ep.name} 有 ${h.summary.down} 個抓取目標異常`, text: '這些目標的 up 為 0，可以查詢 up == 0 查看是哪些', since: '', query: `up{${data.settings.sourceLabel}="${ep.name}"} == 0` });
  }
  if (!data.endpoints.length) {
    return `<div class="empty"><p class="empty-title">先接上第一台 Prometheus</p><p>填入網址並測試連線，儲存後就能透過上方的統一入口查詢它。</p><a class="btn btn-primary" href="#/endpoints?new=1">${icon('plus')}新增端點</a></div>`;
  }
  if (!items.length) {
    return `<div class="empty"><p class="empty-title">一切正常</p><p>所有啟用中的端點都能連線，也沒有異常的抓取目標。</p></div>`;
  }
  return `<table class="grid"><tbody>${items.map((it) => `
    <tr>
      <td style="width:1%">${statusBadge(it.sev)}</td>
      <td><div style="font-weight:600">${esc(it.title)}</div><div class="ep-desc">${esc(it.text)}</div>${it.since ? `<div class="ep-url">${esc(it.since)}</div>` : ''}</td>
      <td class="actions">${it.query
        ? `<a class="btn btn-sm" href="#/query?q=${encodeURIComponent(it.query)}&mode=instant">查看目標</a>`
        : `<button class="btn btn-sm" type="button" data-check="${esc(it.ep.id)}">${icon('refresh')}重新檢查</button> <a class="btn btn-sm btn-ghost" href="#/endpoints?edit=${esc(it.ep.id)}">編輯</a>`}</td>
    </tr>`).join('')}</tbody></table>`;
}

// ── Traffic ──────────────────────────────────────────────

function traffic(mins) {
  const max = Math.max(1, ...mins.map((m) => m.requests));
  const total = mins.reduce((a, m) => a + m.requests, 0);
  const bars = mins.map((m) => {
    const h = (m.requests / max) * 100;
    const err = m.requests ? (m.errors / m.requests) * 100 : 0;
    return `<i style="height:${Math.max(h, 2)}%;${err ? `--err:${err}%` : ''}" class="${err ? 'has-err' : ''}" title="${fmtTime(m.t)}：${m.requests} 次查詢${m.errors ? `，${m.errors} 次失敗` : ''}${m.avgMs != null ? `，平均 ${fmtMs(m.avgMs)}` : ''}"></i>`;
  }).join('');
  return `<div class="traffic" role="img" aria-label="最近 30 分鐘共 ${total} 次查詢">${bars}</div>
    <div class="traffic-axis"><span>${fmtTime(mins[0].t)}</span><span>現在</span></div>
    ${total ? '' : '<p class="section-note" style="margin-top:12px">還沒有查詢經過統一入口。把 Grafana 的資料來源指向上方網址即可。</p>'}`;
}

// ── Health table ─────────────────────────────────────────

function healthTable(eps) {
  if (!eps.length) return `<div class="empty"><p>尚未設定任何端點。</p></div>`;
  return `<table class="grid">
    <thead><tr><th>狀態</th><th>端點</th><th>延遲（最近 40 次）</th><th class="hide-sm">可用率</th><th class="num">抓取目標</th><th class="num hide-sm">時序</th><th class="hide-sm">版本</th><th class="hide-sm">最後檢查</th><th><span class="sr-only">動作</span></th></tr></thead>
    <tbody>${eps.map((ep) => {
      const h = ep.health;
      const s = h.summary;
      const avail = h.availability == null ? '—' : `${(h.availability * 100).toFixed(h.availability === 1 ? 0 : 1)}%`;
      return `<tr class="is-clickable ${ep.enabled ? '' : 'row-off'}" data-edit="${esc(ep.id)}" tabindex="0" aria-label="編輯 ${esc(ep.name)}">
        <td>${statusBadge(h.status)}</td>
        <td><div class="ep-name"><span class="swatch" style="background:${esc(ep.color)}"></span>${esc(ep.name)}</div><div class="ep-url">${esc(ep.url)}</div>${h.status === 'down' && h.error ? `<div class="ep-error">${esc(h.error)}</div>` : ''}</td>
        <td><span class="spark">${sparkline(h.history)}<span class="mono" style="font-size:var(--t-sm)">${fmtMs(h.ms)}</span></span></td>
        <td class="hide-sm"><span class="avail">${availabilityBar(h.history)}<span class="mono" style="font-size:var(--t-sm)">${avail}</span></span></td>
        <td class="num">${s ? `${fmtNum(s.up)}${s.down ? ` <span style="color:var(--down)">/ ${fmtNum(s.down)} 異常</span>` : ''}` : '—'}</td>
        <td class="num hide-sm">${s?.series != null ? fmtSI(s.series).v + fmtSI(s.series).u : '—'}</td>
        <td class="hide-sm mono muted" style="font-size:var(--t-sm)">${h.version ? esc(h.version) : '—'}</td>
        <td class="hide-sm muted" style="font-size:var(--t-sm)">${ep.enabled ? timeAgo(h.checkedAt) : '—'}</td>
        <td class="actions">${ep.enabled ? `<button class="icon-btn" type="button" data-check="${esc(ep.id)}" aria-label="立即檢查 ${esc(ep.name)}" title="立即檢查">${icon('refresh')}</button>` : ''}</td>
      </tr>`;
    }).join('')}</tbody></table>`;
}

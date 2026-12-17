// Query: PromQL editor, endpoint selection, graph/table/JSON results and the fan-out trace.
import { $, $$, esc, icon, fmtMs, labelSet, labelText, fmtNum } from '../lib.js';
import { createEditor } from '../editor.js';
import { TimeChart, colorSeries, formatValue } from '../chart.js';

const RANGES = [['5m', 300], ['15m', 900], ['1h', 3600], ['3h', 10800], ['6h', 21600], ['12h', 43200], ['24h', 86400], ['2d', 172800], ['7d', 604800]];
const RANGE_TEXT = { '5m': '5 分鐘', '15m': '15 分鐘', '1h': '1 小時', '3h': '3 小時', '6h': '6 小時', '12h': '12 小時', '24h': '24 小時', '2d': '2 天', '7d': '7 天' };
const HISTORY_KEY = 'converge.history';

const qHistory = {
  list() { try { return JSON.parse(localStorage.getItem(HISTORY_KEY)) || []; } catch { return []; } },
  add(q) {
    const l = this.list().filter((x) => x !== q);
    l.unshift(q);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(l.slice(0, 12)));
  },
};

function autoStep(seconds) {
  const raw = seconds / 240;
  const nice = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 21600, 43200, 86400];
  return nice.find((s) => s >= raw) || 86400;
}

export function mount(el, { store, params }) {
  const state = {
    q: params.get('q') || '',
    mode: params.get('mode') === 'instant' ? 'instant' : 'range',
    range: RANGES.some(([k]) => k === params.get('range')) ? params.get('range') : '1h',
    selected: null, // null = all endpoints
    tab: 'graph',
    result: null,
    running: null,
  };

  el.innerHTML = `<div class="page">
    <header class="page-head">
      <div>
        <h1 class="page-title">查詢</h1>
        <p class="page-lede" id="q-help">同一段 PromQL 會送到每個選取的端點，再合併成一份結果。<kbd>Enter</kbd> 執行，<kbd>Shift</kbd> + <kbd>Enter</kbd> 換行。</p>
      </div>
    </header>
    <div class="q-editor-wrap" data-editor></div>
    <div class="q-bar">
      <div class="chips" role="group" aria-label="要查詢的端點" data-chips></div>
      <span class="spacer"></span>
      <div class="segmented" role="group" aria-label="查詢類型">
        <button type="button" data-mode="range">區間</button>
        <button type="button" data-mode="instant">即時</button>
      </div>
      <label class="sr-only" for="q-range">時間範圍</label>
      <select class="select" id="q-range" data-range style="width:auto;min-height:36px">${RANGES.map(([k]) => `<option value="${k}">最近 ${RANGE_TEXT[k]}</option>`).join('')}</select>
      <button class="btn btn-primary" type="button" data-run>${icon('play')}執行查詢</button>
    </div>
    <div data-results></div>
  </div>`;

  const label = () => store.data?.settings.sourceLabel || 'source';
  const enabledEps = () => (store.data?.endpoints || []).filter((e) => e.enabled);

  // Suggestions are fetched once through the unified API itself.
  let sugg = null;
  const getSuggestions = () => (sugg ||= Promise.all([
    fetch('/api/v1/label/__name__/values').then((r) => r.json()).then((j) => j.data || []).catch(() => []),
    fetch('/api/v1/labels').then((r) => r.json()).then((j) => j.data || []).catch(() => []),
  ]).then(([metrics, labels]) => ({ metrics, labels, sourceValues: enabledEps().map((e) => e.name) })));

  getSuggestions(); // warm up so the first keystroke already has suggestions
  const editor = createEditor($('[data-editor]', el), {
    value: state.q,
    sourceLabel: label(),
    onRun: () => run(),
    onChange: (v) => { state.q = v; },
    getSuggestions,
  });

  const syncHash = () => {
    const p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.mode !== 'range') p.set('mode', state.mode);
    if (state.range !== '1h') p.set('range', state.range);
    window.history.replaceState(null, '', `#/query${p.toString() ? '?' + p : ''}`);
  };

  const drawControls = () => {
    $$('[data-mode]', el).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === state.mode)));
    const sel = $('[data-range]', el);
    sel.value = state.range;
    sel.disabled = state.mode === 'instant';
    const eps = enabledEps();
    const all = state.selected == null;
    $('[data-chips]', el).innerHTML = eps.length
      ? `<button type="button" class="chip chip-all" data-chip="*" aria-pressed="${all}">全部 ${eps.length} 個</button>` +
        eps.map((e) => `<button type="button" class="chip" data-chip="${esc(e.name)}" aria-pressed="${all || state.selected.has(e.name)}"><span class="swatch" style="background:${esc(e.color)}"></span>${esc(e.name)}</button>`).join('')
      : `<span class="section-note">尚未啟用任何端點，<a href="#/endpoints?new=1">先新增一個</a>。</span>`;
  };

  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.mode) { state.mode = b.dataset.mode; drawControls(); syncHash(); if (state.q) run(); }
    else if (b.dataset.chip) {
      const names = enabledEps().map((x) => x.name);
      if (b.dataset.chip === '*') state.selected = null;
      else {
        const set = state.selected ? new Set(state.selected) : new Set(names);
        set.has(b.dataset.chip) ? set.delete(b.dataset.chip) : set.add(b.dataset.chip);
        state.selected = set.size === 0 || set.size === names.length ? null : set;
      }
      drawControls();
      if (state.q && state.result) run();
    } else if (b.matches('[data-run]')) run();
    else if (b.dataset.example != null) { editor.value = b.dataset.example; state.q = b.dataset.example; run(); }
    else if (b.dataset.tab) { state.tab = b.dataset.tab; drawResult(); }
  });
  $('[data-range]', el).addEventListener('change', (e) => { state.range = e.target.value; syncHash(); if (state.q) run(); });

  const results = $('[data-results]', el);
  let chart = null;

  const drawEmpty = () => {
    chart?.destroy(); chart = null;
    const lab = label();
    const first = enabledEps()[0]?.name || 'prod';
    const examples = [
      ['up', '每個端點的抓取目標是否正常'],
      [`sum by (${lab}) (rate(http_requests_total[5m]))`, '各端點每秒請求數'],
      [`count by (${lab}, job) (up == 0)`, '哪些端點有異常的抓取目標'],
      [`node_load1{${lab}="${first}"}`, `只查詢 ${first}：在選擇器中指定 ${lab}`],
    ];
    const recent = qHistory.list();
    results.innerHTML = `<div class="panel" style="margin-top:24px"><div class="empty">
      <p class="empty-title">從一個範例開始</p>
      <p>結果中的 <code>${esc(lab)}</code> 標籤標示資料來自哪個端點。在選擇器中寫 <code>${esc(lab)}="名稱"</code>，查詢就只會送到那個端點。</p>
      <div class="examples">${examples.map(([q, d]) => `<button type="button" class="example" data-example="${esc(q)}"><code>${esc(q)}</code><span>${esc(d)}</span></button>`).join('')}</div>
      ${recent.length ? `<p class="section-title" style="margin-top:18px;display:flex;gap:8px;align-items:center">${icon('history')}最近查詢</p>
      <div class="examples">${recent.slice(0, 6).map((q) => `<button type="button" class="example" data-example="${esc(q)}"><code>${esc(q)}</code><span></span></button>`).join('')}</div>` : ''}
    </div></div>`;
  };

  async function run() {
    const q = editor.value.trim();
    if (!q) { editor.focus(); return; }
    state.q = q;
    syncHash();
    qHistory.add(q);
    state.running?.abort();
    const ac = new AbortController();
    state.running = ac;
    const runBtn = $('[data-run]', el);
    runBtn.classList.add('is-busy');

    const now = Date.now() / 1000;
    const span = RANGES.find(([k]) => k === state.range)[1];
    const step = autoStep(span);
    const body = new URLSearchParams({ query: q });
    if (state.mode === 'range') { body.set('start', String(Math.floor(now - span))); body.set('end', String(Math.floor(now))); body.set('step', String(step)); }
    else body.set('time', String(now));
    const headers = { 'content-type': 'application/x-www-form-urlencoded', 'x-converge-trace': '1' };
    if (state.selected) headers['x-converge-endpoints'] = [...state.selected].join(',');

    if (!state.result) results.innerHTML = `<div class="panel" style="margin-top:24px;padding:24px"><div class="skeleton" style="height:340px"></div></div>`;
    const t0 = performance.now();
    try {
      const res = await fetch(state.mode === 'range' ? '/api/v1/query_range' : '/api/v1/query', { method: 'POST', body, headers, signal: ac.signal });
      const json = await res.json();
      state.result = { json, ms: performance.now() - t0, mode: state.mode, start: (now - span) * 1000, end: now * 1000, step, q };
      if (state.mode === 'instant' && state.tab === 'graph') state.tab = 'table';
      if (state.mode === 'range' && state.tab === 'table' && json.data?.resultType === 'matrix') state.tab = 'graph';
    } catch (err) {
      if (err.name === 'AbortError') return;
      state.result = { json: { status: 'error', error: `無法連到 Converge：${err.message}` }, ms: performance.now() - t0, mode: state.mode };
    } finally {
      if (state.running === ac) { state.running = null; runBtn.classList.remove('is-busy'); }
    }
    drawResult();
  }

  function drawResult() {
    const r = state.result;
    if (!r) return drawEmpty();
    const j = r.json;
    const trace = j.converge?.trace || [];
    const ok = j.status === 'success';
    const data = j.data;
    const n = ok ? (Array.isArray(data?.result) ? data.result.length : 1) : 0;
    const isMatrix = data?.resultType === 'matrix';
    const tab = !isMatrix && state.tab === 'graph' ? 'table' : state.tab;
    const warnings = j.warnings || [];

    results.innerHTML = `<div class="q-results">
      <section class="panel q-main" aria-label="查詢結果">
        <div class="q-tabs">
          <div class="segmented" role="group" aria-label="顯示方式">
            <button type="button" data-tab="graph" aria-pressed="${tab === 'graph'}" ${isMatrix ? '' : 'disabled title="區間查詢才能繪圖"'}>圖表</button>
            <button type="button" data-tab="table" aria-pressed="${tab === 'table'}">表格</button>
            <button type="button" data-tab="json" aria-pressed="${tab === 'json'}">JSON</button>
          </div>
          <span class="q-stats">${ok ? `${fmtNum(n)} 條時序，${r.mode === 'range' ? `解析度 ${r.step}s，` : ''}總耗時 ${fmtMs(r.ms)}` : `耗時 ${fmtMs(r.ms)}`}</span>
        </div>
        ${!ok ? `<div class="q-warn"><div class="notice notice-error" role="alert">${icon('alert')}<div><strong>${j.errorType === 'bad_data' ? 'PromQL 有誤' : '查詢失敗'}</strong><div class="mono" style="margin-top:4px;font-size:var(--t-sm);overflow-wrap:anywhere">${esc(j.error)}</div></div></div></div>` : ''}
        ${warnings.length ? `<div class="q-warn">${warnings.slice(0, 5).map((w) => `<div class="notice">${icon('alert')}<span>${esc(w)}</span></div>`).join('')}${warnings.length > 5 ? `<p class="section-note">另有 ${warnings.length - 5} 則警告</p>` : ''}</div>` : ''}
        <div class="q-body" data-body></div>
      </section>
      <aside class="panel trace" aria-label="分流紀錄">${traceView(trace, r.ms)}</aside>
    </div>`;

    const bodyEl = $('[data-body]', results);
    chart?.destroy(); chart = null;
    if (!ok) { bodyEl.innerHTML = `<p class="section-note">修正查詢後再執行一次。右側列出每個端點各自的回應。</p>`; return; }
    if (tab === 'json') {
      const s = JSON.stringify(j, null, 2);
      bodyEl.innerHTML = `<pre class="json-view">${esc(s.length > 400000 ? s.slice(0, 400000) + '\n…（已截斷）' : s)}</pre>`;
      return;
    }
    if (n === 0) {
      bodyEl.innerHTML = `<div class="empty" style="padding:24px 8px"><p class="empty-title">沒有符合的資料</p><p>查詢成功，但沒有任何時序符合。確認指標名稱與標籤，或放寬時間範圍。</p></div>`;
      return;
    }
    const lab = label();
    const colorsByEp = Object.fromEntries((store.data?.endpoints || []).map((e) => [e.name, e.color]));
    if (tab === 'graph') {
      const list = data.result.slice(0, 500);
      const colors = colorSeries(list, lab, colorsByEp);
      const series = list.map((s, i) => ({
        color: colors[i],
        short: labelText(s.metric),
        points: s.values.map(([t, v]) => [t * 1000, Number(v)]),
      }));
      bodyEl.innerHTML = `<div data-chart></div><div class="legend" data-legend></div><p class="legend-hint">點選圖例只顯示該條，按住 ⌘ 或 Ctrl 點選可多選。${data.result.length > 500 ? ` 只繪出前 500 條（共 ${data.result.length} 條）。` : ''}</p>`;
      chart = new TimeChart($('[data-chart]', bodyEl));
      chart.setData(series, { start: r.start, end: r.end });
      const legend = $('[data-legend]', bodyEl);
      legend.innerHTML = list.map((s, i) => `<button type="button" data-i="${i}"><span class="swatch" style="background:${colors[i]}"></span>${labelSet(s.metric, lab)}</button>`).join('');
      let hidden = new Set();
      legend.addEventListener('click', (e) => {
        const b = e.target.closest('[data-i]');
        if (!b) return;
        const i = +b.dataset.i;
        if (e.metaKey || e.ctrlKey) { hidden.has(i) ? hidden.delete(i) : hidden.add(i); }
        else {
          const onlyThis = hidden.size === list.length - 1 && !hidden.has(i);
          hidden = onlyThis ? new Set() : new Set(list.map((_, k) => k).filter((k) => k !== i));
        }
        $$('[data-i]', legend).forEach((x) => x.classList.toggle('is-off', hidden.has(+x.dataset.i)));
        chart.setHidden(hidden);
      });
      legend.addEventListener('mouseover', (e) => { const b = e.target.closest('[data-i]'); if (b) chart.setFocus(+b.dataset.i); });
      legend.addEventListener('mouseleave', () => chart.setFocus(null));
      return;
    }
    // Table
    if (data.resultType === 'scalar' || data.resultType === 'string') {
      bodyEl.innerHTML = `<div class="figure-value">${esc(data.result[1])}</div><p class="section-note">純量結果</p>`;
      return;
    }
    const rows = data.result.slice(0, 1000);
    bodyEl.innerHTML = `<div class="table-wrap"><table class="grid value-table"><thead><tr><th>時序</th><th class="num">${isMatrix ? '最新值' : '值'}</th>${isMatrix ? '<th class="num">樣本數</th>' : ''}</tr></thead><tbody>
      ${rows.map((s) => {
        const v = isMatrix ? s.values.at(-1)?.[1] : s.value?.[1];
        return `<tr><td>${labelSet(s.metric, lab)}</td><td class="num">${esc(formatValue(Number(v)))}</td>${isMatrix ? `<td class="num muted">${s.values.length}</td>` : ''}</tr>`;
      }).join('')}</tbody></table></div>${data.result.length > 1000 ? `<p class="section-note" style="margin-top:12px">只顯示前 1000 條（共 ${data.result.length} 條）。</p>` : ''}`;
  }

  const unsub = store.subscribe(() => { drawControls(); editor.setSourceLabel(label()); if (!state.result) drawEmpty(); });
  drawControls();
  if (state.q) run(); else { drawEmpty(); setTimeout(() => editor.focus(), 50); }

  mount.update = (p) => {
    const q = p.get('q');
    if (q && q !== state.q) {
      state.q = q;
      state.mode = p.get('mode') === 'instant' ? 'instant' : 'range';
      editor.value = q;
      drawControls();
      run();
    }
  };
  return () => { unsub(); state.running?.abort(); chart?.destroy(); };
}
export function update(params) { mount.update?.(params); }

function traceView(trace, total) {
  if (!trace.length) return `<div><p class="trace-title">分流紀錄</p><p class="trace-total">這次查詢沒有送到任何端點。</p></div>`;
  const max = Math.max(...trace.map((t) => t.ms), 1);
  const okCount = trace.filter((t) => t.ok).length;
  return `<div><p class="trace-title">分流紀錄</p><p class="trace-total">送到 ${trace.length} 個端點，${okCount} 個成功。最慢的端點決定總耗時。</p></div>
    ${trace.sort((a, b) => b.ms - a.ms).map((t) => `
      <div class="trace-row">
        <div class="trace-row-head"><b><span class="swatch" style="background:${esc(t.color)}"></span>${esc(t.endpoint)}</b><span>${fmtMs(t.ms)}${t.ok ? `，${fmtNum(t.items)} 條` : ''}</span></div>
        <div class="trace-bar"><i style="width:${Math.max(2, (t.ms / max) * 100)}%;background:${t.ok ? esc(t.color) : 'var(--down)'}"></i></div>
        ${t.ok ? '' : `<div class="trace-err">${esc(t.error)}</div>`}
      </div>`).join('')}`;
}

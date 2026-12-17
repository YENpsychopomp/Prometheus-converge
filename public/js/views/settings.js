// Integration guide (how to point Grafana and other tools at the single URL) and gateway settings.
import { $, $$, esc, icon, api, toast, copyText, unifiedUrl, setBusy, token } from '../lib.js';
import { buildAiGuide } from '../ai-guide.js';

export function mount(el, { store }) {
  const url = unifiedUrl();
  el.innerHTML = `<div class="page">
    <header class="page-head">
      <div>
        <h1 class="page-title">接入與設定</h1>
        <p class="page-lede">任何支援 Prometheus 的工具，只要把資料來源指向下面這個網址，就能一次查詢所有端點。</p>
      </div>
    </header>
    <div class="settings-grid">
      <div style="display:grid;gap:24px">
        <section class="panel panel-pad" aria-labelledby="grafana-title" data-guide></section>
        <section class="panel panel-pad" aria-labelledby="routes-title" data-routes></section>
        <section class="panel panel-pad" aria-labelledby="ai-title">
          <div class="section-head"><h2 class="section-title" id="ai-title">給 AI 的查詢說明</h2></div>
          <p class="section-note" style="margin-bottom:16px">複製後貼給 ChatGPT、Claude 等 AI 助理，它就知道統一入口的網址、有哪些端點，以及怎麼寫出正確的查詢。內容依目前的設定產生，不含端點的實際網址與密碼。</p>
          <label class="switch" style="margin-bottom:8px"><input type="checkbox" data-ai-metrics><span class="switch-track"></span><span>另外附上每個端點的完整指標名稱</span></label>
          <p class="section-note" style="margin-bottom:16px" data-ai-status aria-live="polite">說明會列出每個端點有哪些類型的指標，並附上依現有指標產生的常用查詢。</p>
          <div class="page-actions"><button class="btn btn-primary" type="button" data-ai-copy>${icon('copy')}複製說明</button></div>
          <details class="ai-preview" data-ai-preview><summary>預覽內容</summary><div class="code-block"><pre data-ai-text></pre></div></details>
        </section>
      </div>
      <div style="display:grid;gap:24px">
        <section class="panel panel-pad" aria-labelledby="merge-title">
          <div class="section-head"><h2 class="section-title" id="merge-title">合併行為</h2></div>
          <form class="settings-form" data-form novalidate></form>
        </section>
        <section class="panel panel-pad" aria-labelledby="backup-title">
          <div class="section-head"><h2 class="section-title" id="backup-title">備份與搬移</h2></div>
          <p class="section-note" style="margin-bottom:16px">匯出的檔案不含密碼與 Token。匯入時，同名端點會被更新，原本的密碼會保留。</p>
          <div class="page-actions">
            <button class="btn" type="button" data-export>${icon('download')}匯出設定</button>
            <label class="btn" tabindex="0" data-import-label>${icon('upload')}匯入設定<input type="file" accept="application/json,.json" data-import class="sr-only"></label>
          </div>
        </section>
      </div>
    </div>
  </div>`;

  let settings = null;
  let dirty = false;

  const drawGuide = (s) => {
    const lab = s.sourceLabel;
    const yaml = `apiVersion: 1
datasources:
  - name: Prometheus (Converge)
    type: prometheus
    access: proxy
    url: ${url}
    jsonData:
      httpMethod: POST`;
    $('[data-guide]', el).innerHTML = `
      <div class="section-head"><h2 class="section-title" id="grafana-title">接到 Grafana</h2></div>
      <ol class="steps">
        <li>在 Grafana 進入 <strong>Connections → Data sources → Add data source</strong>，選 <strong>Prometheus</strong>。</li>
        <li>Prometheus server URL 填入 <code>${esc(url)}</code>（確認 Grafana 伺服器連得到這個位址）。</li>
        <li>按 <strong>Save &amp; test</strong>。之後在面板中可用 <code>${esc(lab)}</code> 標籤區分或篩選來源。</li>
        <li>想做端點下拉選單：新增變數，查詢填 <code>label_values(${esc(lab)})</code>，面板裡寫 <code>{${esc(lab)}=~"$${esc(lab)}"}</code>。</li>
      </ol>
      <p class="section-note" style="margin:18px 0 8px">或用設定檔佈建資料來源：</p>
      <div class="code-block"><pre>${esc(yaml)}</pre><button class="icon-btn" type="button" data-copy-text="${esc(yaml)}" aria-label="複製設定檔">${icon('copy')}</button></div>`;

    const first = store.data?.endpoints[0];
    const name = first?.name || 'prod-taipei';
    const tag = first?.tags?.[0] || 'prod';
    const routes = [
      [`${url}/api/v1/query`, '送到所有啟用中的端點，合併結果。一般情況用這個。'],
      [`${url}/g/${tag}/api/v1/query`, `只送到帶有「${tag}」群組標籤的端點。適合為每個環境建立一個 Grafana 資料來源。`],
      [`${url}/p/${name}/…`, `原封不動轉送到單一端點「${name}」，自動帶上它的驗證資訊。可用於 /federate 或 Prometheus 自帶的頁面。`],
      [`up{${lab}="${name}"}`, `在 PromQL 中指定 ${lab}，查詢就只送到符合的端點；也支援 =~ 與 != 。`],
      [`?converge_endpoints=a,b`, '在網址加上這個參數（或 X-Converge-Endpoints 標頭）指定端點，可放進 Grafana 的 Custom query parameters。'],
      [`${url}/metrics`, 'Converge 自身的指標：各端點延遲、成功率、健康狀態。'],
    ];
    $('[data-routes]', el).innerHTML = `
      <div class="section-head"><h2 class="section-title" id="routes-title">指定查詢範圍</h2></div>
      <div class="route-list">${routes.map(([c, d]) => `<div class="route"><code>${esc(c)}</code><p>${esc(d)}</p></div>`).join('')}</div>`;
  };

  const drawForm = (s) => {
    $('[data-form]', el).innerHTML = `
      <div class="field">
        <label for="s-label">來源標籤名稱</label>
        <input class="input mono" id="s-label" name="sourceLabel" value="${esc(s.sourceLabel)}" aria-describedby="s-label-h s-label-e" autocomplete="off" spellcheck="false">
        <p class="hint" id="s-label-h">加在每條結果上、值為端點名稱的標籤。若你的資料本來就有同名標籤，請改成其他名稱（例如 <code>prometheus</code>）。</p>
        <p class="error" id="s-label-e" data-err="sourceLabel"></p>
      </div>
      <div class="toggle-row">
        <div><span class="field-label">加上來源標籤</span><p>關閉後，結果不加標籤；不同端點中標籤完全相同的時序只保留一條，適合高可用的成對 Prometheus。</p></div>
        <label class="switch"><input type="checkbox" name="injectSourceLabel" ${s.injectSourceLabel ? 'checked' : ''} aria-label="加上來源標籤"><span class="switch-track"></span></label>
      </div>
      <div class="toggle-row">
        <div><span class="field-label">允許部分結果</span><p>有端點失敗時，仍回傳其他端點的資料並附上警告。關閉則任何端點失敗就整個查詢失敗。</p></div>
        <label class="switch"><input type="checkbox" name="partialResponse" ${s.partialResponse ? 'checked' : ''} aria-label="允許部分結果"><span class="switch-track"></span></label>
      </div>
      <div class="form-row">
        <div class="field"><label for="s-timeout">查詢逾時（毫秒）</label><input class="input mono" id="s-timeout" name="timeoutMs" type="number" min="500" max="300000" step="500" value="${s.timeoutMs}" aria-describedby="s-timeout-e"><p class="error" id="s-timeout-e" data-err="timeoutMs"></p></div>
        <div class="field"><label for="s-slow">緩慢門檻（毫秒）</label><input class="input mono" id="s-slow" name="slowThresholdMs" type="number" min="50" max="60000" step="50" value="${s.slowThresholdMs}" aria-describedby="s-slow-e"><p class="error" id="s-slow-e" data-err="slowThresholdMs"></p></div>
      </div>
      <div class="field"><label for="s-int">健康檢查間隔（秒）</label><input class="input mono" id="s-int" name="healthIntervalSec" type="number" min="5" max="3600" value="${s.healthIntervalSec}" aria-describedby="s-int-e" style="max-width:50%"><p class="error" id="s-int-e" data-err="healthIntervalSec"></p></div>
      <div class="drawer-foot-actions"><span class="spacer"></span><button class="btn btn-ghost" type="button" data-reset disabled>還原</button><button class="btn btn-primary" type="submit" data-save disabled>儲存設定</button></div>`;
    dirty = false;
  };

  const form = $('[data-form]', el);
  const markDirty = () => { dirty = true; $('[data-save]', el).disabled = false; $('[data-reset]', el).disabled = false; };
  form.addEventListener('input', markDirty);
  form.addEventListener('change', markDirty);
  form.addEventListener('click', (e) => { if (e.target.closest('[data-reset]')) drawForm(settings); });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    const body = {
      sourceLabel: String(f.get('sourceLabel') || '').trim(),
      injectSourceLabel: f.get('injectSourceLabel') === 'on',
      partialResponse: f.get('partialResponse') === 'on',
      timeoutMs: Number(f.get('timeoutMs')),
      slowThresholdMs: Number(f.get('slowThresholdMs')),
      healthIntervalSec: Number(f.get('healthIntervalSec')),
    };
    const btn = $('[data-save]', el);
    setBusy(btn, true);
    $$('[data-err]', form).forEach((x) => { x.textContent = ''; });
    try {
      settings = await api('api/converge/settings', { method: 'PUT', body });
      toast('已儲存設定');
      dirty = false;
      await store.refresh();
      drawForm(settings);
    } catch (err) {
      setBusy(btn, false);
      if (err.fields) for (const [k, m] of Object.entries(err.fields)) { const x = form.querySelector(`[data-err="${k}"]`); if (x) x.innerHTML = `${icon('alert')}${esc(m)}`; }
      else toast(err.message, { type: 'error' });
    }
  });

  // AI brief: built from live settings and endpoints; metric names fetched on demand.
  let catalog = null;
  let catalogAt = 0;
  // Ask each endpoint for its own metric names, so the brief can say which endpoint has what.
  const loadCatalog = async () => {
    if (catalog && Date.now() - catalogAt < 60000) return catalog;
    const eps = (store.data?.endpoints || []).filter((e) => e.enabled);
    $('[data-ai-status]', el).textContent = `正在讀取 ${eps.length} 個端點的指標…`;
    const entries = await Promise.all(eps.map(async (e) => {
      try {
        const r = await fetch(`api/v1/label/__name__/values?converge_endpoints=${encodeURIComponent(e.name)}`, { headers: { 'x-converge-trace': '1' } });
        const j = await r.json();
        const t = j.converge?.trace?.[0];
        if (!t?.ok) return [e.name, { ok: false, error: t?.error || j.error || '沒有回應', names: [] }];
        return [e.name, { ok: true, names: j.data || [] }];
      } catch (err) {
        return [e.name, { ok: false, error: err.message, names: [] }];
      }
    }));
    catalog = Object.fromEntries(entries);
    catalogAt = Date.now();
    $('[data-ai-status]', el).textContent = '已讀取：' + entries.map(([n, c]) => (c.ok ? `${n} ${c.names.length} 個指標` : `${n} 讀取失敗`)).join('、');
    return catalog;
  };
  const aiText = async () => {
    const d = store.data;
    return buildAiGuide({ url, settings: d.settings, endpoints: d.endpoints, catalog: await loadCatalog(), includeNames: $('[data-ai-metrics]', el).checked });
  };
  const refreshPreview = async () => {
    const det = $('[data-ai-preview]', el);
    if (det.open) $('[data-ai-text]', el).textContent = await aiText();
  };
  $('[data-ai-preview]', el).addEventListener('toggle', refreshPreview);
  $('[data-ai-metrics]', el).addEventListener('change', refreshPreview);
  $('[data-ai-copy]', el).addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    setBusy(btn, true);
    try { await copyText(await aiText(), '已複製，可以貼給 AI 了'); }
    finally { setBusy(btn, false); }
  });

  el.addEventListener('click', (e) => {
    const c = e.target.closest('[data-copy-text]');
    if (c) copyText(c.dataset.copyText);
  });

  $('[data-export]', el).addEventListener('click', async () => {
    const res = await fetch('api/converge/export', { headers: token() ? { 'x-converge-token': token() } : {} });
    if (!res.ok) return toast('匯出失敗', { type: 'error' });
    const blob = await res.blob();
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `converge-config-${new Date().toISOString().slice(0, 10)}.json` });
    a.click();
    URL.revokeObjectURL(a.href);
    toast('已匯出設定');
  });
  $('[data-import-label]', el).addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('[data-import]', el).click(); } });
  $('[data-import]', el).addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const doc = JSON.parse(await file.text());
      const r = await api('api/converge/import', { method: 'POST', body: doc });
      toast(`已匯入：新增 ${r.added} 個、更新 ${r.updated} 個端點`);
      store.refresh();
    } catch (err) {
      toast(err instanceof SyntaxError ? '檔案不是合法的 JSON' : err.message, { type: 'error' });
    }
    e.target.value = '';
  });

  // Redraw only when something changed, so polling never steals focus.
  let guideSig = '';
  let formSig = '';
  const unsub = store.subscribe((d) => {
    if (!d) return;
    const first = d.endpoints[0];
    const g = JSON.stringify([d.settings.sourceLabel, first?.name, first?.tags?.[0]]);
    if (g !== guideSig) { guideSig = g; drawGuide(d.settings); }
    const f = JSON.stringify(d.settings);
    if (!dirty && f !== formSig) { formSig = f; settings = d.settings; drawForm(settings); }
  });
  return unsub;
}

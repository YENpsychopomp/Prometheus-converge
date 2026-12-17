// Endpoints: list, enable/disable, add/edit in a drawer with a step-by-step connection test,
// delete with undo.
import { $, $$, esc, icon, morph, api, toast, drawer, setBusy, statusBadge, fmtMs, confirmDialog, closeDrawer, isDrawerOpen } from '../lib.js';

const COLORS = ['#4F46E5', '#0EA5A4', '#E8590C', '#C2255C', '#2F9E44', '#7048E8', '#1C7ED6', '#D9480F', '#5C940D', '#AE3EC9'];
const MASK = '••••••';

export function mount(el, { store, params, navigate }) {
  el.innerHTML = `<div class="page">
    <header class="page-head">
      <div>
        <h1 class="page-title">端點</h1>
        <p class="page-lede">每個端點是一台 Prometheus（或相容的 Thanos、VictoriaMetrics、Mimir）。查詢時會同時送到所有啟用中的端點，結果自動加上 <code data-label></code> 標籤標示來源。</p>
      </div>
      <div class="page-actions"><button class="btn btn-primary" type="button" data-new>${icon('plus')}新增端點 <kbd>N</kbd></button></div>
    </header>
    <div class="panel table-wrap" data-list></div>
  </div>`;

  let data = null;
  const list = $('[data-list]', el);

  const draw = (d) => {
    if (!d) return;
    data = d;
    $('[data-label]', el).textContent = d.settings.sourceLabel;
    morph(list, table(d.endpoints, d.settings.sourceLabel));
  };

  const openEditor = (ep) => editor({ ep, store, onDone: () => store.refresh() });

  $('[data-new]', el).addEventListener('click', () => openEditor(null));

  list.addEventListener('click', async (e) => {
    const btn = e.target.closest('button, input');
    const row = e.target.closest('tr[data-id]');
    if (!row) return;
    const ep = data.endpoints.find((x) => x.id === row.dataset.id);
    if (!ep) return;
    if (btn?.matches('[data-toggle]')) {
      const enabled = btn.checked;
      try {
        await api(`/api/converge/endpoints/${ep.id}`, { method: 'PUT', body: { enabled } });
        toast(enabled ? `已啟用 ${ep.name}` : `已停用 ${ep.name}，查詢不會再送到它`);
        store.refresh();
      } catch (err) { btn.checked = !enabled; toast(err.message, { type: 'error' }); }
      return;
    }
    if (btn?.matches('[data-delete]')) return remove(ep, store);
    if (btn?.matches('[data-test]')) {
      setBusy(btn, true);
      try {
        const r = await api('/api/converge/endpoints/test', { method: 'POST', body: { ...ep, health: undefined } });
        const fail = r.steps.find((s) => !s.ok);
        toast(r.ok ? `${ep.name} 連線正常` : `${ep.name}：${fail.label}失敗，${fail.detail}`, { type: r.ok ? 'ok' : 'error', timeout: r.ok ? 4000 : 9000 });
      } catch (err) { toast(err.message, { type: 'error' }); }
      setBusy(btn, false);
      return;
    }
    if (btn?.matches('[data-edit]') || !btn) openEditor(ep);
  });
  list.addEventListener('keydown', (e) => {
    if (e.target.matches('tr[data-id]') && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      const ep = data.endpoints.find((x) => x.id === e.target.dataset.id);
      if (ep) openEditor(ep);
    }
  });

  const unsub = store.subscribe(draw);
  const fromParams = (p) => {
    if (p.get('new')) { openEditor(null); history.replaceState(null, '', '#/endpoints'); }
    const id = p.get('edit');
    if (id) {
      const go = () => { const ep = store.data?.endpoints.find((x) => x.id === id); if (ep) openEditor(ep); };
      store.data ? go() : setTimeout(go, 300);
      history.replaceState(null, '', '#/endpoints');
    }
  };
  fromParams(params);
  mount.update = fromParams;
  return () => { unsub(); if (isDrawerOpen()) closeDrawer(true); };
}
export function update(params) { mount.update?.(params); }

function table(eps, label) {
  if (!eps.length) {
    return `<div class="empty">
      <p class="empty-title">還沒有任何端點</p>
      <p>新增第一台 Prometheus：填入它的網址，例如 <code>http://prometheus.internal:9090</code>，測試連線後儲存。</p>
      <button class="btn btn-primary" type="button" onclick="document.querySelector('[data-new]').click()">${icon('plus')}新增端點</button>
    </div>`;
  }
  return `<table class="grid">
    <thead><tr><th style="width:1%">啟用</th><th>名稱</th><th class="hide-sm">網址</th><th>狀態</th><th class="hide-sm">驗證</th><th><span class="sr-only">動作</span></th></tr></thead>
    <tbody>${eps.map((ep) => `
      <tr class="is-clickable ${ep.enabled ? '' : 'row-off'}" data-id="${esc(ep.id)}" tabindex="0" aria-label="編輯 ${esc(ep.name)}">
        <td><label class="switch" title="${ep.enabled ? '停用' : '啟用'} ${esc(ep.name)}"><input type="checkbox" data-toggle ${ep.enabled ? 'checked' : ''} aria-label="啟用 ${esc(ep.name)}"><span class="switch-track"></span></label></td>
        <td>
          <div class="ep-name"><span class="swatch" style="background:${esc(ep.color)}"></span>${esc(ep.name)}</div>
          ${ep.description ? `<div class="ep-desc">${esc(ep.description)}</div>` : ''}
          ${ep.tags.length ? `<div class="tags" style="margin-top:6px">${ep.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}
        </td>
        <td class="hide-sm"><span class="ep-url" style="font-size:var(--t-sm)">${esc(ep.url)}</span></td>
        <td>${statusBadge(ep.health.status)}${ep.health.status !== 'disabled' && ep.health.ms != null ? `<div class="ep-url">${fmtMs(ep.health.ms)}</div>` : ''}</td>
        <td class="hide-sm muted" style="font-size:var(--t-sm)">${{ none: '無', basic: 'Basic', bearer: 'Bearer token' }[ep.auth.type]}${Object.keys(ep.headers).length ? `，${Object.keys(ep.headers).length} 個標頭` : ''}${ep.tlsSkipVerify ? '，略過 TLS 驗證' : ''}</td>
        <td class="actions">
          <button class="btn btn-sm" type="button" data-test>${icon('pulse')}測試</button>
          <button class="icon-btn" type="button" data-edit aria-label="編輯 ${esc(ep.name)}" title="編輯">${icon('edit')}</button>
          <button class="icon-btn is-danger" type="button" data-delete aria-label="刪除 ${esc(ep.name)}" title="刪除">${icon('trash')}</button>
        </td>
      </tr>`).join('')}</tbody></table>
    <p class="section-note" style="padding:12px 16px;border-top:1px solid var(--line-2)">在 PromQL 裡加上 <code>${esc(label)}="名稱"</code> 可以只查特定端點，例如 <code>up{${esc(label)}="${esc(eps[0].name)}"}</code>。</p>`;
}

async function remove(ep, store) {
  try {
    await api(`/api/converge/endpoints/${ep.id}`, { method: 'DELETE' });
    store.refresh();
    toast(`已刪除 ${ep.name}`, {
      action: '復原',
      timeout: 8000,
      onAction: async () => {
        try { await api(`/api/converge/endpoints/${ep.id}/restore`, { method: 'POST' }); toast(`已復原 ${ep.name}`); store.refresh(); }
        catch (err) { toast(err.message, { type: 'error' }); }
      },
    });
  } catch (err) { toast(err.message, { type: 'error' }); }
}

// ── Editor drawer ────────────────────────────────────────

function editor({ ep, store, onDone }) {
  const isNew = !ep;
  const v = ep ? structuredClone(ep) : {
    name: '', url: '', description: '', tags: [], enabled: true, timeoutMs: null, tlsSkipVerify: false,
    auth: { type: 'none' }, headers: {}, color: COLORS[(store.data?.endpoints.length || 0) % COLORS.length],
  };
  let headers = Object.entries(v.headers || {}).map(([key, value]) => ({ key, value }));
  let dirty = false;
  let lastTest = null;

  const d = drawer({
    title: isNew ? '新增端點' : `編輯 ${ep.name}`,
    beforeClose: async () => !dirty || confirmDialog({ title: '放棄未儲存的變更？', body: '關閉後，這次的修改不會保留。', confirm: '放棄變更', cancel: '繼續編輯', danger: true }),
    render: (root) => {
      root.innerHTML = `<form class="drawer-body" novalidate id="ep-form">
        <div class="form-group">
          <div class="field">
            <label for="f-url">網址</label>
            <input class="input mono" id="f-url" name="url" type="url" inputmode="url" placeholder="http://prometheus.internal:9090" value="${esc(v.url)}" autocomplete="off" spellcheck="false" ${isNew ? 'autofocus' : ''} aria-describedby="h-url e-url">
            <p class="hint" id="h-url">Prometheus 的根網址。若架在子路徑後面，請一併填入，例如 <code>https://ops.example.com/prometheus</code>。</p>
            <p class="error" id="e-url" data-err="url"></p>
          </div>
          <div class="form-row">
            <div class="field">
              <label for="f-name">名稱</label>
              <input class="input" id="f-name" name="name" placeholder="prod-taipei" value="${esc(v.name)}" autocomplete="off" spellcheck="false" aria-describedby="h-name e-name">
              <p class="hint" id="h-name">會成為 <code>${esc(store.data?.settings.sourceLabel || 'source')}</code> 標籤的值</p>
              <p class="error" id="e-name" data-err="name"></p>
            </div>
            <div class="field">
              <label for="f-tags">群組標籤</label>
              <input class="input" id="f-tags" name="tags" placeholder="prod, apac" value="${esc(v.tags.join(', '))}" autocomplete="off" aria-describedby="h-tags e-tags">
              <p class="hint" id="h-tags">以逗號分隔，可用 <code>/g/標籤</code> 查詢一組端點</p>
              <p class="error" id="e-tags" data-err="tags"></p>
            </div>
          </div>
          <div class="field">
            <label for="f-desc">說明 <span class="hint">（選填）</span></label>
            <input class="input" id="f-desc" name="description" placeholder="例如：台北機房，負責 API 叢集" value="${esc(v.description)}" maxlength="200">
          </div>
          <div class="field">
            <span class="field-label" id="l-color">顏色</span>
            <div class="swatches" role="radiogroup" aria-labelledby="l-color">${COLORS.map((c) => `<button type="button" role="radio" style="background:${c}" data-color="${c}" aria-pressed="${c === v.color}" aria-checked="${c === v.color}" aria-label="顏色 ${c}"></button>`).join('')}</div>
          </div>
        </div>

        <div class="form-group">
          <h3 class="form-group-title">驗證</h3>
          <div class="segmented" role="group" aria-label="驗證方式">
            ${[['none', '不需要'], ['basic', '帳號密碼'], ['bearer', 'Bearer token']].map(([k, t]) => `<button type="button" data-auth="${k}" aria-pressed="${v.auth.type === k}">${t}</button>`).join('')}
          </div>
          <div data-auth-fields></div>
        </div>

        <div class="form-group">
          <h3 class="form-group-title">進階</h3>
          <div class="form-row">
            <div class="field">
              <label for="f-timeout">逾時（毫秒）</label>
              <input class="input mono" id="f-timeout" name="timeoutMs" type="number" min="200" max="300000" step="100" placeholder="預設 ${esc(store.data?.settings.timeoutMs ?? 15000)}" value="${v.timeoutMs ?? ''}" aria-describedby="e-timeoutMs">
              <p class="error" id="e-timeoutMs" data-err="timeoutMs"></p>
            </div>
            <div class="field" style="align-content:end;padding-bottom:8px">
              <label class="switch"><input type="checkbox" name="tlsSkipVerify" ${v.tlsSkipVerify ? 'checked' : ''}><span class="switch-track"></span><span>略過 TLS 憑證驗證</span></label>
            </div>
          </div>
          <div class="field">
            <span class="field-label">自訂標頭</span>
            <p class="hint">例如多租戶的 <code>X-Scope-OrgID</code>。含 token、key 等字樣的值儲存後會隱藏。</p>
            <div class="kv-list" data-headers></div>
            <div><button type="button" class="btn btn-sm btn-ghost" data-add-header>${icon('plus')}加入標頭</button></div>
            <p class="error" data-err="headers"></p>
          </div>
          <label class="switch"><input type="checkbox" name="enabled" ${v.enabled ? 'checked' : ''}><span class="switch-track"></span><span>啟用（查詢會送到這個端點）</span></label>
        </div>
      </form>
      <footer class="drawer-foot">
        <div data-test-result aria-live="polite"></div>
        <div class="drawer-foot-actions">
          <button type="button" class="btn" data-run-test>${icon('pulse')}測試連線</button>
          <span class="spacer"></span>
          <button type="button" class="btn btn-ghost" data-cancel>取消</button>
          <button type="submit" form="ep-form" class="btn btn-primary" data-save>${isNew ? '新增端點' : '儲存變更'}</button>
        </div>
      </footer>`;

      const form = $('#ep-form', root);

      const drawAuth = () => {
        const a = v.auth;
        $('[data-auth-fields]', root).innerHTML = a.type === 'basic' ? `<div class="form-row">
            <div class="field"><label for="f-user">帳號</label><input class="input" id="f-user" data-a="username" value="${esc(a.username || '')}" autocomplete="off" aria-describedby="e-au"><p class="error" id="e-au" data-err="auth.username"></p></div>
            <div class="field"><label for="f-pass">密碼</label><input class="input" id="f-pass" data-a="password" type="password" value="${esc(a.password || '')}" autocomplete="new-password" placeholder="${a.password === MASK ? '保留目前的密碼' : ''}"></div>
          </div>` : a.type === 'bearer' ? `<div class="field"><label for="f-token">Token</label><input class="input mono" id="f-token" data-a="token" type="password" value="${esc(a.token || '')}" autocomplete="off" aria-describedby="e-at"><p class="error" id="e-at" data-err="auth.token"></p></div>` : '';
        $$('[data-auth]', root).forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.auth === a.type)));
      };
      const drawHeaders = () => {
        $('[data-headers]', root).innerHTML = headers.map((h, i) => `<div class="kv-row">
          <input class="input mono" placeholder="標頭名稱" value="${esc(h.key)}" data-h="${i}" data-k="key" aria-label="標頭 ${i + 1} 名稱">
          <input class="input mono" placeholder="值" value="${esc(h.value)}" data-h="${i}" data-k="value" aria-label="標頭 ${i + 1} 值" ${h.value === MASK ? 'type="password"' : ''}>
          <button type="button" class="icon-btn is-danger" data-del-header="${i}" aria-label="移除標頭 ${i + 1}">${icon('x')}</button></div>`).join('');
      };
      drawAuth();
      drawHeaders();

      // Suggest a name from the host while the name is untouched.
      let nameTouched = !isNew;
      $('#f-name', root).addEventListener('input', () => { nameTouched = true; });
      $('#f-url', root).addEventListener('input', (e) => {
        if (nameTouched) return;
        try {
          const h = new URL(e.target.value).hostname.split('.')[0];
          if (h && h !== 'localhost' && !/^\d+$/.test(h)) $('#f-name', root).value = h.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 63);
        } catch { /* not a URL yet */ }
      });

      root.addEventListener('input', (e) => {
        dirty = true;
        const t = e.target;
        if (t.dataset.a) v.auth[t.dataset.a] = t.value;
        if (t.dataset.h != null) headers[+t.dataset.h][t.dataset.k] = t.value;
        const errEl = t.getAttribute('aria-describedby')?.split(' ').map((id) => root.querySelector('#' + id)).find((x) => x?.classList.contains('error'));
        if (errEl) { errEl.textContent = ''; t.removeAttribute('aria-invalid'); }
      });
      root.addEventListener('change', () => { dirty = true; });
      root.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.dataset.auth) { v.auth = { ...v.auth, type: b.dataset.auth }; dirty = true; drawAuth(); }
        else if (b.dataset.color) { v.color = b.dataset.color; dirty = true; $$('[data-color]', root).forEach((x) => { x.setAttribute('aria-pressed', String(x === b)); x.setAttribute('aria-checked', String(x === b)); }); }
        else if (b.matches('[data-add-header]')) { headers.push({ key: '', value: '' }); drawHeaders(); $$('[data-k="key"]', root).at(-1).focus(); }
        else if (b.dataset.delHeader != null) { headers.splice(+b.dataset.delHeader, 1); dirty = true; drawHeaders(); }
        else if (b.matches('[data-cancel]')) d.close();
        else if (b.matches('[data-run-test]')) runTest(b);
      });

      const collect = () => {
        const f = new FormData(form);
        return {
          ...(ep ? { id: ep.id } : {}),
          name: String(f.get('name') || '').trim(),
          url: String(f.get('url') || '').trim(),
          description: String(f.get('description') || '').trim(),
          tags: String(f.get('tags') || '').split(',').map((s) => s.trim()).filter(Boolean),
          timeoutMs: f.get('timeoutMs') ? Number(f.get('timeoutMs')) : null,
          tlsSkipVerify: f.get('tlsSkipVerify') === 'on',
          enabled: f.get('enabled') === 'on',
          auth: v.auth,
          headers: Object.fromEntries(headers.filter((h) => h.key.trim()).map((h) => [h.key.trim(), h.value])),
          color: v.color,
        };
      };

      const showErrors = (fields = {}) => {
        $$('[data-err]', root).forEach((x) => { x.textContent = ''; });
        $$('[aria-invalid]', root).forEach((x) => x.removeAttribute('aria-invalid'));
        let first = null;
        for (const [k, msg] of Object.entries(fields)) {
          const errEl = root.querySelector(`[data-err="${k}"]`);
          if (errEl) {
            errEl.innerHTML = `${icon('alert')}${esc(msg)}`;
            const input = root.querySelector(`[aria-describedby~="${errEl.id}"]`);
            input?.setAttribute('aria-invalid', 'true');
            first ||= input || errEl;
          }
        }
        first?.focus?.();
        return Boolean(first);
      };

      const runTest = async (btn) => {
        const out = $('[data-test-result]', root);
        const body = collect();
        if (!body.url) { showErrors({ url: '請先填入網址' }); return; }
        setBusy(btn, true);
        out.innerHTML = `<div class="checks"><div class="checks-head"><span>正在測試 ${esc(body.url)}</span></div></div>`;
        try {
          const r = await api('/api/converge/endpoints/test', { method: 'POST', body });
          lastTest = r;
          out.innerHTML = checklist(r);
        } catch (err) {
          if (err.fields) { out.innerHTML = ''; showErrors(err.fields); }
          else out.innerHTML = `<div class="notice notice-error">${icon('alert')}<span>${esc(err.message)}</span></div>`;
        }
        setBusy(btn, false);
      };

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = $('[data-save]', root);
        const body = collect();
        setBusy(btn, true);
        try {
          const saved = isNew
            ? await api('/api/converge/endpoints', { method: 'POST', body })
            : await api(`/api/converge/endpoints/${ep.id}`, { method: 'PUT', body });
          dirty = false;
          toast(isNew ? `已新增 ${saved.name}${lastTest?.ok ? '' : '，正在檢查連線'}` : `已儲存 ${saved.name}`);
          onDone();
          d.close(true);
        } catch (err) {
          setBusy(btn, false);
          if (!showErrors(err.fields)) toast(err.message, { type: 'error' });
        }
      });
    },
  });
}

function checklist(r) {
  // Success needs a glance; failure needs every step, so it opens expanded.
  const head = r.ok
    ? `<span style="color:var(--up)">連線正常，可以儲存</span><span class="check-ms">${r.version ? `Prometheus ${esc(r.version)}` : ''}</span>`
    : `<span style="color:var(--down)">連線失敗，請依下方提示修正</span>`;
  return `<details class="checks" role="status" ${r.ok ? '' : 'open'}><summary class="checks-head">${head}</summary>${r.steps.map((s) => `
    <div class="check ${s.ok ? 'ok' : 'fail'}">
      ${icon(s.ok ? 'check' : 'x')}
      <span class="check-label">${esc(s.label)}</span>
      <span class="check-detail">${esc(s.detail)}</span>
      <span class="check-ms">${s.ms != null ? `${s.ms} ms` : ''}</span>
    </div>`).join('')}</details>`;
}

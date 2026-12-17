// PromQL editor: a transparent textarea over a highlighted <pre>, with autocomplete.
import { esc } from './lib.js';

export const AGGREGATIONS = ['sum', 'min', 'max', 'avg', 'group', 'stddev', 'stdvar', 'count', 'count_values', 'bottomk', 'topk', 'quantile', 'limitk', 'limit_ratio'];
export const KEYWORDS = ['by', 'without', 'on', 'ignoring', 'group_left', 'group_right', 'offset', 'bool', 'and', 'or', 'unless', 'atan2'];
export const FUNCTIONS = ['abs', 'absent', 'absent_over_time', 'acos', 'acosh', 'asin', 'asinh', 'atan', 'atanh', 'avg_over_time', 'ceil', 'changes', 'clamp', 'clamp_max', 'clamp_min', 'cos', 'cosh', 'count_over_time', 'day_of_month', 'day_of_week', 'day_of_year', 'days_in_month', 'deg', 'delta', 'deriv', 'double_exponential_smoothing', 'exp', 'floor', 'histogram_avg', 'histogram_count', 'histogram_fraction', 'histogram_quantile', 'histogram_stddev', 'histogram_stdvar', 'histogram_sum', 'holt_winters', 'hour', 'idelta', 'increase', 'irate', 'label_join', 'label_replace', 'last_over_time', 'ln', 'log10', 'log2', 'mad_over_time', 'max_over_time', 'min_over_time', 'minute', 'month', 'pi', 'predict_linear', 'present_over_time', 'quantile_over_time', 'rad', 'rate', 'resets', 'round', 'scalar', 'sgn', 'sin', 'sinh', 'sort', 'sort_by_label', 'sort_by_label_desc', 'sort_desc', 'sqrt', 'stddev_over_time', 'stdvar_over_time', 'sum_over_time', 'tan', 'tanh', 'time', 'timestamp', 'vector', 'year'];
const FN_SET = new Set([...FUNCTIONS, ...AGGREGATIONS]);
const KW_SET = new Set([...KEYWORDS, ...AGGREGATIONS]);

/** Highlight PromQL into HTML. */
export function highlight(src, sourceLabel) {
  let out = '';
  let i = 0;
  let depth = 0; // inside {...}
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const rest = src.slice(i);
    let m;
    if (c === '#') { const j = src.indexOf('\n', i); const e = j < 0 ? n : j; out += `<span class="tk-cmt">${esc(src.slice(i, e))}</span>`; i = e; continue; }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && src[j] !== c) { if (src[j] === '\\' && c !== '`') j++; j++; }
      out += `<span class="tk-str">${esc(src.slice(i, j + 1))}</span>`;
      i = j + 1;
      continue;
    }
    if ((m = /^(\d+(?:ms|[smhdwy]))+/.exec(rest))) { out += `<span class="tk-dur">${m[0]}</span>`; i += m[0].length; continue; }
    if ((m = /^(?:0x[0-9a-fA-F]+|\d*\.?\d+(?:[eE][+-]?\d+)?)/.exec(rest)) && m[0]) { out += `<span class="tk-num">${m[0]}</span>`; i += m[0].length; continue; }
    if ((m = /^[a-zA-Z_:][a-zA-Z0-9_:]*/.exec(rest))) {
      const w = m[0];
      const after = src.slice(i + w.length).match(/^\s*(.)/)?.[1];
      let cls = '';
      if (depth > 0) cls = w === sourceLabel ? 'tk-src' : 'tk-label';
      else if (FN_SET.has(w) && after === '(') cls = KW_SET.has(w) ? 'tk-kw' : 'tk-fn';
      else if (KW_SET.has(w)) cls = 'tk-kw';
      out += cls ? `<span class="${cls}">${esc(w)}</span>` : esc(w);
      i += w.length;
      continue;
    }
    if (c === '{') depth++;
    if (c === '}') depth = Math.max(0, depth - 1);
    if ('{}()[]'.includes(c) || /[=!~<>+\-*/%^,]/.test(c)) { out += `<span class="tk-op">${esc(c)}</span>`; i++; continue; }
    out += esc(c);
    i++;
  }
  return out + '\n';
}

/** Pixel position of the caret inside a textarea, relative to the textarea. */
function caretXY(ta) {
  const div = document.createElement('div');
  const cs = getComputedStyle(ta);
  for (const p of ['font', 'letterSpacing', 'padding', 'border', 'boxSizing', 'whiteSpace', 'overflowWrap', 'lineHeight', 'tabSize', 'width']) div.style[p] = cs[p];
  Object.assign(div.style, { position: 'absolute', visibility: 'hidden', top: '0', left: '0', whiteSpace: 'pre-wrap' });
  div.textContent = ta.value.slice(0, ta.selectionStart);
  const span = document.createElement('span');
  span.textContent = '​';
  div.appendChild(span);
  ta.parentNode.appendChild(div);
  const r = { x: span.offsetLeft, y: span.offsetTop + span.offsetHeight };
  div.remove();
  return r;
}

/**
 * Attach the editor. `getSuggestions(ctx)` returns { metrics, labels, sourceValues } lazily.
 * Calls onRun() on Enter (Shift+Enter for a new line) or Cmd/Ctrl+Enter.
 */
export function createEditor(wrap, { value = '', sourceLabel, onRun, onChange, getSuggestions }) {
  wrap.innerHTML = `<div class="q-editor">
      <pre aria-hidden="true"></pre>
      <textarea spellcheck="false" autocomplete="off" autocapitalize="off" rows="1" aria-label="PromQL 查詢" aria-describedby="q-help" aria-autocomplete="list" aria-controls="q-ac" placeholder="輸入 PromQL，例如 sum by (${esc(sourceLabel)}) (rate(http_requests_total[5m]))"></textarea>
    </div>
    <div class="ac" id="q-ac" role="listbox" hidden></div>`;
  const ta = wrap.querySelector('textarea');
  const pre = wrap.querySelector('pre');
  const ac = wrap.querySelector('.ac');
  let items = [];
  let sel = 0;
  let label = sourceLabel;

  const paint = () => { pre.innerHTML = highlight(ta.value, label); };
  ta.value = value;
  paint();

  const wordAtCaret = () => {
    const before = ta.value.slice(0, ta.selectionStart);
    const m = /[a-zA-Z_:][a-zA-Z0-9_:]*$/.exec(before);
    const opens = (before.match(/\{/g) || []).length - (before.match(/\}/g) || []).length;
    const inValue = /\b([a-zA-Z_][a-zA-Z0-9_]*)\s*(=~|!~|!=|=)\s*"([^"]*)$/.exec(before);
    return { word: m ? m[0] : '', start: m ? before.length - m[0].length : before.length, inBraces: opens > 0, inValue };
  };

  const close = () => { ac.hidden = true; items = []; ta.removeAttribute('aria-activedescendant'); };

  const drawAc = () => {
    ac.innerHTML = items.map((it, i) => {
      const k = it.text.toLowerCase().indexOf(it.q.toLowerCase());
      const t = k >= 0 && it.q ? `${esc(it.text.slice(0, k))}<mark>${esc(it.text.slice(k, k + it.q.length))}</mark>${esc(it.text.slice(k + it.q.length))}` : esc(it.text);
      return `<div class="ac-item" role="option" id="ac-${i}" aria-selected="${i === sel}" data-i="${i}"><span>${t}</span><small>${esc(it.kind)}</small></div>`;
    }).join('');
    ta.setAttribute('aria-activedescendant', `ac-${sel}`);
    ac.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  };

  const suggest = async () => {
    const s = await getSuggestions();
    if (document.activeElement !== ta) return close();
    const ctx = wordAtCaret();
    let pool;
    let q = ctx.word;
    if (ctx.inValue) {
      if (ctx.inValue[1] !== label) return close();
      q = ctx.inValue[3];
      pool = s.sourceValues.map((t) => ({ text: t, kind: '端點' }));
    } else if (ctx.inBraces) {
      if (!q) return close();
      pool = [...new Set([label, ...s.labels])].map((t) => ({ text: t, kind: t === label ? '來源端點' : '標籤' }));
    } else {
      if (q.length < 1) return close();
      pool = [
        ...AGGREGATIONS.map((t) => ({ text: t, kind: '聚合' })),
        ...FUNCTIONS.map((t) => ({ text: t, kind: '函式' })),
        ...KEYWORDS.map((t) => ({ text: t, kind: '關鍵字' })),
        ...s.metrics.map((t) => ({ text: t, kind: '指標' })),
      ];
    }
    const lq = q.toLowerCase();
    const scored = pool
      .map((it) => ({ ...it, q, score: it.text.toLowerCase().startsWith(lq) ? 0 : it.text.toLowerCase().includes(lq) ? 1 : 9 }))
      .filter((it) => it.score < 9 && it.text !== q)
      .sort((a, b) => a.score - b.score || a.text.length - b.text.length)
      .slice(0, 60);
    if (!scored.length) return close();
    items = scored;
    items.ctx = ctx;
    sel = 0;
    const { x, y } = caretXY(ta);
    ac.style.left = `${Math.min(x, ta.clientWidth - 300)}px`;
    ac.style.top = `${y + 6}px`;
    ac.hidden = false;
    drawAc();
  };

  const accept = (i) => {
    const it = items[i];
    if (!it) return;
    const ctx = items.ctx;
    const v = ta.value;
    const caret = ta.selectionStart;
    let start = ctx.inValue ? caret - ctx.inValue[3].length : ctx.start;
    let insert = it.text;
    if (!ctx.inValue && !ctx.inBraces && (it.kind === '函式' || it.kind === '聚合')) insert += '(';
    ta.value = v.slice(0, start) + insert + v.slice(caret);
    const pos = start + insert.length;
    ta.setSelectionRange(pos, pos);
    close();
    paint();
    onChange?.(ta.value);
    ta.focus();
  };

  ta.addEventListener('input', () => { paint(); onChange?.(ta.value); suggest(); });
  ta.addEventListener('blur', () => setTimeout(close, 120));
  ta.addEventListener('keydown', (e) => {
    if (!ac.hidden && items.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); sel = (sel + 1) % items.length; drawAc(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); sel = (sel - 1 + items.length) % items.length; drawAc(); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.metaKey && !e.ctrlKey)) { e.preventDefault(); accept(sel); return; }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !e.shiftKey)) { e.preventDefault(); close(); onRun?.(); }
  });
  ac.addEventListener('mousedown', (e) => { const it = e.target.closest('[data-i]'); if (it) { e.preventDefault(); accept(+it.dataset.i); } });

  return {
    get value() { return ta.value; },
    set value(v) { ta.value = v; paint(); },
    setSourceLabel(l) { label = l; paint(); },
    focus() { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); },
    textarea: ta,
  };
}

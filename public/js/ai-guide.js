// Builds a self-contained Markdown brief that can be pasted into an AI assistant,
// so it can write correct queries against this Converge instance.

const code = (s) => '`' + s + '`';

// What well-known metric families are, and the names worth showing as examples.
const FAMILIES = {
  node: { text: '主機的 CPU、記憶體、磁碟、網路、負載（node_exporter）', keys: ['node_cpu_seconds_total', 'node_memory_MemAvailable_bytes', 'node_memory_MemTotal_bytes', 'node_filesystem_avail_bytes', 'node_network_receive_bytes_total', 'node_load1'] },
  DCGM: { text: 'NVIDIA GPU 使用率、顯存、溫度、功耗（DCGM exporter）', keys: ['DCGM_FI_DEV_GPU_UTIL', 'DCGM_FI_DEV_FB_USED', 'DCGM_FI_DEV_GPU_TEMP', 'DCGM_FI_DEV_POWER_USAGE'] },
  nvidia: { text: 'NVIDIA GPU', keys: [] },
  vllm: { text: 'vLLM 推論服務：請求數、排隊、token 吞吐、延遲、KV cache', keys: ['vllm:num_requests_running', 'vllm:num_requests_waiting', 'vllm:generation_tokens_total', 'vllm:e2e_request_latency_seconds_bucket', 'vllm:gpu_cache_usage_perc', 'vllm:kv_cache_usage_perc'] },
  litellm: { text: 'LiteLLM 代理：請求數、失敗、花費、token、延遲', keys: ['litellm_requests_metric_total', 'litellm_llm_api_failed_requests_metric_total', 'litellm_spend_metric_total', 'litellm_total_tokens_total', 'litellm_request_total_latency_metric_bucket'] },
  container: { text: '容器的 CPU、記憶體、網路（cAdvisor）', keys: ['container_cpu_usage_seconds_total', 'container_memory_working_set_bytes'] },
  kube: { text: 'Kubernetes 物件狀態（kube-state-metrics）', keys: [] },
  up: { text: '抓取目標是否正常（1 正常、0 異常）', keys: ['up'] },
  scrape: { text: '每次抓取的耗時與樣本數', keys: [] },
  process: { text: '被抓取的程式本身的 CPU、記憶體、檔案描述子（不是整台主機）', keys: ['process_cpu_seconds_total', 'process_resident_memory_bytes'] },
  go: { text: 'Go 程式執行環境', keys: [] },
  python: { text: 'Python 程式執行環境', keys: [] },
  prometheus: { text: 'Prometheus 伺服器自身', keys: [] },
  promhttp: { text: 'Prometheus 用戶端函式庫自身', keys: [] },
};
const DOMAIN_ORDER = ['node', 'DCGM', 'nvidia', 'vllm', 'litellm', 'container', 'kube'];
const INFRA_ORDER = ['up', 'scrape', 'process', 'go', 'python', 'prometheus', 'promhttp'];

const familyOf = (name) => { const i = name.search(/[:_]/); return i > 0 ? name.slice(0, i) : name; };

/** Group one endpoint's metric names into families, most useful first. */
export function familiesOf(names) {
  const groups = new Map();
  for (const n of names) {
    const f = familyOf(n);
    if (!groups.has(f)) groups.set(f, []);
    groups.get(f).push(n);
  }
  const rank = (f) => (DOMAIN_ORDER.includes(f) ? DOMAIN_ORDER.indexOf(f) : INFRA_ORDER.includes(f) ? 1000 + INFRA_ORDER.indexOf(f) : 100);
  const list = [...groups].map(([name, members]) => {
    const info = FAMILIES[name];
    const keys = info ? info.keys.filter((k) => members.includes(k)) : [];
    const examples = (keys.length ? keys : members.slice().sort()).slice(0, keys.length ? 6 : 3);
    const label = members.length === 1 && members[0] === name ? name : `${members[0].slice(0, name.length + 1)}*`;
    return { name, label, count: members.length, text: info?.text || '', examples };
  });
  list.sort((a, b) => rank(a.name) - rank(b.name) || b.count - a.count || a.name.localeCompare(b.name));
  const main = list.filter((f) => f.count > 2 || FAMILIES[f.name]);
  const rest = list.filter((f) => !main.includes(f));
  return { main, rest };
}

const FS = 'fstype!~"tmpfs|overlay|squashfs|nsfs|ramfs"';
const NET = 'device!~"lo|veth.*|docker.*|br-.*|virbr.*"';

// Ready-made queries. Each is shown only when every metric in `needs` exists somewhere,
// and is pointed at exactly the endpoints that have those metrics.
const RECIPES = [
  { group: '主機（node_exporter）', title: 'CPU 使用率（%）', needs: ['node_cpu_seconds_total'], expr: (m, by) => `100 * (1 - avg by (${by('instance')}) (rate(${m('node_cpu_seconds_total', 'mode="idle"')}[5m])))` },
  { group: '主機（node_exporter）', title: '記憶體使用率（%）', needs: ['node_memory_MemAvailable_bytes', 'node_memory_MemTotal_bytes'], expr: (m) => `100 * (1 - ${m('node_memory_MemAvailable_bytes')} / ${m('node_memory_MemTotal_bytes')})` },
  { group: '主機（node_exporter）', title: '可用記憶體（bytes）', needs: ['node_memory_MemAvailable_bytes'], expr: (m) => m('node_memory_MemAvailable_bytes') },
  { group: '主機（node_exporter）', title: '磁碟使用率（%）', needs: ['node_filesystem_avail_bytes', 'node_filesystem_size_bytes'], expr: (m) => `100 * (1 - ${m('node_filesystem_avail_bytes', FS)} / ${m('node_filesystem_size_bytes', FS)})` },
  { group: '主機（node_exporter）', title: '網路接收（bytes/s）', needs: ['node_network_receive_bytes_total'], expr: (m) => `rate(${m('node_network_receive_bytes_total', NET)}[5m])` },
  { group: '主機（node_exporter）', title: '網路傳送（bytes/s）', needs: ['node_network_transmit_bytes_total'], expr: (m) => `rate(${m('node_network_transmit_bytes_total', NET)}[5m])` },
  { group: '主機（node_exporter）', title: '系統負載（1 分鐘平均）', needs: ['node_load1'], expr: (m) => m('node_load1') },
  { group: 'GPU（DCGM）', title: 'GPU 使用率（%）', needs: ['DCGM_FI_DEV_GPU_UTIL'], expr: (m) => m('DCGM_FI_DEV_GPU_UTIL') },
  { group: 'GPU（DCGM）', title: '顯存使用量（MiB）', needs: ['DCGM_FI_DEV_FB_USED'], expr: (m) => m('DCGM_FI_DEV_FB_USED') },
  { group: 'GPU（DCGM）', title: 'GPU 溫度（°C）', needs: ['DCGM_FI_DEV_GPU_TEMP'], expr: (m) => m('DCGM_FI_DEV_GPU_TEMP') },
  { group: 'GPU（DCGM）', title: 'GPU 功耗（W）', needs: ['DCGM_FI_DEV_POWER_USAGE'], expr: (m) => m('DCGM_FI_DEV_POWER_USAGE') },
  { group: 'vLLM', title: '執行中的請求', needs: ['vllm:num_requests_running'], expr: (m, by) => `sum by (${by('model_name')}) (${m('vllm:num_requests_running')})` },
  { group: 'vLLM', title: '排隊中的請求', needs: ['vllm:num_requests_waiting'], expr: (m, by) => `sum by (${by('model_name')}) (${m('vllm:num_requests_waiting')})` },
  { group: 'vLLM', title: '每秒生成 token', needs: ['vllm:generation_tokens_total'], expr: (m, by) => `sum by (${by('model_name')}) (rate(${m('vllm:generation_tokens_total')}[5m]))` },
  { group: 'vLLM', title: '每秒輸入 token', needs: ['vllm:prompt_tokens_total'], expr: (m, by) => `sum by (${by('model_name')}) (rate(${m('vllm:prompt_tokens_total')}[5m]))` },
  { group: 'vLLM', title: 'KV cache 使用率（0–1）', needs: ['vllm:gpu_cache_usage_perc'], expr: (m) => m('vllm:gpu_cache_usage_perc') },
  { group: 'vLLM', title: 'KV cache 使用率（0–1）', needs: ['vllm:kv_cache_usage_perc'], expr: (m) => m('vllm:kv_cache_usage_perc') },
  { group: 'vLLM', title: '端到端延遲 p95（秒）', needs: ['vllm:e2e_request_latency_seconds_bucket'], expr: (m, by) => `histogram_quantile(0.95, sum by (${by('le, model_name')}) (rate(${m('vllm:e2e_request_latency_seconds_bucket')}[5m])))` },
  { group: 'vLLM', title: '首 token 延遲 p95（秒）', needs: ['vllm:time_to_first_token_seconds_bucket'], expr: (m, by) => `histogram_quantile(0.95, sum by (${by('le, model_name')}) (rate(${m('vllm:time_to_first_token_seconds_bucket')}[5m])))` },
  { group: 'LiteLLM', title: '每秒請求數', needs: ['litellm_requests_metric_total'], expr: (m, by) => `sum by (${by('model')}) (rate(${m('litellm_requests_metric_total')}[5m]))` },
  { group: 'LiteLLM', title: '每秒失敗請求', needs: ['litellm_llm_api_failed_requests_metric_total'], expr: (m, by) => `sum by (${by('model')}) (rate(${m('litellm_llm_api_failed_requests_metric_total')}[5m]))` },
  { group: 'LiteLLM', title: '最近 24 小時花費', needs: ['litellm_spend_metric_total'], expr: (m, by) => `sum by (${by('model')}) (increase(${m('litellm_spend_metric_total')}[24h]))` },
  { group: 'LiteLLM', title: '每秒 token 數', needs: ['litellm_total_tokens_total'], expr: (m, by) => `sum by (${by('model')}) (rate(${m('litellm_total_tokens_total')}[5m]))` },
  { group: 'LiteLLM', title: '請求延遲 p95（秒）', needs: ['litellm_request_total_latency_metric_bucket'], expr: (m, by) => `histogram_quantile(0.95, sum by (${by('le, model')}) (rate(${m('litellm_request_total_latency_metric_bucket')}[5m])))` },
];

/** Build the recipes that apply to this catalog. */
function recipesFor(catalog, lab, inject) {
  const okEps = Object.entries(catalog).filter(([, c]) => c.ok);
  const out = [];
  for (const r of RECIPES) {
    const where = okEps.filter(([, c]) => r.needs.every((n) => c.set.has(n))).map(([name]) => name);
    if (!where.length) continue;
    let src = '';
    if (inject && where.length < okEps.length) {
      src = where.length === 1 ? `${lab}="${where[0]}"` : `${lab}=~"${where.map((n) => n.replace(/\./g, '\\\\.')).join('|')}"`;
    }
    const m = (name, extra = '') => { const inner = [extra, src].filter(Boolean).join(', '); return inner ? `${name}{${inner}}` : name; };
    const by = (extra) => (inject ? `${lab}, ${extra}` : extra);
    out.push({ ...r, where, query: r.expr(m, by) });
  }
  return out;
}

/**
 * catalog: { [endpointName]: { ok, error, names: string[] } } from each endpoint's
 * /api/v1/label/__name__/values. includeNames adds the full name lists.
 */
export function buildAiGuide({ url, settings, endpoints, catalog = null, includeNames = false }) {
  const lab = settings.sourceLabel;
  const inject = settings.injectSourceLabel;
  const eps = endpoints.filter((e) => e.enabled);
  const first = eps[0]?.name || 'prod';
  const second = eps[1]?.name || first;
  const tags = [...new Set(eps.flatMap((e) => e.tags))];
  const tag = tags[0];
  const q = (s) => s.replace(/'/g, "'\\''");

  const lines = [];
  const push = (...l) => lines.push(...l);

  push(
    '# Prometheus Converge 查詢說明',
    '',
    '請依照這份說明幫我查詢監控資料或撰寫 PromQL。',
    '',
    `Prometheus Converge 是放在多台 Prometheus 前面的查詢閘道。它提供與 Prometheus 相同的 HTTP API：一個查詢會同時送到多台 Prometheus，結果合併後回傳。`,
    '',
    '## 連線資訊',
    '',
    `- 基底網址：${url}`,
    `- API 與 Prometheus 相同，路徑接在基底網址後面，例如 ${code(url + '/api/v1/query')}`,
    '- 查詢 API 不需要權杖；若連不上，可能是網路或來源 IP 受到限制。',
  );
  if (inject) {
    push(`- 每條結果都會多一個標籤 ${code(lab)}，值是資料來源的端點名稱。原始 Prometheus 裡沒有這個標籤，它是 Converge 加上的。`);
  } else {
    push(`- 結果不會加上來源標籤；不同端點中標籤完全相同的時序只保留一條（高可用的成對 Prometheus）。`);
  }

  push('', `## 端點（目前啟用 ${eps.length} 個）`, '');
  if (eps.length) {
    push('| 名稱 | 群組標籤 | 說明 |', '| --- | --- | --- |');
    for (const e of eps) push(`| ${e.name} | ${e.tags.join(', ') || '—'} | ${(e.description || '—').replace(/\|/g, '\\|')} |`);
  } else {
    push('目前沒有啟用中的端點。');
  }

  let recipes = [];
  if (catalog) {
    for (const c of Object.values(catalog)) c.set = new Set(c.names || []);
    push('', '## 各端點有哪些指標', '', '同一種指標只存在於下面列出的端點。查詢某類資料（例如主機 CPU、記憶體）時，請先從這裡找出它在哪個端點。', '');
    for (const e of eps) {
      const c = catalog[e.name];
      if (!c) continue;
      if (!c.ok) { push(`### ${e.name}`, '', `目前讀不到這個端點的指標：${c.error || '連線失敗'}`, ''); continue; }
      const { main, rest } = familiesOf(c.names);
      push(`### ${e.name}（共 ${c.names.length} 個指標）`, '');
      for (const f of main) {
        push(`- ${code(f.label)}（${f.count} 個）${f.text ? `：${f.text}` : ''}。例：${f.examples.map(code).join('、')}`);
      }
      if (rest.length) push(`- 其他：${rest.flatMap((f) => f.examples).slice(0, 12).map(code).join('、')}${rest.length > 12 ? ' 等' : ''}`);
      push('');
    }
    recipes = recipesFor(catalog, lab, inject);
    if (recipes.length) {
      push('## 常用查詢（依目前存在的指標產生）', '', `下列查詢只使用確實存在的指標${inject ? `，${code(lab)} 篩選也已依指標所在的端點填好` : ''}，可以直接使用。分組用的標籤（例如 ${code('model')}、${code('model_name')}）若不存在，結果會合併成一條；不確定時先用 ${code('/api/v1/series')} 查看實際標籤。`, '');
      let group = '';
      for (const r of recipes) {
        if (r.group !== group) { group = r.group; push('', `**${group}**（${r.where.join('、')}）`, ''); }
        push(`- ${r.title}：${code(r.query)}`);
      }
    }
  }

  push(
    '',
    '## 可用的 API',
    '',
    'GET 與 POST（application/x-www-form-urlencoded）都可以。時間參數可用 Unix 秒數或 RFC 3339。',
    '',
    `- 即時查詢：${code('/api/v1/query')}，參數 ${code('query')}、${code('time')}（選填）`,
    `- 區間查詢：${code('/api/v1/query_range')}，參數 ${code('query')}、${code('start')}、${code('end')}、${code('step')}（例如 ${code('60')} 或 ${code('1m')}；每條時序最多 11000 點）`,
    `- 時序清單：${code('/api/v1/series')}，參數 ${code('match[]')}、${code('start')}、${code('end')}`,
    `- 所有標籤名稱：${code('/api/v1/labels')}`,
    `- 某標籤的所有值：${code('/api/v1/label/<名稱>/values')}；指標名稱清單用 ${code('/api/v1/label/__name__/values')}${inject ? `；端點清單用 ${code(`/api/v1/label/${lab}/values`)}` : ''}`,
    `- 某個端點有哪些指標：${code('/api/v1/label/__name__/values?converge_endpoints=<端點名稱>')}`,
    `- 指標說明（型別、單位、說明文字）：${code('/api/v1/metadata')}`,
    `- 抓取目標、告警、規則：${code('/api/v1/targets')}、${code('/api/v1/alerts')}、${code('/api/v1/rules')}`,
    '',
    '## 只查詢部分端點',
    '',
  );
  if (inject) {
    push(`1. 在 PromQL 選擇器中寫 ${code(lab)}，查詢就只會送到符合的端點，支援 ${code('=')}、${code('!=')}、${code('=~')}、${code('!~')}：${code(`up{${lab}="${first}"}`)}、${code(`up{${lab}=~"${eps.map((e) => e.name).slice(0, 2).join('|') || first}"}`)}`);
  }
  push(
    `${inject ? 2 : 1}. 依群組標籤：把路徑改成 ${code(`/g/<群組標籤>/api/v1/...`)}${tag ? `，例如 ${code(`${url}/g/${tag}/api/v1/query`)}` : ''}`,
    `${inject ? 3 : 2}. 加參數 ${code('converge_endpoints=名稱1,名稱2')}，或標頭 ${code('X-Converge-Endpoints: 名稱1,名稱2')}`,
    `${inject ? 4 : 3}. 直通單一端點：${code(`/p/<名稱>/...`)} 會原封不動轉送給那台 Prometheus，結果不加來源標籤，例如 ${code(`${url}/p/${first}/api/v1/query`)}`,
    '',
    '## 撰寫查詢時務必遵守',
    '',
    `- **聚合在每台 Prometheus 各自計算。** ${code('sum(rate(<某個計數器>[5m]))')} 會得到每個端點各一條${inject ? `（各帶 ${code(lab)} 標籤）` : ''}，不是全部加總成一條。要整體總和時，取回結果後自行把各條加總。`,
    `- **${code('topk')}、${code('quantile')}、${code('avg')} 這類函式也一樣是每台各自計算**；例如 ${code('topk(5, ...)')} 會得到每個端點各 5 條。全域排名或平均要取回後自行計算（平均需要分別查 sum 與 count）。`,
    `- **不支援跨端點的運算。** 例如把 ${code(first)} 的指標除以 ${code(second)} 的指標，要拆成兩次查詢，再自行計算。`,
  );
  if (inject) {
    push(
      `- ${code(lab)} 只能寫在選擇器的大括號裡用來篩選端點，或用在 ${code(`by (${lab})`)}／${code(`without (${lab})`)}。不要在 ${code('label_replace')}、${code('label_join')} 或二元運算的 ${code('on()')}／${code('ignoring()')} 中引用它，因為各台 Prometheus 計算時這個標籤還不存在。`,
      `- 想看各端點分開的數字時，直接寫 ${code(`sum by (${lab}) (...)`)} 或 ${code(`sum(...)`)} 都可以，結果一樣是每個端點一條。`,
    );
  }
  push(
    '- 純量結果（例如 `scalar(...)` 或 `1+1`）只會取其中一個端點的值。',
    '',
    '## 回應格式',
    '',
    '與 Prometheus 相同：',
    '',
    '```json',
    `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"__name__":"up","job":"node"${inject ? `,"${lab}":"${first}"` : ''}},"value":[1734400000,"1"]}]},"warnings":["[某端點] 錯誤原因"]}`,
    '```',
    '',
    `- 有 ${code('warnings')} 時代表部分端點失敗，結果不完整；回答時請提醒我是哪些端點失敗。`,
    `- HTTP 400 且 ${code('errorType')} 為 ${code('bad_data')} 代表 PromQL 寫錯，請修正後重試。`,
    `- HTTP 502 代表所有端點都無法回應${settings.partialResponse ? '' : '，或有任一端點失敗（此部署不允許部分結果）'}。`,
    '',
    '## 範例',
    '',
    '```bash',
    `# 每台 Prometheus 的抓取目標狀態`,
    `curl -s '${url}/api/v1/query' --data-urlencode 'query=up'`,
    '',
  );
  if (inject) {
    push(
      `# 只查 ${first}`,
      `curl -s '${url}/api/v1/query' --data-urlencode '${q(`query=up{${lab}="${first}"} == 0`)}'`,
      '',
      `# 各端點異常的抓取目標數`,
      `curl -s '${url}/api/v1/query' --data-urlencode '${q(`query=count by (${lab}, job) (up == 0)`)}'`,
      '',
    );
  }
  push(
    `# 最近一小時，每 5 分鐘一點${recipes[0] ? `：${recipes[0].title}` : ''}`,
    `curl -s '${url}/api/v1/query_range' --data-urlencode '${q(`query=${recipes[0]?.query || 'up'}`)}' --data-urlencode "start=$(($(date +%s)-3600))" --data-urlencode "end=$(date +%s)" --data-urlencode 'step=300'`,
    '',
    `# 不確定有哪些指標時，先列出指標名稱`,
    `curl -s '${url}/api/v1/label/__name__/values'`,
    '```',
  );

  if (catalog && includeNames) {
    const LIMIT = 1500;
    push('', '## 完整指標名稱（依端點）');
    for (const e of eps) {
      const c = catalog[e.name];
      if (!c?.ok || !c.names.length) continue;
      const names = c.names.slice().sort();
      push('', `### ${e.name}${names.length > LIMIT ? `（共 ${names.length} 個，列出前 ${LIMIT} 個）` : ''}`, '', '```text', names.slice(0, LIMIT).join('\n'), '```');
    }
  }
  return lines.join('\n') + '\n';
}

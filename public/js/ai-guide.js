// Builds a self-contained Markdown brief that can be pasted into an AI assistant,
// so it can write correct queries against this Converge instance.

const code = (s) => '`' + s + '`';

export function buildAiGuide({ url, settings, endpoints, metrics = null }) {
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
    `- **聚合在每台 Prometheus 各自計算。** ${code('sum(rate(http_requests_total[5m]))')} 會得到每個端點各一條${inject ? `（各帶 ${code(lab)} 標籤）` : ''}，不是全部加總成一條。要整體總和時，取回結果後自行把各條加總。`,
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
    `# 最近一小時，每 5 分鐘一點`,
    `curl -s '${url}/api/v1/query_range' --data-urlencode 'query=sum(rate(http_requests_total[5m]))' --data-urlencode "start=$(($(date +%s)-3600))" --data-urlencode "end=$(date +%s)" --data-urlencode 'step=300'`,
    '',
    `# 不確定有哪些指標時，先列出指標名稱`,
    `curl -s '${url}/api/v1/label/__name__/values'`,
    '```',
  );

  if (metrics?.length) {
    const LIMIT = 400;
    push('', `## 可用的指標名稱（共 ${metrics.length} 個${metrics.length > LIMIT ? `，以下列出前 ${LIMIT} 個` : ''}）`, '', '```text', metrics.slice(0, LIMIT).join('\n'), '```');
  }
  return lines.join('\n') + '\n';
}

# Prometheus Converge

**多台 Prometheus，一個網址。**

Converge 是一個放在多台 Prometheus 前面的查詢閘道。Grafana 或任何支援 Prometheus API 的工具只要接一個網址，查詢就會同時送到所有設定好的端點，結果合併後回傳，並自動加上 `source` 標籤標示每條資料來自哪一台。

它也附帶一個網頁主控台，可以用介面新增端點、測試連線、下 PromQL 查詢、查看各端點的健康狀態。

- 不需要安裝任何套件：只要 Node.js 20 以上（零 npm 相依）
- 單一程序，設定存在一個 JSON 檔
- 相容 Prometheus HTTP API（`/api/v1/query`、`query_range`、`series`、`labels`、`label/<name>/values`、`metadata`、`targets`、`rules`、`alerts`、`query_exemplars`、`status/buildinfo`）

## 快速開始

```bash
npm start
```

打開 <http://localhost:9095/>，在「端點」頁新增你的 Prometheus，測試連線後儲存。

想先看效果，可以跑內建的示範：四台假的 Prometheus（一台很慢、一台需要帳密、一台有異常目標）加上一個連不到的位址：

```bash
npm run demo
```

### 用環境變數預先帶入端點

```bash
CONVERGE_ENDPOINTS="prod-tw=http://10.0.0.5:9090,prod-jp=http://10.1.0.5:9090" npm start
```

只在設定檔還沒有任何端點時生效。

### Docker

```bash
docker build -t prometheus-converge .
```

```bash
docker run -d -p 9095:9095 -v converge-data:/data -e CONVERGE_ADMIN_TOKEN=換成你的權杖 prometheus-converge
```

### 放在既有網站的子路徑（nginx）

主控台與 API 都使用相對路徑，可以放在例如 `https://example.com/converge/` 底下。nginx 必須去掉 `/converge` 前綴再轉給 Converge（`proxy_pass http://127.0.0.1:9095/;` 結尾的 `/` 不能省略），並把 `/converge` 轉址到 `/converge/`。完整範例見 [deploy/nginx-subpath.conf](deploy/nginx-subpath.conf)。

此時 Grafana 的資料來源網址填 `https://example.com/converge`。

## 給 AI 的查詢說明

主控台「接入與設定」頁的「給 AI 的查詢說明」會依目前設定產生一份 Markdown：統一入口網址、端點與群組標籤、可用的 API、如何只查部分端點、撰寫查詢的限制、回應格式、curl 範例，並可附上指標名稱清單。按「複製說明」後貼給 ChatGPT、Claude 等 AI 助理，它就能直接幫你寫出可用的查詢。內容不含端點的實際網址與密碼。

## 接到 Grafana

1. Grafana → Connections → Data sources → Add data source → Prometheus
2. Prometheus server URL 填 `http://<converge 主機>:9095`
3. Save & test

做端點下拉選單：新增變數，查詢填 `label_values(source)`，面板中寫 `up{source=~"$source"}`。

## 指定要查哪些端點

| 方式 | 範例 | 說明 |
| --- | --- | --- |
| 預設 | `/api/v1/query` | 送到所有啟用中的端點 |
| PromQL 中指定 | `up{source="prod-tw"}` | Converge 會把 `source` 比對從查詢中拿掉，只送到符合的端點。支援 `=`、`!=`、`=~`、`!~` |
| 群組標籤 | `/g/prod/api/v1/query` | 只送到帶有 `prod` 標籤的端點，適合每個環境一個 Grafana 資料來源 |
| 參數或標頭 | `?converge_endpoints=a,b`、`X-Converge-Endpoints: a,b` | 可放進 Grafana 的 Custom query parameters |
| 直通單一端點 | `/p/prod-tw/...` | 原封不動轉送，並自動帶上該端點的驗證資訊（例如 `/p/prod-tw/federate`） |

## 合併規則

- **向量／矩陣**：各端點的時序串在一起，每條加上 `source="<端點名稱>"`。
- **關閉來源標籤時**：標籤完全相同的時序只保留第一條，可用於高可用的成對 Prometheus。
- **純量**：無法合併，回傳第一個端點的值並附上警告。
- **部分失敗**：預設仍回傳成功端點的資料，失敗的端點列在 `warnings`（Grafana 會顯示）。可在設定中改為任一失敗即整體失敗。
- **PromQL 語法錯誤**：所有端點都回 400 時，原樣回傳 400 與錯誤訊息。

### 限制

Converge 不是查詢引擎。聚合運算在每台 Prometheus 上各自完成：`sum(rate(x[5m]))` 會得到每個端點各一條，而不是全部加總成一條。需要跨端點的總和時，在 Grafana 用 Transform，或改用 `sum by (source)` 後再加總。跨端點的二元運算（例如 A 端點的指標除以 B 端點的指標）也不支援。

## 設定

| 環境變數 | 預設 | 說明 |
| --- | --- | --- |
| `PORT` | `9095` | 監聽埠 |
| `HOST` | `0.0.0.0` | 監聽位址 |
| `CONVERGE_CONFIG` | `./data/config.json` | 設定檔位置（權限 600） |
| `CONVERGE_ADMIN_TOKEN` | 未設定 | 設定後，主控台與管理 API 需要這個權杖。查詢 API（`/api/v1`）不受影響 |
| `CONVERGE_ENDPOINTS` | 未設定 | 首次啟動時帶入的端點，格式 `name=url,name2=url2` |
| `CONVERGE_LOG` | 未設定 | 設為 `1` 時輸出每個請求的紀錄 |

主控台「接入與設定」頁可調整：來源標籤名稱、是否加上來源標籤、是否允許部分結果、查詢逾時、健康檢查間隔與緩慢門檻；也可匯出／匯入設定（匯出不含密碼與 Token）。

## 監控 Converge 自己

`/metrics` 提供：

- `converge_upstream_requests_total{endpoint,outcome}`
- `converge_upstream_request_duration_seconds{endpoint}`（histogram）
- `converge_endpoint_up{endpoint}`、`converge_endpoint_probe_seconds{endpoint}`
- `converge_http_requests_total{route,code}`

`/-/healthy` 與 `/-/ready` 可給負載平衡器或 Kubernetes 使用。

## 安全

- 端點的密碼、Token 與名稱含 auth／token／key／secret 的標頭，不會從管理 API 回傳（以 `••••••` 顯示）。
- 未設定 `CONVERGE_ADMIN_TOKEN` 時，任何能連到主控台的人都能修改端點。對外開放前請務必設定，或放在反向代理的驗證之後。
- 網頁字型由 Google Fonts 載入；在無外網環境會自動改用系統字型，功能不受影響。

## 開發

```bash
npm test
```

```
src/
  server.js     HTTP 伺服器、路由、管理 API
  gateway.js    分流與合併
  merge.js      各 API 的合併規則
  promql.js     從 PromQL 取出 source 比對並決定路由
  upstream.js   對單一端點的 HTTP 用戶端（驗證、TLS、逾時、gzip）
  health.js     健康檢查與連線測試
  metrics.js    /metrics
  config.js     設定檔存取與驗證
public/         主控台（原生 ES modules，不需建置）
tools/          假 Prometheus 與示範腳本
test/           node:test 測試
```

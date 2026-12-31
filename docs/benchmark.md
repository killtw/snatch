# Snatch Phase 0 效能基準

這組基準重現 [#26 Phase 0](https://github.com/killtw/snatch/issues/26) 的 Node.js 工作負載。用同一台機器和同一組 fixtures 比對後續 Rust 實作。

## 重跑

在 macOS 或 Linux 的專案根目錄執行。Linux 需要 Playwright Chromium 的系統套件和 procps 的 `ps`。

```sh
devbox install
devbox shell
pnpm install --frozen-lockfile
PLAYWRIGHT_BROWSERS_PATH=0 pnpm --filter @snatch/ingest exec playwright-core install chromium --only-shell
pnpm --silent benchmark > benchmark.json
```

Linux 缺少 Chromium 系統套件時，依 Playwright 支援的發行版執行 `pnpm --filter @snatch/ingest exec playwright-core install-deps chromium`。程式從 worktree 的套件目錄載入 Chromium。`pnpm benchmark` 會依序建置 ingest 和 API，再執行 runner。要用相同建置重測，可直接執行 `node scripts/benchmark.mjs`。

runner 在 loopback 隨機連接埠啟動 HTTP fixture、API 和 Playwright Chromium server。API child 載入專案的 HTTP 路由、SQLite migrations 和背景 worker。每輪使用全新的合成帳號與 SQLite，子行程使用明確設定的環境。runner 結束時清理子行程、fixture 和暫存目錄。每個場景以 90 秒為限。任何驗證、逾時或清理失敗都會以狀態碼 1 結束，JSON 中的 `ok` 會是 `false`。

## 場景

| 場景 | 工作負載與驗證 |
| --- | --- |
| `idle` | 閒置 5 秒。驗證健康檢查、空的項目與 RSS 排程，以及零 fixture 請求。 |
| `feeds-first` | 用 OPML 匯入 120 個 feeds。核對每個 feed 收到一次 200，並讀回 120 個不同項目。 |
| `feeds-304` | 只在暫存 SQLite 將排程設為到期。核對 120 個 feeds 帶相符的 ETag 與 Last-Modified 驗證標頭、收到 304、完成重排，且項目 ID 維持一致。 |
| `batch-full-text` | 分批透過 API 排入 120 筆 RSS 全文工作。核對每篇只需一次靜態 HTTP 取得，並比對存入的 HTML 與 Markdown。 |
| `dynamic-pages` | 將 12 個原始文件沒有正文的頁面加入 API。核對 Chromium 載入各頁的 JavaScript，並比對擷取後的 HTML 與 Markdown。 |
| `concurrent-reads` | 8 個並行客戶端各交替讀取清單與單篇詳情 15 次，共 240 次請求。逐次核對清單與可讀的全文。 |

## JSON 欄位

- `wallMs` 是場景操作到最後一次驗證的總時間，單位為毫秒。啟動、建置及清理在場景之外。
- `queueCompletion` 記錄開始送出單筆工作請求至首次觀測到 SQLite 已完成的時間。兩個 RSS 場景從匯入或重排操作開始。這段時間包含排隊與實際執行，也有約 50 ms 的輪詢間隔。閒置和純讀取沒有佇列樣本。
- `api` 包含指定 API 操作從送出請求到解析 JSON 的時間。全文及動態頁的詳情驗證請求只納入 `wallMs`。P50、P95 採最近排名法，無樣本時為 `null`。
- `cpuMs` 是每個行程樹的 CPU 毫秒估計值。`peakRssBytes` 是每次取樣的最大 RSS，單位為 bytes。`app` 是 API 與 worker，`chromium` 是 Chromium 行程樹，`playwright` 是 Playwright server。`combined` 的 RSS 先加總同一份 `ps` 快照中的三組行程，再取最大值。`samples` 為取樣次數。
- `expected`、`completed`、`failed` 與 `successRate` 用場景的工作單位計數。未完成驗證的工作會算進 `failed`，成功率介於 0 和 1。

取樣約每隔 50 ms，另在場景前後各取一份快照。短命行程或取樣間的 RSS 尖峰可能漏測。Linux `ps` 的 CPU 時間通常以秒為解析度。RSS 加總會重複計入共用頁面。runner、fixture 和取樣工具自身的資源不列入合計。

## Node.js 基準結果

以 Mac16,10（arm64，10 個邏輯核心，Darwin 27.2.0）、Node.js 24.24.0 和 Playwright 1.66.0 原生執行 5 輪。每輪啟動時的 1 分鐘 load average 介於 2.6 至 3.4。所有場景在 5 輪均為 100% 成功。表格列中位數與最小至最大值。

| 場景 | 每輪驗證數 | 總時間（ms） | 佇列 P95（ms） | API P95（ms） |
| --- | ---: | ---: | ---: | ---: |
| idle | 1 | 5007.3 (5003.2 至 5007.6) | 無樣本 | 4.9 (2.6 至 5.5) |
| feeds-first | 120 | 2607.8 (2555.9 至 2616.7) | 2553.1 (2497.2 至 2558.6) | 6.7 (6.6 至 8.4) |
| feeds-304 | 120 | 1534.9 (1480.8 至 1537.1) | 1478.0 (1475.3 至 1480.3) | 5.6 (4.7 至 6.6) |
| batch-full-text | 120 | 7471.3 (7415.6 至 7542.9) | 7340.8 (7290.0 至 7399.2) | 8.6 (8.2 至 10.8) |
| dynamic-pages | 12 | 1305.4 (1246.1 至 1451.3) | 1297.2 (1239.7 至 1445.1) | 4.9 (4.7 至 6.7) |
| concurrent-reads | 240 | 111.6 (98.9 至 124.8) | 無樣本 | 6.4 (5.3 至 6.9) |

CPU 時間（ms）

| 場景 | App | Chromium | Playwright | 合計 |
| --- | ---: | ---: | ---: | ---: |
| idle | 10.0 (0.0 至 10.0) | 0.0 (0.0 至 0.0) | 0.0 (0.0 至 0.0) | 10.0 (0.0 至 10.0) |
| feeds-first | 290.0 (260.0 至 290.0) | 0.0 (0.0 至 0.0) | 30.0 (20.0 至 30.0) | 310.0 (280.0 至 320.0) |
| feeds-304 | 180.0 (170.0 至 180.0) | 0.0 (0.0 至 0.0) | 40.0 (30.0 至 40.0) | 210.0 (210.0 至 220.0) |
| batch-full-text | 1310.0 (1270.0 至 1370.0) | 0.0 (0.0 至 0.0) | 0.0 (0.0 至 0.0) | 1310.0 (1270.0 至 1370.0) |
| dynamic-pages | 350.0 (340.0 至 370.0) | 620.0 (250.0 至 670.0) | 150.0 (140.0 至 170.0) | 1160.0 (740.0 至 1180.0) |
| concurrent-reads | 180.0 (160.0 至 180.0) | 0.0 (0.0 至 0.0) | 0.0 (0.0 至 0.0) | 180.0 (160.0 至 180.0) |

峰值 RSS（MiB）

| 場景 | App | Chromium | Playwright | 合計 |
| --- | ---: | ---: | ---: | ---: |
| idle | 256.1 (255.7 至 256.4) | 146.3 (146.2 至 146.4) | 118.2 (118.1 至 118.4) | 520.5 (520.2 至 521.0) |
| feeds-first | 274.7 (256.8 至 275.2) | 146.2 (146.2 至 146.3) | 118.2 (118.1 至 118.4) | 532.8 (521.4 至 535.6) |
| feeds-304 | 289.8 (249.0 至 290.2) | 146.2 (139.3 至 146.3) | 103.9 (99.5 至 105.7) | 538.0 (487.4 至 538.6) |
| batch-full-text | 432.7 (403.7 至 457.2) | 146.2 (139.3 至 146.3) | 102.1 (99.1 至 102.7) | 652.0 (611.7 至 706.0) |
| dynamic-pages | 458.1 (436.9 至 488.7) | 261.2 (179.5 至 271.0) | 99.7 (82.4 至 110.2) | 789.1 (778.4 至 818.0) |
| concurrent-reads | 479.8 (442.3 至 507.9) | 169.7 (168.0 至 179.5) | 99.7 (82.4 至 110.2) | 758.6 (692.7 至 797.6) |

各場景沿用上一場景之後的行程與資料庫。全文擷取的總時間包含 worker 起跑前的等待。這些數字用於重跑同一組工作負載，目前尚未做瓶頸剖析。

## 遷移期間的資源預算

比較版本時，在同一台基準主機交錯執行兩版各五輪，沿用相同的 Chromium、場景順序與工作量。每輪都要通過全部驗證。以下初始預算取五輪觀測上限向上取整，供人工檢查各版的五輪中位數。

- 閒置時 App 峰值 RSS 上限為 260 MiB。
- 120 篇全文的 App CPU 時間上限為 1,400 ms，App 峰值 RSS 上限為 460 MiB，佇列完成時間 P95 上限為 7,400 ms。
- 動態頁面的同步合計峰值 RSS 上限為 820 MiB。
- 240 次並行讀取的 API P95 上限為 7 ms。

超出預算時先核對負載和各輪範圍，再重測並記錄原因。更換平台時先重跑 Node.js 基準。Linux 的秒級 CPU 取樣只適合觀察較長的工作。

## Docker 映像大小

Docker 可用時，在相同平台建置兩個 targets，再讀取 Docker 的映像大小。`.Size` 以 bytes 計，兩個映像的總和包含各自計入的共用 layers。

```sh
docker build --target app -t snatch-benchmark-app .
docker build --target browser -t snatch-benchmark-browser .
docker image inspect snatch-benchmark-app snatch-benchmark-browser \
  --format '{{join .RepoTags ","}} {{.Os}}/{{.Architecture}} {{.Size}}'
```

基準主機沒有 Docker，映像大小待量。GitHub Actions 的 Phase 1 工作流程會在建置後將兩個映像的大小寫入工作摘要。

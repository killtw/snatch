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

取樣約每隔 50 ms，並在場景前後各取一份快照。Linux 從 `/proc/<pid>/stat` 讀取 user 與 system CPU ticks，依 `getconf CLK_TCK` 換算成毫秒。macOS 使用 `ps` 的 CPU 時間。短命行程和取樣間的 RSS 尖峰可能漏測。RSS 加總會重複計入共用頁面。計量範圍排除 runner、fixture 和取樣工具。

## Phase 6d 原生 Rust API 比對

在 GitHub Actions 的 `Core reader` workflow 查看 `verify` job summary，或下載同一次執行的 `snatch-api-benchmark` artifact。Artifact 的 `summary.md` 與 job summary 的基準摘要相同。`runner.json` 記錄 commit SHA、runner image、Chromium 和 Rust 工具鏈版本。`node-1.json` 到 `node-5.json` 與 `rust-1.json` 到 `rust-5.json` 包含每輪的 `backend`、`chromiumMode`、起始負載和各場景數據。基準失敗時，workflow 仍上傳已產生的報告。

使用 Node.js 24 從報告目錄重新產生摘要。此指令只讀 JSON。

```sh
node scripts/benchmark-summary.mjs /path/to/snatch-api-benchmark > summary.md
```

摘要要求兩版各五份報告都通過六個場景的驗證。報告缺漏、無效或失敗時，摘要會列出問題檔名並以狀態碼 1 結束。有效的摘要逐場景列出成功率、總時間、App CPU、App 與合計峰值 RSS，以及適用的 API 和佇列 P95。每個數值是五輪的中位數，括號列最小值和最大值。P95 先在各輪計算，再彙總五輪。

Ubuntu runner 重用 #75 的 release API 執行檔、完整 Chromium 和 AppArmor profile。依序執行 Node、Rust，再重複四次。每輪啟動同一組 loopback fixtures，並建立獨立的暫存 SQLite 和合成帳號。Node 以 production 模式執行既有的 TypeScript 正文擷取、feed parser 和傳輸。Node RSS 預設使用全域 4、每主機 2 個並行名額，Rust RSS 使用序列輪詢。兩版各自的排程和退避時間包含在佇列延遲內。

兩版使用同一個 Chromium executable。Node 預先啟動 Playwright server，整輪共用 Chromium。Rust 每個動態擷取工作透過 `unshare` 啟動隔離 Chromium，啟動與關閉成本包含在場景內。Rust 的 `app` 只計 API 主行程及其中的 worker threads，`chromium` 計入快照中仍屬於 API 的子行程，包括 `unshare` 和瀏覽器，`playwright` 為 `null`。已離開該行程樹或在快照間結束的 Chromium 子行程可能漏計，尤其是 Rust 的短命行程。`combined` 仍是可觀測行程的 CPU 與同步取樣 RSS。

在有 #75 隔離設定的 Linux runner 上重跑時，先依「重跑」一節建置 Node API，再使用已建置的 release Rust API 與完整 Chromium。將範例路徑換成 AppArmor profile 指定的 API 路徑和 Playwright 安裝的 Chromium 路徑。

```sh
api_bin=/absolute/path/to/snatch-chromium-api-test-bin
chromium=/absolute/path/to/chrome
for round in 1 2 3 4 5; do
  env -i PATH="$PATH" SNATCH_TEST_CHROMIUM="$chromium" \
    node scripts/benchmark.mjs > "node-$round.json" || break
  env -i PATH="$PATH" SNATCH_TEST_CHROMIUM="$chromium" SNATCH_RUST_API_BINARY="$api_bin" \
    node scripts/benchmark.mjs > "rust-$round.json" || break
done
```

跑完後，將目前目錄 `.` 傳給摘要工具。用同一次執行的 Node 和 Rust 數據比較兩版，並以 `combined` 檢查包含瀏覽器的資源開銷。摘要並列[遷移期間的資源預算](#遷移期間的資源預算)和兩版中位數。Phase 0 預算來自 macOS arm64，CI 在 Linux hosted runner 執行，硬體和行程取樣方式不同。預算供人工參考。Workflow 以正確性為通過條件。

## Phase 6l 六個場景的實測結果

在同一台 Ubuntu runner 交替執行 Node 與 Rust，各跑五輪。六個場景每輪成功率均為 100%。表內數字為五輪中位數，P95 先在每輪計算。時間單位為 ms，峰值 RSS 單位為 MiB。App CPU 只計入應用程式，合計 RSS 包含瀏覽器相關程序。[#83 執行紀錄與原始報告](https://github.com/killtw/snatch/actions/runs/53084701633)

| 場景 | 後端 | 耗時 (ms) | App CPU (ms) | App RSS (MiB) | 合計 RSS (MiB) | API P95 (ms) | 佇列 P95 (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| idle | node | 5006.00 | 10.00 | 245.51 | 976.54 | 5.28 | N/A |
| idle | rust | 5003.39 | 10.00 | 21.36 | 21.36 | 2.78 | N/A |
| feeds-first | node | 2347.71 | 580.00 | 263.43 | 989.81 | 12.40 | 2291.86 |
| feeds-first | rust | 1393.19 | 220.00 | 26.11 | 26.11 | 6.45 | 1374.12 |
| feeds-304 | node | 1176.54 | 280.00 | 268.46 | 985.95 | 8.44 | 1168.19 |
| feeds-304 | rust | 1425.62 | 160.00 | 26.57 | 26.57 | 5.11 | 1412.02 |
| batch-full-text | node | 8478.83 | 2400.00 | 451.53 | 1166.45 | 23.88 | 8225.82 |
| batch-full-text | rust | 1649.77 | 1080.00 | 34.38 | 34.38 | 95.51 | 1334.69 |
| dynamic-pages | node | 2618.29 | 730.00 | 486.92 | 1654.50 | 13.86 | 2601.30 |
| dynamic-pages | rust | 4781.83 | 220.00 | 37.86 | 1311.05 | 71.00 | 4727.00 |
| concurrent-reads | node | 297.22 | 400.00 | 504.16 | 1302.62 | 15.59 | N/A |
| concurrent-reads | rust | 148.35 | 230.00 | 37.88 | 37.88 | 8.46 | N/A |

批次擷取 120 篇全文時，Rust 較快完成佇列工作，佇列 P95 從 Node 的 8.23 秒降至 1.33 秒。送出擷取要求的 API P95 從 23.88 ms 升至 95.51 ms，約為 Node 的 4 倍。動態頁面新增連結的 API P95 也從 13.86 ms 升至 71.00 ms。這兩個場景的 API 計時只涵蓋送出工作的 POST 請求，讀取結果的驗證時間另計。定位延遲來源還需要量測請求處理各階段的耗時。

Rust 在 304 更新和動態頁面花費較長時間。解讀這兩項時，需考慮 Rust RSS 使用序列輪詢，且每次動態擷取都啟動獨立瀏覽器。

對照 Phase 0 的六項 macOS 參考預算，Rust 有四項達標，Node 有兩項達標。兩版都超出動態頁面合計峰值 RSS（820 MiB）和並行閱讀 API P95（7 ms）的預算。Node 另有批次全文擷取的 App CPU 時間和佇列 P95 超出預算。

比較移除 Chromium 啟動頁前後的兩次 CI，runner 環境與取樣時點都可能影響峰值 RSS 和耗時。Rust 動態頁面合計峰值 RSS 中位數從 1462.34 降至 1311.05 MiB，降幅 10.3%。Rust 耗時從 9.18 秒降至 4.78 秒，Node 同期也從 3.43 秒降至 2.62 秒。[#82 啟動頁調整前的報告](https://github.com/killtw/snatch/actions/runs/53084395513)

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

GitHub Actions 在建置後用 `docker image inspect` 將映像 tag、平台與 `.Size` 寫入 job summary。`verify` job 記錄 Node 的 `snatch-app:latest` 和 `snatch-browser:latest`。`rust-container` job 記錄 Rust 的 `snatch-rust-app:ci` 和 `snatch-rust-chromium:ci`。

## Phase 1 Rust 正文擷取

在 Devbox shell 內執行下列指令。macOS 需要 Command Line Tools，Linux 需要 C linker。`pnpm build:rust-extractor` 會用鎖定的 Rust 工具鏈建置本機平台的 release Node-API 模組。

```sh
pnpm build:rust-extractor
pnpm --filter @snatch/ingest build
pnpm --filter @snatch/api build
addon="$PWD/packages/article-extractor/target/release/snatch_article.node"
for round in 1 2 3 4 5; do
  env -u SNATCH_RUST_EXTRACTOR node scripts/benchmark.mjs > "benchmark-typescript-$round.json" || break
  SNATCH_RUST_EXTRACTOR="$addon" node scripts/benchmark.mjs > "benchmark-rust-$round.json" || break
done
```

API 啟動時讀取 `SNATCH_RUST_EXTRACTOR`。設定值須為可信任的 `.node` 絕對路徑。解除設定並重啟 API 即可回到 TypeScript。模組載入失敗會中止啟動，執行失敗會記錄錯誤並交由既有工作重試機制處理。若靜態頁的擷取結果只有標題，ingest 仍會嘗試 Chromium，渲染後的 HTML 也交給已選定的擷取器。`sanitizeContent` 的呼叫者繼續使用 TypeScript。

`packages/article-extractor` 的 `extract_article(&str, &Url)` 接收解碼後的 HTML 和最終 URL。預設可當 Rust library 使用，`node` feature 提供 Node-API 入口。HTTP 位元組仍由 ingest 根據 BOM、HTTP charset、HTML meta charset 或預設編碼解碼。benchmark 的 JSON 會標示 `extractor`，Rust 在 App 行程內執行，CPU 與 RSS 都計入 `app` 和 `combined`。

### 輸出差異

兩版 ingest 使用同一組合成中英文文章與本機 Chromium 測試。測試核對標題、正文、相對連結、圖片、表格內容、程式碼與安全過濾。Rust library 測試另涵蓋 5 MiB 輸入和輸出限制、35,000 元素上限、深層巢狀和表格轉換的擴張上限。

| 項目 | 觀察 |
| --- | --- |
| 標題和正文 | 合成文章保留標題和正文。正文候選和 HTML wrapper 由各自的 Readability 實作決定。 |
| 連結和圖片 | 兩版以最終 URL 解析相對位置，忽略頁面提供的 `<base>`，移除非 HTTP(S) 及含帳密的 URL。安全屬性和屬性順序可能不同。 |
| 程式碼和字面 HTML | 測試中的程式碼保留縮排和內含的波浪線。Turndown 用 HTML 實體表示字面標籤，htmd 用 Markdown 反斜線。 |
| 表格 | 兩版 HTML 保留表格和儲存格。Turndown 的 Markdown 攤平表格內容，htmd 對測試中有表頭的簡單表格產生 GFM 表格。複雜表格的 Markdown 版面可能改變。 |
| 限制 | Rust 提早拒絕深層巢狀和預估轉換過大的不規則表格。解碼後的 UTF-8 也受 5 MiB 限制。超限時回傳無正文結果。 |

### Release 量測

以 `d1caa399d872be362067cf3ff3be620e4376f1c4` 的程式執行。主機是 Mac16,10，arm64，10 個邏輯核心，Darwin 27.2.0。兩版使用 Node.js 24.24.0 和 Playwright 1.66.0，Rust 使用 rustc 1.101.0 release。先建置，再交錯執行 TypeScript 和 Rust 各五輪，使用同一組 Phase 0 場景。各輪起始的 1 分鐘 load average 為 2.1 至 5.8。全部十輪均通過六個場景的驗證，共驗證 6,130 個工作單位，失敗數為 0。120 篇全文各只向 fixture 取一次，動態頁面也查驗 JavaScript 請求及讀回的 HTML、Markdown。

| 指標 | TypeScript 中位數（範圍） | Rust 中位數（範圍） |
| --- | ---: | ---: |
| 閒置 App RSS（MiB） | 259.2 (255.9 至 264.7) | 261.8 (256.6 至 265.5) |
| 批次全文總時間（ms） | 7,468.9 (7,447.8 至 7,511.3) | 6,983.7 (6,937.9 至 7,005.7) |
| 批次全文佇列 P95（ms） | 7,334.1 (7,321.3 至 7,390.6) | 6,847.6 (6,801.3 至 6,876.9) |
| 批次全文 App CPU（ms） | 1,260 (1,220 至 1,320) | 450 (410 至 530) |
| 批次全文 App RSS（MiB） | 461.0 (378.5 至 472.3) | 318.0 (304.1 至 321.4) |
| 批次全文合計 RSS（MiB） | 709.3 (572.2 至 720.5) | 566.8 (553.6 至 570.6) |
| 動態頁面合計 RSS（MiB） | 861.9 (759.9 至 883.5) | 694.4 (598.8 至 704.5) |
| 並行讀取 API P95（ms） | 5.8 (4.8 至 6.1) | 6.5 (5.8 至 8.1) |

Rust 在合成批次全文場景的 App CPU 少 64%，總時間少 6.5%。額外執行一次 1,200 篇同型合成文章的 Node CPU profile，並驗證每篇都有輸出。TypeScript 的主要取樣點在 JSDOM 和 GC。V8 profiler 將 Rust 擷取的同步工作歸到 Node-API 呼叫處，未辨識 Rust 內部熱點。端到端仍包含 SQLite 工作者的排程等待、HTTP、寫入和輪詢。App CPU 中位數相差 810 ms，總時間中位數相差約 485 ms。

Rust 閒置 App RSS 中位數比 260 MiB 預算高 1.8 MiB，兩版範圍重疊。Rust 其餘列入預算的中位數均在上限內。並行讀取的 API P95 範圍重疊。未驗證真實文章分布、Linux release 建置及 Docker 映像大小。本機 macOS 的 release 模組為 3,504,384 bytes。

## Phase 2a Rust RSS、Atom 與 OPML 解析

API 預設使用 TypeScript。若要在 feed discovery、polling 與 OPML 匯入使用 Rust，執行 `pnpm build:rust-extractor`，再以可信任的 `snatch_article.node` 絕對路徑設定 `SNATCH_RUST_FEED_PARSER`。解除設定並重啟 API 即可切回 TypeScript。設定有誤時 API 會中止啟動。單筆 XML 解析失敗會走既有的 discovery、polling 或匯入錯誤處理。`SNATCH_RUST_EXTRACTOR` 獨立控制正文擷取。

Rust library 的 `feed_xml::parse_feed` 與 `feed_xml::parse_opml` 接收原始位元組並回傳有順序的候選欄位。Node.js 共用層保留 WHATWG URL 正規化、`Date.parse`、UTF-16 截斷、identity 與去重規則。兩版的測試涵蓋 namespace、`xml:base`、XML 編碼、內容與日期優先序、結構及大小上限。XML 語法錯誤的內部訊息由各 parser 提供。HTTP 錯誤狀態與回應文字沿用既有 API。

在 Devbox shell 內重跑 Phase 0 的 feed 場景。`--feeds-only` 保留原本的閒置、首次抓取與 304 場景及其順序。

```sh
pnpm build:rust-extractor
pnpm --filter @snatch/ingest build
pnpm --filter @snatch/api build
addon="$PWD/packages/article-extractor/target/release/snatch_article.node"
unset SNATCH_RUST_EXTRACTOR SNATCH_RUST_FEED_PARSER
for round in 1 2 3 4 5; do
  node scripts/benchmark.mjs --feeds-only > "benchmark-feed-typescript-$round.json" || break
  SNATCH_RUST_FEED_PARSER="$addon" node scripts/benchmark.mjs --feeds-only > "benchmark-feed-rust-$round.json" || break
done
```

JSON 的 `feedParser` 由 API 子行程回報。每輪使用新的合成 SQLite 資料。首次抓取驗證 OPML 匯入、120 次 200 與讀回的項目。304 場景驗證 120 次條件請求、完成重排及項目 ID 維持一致。收到 304 時，polling 會直接使用既有資料。

在 Mac16,10（arm64，10 個邏輯核心，Darwin 27.2.0）使用 Node.js 24.24.0、Playwright 1.66.0 與 Rust 1.101.0 release 交錯執行兩版各五輪。每輪開始時的 1 分鐘 load average 介於 2.05 至 2.98。十輪共驗證 1,200 次首次抓取與 1,200 次 304，失敗數為 0。

| 指標 | TypeScript 中位數（範圍） | Rust 中位數（範圍） |
| --- | ---: | ---: |
| 首次抓取總時間（ms） | 2,605.9 (2,592.2 至 2,649.8) | 2,596.2 (2,586.4 至 2,653.4) |
| 首次抓取佇列 P95（ms） | 2,588.9 (2,548.5 至 2,610.5) | 2,588.9 (2,579.8 至 2,594.1) |
| 首次抓取 App CPU（ms） | 310 (300 至 380) | 360 (350 至 500) |
| 首次抓取 App 峰值 RSS（MiB） | 277.2 (242.5 至 292.7) | 268.6 (266.1 至 270.5) |
| 304 總時間（ms） | 1,506.2 (1,502.1 至 1,553.9) | 1,498.5 (1,444.7 至 1,500.0) |

首次抓取的總時間範圍重疊，未測得端到端加速。這些場景量到整個 worker，包含閒置退避、loopback HTTP、SQLite 與約 50 ms 的完成觀測間隔。304 路徑沒有執行 XML parser。未分離量測 parser CPU，也未驗證真實 feed 大小分布。

## Phase 2b 單跳 HTTP 傳輸

預設使用 TypeScript。執行 `pnpm build:rust-extractor` 後，將 `SNATCH_RUST_TRANSPORT` 設為可信任的 `snatch_article.node` 絕對路徑，再啟動 API。若模組無法載入，API 會中止啟動。解除設定並重啟 API 即可切回 TypeScript。此設定獨立於正文擷取器與 feed parser。

Rust 處理正文擷取、feed discovery、polling 與 Chromium 攔截中的單跳 HTTP/1.1 GET 和 HEAD。TypeScript 每跳驗證 URL 與 DNS 位址，並決定可轉送的標頭。Rust 只連線至通過驗證的 IP，使用原始主機名設定 HTTP Host 和 TLS SNI，並以 Node 的預設信任根驗證 TLS。單一渲染工作中的並行請求共用已解壓位元組預算。Webhook POST 由 TypeScript 處理。

先依「重跑」一節安裝 Chromium 並建置 ingest 與 API。在 Devbox shell 內執行下列命令，僅切換傳輸實作。

```sh
pnpm build:rust-extractor
addon="$PWD/packages/article-extractor/target/release/snatch_article.node"
unset SNATCH_RUST_EXTRACTOR SNATCH_RUST_FEED_PARSER SNATCH_RUST_TRANSPORT
node scripts/benchmark.mjs > benchmark-transport-ts.json
SNATCH_RUST_TRANSPORT="$addon" node scripts/benchmark.mjs > benchmark-transport-rust.json
```

JSON 的 `transport` 由 API 子行程回報。確認兩份報告的 `ok` 為 `true`。`feeds-304` 驗證條件標頭及既有項目，`dynamic-pages` 驗證 Chromium 取得腳本後存入的正文。每版各跑一輪可驗證行為。若要比較效能，請交錯重跑至少五輪並剖析瓶頸。

## Phase 2c RSS 並行抓取

API 啟動時讀取 `SNATCH_RSS_CONCURRENCY`，預設為 4，可設為 1 至 8 的整數。設為 1 並重啟 API 即可恢復序列抓取。RSS worker 在單一 API 行程內共用這個上限。所有租戶的同一訂閱主機最多同時處理 2 筆輪詢。重新導向和標題補抓也按每次 HTTP 請求的目的主機限為 2 筆。主機以 URL hostname 為準，忽略連接埠與結尾的點。多個 DNS 名稱仍各自計數。

worker 會跳過已達上限的訂閱主機，並保留既有交易領取與租約。網路請求在交易結束後執行。若多筆工作在重新導向後等待同一目的主機，等待期間仍會占用全域輪詢名額，且計入原有的 HTTP 逾時。關機時 worker 停止領取，等在途工作寫回後才關閉 SQLite。

依「重跑」一節安裝 Chromium，在 Devbox shell 內建置並交錯執行兩種並行設定。兩種設定使用相同的 release Rust 傳輸模組與 TypeScript feed parser。

```sh
pnpm build:rust-extractor
pnpm --filter @snatch/ingest build
pnpm --filter @snatch/api build
export SNATCH_RUST_TRANSPORT="$PWD/packages/article-extractor/target/release/snatch_article.node"
unset SNATCH_RUST_EXTRACTOR SNATCH_RUST_FEED_PARSER
for round in 1 2 3 4 5; do
  SNATCH_RSS_CONCURRENCY=1 node scripts/benchmark.mjs --feeds-only --rss-multi-host > "benchmark-rss-serial-$round.json" || break
  SNATCH_RSS_CONCURRENCY=4 node scripts/benchmark.mjs --feeds-only --rss-multi-host > "benchmark-rss-parallel-$round.json" || break
done
```

`--rss-multi-host` 將 120 筆訂閱平均分配到三個名稱，依序使用 `127.0.0.1`、`localhost` 和 `[::1]`。fixture 只監聽 loopback，每個回應延後 80 ms。`peakFeedRequests` 由 HTTP fixture 記錄全域與每主機的在途請求峰值。runner 核對每路徑只請求一次、HTTP 狀態、重排時間與讀回的項目。兩個 RSS 場景各驗證 120 筆完成。量測包括 worker 退避、HTTP、解析、SQLite 與完成觀測。

在 Mac16,10（arm64，10 個邏輯核心，Darwin 27.2.0）使用 Node.js 24.24.0、Playwright 1.66.0 與 Rust 1.101.0 release，交錯執行各五輪。每輪起始的 1 分鐘 load average 為 2.63 至 3.75。十輪共驗證 1,200 次 200 與 1,200 次 304，失敗數為 0。兩個場景每輪皆達到表列的 HTTP 峰值。

| 指標 | 序列 1 的中位數（範圍） | 並行 4 的中位數（範圍） |
| --- | ---: | ---: |
| HTTP 峰值（全域／每主機） | 1／1 | 4／2 |
| 首次抓取總時間（秒） | 12.56（12.51 至 12.59） | 4.62（4.57 至 4.63） |
| 304 總時間（秒） | 11.42（11.39 至 11.48） | 3.58（3.54 至 3.63） |
| 首次抓取 App 峰值 RSS（MiB） | 299.23（293.17 至 301.25） | 295.17（238.86 至 301.67） |
| 304 App 峰值 RSS（MiB） | 295.45（205.83 至 311.25） | 298.81（292.91 至 335.88） |

首次抓取總時間少 63%，304 少 69%。瓶頸是 fixture 的 HTTP 等待。單是 120 次、每次 80 ms 的延遲，序列耗時至少 9.6 秒，四個全域名額的理想下限為 2.4 秒。首次抓取的 App CPU 中位數為序列 630 ms、並行 420 ms。尖峰 RSS 範圍重疊，304 的最高取樣值由 311.25 MiB 增至 335.88 MiB。fixture 使用小型 XML，每輪的 App RSS 無法代表大 feed 或長時間執行的記憶體開銷。真實網路、正式 feed 大小分布與多 API 行程均未納入。

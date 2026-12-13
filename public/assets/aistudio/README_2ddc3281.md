# SolPulse Radar V2 (SV2) — Backend scaffold

Khung backend đầy đủ theo "Phương án chốt" (Supabase + Node/TS 24/7, phễu 2 tầng,
5 Gates, Strategy Standard/Sandbox tách biệt, Paper Trader sát LP/slippage).
Đây là bộ khung **chạy được end-to-end** (ingest → gate → CAI → paper trade →
realtime) với phần logic thuần (Gate, Cluster, Paper Trader math, CAI heuristic)
viết đầy đủ; phần gọi API ngoài chia 2 nhóm: **đã nối thật** (DexScreener,
GeckoTerminal, RugCheck, FxTwitter, X API v2) và **để dạng pluggable** (GMGN —
không có API public ổn định, xem ghi chú trong `server/ingest/gmgn.ts`).

## Chạy thử

```bash
cp .env.example .env   # điền SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
# Chạy sql/schema.sql trong Supabase SQL Editor
npm install
npm run dev
```

## Cấu trúc

```
sql/schema.sql          9 bảng cốt lõi + 1 bảng đề xuất thêm (raw_events)
server/
  types.ts              Toàn bộ type dùng chung (NormalizedSignal, GateReport...)
  events.ts             EventEmitter nội bộ — tách pipeline khỏi WebSocket
  db/
    client.ts            Supabase client (service role, chỉ backend)
    queries.ts            Toàn bộ đọc/ghi theo bảng, có xử lý idempotency (23505)
  ingest/                Connector tầng 1, mỗi file xuất NormalizedSignal
    dexscreener.ts         Thật — API public DexScreener
    geckoterminal.ts       Thật — new_pools + OHLCV 1m cho paper trader
    gmgn.ts                Stub pluggable — anh tự điền fetchImpl
    telegram.ts            Thật (Bot API) — xem ghi chú về giới hạn so với MTProto
    xsearch.ts             Thật — X API v2 recent search (cần Bearer token trả phí)
    index.ts               Orchestrator: raw_events idempotency, circuit breaker, funnel rẻ tiền
  enrichment/
    index.ts               Priority queue, cache TTL, RugCheck, FxTwitter
    processor.ts            Tầng 2: enrich → Gate → Alert → CAI → mở paper trade
  engine/
    cluster.ts              Phân loại FRESH / REPEAT_INDEPENDENT / REPEAT_SAME_SOURCE
    gates.ts                 5 Gate (age/LP, MC band, anti-rug authority, bundler/LP owner, confirmation)
    strategies.ts            Default params Standard/Sandbox + validate
    paperTrader.ts           Slippage theo LP, split TP + trailing stop, walk qua OHLCV
    cai.ts                   Heuristic enter/skip — chỗ cắm Gemini (chỉ PROPOSE, không QUYẾT)
  api/
    index.ts                Express REST (/alerts /tokens /trades /strategies) + WebSocket + webhook
  index.ts                 Entry point — nạp nguồn theo .env, seed strategy mặc định
```

## Những điểm đã nâng cấp so với "Phương án chốt" gốc

1. **`raw_events`** (bảng mới, đề xuất thêm) — log bất biến mọi tín hiệu thô
   trước Gate, khớp nguyên tắc "Data First / Evidence First" đã chốt ở bản
   Revision Summary trước đây nhưng chưa có mặt trong bản chốt mới nhất.
2. **Circuit breaker riêng từng connector** (`hunter_sources.circuit_open_until`)
   — không chỉ retry, mà tự tạm ngắt nguồn lỗi liên tiếp ≥5 lần trong 5 phút.
3. **Idempotency 2 lớp** — `raw_events (source, source_event_id)` chặn trùng
   ngay từ đầu, `token_calls (mint, handle, tweet_id)` chặn trùng kèo như đã chốt.
4. **Strategy versioning thật** — `createStrategyVersion()` không bao giờ UPDATE
   đè, luôn bump version + tắt active bản cũ, để truy vết CAI quyết định dựa
   trên tham số nào tại thời điểm nào.
5. **WebSocket có catch-up** — connect kèm `?since=<timestamp_ms>` để nhận lại
   các event đã lỡ khi mất mạng, thay vì chỉ push realtime.
6. **Webhook có xác thực** (`x-webhook-secret`) để tránh bị giả mạo gọi vào hệ thống.

## Việc còn thiếu (cố ý để lại, cần quyết định thêm trước khi code)

- **Vòng lặp đóng lệnh**: `processor.ts` mới mở lệnh (entry). Cần 1 job riêng
  theo dõi `paper_trades.status = 'open'`, fetch OHLCV theo `poolAddress` (nên
  lưu `poolAddress` vào `alerts.payload` khi tạo alert) rồi gọi
  `engine/paperTrader.ts#simulateTrade` để đóng lệnh theo TP/SL/trailing/timeout.
- **GMGN**: không có API public ổn định để nối "thật" an toàn — xem stub trong
  `gmgn.ts`, cần endpoint anh đang dùng được phép dùng.
- **Gemini gate** (JSON Schema Validation → Quant Constraints → CAI Approval →
  Audit Log đã chốt ở Revision Summary): `engine/cai.ts` mới là heuristic
  baseline, chưa gọi Gemini. Kiến trúc đã để sẵn chỗ cắm (Gemini chỉ PROPOSE).
- **Frontend React + Vite**: chưa scaffold trong lần này (khối lượng riêng khá
  lớn — WebSocket client, Supabase Auth, dashboard) — làm ở lượt sau nếu anh cần.
- **RLS policy cho frontend**: file SQL mới bật RLS và để 1 ví dụ comment, cần
  anh quyết sẽ cho `authenticated` đọc toàn bộ hay lọc theo user.

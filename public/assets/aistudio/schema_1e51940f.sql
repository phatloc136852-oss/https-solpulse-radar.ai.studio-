-- =============================================================
-- SolPulse Radar V2 — Supabase/Postgres schema
-- 9 bảng cốt lõi theo "Phương án chốt" + 1 bảng ĐỀ XUẤT THÊM (raw_events)
-- Áp dụng: Supabase SQL Editor, hoặc `supabase db push`
-- =============================================================

create extension if not exists pgcrypto; -- cho gen_random_uuid()

-- -------------------------------------------------------------
-- [ĐỀ XUẤT THÊM] raw_events: log bất biến MỌI tín hiệu thô, trước khi
-- qua Gate/CAI. Đây là "nguồn sự thật" để replay / backtest lại từ đầu
-- mà không phụ thuộc bảng đã xử lý (khớp nguyên tắc "Data First /
-- Evidence First" đã chốt ở bản Revision Summary trước đây).
-- Khóa UNIQUE(source, source_event_id) là lớp idempotency đầu tiên,
-- tách biệt với UNIQUE(mint, handle, tweet_id) ở token_calls.
-- -------------------------------------------------------------
create table if not exists raw_events (
  id uuid primary key default gen_random_uuid(),
  source text not null,                 -- gmgn | dexscreener | geckoterminal | telegram | x_search
  source_event_id text not null,        -- id/hash do connector tự sinh, ổn định qua các lần poll
  mint text,
  payload jsonb not null,               -- nguyên văn response/tweet gốc
  received_at timestamptz not null default now(),
  unique (source, source_event_id)
);
create index if not exists idx_raw_events_mint on raw_events (mint);
create index if not exists idx_raw_events_received_at on raw_events (received_at desc);

-- -------------------------------------------------------------
-- hunter_sources: cấu hình + health của từng connector tầng 1
-- -------------------------------------------------------------
create table if not exists hunter_sources (
  id uuid primary key default gen_random_uuid(),
  name text unique not null,            -- gmgn | dexscreener | geckoterminal | telegram | x_search
  kind text not null check (kind in ('onchain','social')),
  enabled boolean not null default true,
  poll_interval_ms integer not null default 5000,
  config jsonb not null default '{}'::jsonb,
  last_polled_at timestamptz,
  last_error text,
  consecutive_errors integer not null default 0,
  circuit_open_until timestamptz,       -- circuit breaker: tạm ngắt nguồn lỗi liên tục
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- -------------------------------------------------------------
-- tokens: hồ sơ chuẩn hoá cho 1 mint
-- -------------------------------------------------------------
create table if not exists tokens (
  mint text primary key,
  symbol text,
  name text,
  chain text not null default 'solana',
  first_seen_at timestamptz not null default now(),
  first_seen_source text references hunter_sources(name),
  mint_authority_renounced boolean,
  freeze_authority_renounced boolean,
  is_token2022 boolean not null default false,
  lp_locked boolean,
  lp_owner text,
  bundler_pct numeric,
  holder_count integer,
  age_minutes_at_detection numeric,
  rug_checked_at timestamptz,
  rug_check_raw jsonb,
  status text not null default 'tracking' check (status in ('tracking','rugged','dead','graduated')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- -------------------------------------------------------------
-- kols: hồ sơ người/tài khoản hay "gọi kèo"
-- -------------------------------------------------------------
create table if not exists kols (
  id uuid primary key default gen_random_uuid(),
  handle text unique not null,
  platform text not null default 'x',
  display_name text,
  followers_count integer,
  win_rate numeric,
  call_count integer not null default 0,
  avg_roi numeric,
  last_call_at timestamptz,
  trust_score numeric,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- -------------------------------------------------------------
-- token_calls: 1 lần 1 nguồn/KOL gọi 1 CA
-- call_class map với 3 lớp đã chốt: FRESH / REPEAT_INDEPENDENT / REPEAT_SAME_SOURCE
-- -------------------------------------------------------------
create table if not exists token_calls (
  id uuid primary key default gen_random_uuid(),
  mint text not null references tokens(mint) on delete cascade,
  kol_id uuid references kols(id),
  source text not null references hunter_sources(name),
  handle text,                          -- denormalized, dùng cho unique kể cả khi kol_id chưa resolve
  tweet_id text,
  call_class text not null default 'fresh'
    check (call_class in ('fresh','repeat_independent','repeat_same_source')),
  price_usd_at_call numeric,
  mc_usd_at_call numeric,
  lp_usd_at_call numeric,
  buy_sell_ratio_at_call numeric,
  raw_text text,
  called_at timestamptz not null default now(),
  unique (mint, handle, tweet_id)
);
create index if not exists idx_token_calls_mint_time on token_calls (mint, called_at desc);

-- -------------------------------------------------------------
-- alerts: output của Radar sau khi qua 5 Gate (+ cooldown/dedupe)
-- -------------------------------------------------------------
create table if not exists alerts (
  id uuid primary key default gen_random_uuid(),
  mint text not null references tokens(mint) on delete cascade,
  dedupe_key text not null unique,
  gates_passed text[] not null default '{}',
  gates_failed text[] not null default '{}',
  score numeric,
  payload jsonb not null default '{}'::jsonb,
  cooldown_until timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_alerts_mint on alerts (mint);
create index if not exists idx_alerts_created_at on alerts (created_at desc);

-- -------------------------------------------------------------
-- strategies: STANDARD (CAI học) tách khỏi SANDBOX (anh tự chỉnh)
-- Không UPDATE đè — bump version để giữ lịch sử tham số theo thời gian.
-- -------------------------------------------------------------
create table if not exists strategies (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null check (kind in ('standard','sandbox')),
  version integer not null default 1,
  params jsonb not null,                -- { slPct, tp1Pct, tp2Pct, tp1SizePct, trailingPct, capitalUsd, feeBps, slippageModel }
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (name, version)
);

-- -------------------------------------------------------------
-- paper_trades: mô phỏng khớp lệnh, checkpoint định kỳ thay vì mỗi tick
-- -------------------------------------------------------------
create table if not exists paper_trades (
  id uuid primary key default gen_random_uuid(),
  mint text not null references tokens(mint),
  alert_id uuid references alerts(id),
  strategy_id uuid not null references strategies(id),
  status text not null default 'open' check (status in ('open','closed','failed')),
  entry_price numeric,
  entry_at timestamptz,
  entry_slippage_pct numeric,
  position_size_usd numeric,
  exit_price numeric,
  exit_at timestamptz,
  exit_reason text,                     -- tp1 | tp2 | trailing_stop | hard_sl | timeout | manual
  realized_pnl_usd numeric,
  realized_pnl_pct numeric,
  peak_price numeric,
  peak_at timestamptz,
  checkpoint jsonb not null default '[]'::jsonb,  -- [{t, price, pnlPct}], ghi mỗi 2–5' hoặc khi mở/đóng
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_paper_trades_status on paper_trades (status);

-- -------------------------------------------------------------
-- cai_decisions: audit log quyết định — input_snapshot + reasons đã
-- đủ đóng vai trò "decision audit" nên KHÔNG cần thêm bảng riêng.
-- -------------------------------------------------------------
create table if not exists cai_decisions (
  id uuid primary key default gen_random_uuid(),
  mint text not null references tokens(mint),
  alert_id uuid references alerts(id),
  decision text not null check (decision in ('enter','skip','exit')),
  confidence numeric,
  reasons jsonb not null default '[]'::jsonb,
  model_version text,
  input_snapshot jsonb not null default '{}'::jsonb,
  decided_at timestamptz not null default now()
);
create index if not exists idx_cai_decisions_mint on cai_decisions (mint);

-- -------------------------------------------------------------
-- cai_memory: bộ nhớ dài hạn của CAI, có versioning theo model_version
-- -------------------------------------------------------------
create table if not exists cai_memory (
  id uuid primary key default gen_random_uuid(),
  key text not null,
  scope text not null default 'global', -- global | per-strategy | per-regime
  value jsonb not null,
  model_version text,
  created_at timestamptz not null default now(),
  unique (key, scope, model_version)
);

-- =============================================================
-- Row Level Security — bật RLS, chỉ service_role (backend) được ghi.
-- Frontend dùng anon/auth key + policy đọc theo nhu cầu riêng.
-- =============================================================
alter table hunter_sources enable row level security;
alter table tokens enable row level security;
alter table kols enable row level security;
alter table token_calls enable row level security;
alter table alerts enable row level security;
alter table strategies enable row level security;
alter table paper_trades enable row level security;
alter table cai_decisions enable row level security;
alter table cai_memory enable row level security;
alter table raw_events enable row level security;

-- Ví dụ policy đọc cho user đã đăng nhập (tuỳ chỉnh theo nhu cầu thật):
-- create policy "read_all_authenticated" on alerts for select to authenticated using (true);
-- Không tạo policy INSERT/UPDATE cho anon/authenticated — chỉ service_role (bypass RLS) ghi.

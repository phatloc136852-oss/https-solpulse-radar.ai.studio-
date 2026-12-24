-- =============================================================
-- SolPulse Radar V2 (SV2) — Supabase / PostgreSQL Schema
-- Chạy toàn bộ file này 1 lần trong Supabase Dashboard → SQL Editor
-- =============================================================

create extension if not exists pgcrypto;

-- -------------------------------------------------------------
-- 1. raw_events: Log bất biến mọi tín hiệu thô trước Gate/CAI
--    Khóa UNIQUE(source, source_event_id) chống xử lý trùng lặp
-- -------------------------------------------------------------
create table if not exists raw_events (
  id uuid primary key default gen_random_uuid(),
  source text not null,
  source_event_id text not null,
  mint text,
  payload jsonb not null default '{}'::jsonb,
  received_at timestamptz not null default now(),
  unique (source, source_event_id)
);
create index if not exists idx_raw_events_mint on raw_events (mint);
create index if not exists idx_raw_events_received_at on raw_events (received_at desc);

-- -------------------------------------------------------------
-- 2. hunter_sources: Cấu hình + Health + Circuit Breaker
-- -------------------------------------------------------------
create table if not exists hunter_sources (
  id uuid primary key default gen_random_uuid(),
  external_id text unique,
  name text unique not null,
  kind text not null check (kind in ('onchain', 'social')),
  source_kind text not null default 'dex_x_feed',
  label text,
  target text not null default '',
  built_in boolean not null default true,
  enabled boolean not null default true,
  poll_interval_ms integer not null default 30000,
  config jsonb not null default '{}'::jsonb,
  last_polled_at timestamptz,
  last_error text,
  consecutive_errors integer not null default 0,
  circuit_open_until timestamptz,
  discovered_kols_count integer not null default 0,
  discovered_cas_count integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- -------------------------------------------------------------
-- 3. tokens: Hồ sơ chuẩn hóa cho 1 Solana CA (mint)
-- -------------------------------------------------------------
create table if not exists tokens (
  mint text primary key,
  symbol text,
  name text,
  chain text not null default 'solana',
  first_seen_at timestamptz not null default now(),
  first_seen_source text references hunter_sources(name),
  live_mc numeric,
  live_lp numeric,
  price_usd numeric,
  mint_authority_renounced boolean,
  freeze_authority_renounced boolean,
  is_token2022 boolean not null default false,
  lp_locked boolean,
  lp_owner text,
  bundler_pct numeric,
  holder_count integer,
  rug_score numeric,
  age_minutes_at_detection numeric,
  rug_checked_at timestamptz,
  rug_check_raw jsonb,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'tracking' check (status in ('tracking', 'rugged', 'dead', 'graduated')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- -------------------------------------------------------------
-- 4. kols: Hồ sơ KOL X + Anti-Bot + ROI tracking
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
  bot_score numeric default 20,
  verdict text default 'suspect',
  manual_override text check (manual_override in ('trusted', 'bot') or manual_override is null),
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- -------------------------------------------------------------
-- 5. token_calls: Mỗi lần 1 nguồn/KOL gọi 1 CA
--    UNIQUE NULLS NOT DISTINCT chặn trùng kể cả khi tweet_id IS NULL
-- -------------------------------------------------------------
create table if not exists token_calls (
  id uuid primary key default gen_random_uuid(),
  mint text not null references tokens(mint) on delete cascade,
  kol_id uuid references kols(id) on delete set null,
  source text not null references hunter_sources(name),
  handle text,
  tweet_id text,
  call_class text not null default 'fresh'
    check (call_class in ('fresh', 'repeat_independent', 'repeat_same_source')),
  price_usd_at_call numeric,
  mc_usd_at_call numeric,
  lp_usd_at_call numeric,
  buy_sell_ratio_at_call numeric,
  raw_text text,
  called_at timestamptz not null default now(),
  unique nulls not distinct (mint, handle, tweet_id)
);
create index if not exists idx_token_calls_mint_time on token_calls (mint, called_at desc);

-- -------------------------------------------------------------
-- 6. alerts: Output Radar sau 5 Gate / Multi-call (+ dedupe cooldown)
-- -------------------------------------------------------------
create table if not exists alerts (
  id uuid primary key default gen_random_uuid(),
  external_id text unique,
  mint text not null references tokens(mint) on delete cascade,
  dedupe_key text not null unique,
  alert_kind text not null default 'five_gates',
  symbol text,
  caller text,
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
-- 7. strategies: Tách biệt STANDARD (CAI học) & SANDBOX (tự chỉnh)
--    Không UPDATE đè lịch sử — bump version theo thời gian
-- -------------------------------------------------------------
create table if not exists strategies (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null check (kind in ('standard', 'sandbox')),
  version integer not null default 1,
  params jsonb not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (name, version)
);
create index if not exists idx_strategies_kind_active on strategies (kind, is_active, version desc);

-- -------------------------------------------------------------
-- 8. paper_trades: Mô phỏng lệnh Paper Trading (Standard + Sandbox)
--    Lưu checkpoint định kỳ (2-5 phút) hoặc lúc mở/đóng lệnh
-- -------------------------------------------------------------
create table if not exists paper_trades (
  id uuid primary key default gen_random_uuid(),
  external_id text unique,
  mint text not null references tokens(mint) on delete cascade,
  symbol text,
  pool_address text,
  alert_id uuid references alerts(id) on delete set null,
  strategy_id uuid not null references strategies(id),
  strategy_kind text not null default 'sandbox' check (strategy_kind in ('standard', 'sandbox')),
  status text not null default 'open'
    check (status in ('open', 'tp_hit', 'sl_hit', 'timeout', 'manual_closed', 'closed', 'failed')),
  entry_price numeric not null,
  entry_at timestamptz not null default now(),
  entry_slippage_pct numeric not null default 0,
  position_size_sol numeric not null default 1,
  position_size_usd numeric,
  exit_price numeric,
  exit_at timestamptz,
  exit_reason text,
  realized_pnl_sol numeric,
  realized_pnl_usd numeric,
  realized_pnl_pct numeric,
  peak_price numeric,
  peak_pct numeric default 0,
  drawdown_pct numeric default 0,
  peak_at timestamptz,
  checkpoint jsonb not null default '[]'::jsonb,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_paper_trades_kind_status on paper_trades (strategy_kind, status);
create index if not exists idx_paper_trades_entry_at on paper_trades (entry_at desc);

-- -------------------------------------------------------------
-- 9. cai_decisions: Audit log Pre-Trade Gate (Gemini Free + Quant)
-- -------------------------------------------------------------
create table if not exists cai_decisions (
  id uuid primary key default gen_random_uuid(),
  mint text not null references tokens(mint) on delete cascade,
  symbol text,
  alert_id uuid references alerts(id) on delete set null,
  decision text not null check (decision in ('enter', 'skip', 'exit')),
  confidence numeric,
  gate_source text not null default 'quant_math', -- quant_math | gemini_free | fallback
  reasons jsonb not null default '[]'::jsonb,
  model_version text,
  input_snapshot jsonb not null default '{}'::jsonb,
  decided_at timestamptz not null default now()
);
create index if not exists idx_cai_decisions_mint on cai_decisions (mint);
create index if not exists idx_cai_decisions_decided_at on cai_decisions (decided_at desc);

-- -------------------------------------------------------------
-- 10. cai_memory: Bộ nhớ dài hạn CAI có versioning
-- -------------------------------------------------------------
create table if not exists cai_memory (
  id uuid primary key default gen_random_uuid(),
  key text not null,
  scope text not null default 'global',
  value jsonb not null,
  model_version text not null default 'v0',
  created_at timestamptz not null default now(),
  unique (key, scope, model_version)
);

-- -------------------------------------------------------------
-- 11. app_settings: Lưu bộ lọc Radar, cấu hình CAI & Webhook an toàn
-- -------------------------------------------------------------
create table if not exists app_settings (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- =============================================================
-- Seed dữ liệu nền tảng (chống lỗi khóa ngoại FK 23503 khi boot)
-- =============================================================
insert into hunter_sources (external_id, name, kind, source_kind, label, target, built_in, enabled, poll_interval_ms)
values
  ('gmgn-smart-rank', 'gmgn_smart_rank', 'onchain', 'gmgn_smart_rank', 'GMGN Smart Money & KOL Rank', 'gmgn_rank', true, true, 120000),
  ('gmgn-kol-feed', 'gmgn_kol_feed', 'onchain', 'gmgn_kol_feed', 'GMGN KOL Global Callouts', 'gmgn_callout', true, true, 120000),
  ('dex-x-feed', 'dex_x_feed', 'onchain', 'dex_x_feed', 'DexScreener Token Boosts & Profiles', 'dexscreener_boosts', true, true, 30000),
  ('gecko-solana', 'gecko_solana_feed', 'onchain', 'gecko_solana_feed', 'GeckoTerminal Trending Solana Pools', 'geckoterminal_solana', true, true, 30000),
  ('x-search-api', 'x_search_api', 'social', 'x_search_api', 'X Search API (Monid Free / Apify / TwitterAPI)', 'solana_x_search', true, true, 60000),
  ('gmgn', 'gmgn', 'onchain', 'gmgn_smart_rank', 'GMGN Connector', 'gmgn', true, true, 120000),
  ('dexscreener', 'dexscreener', 'onchain', 'dex_x_feed', 'DexScreener Connector', 'dexscreener', true, true, 30000),
  ('geckoterminal', 'geckoterminal', 'onchain', 'gecko_solana_feed', 'GeckoTerminal Connector', 'geckoterminal', true, true, 30000),
  ('telegram', 'telegram', 'social', 'telegram_channel', 'Telegram Alpha Public Channels', 'telegram', true, true, 30000),
  ('x_search', 'x_search', 'social', 'x_search_api', 'X Search Connector', 'x_search', true, true, 60000),
  ('manual', 'manual', 'social', 'x_search_api', 'Manual Entry', 'manual', true, true, 30000),
  ('webhook-ingest', 'webhook-ingest', 'social', 'x_search_api', 'External Webhook Ingest', 'webhook-ingest', true, true, 30000),
  ('reddit', 'reddit', 'social', 'reddit_feed', 'Reddit Solana CA Hunter', 'reddit', true, true, 1320000),
  ('fomo', 'fomo', 'social', 'fomo_feed', 'FOMO Solana CA & KOL Wallet', 'fomo', true, true, 1500000),
  ('larpcheck', 'larpcheck', 'social', 'larpcheck_feed', 'Larpcheck Anti-LARP Feed & Verification', 'larpcheck', true, true, 720000)
on conflict (name) do nothing;

insert into strategies (name, kind, version, params, is_active)
values
  (
    'Standard Benchmark TP20/SL10',
    'standard',
    1,
    '{"enabled":true,"buyAmountSol":1,"takeProfitPct":20,"stopLossPct":10,"slippageFeePct":2,"triggerMode":"five_gates","maxHoldHours":24}'::jsonb,
    true
  ),
  (
    'Sandbox User Config',
    'sandbox',
    1,
    '{"enabled":true,"buyAmountSol":1,"takeProfitPct":20,"stopLossPct":10,"slippageFeePct":2,"triggerMode":"five_gates","maxHoldHours":24}'::jsonb,
    true
  )
on conflict (name, version) do nothing;

-- =============================================================
-- Row Level Security (RLS)
-- Ghi dữ liệu chỉ qua Backend (SUPABASE_SERVICE_ROLE_KEY bypass RLS)
-- Frontend authenticated có quyền SELECT trên các bảng dashboard
-- =============================================================
alter table raw_events enable row level security;
alter table hunter_sources enable row level security;
alter table tokens enable row level security;
alter table kols enable row level security;
alter table token_calls enable row level security;
alter table alerts enable row level security;
alter table strategies enable row level security;
alter table paper_trades enable row level security;
alter table cai_decisions enable row level security;
alter table cai_memory enable row level security;
alter table app_settings enable row level security;

do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'hunter_sources',
    'tokens',
    'kols',
    'token_calls',
    'alerts',
    'strategies',
    'paper_trades',
    'cai_decisions',
    'cai_memory',
    'app_settings'
  ]
  loop
    execute format('drop policy if exists "authenticated_select_%s" on %I', tbl, tbl);
    execute format('create policy "authenticated_select_%s" on %I for select to authenticated using (true)', tbl, tbl);
  end loop;
end $$;

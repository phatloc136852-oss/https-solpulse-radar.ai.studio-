import type {
  FilterCriteria,
  KolHunterSource,
  KolProfile,
  MonitoredToken,
  PaperTradeConfig,
  PaperTradePosition,
  PushAlertEvent,
  TokenSocialScanEnrichment,
} from '../../src/shared/types.ts';
import {
  DEFAULT_PAPER_TRADE_CONFIG,
  DEFAULT_STANDARD_PAPER_CONFIG,
} from '../../src/shared/types.ts';
import type { ApifyBudgetState } from '../hunter.ts';
import type { MonidBudgetState } from '../monid.ts';
import type { RedditMonidBudgetState } from '../reddit.ts';
import type { FomoBudgetState } from '../fomo.ts';
import type { SocialScanBudgetState } from '../socialscan.ts';
import { getSupabaseClient, getSupabaseStatus } from './client.ts';

export type CallClass = 'fresh' | 'repeat_independent' | 'repeat_same_source';

const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_COOLDOWN_MS = 10 * 60_000;

interface CircuitState {
  consecutiveErrors: number;
  circuitOpenUntilMs: number | null;
  lastError: string | null;
}

const memCircuits = new Map<string, CircuitState>();
const memAlertCooldowns = new Map<string, number>();

function isDbReady() {
  const status = getSupabaseStatus();
  if (!status.schemaReady) return null;
  return getSupabaseClient();
}

function isDuplicateKeyError(error: { code?: string } | null): boolean {
  return error?.code === '23505';
}

export function getCircuitState(sourceName: string): CircuitState {
  return (
    memCircuits.get(sourceName) ?? {
      consecutiveErrors: 0,
      circuitOpenUntilMs: null,
      lastError: null,
    }
  );
}

export function isSourceCircuitOpen(sourceName: string): boolean {
  const st = memCircuits.get(sourceName);
  if (!st?.circuitOpenUntilMs) return false;
  if (Date.now() >= st.circuitOpenUntilMs) {
    st.circuitOpenUntilMs = null;
    st.consecutiveErrors = 0;
    memCircuits.set(sourceName, st);
    return false;
  }
  return true;
}

export async function markSourceSuccess(sourceName: string): Promise<void> {
  memCircuits.set(sourceName, {
    consecutiveErrors: 0,
    circuitOpenUntilMs: null,
    lastError: null,
  });

  const sb = isDbReady();
  if (!sb) return;
  try {
    await sb
      .from('hunter_sources')
      .update({
        last_polled_at: new Date().toISOString(),
        last_error: null,
        consecutive_errors: 0,
        circuit_open_until: null,
        updated_at: new Date().toISOString(),
      })
      .eq('name', sourceName);
  } catch {
    // Non-fatal DB telemetry update
  }
}

export async function markSourceError(
  sourceName: string,
  errorMessage: string
): Promise<{ consecutiveErrors: number; circuitOpened: boolean; circuitOpenUntil: string | null }> {
  const prev = getCircuitState(sourceName);
  const nextCount = prev.consecutiveErrors + 1;
  const shouldOpen = nextCount >= CIRCUIT_BREAKER_THRESHOLD;
  const openUntilMs = shouldOpen ? Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS : prev.circuitOpenUntilMs;
  const openUntilIso = openUntilMs ? new Date(openUntilMs).toISOString() : null;

  memCircuits.set(sourceName, {
    consecutiveErrors: nextCount,
    circuitOpenUntilMs: openUntilMs,
    lastError: errorMessage,
  });

  const sb = isDbReady();
  if (sb) {
    try {
      await sb
        .from('hunter_sources')
        .update({
          last_polled_at: new Date().toISOString(),
          last_error: errorMessage.slice(0, 400),
          consecutive_errors: nextCount,
          circuit_open_until: openUntilIso,
          updated_at: new Date().toISOString(),
        })
        .eq('name', sourceName);
    } catch {
      // Non-fatal
    }
  }

  return {
    consecutiveErrors: nextCount,
    circuitOpened: shouldOpen,
    circuitOpenUntil: openUntilIso,
  };
}

export async function ensureDefaultSeeds(): Promise<void> {
  const sb = isDbReady();
  if (!sb) return;

  const defaultSources = [
    {
      external_id: 'gmgn-smart-rank',
      name: 'gmgn_smart_rank',
      kind: 'onchain',
      source_kind: 'gmgn_smart_rank',
      label: 'GMGN Smart Money & KOL Rank',
      target: 'gmgn_rank',
      built_in: true,
      enabled: true,
      poll_interval_ms: 120_000,
    },
    {
      external_id: 'gmgn-kol-feed',
      name: 'gmgn_kol_feed',
      kind: 'onchain',
      source_kind: 'gmgn_kol_feed',
      label: 'GMGN KOL Global Callouts',
      target: 'gmgn_callout',
      built_in: true,
      enabled: true,
      poll_interval_ms: 120_000,
    },
    {
      external_id: 'dex-x-feed',
      name: 'dex_x_feed',
      kind: 'onchain',
      source_kind: 'dex_x_feed',
      label: 'DexScreener Token Boosts & Profiles',
      target: 'dexscreener_boosts',
      built_in: true,
      enabled: true,
      poll_interval_ms: 30_000,
    },
    {
      external_id: 'gecko-solana',
      name: 'gecko_solana_feed',
      kind: 'onchain',
      source_kind: 'gecko_solana_feed',
      label: 'GeckoTerminal Trending Solana Pools',
      target: 'geckoterminal_solana',
      built_in: true,
      enabled: true,
      poll_interval_ms: 30_000,
    },
    {
      external_id: 'x-search-api',
      name: 'x_search_api',
      kind: 'social',
      source_kind: 'x_search_api',
      label: 'X Search API (Monid Free / Apify / TwitterAPI)',
      target: 'solana_x_search',
      built_in: true,
      enabled: true,
      poll_interval_ms: 60_000,
    },
    {
      external_id: 'gmgn',
      name: 'gmgn',
      kind: 'onchain',
      source_kind: 'gmgn_smart_rank',
      label: 'GMGN Connector',
      target: 'gmgn',
      built_in: true,
      enabled: true,
      poll_interval_ms: 120_000,
    },
    {
      external_id: 'dexscreener',
      name: 'dexscreener',
      kind: 'onchain',
      source_kind: 'dex_x_feed',
      label: 'DexScreener Connector',
      target: 'dexscreener',
      built_in: true,
      enabled: true,
      poll_interval_ms: 30_000,
    },
    {
      external_id: 'geckoterminal',
      name: 'geckoterminal',
      kind: 'onchain',
      source_kind: 'gecko_solana_feed',
      label: 'GeckoTerminal Connector',
      target: 'geckoterminal',
      built_in: true,
      enabled: true,
      poll_interval_ms: 30_000,
    },
    {
      external_id: 'telegram',
      name: 'telegram',
      kind: 'social',
      source_kind: 'telegram_channel',
      label: 'Telegram Alpha Public Channels',
      target: 'telegram',
      built_in: true,
      enabled: true,
      poll_interval_ms: 30_000,
    },
    {
      external_id: 'x_search',
      name: 'x_search',
      kind: 'social',
      source_kind: 'x_search_api',
      label: 'X Search Connector',
      target: 'x_search',
      built_in: true,
      enabled: true,
      poll_interval_ms: 60_000,
    },
    {
      external_id: 'manual',
      name: 'manual',
      kind: 'social',
      source_kind: 'x_search_api',
      label: 'Manual Entry',
      target: 'manual',
      built_in: true,
      enabled: true,
      poll_interval_ms: 30_000,
    },
    {
      external_id: 'webhook-ingest',
      name: 'webhook-ingest',
      kind: 'social',
      source_kind: 'x_search_api',
      label: 'External Webhook Ingest',
      target: 'webhook-ingest',
      built_in: true,
      enabled: true,
      poll_interval_ms: 30_000,
    },
    {
      external_id: 'reddit',
      name: 'reddit',
      kind: 'social',
      source_kind: 'reddit_feed',
      label: 'Reddit Solana CA Hunter',
      target: 'reddit',
      built_in: true,
      enabled: true,
      poll_interval_ms: 1_320_000,
    },
    {
      external_id: 'fomo',
      name: 'fomo',
      kind: 'social',
      source_kind: 'fomo_feed',
      label: 'FOMO Solana CA & KOL Wallet',
      target: 'fomo',
      built_in: true,
      enabled: true,
      poll_interval_ms: 1_500_000,
    },
    {
      external_id: 'larpcheck',
      name: 'larpcheck',
      kind: 'social',
      source_kind: 'larpcheck_feed',
      label: 'Larpcheck Anti-LARP Feed & Verification',
      target: 'larpcheck',
      built_in: true,
      enabled: true,
      poll_interval_ms: 720_000,
    },
    {
      external_id: 'socialscan_trending',
      name: 'socialscan_trending',
      kind: 'onchain',
      source_kind: 'socialscan_trending',
      label: 'SocialScan Solana Trending (1h · Lọc sẵn)',
      target: 'socialscan_trending',
      built_in: true,
      enabled: true,
      poll_interval_ms: 1_800_000,
    },
  ];

  await sb.from('hunter_sources').upsert(defaultSources, { onConflict: 'name', ignoreDuplicates: true });

  const { data: existingStd } = await sb
    .from('strategies')
    .select('id')
    .eq('kind', 'standard')
    .eq('is_active', true)
    .limit(1)
    .maybeSingle();

  if (!existingStd) {
    await sb.from('strategies').insert({
      name: 'Standard Benchmark TP20/SL10',
      kind: 'standard',
      version: 1,
      params: DEFAULT_STANDARD_PAPER_CONFIG,
      is_active: true,
    });
  }

  const { data: existingSbx } = await sb
    .from('strategies')
    .select('id')
    .eq('kind', 'sandbox')
    .eq('is_active', true)
    .limit(1)
    .maybeSingle();

  if (!existingSbx) {
    await sb.from('strategies').insert({
      name: 'Sandbox User Config',
      kind: 'sandbox',
      version: 1,
      params: DEFAULT_PAPER_TRADE_CONFIG,
      is_active: true,
    });
  }
}

export async function insertRawEvent(params: {
  source: string;
  sourceEventId: string;
  mint: string;
  payload: unknown;
}): Promise<{ isNew: boolean }> {
  const sb = isDbReady();
  if (!sb) return { isNew: true };

  try {
    const { error } = await sb.from('raw_events').insert({
      source: params.source,
      source_event_id: params.sourceEventId,
      mint: params.mint,
      payload: params.payload ?? {},
    });
    if (error) {
      if (isDuplicateKeyError(error)) return { isNew: false };
      return { isNew: true };
    }
    return { isNew: true };
  } catch {
    return { isNew: true };
  }
}

export async function upsertTokenRecord(token: MonitoredToken): Promise<void> {
  const sb = isDbReady();
  if (!sb) return;

  const sourceMap: Record<MonitoredToken['source'], string> = {
    hunter_gmgn: 'gmgn',
    hunter_dex: 'dexscreener',
    dex_discovery: 'dexscreener',
    hunter_tg: 'telegram',
    hunter_x: 'x_search',
    hunter_reddit: 'reddit',
    hunter_fomo: 'fomo',
    hunter_larpcheck: 'larpcheck',
    hunter_socialscan: 'socialscan',
    manual: 'manual',
    log_file: 'manual',
  };

  try {
    await sb.from('tokens').upsert(
      {
        mint: token.mint,
        symbol: token.symbol.slice(0, 32),
        name: token.name.slice(0, 120),
        chain: 'solana',
        first_seen_source: sourceMap[token.source] ?? 'dexscreener',
        live_mc: token.liveMc,
        live_lp: token.liveLp,
        price_usd: token.priceUsd,
        holder_count: token.holders,
        bundler_pct:
          typeof token.gmgnBundlerRate === 'number'
            ? Number((token.gmgnBundlerRate <= 1 ? token.gmgnBundlerRate * 100 : token.gmgnBundlerRate).toFixed(2))
            : null,
        lp_locked: typeof token.lpLockedPct === 'number' ? token.lpLockedPct >= 50 : null,
        rug_score: token.rugScore,
        age_minutes_at_detection: token.liveAgeMinutes,
        rug_checked_at: token.holders !== null ? new Date().toISOString() : null,
        payload: {
          dexUrl: token.dexUrl,
          debotUrl: token.debotUrl,
          imageUrl: token.imageUrl,
          gmgnSmartDegenCount: token.gmgnSmartDegenCount ?? null,
          gmgnRenownedCount: token.gmgnRenownedCount ?? null,
          fomoVerification: token.fomoVerification ?? null,
          larpcheck: token.larpcheck ?? null,
          socialscan: token.socialscan ?? null,
        },
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'mint' }
    );
  } catch {
    // Non-fatal DB sync error
  }
}

export async function upsertKolRecord(kol: KolProfile): Promise<void> {
  const sb = isDbReady();
  if (!sb) return;
  try {
    await sb.from('kols').upsert(
      {
        handle: kol.handle.toLowerCase(),
        platform: 'x',
        display_name: kol.name.slice(0, 120),
        followers_count: kol.followers,
        win_rate: kol.winRatePct,
        call_count: kol.callsInLog,
        avg_roi: kol.avgMultiplier,
        trust_score: Math.max(0, 100 - kol.botScore),
        bot_score: kol.botScore,
        verdict: kol.verdict,
        manual_override: kol.manualOverride,
        last_call_at: kol.lastCheckedAt ?? new Date().toISOString(),
        payload: kol,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'handle' }
    );
  } catch {
    // Non-fatal
  }
}

export async function deleteKolRecords(handles: string[]): Promise<void> {
  const sb = isDbReady();
  if (!sb || handles.length === 0) return;
  try {
    const clean = Array.from(
      new Set(handles.map((h) => h.replace(/^@/, '').trim().toLowerCase()).filter(Boolean))
    );
    for (let i = 0; i < clean.length; i += 100) {
      await sb.from('kols').delete().in('handle', clean.slice(i, i + 100));
    }
  } catch {
    // Non-fatal
  }
}

export async function classifyCallFromDb(params: {
  mint: string;
  handle: string;
  source: string;
  fallbackPriorCalls?: Array<{ handle: string; calledAt: string }>;
  windowMinutes?: number;
}): Promise<CallClass> {
  const windowMs = (params.windowMinutes ?? 15) * 60_000;
  const sinceIso = new Date(Date.now() - windowMs).toISOString();
  const handleLower = params.handle.toLowerCase();

  const sb = isDbReady();
  if (sb) {
    try {
      const { data } = await sb
        .from('token_calls')
        .select('handle, source')
        .eq('mint', params.mint)
        .gte('called_at', sinceIso);

      if (data && data.length > 0) {
        const sameSource = data.some(
          (c) => (c.handle || '').toLowerCase() === handleLower || c.source === params.source
        );
        return sameSource ? 'repeat_same_source' : 'repeat_independent';
      }
      return 'fresh';
    } catch {
      // Fallback to in-memory calls
    }
  }

  const priors = (params.fallbackPriorCalls ?? []).filter((c) => {
    const t = Date.parse(c.calledAt);
    return Number.isFinite(t) && Date.now() - t <= windowMs;
  });
  if (priors.length === 0) return 'fresh';
  const sameHandle = priors.some((c) => c.handle.toLowerCase() === handleLower);
  return sameHandle ? 'repeat_same_source' : 'repeat_independent';
}

export async function insertTokenCallRecord(params: {
  mint: string;
  source: string;
  handle: string;
  tweetId: string | null;
  callClass: CallClass;
  priceUsdAtCall: number | null;
  mcUsdAtCall: number | null;
  lpUsdAtCall: number | null;
  buySellRatioAtCall: number | null;
  rawText: string | null;
  calledAt: string;
}): Promise<{ isNew: boolean }> {
  const sb = isDbReady();
  if (!sb) return { isNew: true };

  try {
    const { error } = await sb.from('token_calls').insert({
      mint: params.mint,
      source: params.source,
      handle: params.handle.toLowerCase(),
      tweet_id: params.tweetId,
      call_class: params.callClass,
      price_usd_at_call: params.priceUsdAtCall,
      mc_usd_at_call: params.mcUsdAtCall,
      lp_usd_at_call: params.lpUsdAtCall,
      buy_sell_ratio_at_call: params.buySellRatioAtCall,
      raw_text: params.rawText?.slice(0, 1000) ?? null,
      called_at: params.calledAt,
    });
    if (error) {
      if (isDuplicateKeyError(error)) return { isNew: false };
      return { isNew: true };
    }
    return { isNew: true };
  } catch {
    return { isNew: true };
  }
}

export async function insertAlertWithDedupe(
  alert: PushAlertEvent,
  options?: {
    gatesPassed?: string[];
    gatesFailed?: string[];
    score?: number;
    poolAddress?: string | null;
    cooldownMinutes?: number;
  }
): Promise<{ dbId: string | null; isNew: boolean }> {
  const cooldownMin = options?.cooldownMinutes ?? 30;
  const bucket = Math.floor(Date.now() / (cooldownMin * 60_000));
  const dedupeKey = `${alert.mint}:${alert.alertKind}:${bucket}`;

  const prevCooldown = memAlertCooldowns.get(dedupeKey);
  if (prevCooldown && Date.now() < prevCooldown) {
    return { dbId: null, isNew: false };
  }
  const cooldownUntilIso = new Date(Date.now() + cooldownMin * 60_000).toISOString();
  memAlertCooldowns.set(dedupeKey, Date.now() + cooldownMin * 60_000);
  if (memAlertCooldowns.size > 500) {
    const oldest = memAlertCooldowns.keys().next().value;
    if (oldest) memAlertCooldowns.delete(oldest);
  }

  const sb = isDbReady();
  if (!sb) return { dbId: null, isNew: true };

  try {
    const { data, error } = await sb
      .from('alerts')
      .insert({
        external_id: alert.id,
        mint: alert.mint,
        dedupe_key: dedupeKey,
        alert_kind: alert.alertKind,
        symbol: alert.symbol.slice(0, 32),
        caller: alert.caller.slice(0, 120),
        gates_passed: options?.gatesPassed ?? ['mc', 'age', 'holders', 'non_bot', 'engagement'],
        gates_failed: options?.gatesFailed ?? [],
        score: options?.score ?? 100,
        payload: {
          ...alert,
          poolAddress: options?.poolAddress ?? null,
        },
        cooldown_until: cooldownUntilIso,
      })
      .select('id')
      .single();

    if (error) {
      if (isDuplicateKeyError(error)) {
        const { data: existing } = await sb
          .from('alerts')
          .select('id')
          .eq('dedupe_key', dedupeKey)
          .maybeSingle();
        return { dbId: existing?.id ?? null, isNew: false };
      }
      return { dbId: null, isNew: true };
    }
    return { dbId: data?.id ?? null, isNew: true };
  } catch {
    return { dbId: null, isNew: true };
  }
}

export interface StrategyRecord {
  id: string;
  name: string;
  kind: 'standard' | 'sandbox';
  version: number;
  params: PaperTradeConfig;
}

export async function getActiveStrategyRecord(
  kind: 'standard' | 'sandbox'
): Promise<StrategyRecord | null> {
  const sb = isDbReady();
  if (!sb) return null;
  try {
    const { data } = await sb
      .from('strategies')
      .select('*')
      .eq('kind', kind)
      .eq('is_active', true)
      .order('version', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!data) return null;
    return {
      id: data.id,
      name: data.name,
      kind: data.kind,
      version: data.version,
      params: data.params as PaperTradeConfig,
    };
  } catch {
    return null;
  }
}

export async function bumpSandboxStrategyVersion(
  params: PaperTradeConfig
): Promise<StrategyRecord | null> {
  const sb = isDbReady();
  if (!sb) return null;
  try {
    const name = 'Sandbox User Config';
    const { data: last } = await sb
      .from('strategies')
      .select('version')
      .eq('name', name)
      .eq('kind', 'sandbox')
      .order('version', { ascending: false })
      .limit(1)
      .maybeSingle();
    const nextVersion = (last?.version ?? 0) + 1;

    await sb
      .from('strategies')
      .update({ is_active: false })
      .eq('name', name)
      .eq('kind', 'sandbox');

    const { data, error } = await sb
      .from('strategies')
      .insert({
        name,
        kind: 'sandbox',
        version: nextVersion,
        params,
        is_active: true,
      })
      .select('*')
      .single();

    if (error || !data) return null;
    return {
      id: data.id,
      name: data.name,
      kind: 'sandbox',
      version: data.version,
      params: data.params as PaperTradeConfig,
    };
  } catch {
    return null;
  }
}

export async function upsertPaperTradeToDb(
  pos: PaperTradePosition,
  strategyId: string | null,
  strategyKind: 'standard' | 'sandbox'
): Promise<void> {
  const sb = isDbReady();
  if (!sb || !strategyId) return;

  try {
    await sb.from('paper_trades').upsert(
      {
        external_id: pos.id,
        mint: pos.mint,
        symbol: pos.symbol.slice(0, 32),
        pool_address: pos.poolAddress ?? null,
        strategy_id: strategyId,
        strategy_kind: strategyKind,
        status: pos.status,
        entry_price: pos.entryPriceUsd,
        entry_at: pos.openedAt,
        entry_slippage_pct: pos.entrySlippagePct ?? 0,
        position_size_sol: pos.amountSol,
        exit_price: pos.exitPriceUsd,
        exit_at: pos.closedAt,
        exit_reason: pos.closeReason,
        realized_pnl_sol: pos.netPnlSol,
        realized_pnl_pct: pos.netPnlPct,
        peak_price: pos.entryPriceUsd * (1 + pos.maxPeakPct / 100),
        peak_pct: pos.maxPeakPct,
        drawdown_pct: pos.maxDrawdownPct,
        checkpoint: [
          {
            t: Date.parse(pos.lastCheckedAt) || Date.now(),
            price: pos.currentPriceUsd,
            pnlPct: pos.netPnlPct,
          },
        ],
        payload: {
          ...pos,
          strategyKind,
        },
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'external_id' }
    );
  } catch {
    // Non-fatal
  }
}

export async function deletePaperTradesByKind(kind: 'standard' | 'sandbox'): Promise<void> {
  const sb = isDbReady();
  if (!sb) return;
  try {
    await sb.from('paper_trades').delete().eq('strategy_kind', kind);
  } catch {
    // Non-fatal
  }
}

export async function findRecentPaperTradesInDb(
  mint: string,
  strategyKind: 'standard' | 'sandbox',
  withinMinutes = 60
): Promise<{ conflict: boolean; positions: PaperTradePosition[] }> {
  const sb = isDbReady();
  if (!sb) return { conflict: false, positions: [] };
  try {
    const slSinceIso = new Date(Date.now() - 6 * 3_600_000).toISOString();
    const { data } = await sb
      .from('paper_trades')
      .select('id, status, entry_at, exit_at, payload')
      .eq('mint', mint)
      .eq('strategy_kind', strategyKind)
      .gte('entry_at', slSinceIso)
      .limit(10);

    if (!data || data.length === 0) return { conflict: false, positions: [] };
    const nowMs = Date.now();
    const recentThresholdMs = withinMinutes * 60_000;
    const conflictingPositions: PaperTradePosition[] = [];
    let hasConflict = false;

    for (const row of data) {
      const entryMs = Date.parse(String(row.entry_at || '')) || 0;
      const closedMs = Date.parse(String(row.exit_at || row.entry_at || '')) || 0;
      const rowMatches =
        row.status === 'open' ||
        nowMs - entryMs < recentThresholdMs ||
        (row.status === 'sl_hit' && nowMs - closedMs < 6 * 3_600_000);

      if (rowMatches) {
        hasConflict = true;
        if (row.payload && typeof row.payload === 'object') {
          conflictingPositions.push(row.payload as PaperTradePosition);
        }
      }
    }
    return { conflict: hasConflict, positions: conflictingPositions };
  } catch {
    return { conflict: false, positions: [] };
  }
}

export async function hasRecentPaperTradeInDb(
  mint: string,
  strategyKind: 'standard' | 'sandbox',
  withinMinutes = 60
): Promise<boolean> {
  const res = await findRecentPaperTradesInDb(mint, strategyKind, withinMinutes);
  return res.conflict;
}

export async function dedupeDeployOverlapTradesInDb(): Promise<number> {
  const sb = isDbReady();
  if (!sb) return 0;
  try {
    const { data } = await sb
      .from('paper_trades')
      .select('id, mint, strategy_kind, entry_at, status')
      .order('entry_at', { ascending: true })
      .limit(500);

    if (!data || data.length < 2) return 0;
    const seenByKey = new Map<string, number>();
    const duplicateIds: string[] = [];

    for (const row of data) {
      const key = `${row.strategy_kind}:${row.mint}`;
      const entryMs = Date.parse(String(row.entry_at || '')) || 0;
      const prevMs = seenByKey.get(key);
      if (prevMs !== undefined && Math.abs(entryMs - prevMs) <= 5 * 60_000) {
        duplicateIds.push(String(row.id));
      } else {
        seenByKey.set(key, entryMs);
      }
    }

    if (duplicateIds.length > 0) {
      await sb.from('paper_trades').delete().in('id', duplicateIds);
    }
    return duplicateIds.length;
  } catch {
    return 0;
  }
}


export async function saveCriteriaToDb(criteria: FilterCriteria): Promise<void> {
  const sb = isDbReady();
  if (!sb) return;
  try {
    await sb.from('app_settings').upsert(
      {
        key: 'radar_criteria',
        value: criteria,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    );
  } catch {
    // Non-fatal
  }
}

export async function syncCustomHunterSourcesToDb(sources: KolHunterSource[]): Promise<void> {
  const sb = isDbReady();
  if (!sb) return;
  const custom = sources.filter((s) => !s.builtIn);
  if (custom.length === 0) return;

  try {
    await sb.from('hunter_sources').upsert(
      custom.map((s) => ({
        external_id: s.id,
        name: s.id,
        kind: s.kind === 'telegram_channel' ? 'social' : 'onchain',
        source_kind: s.kind,
        label: s.label.slice(0, 120),
        target: s.target.slice(0, 120),
        built_in: false,
        enabled: s.enabled,
        discovered_kols_count: s.discoveredKolsCount,
        discovered_cas_count: s.discoveredCasCount,
        updated_at: new Date().toISOString(),
      })),
      { onConflict: 'name' }
    );
  } catch {
    // Non-fatal
  }
}

export async function saveMonidBudgetToDb(budget: MonidBudgetState): Promise<void> {
  const sb = isDbReady();
  if (!sb) return;
  try {
    await sb.from('app_settings').upsert(
      {
        key: 'monid_budget_state',
        value: budget,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    );
  } catch {
    // Non-fatal
  }
}

export async function saveApifyBudgetToDb(budget: ApifyBudgetState): Promise<void> {
  const sb = isDbReady();
  if (!sb) return;
  try {
    await sb.from('app_settings').upsert(
      {
        key: 'apify_budget_state',
        value: budget,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    );
  } catch {
    // Non-fatal
  }
}

export async function saveRedditBudgetToDb(budget: RedditMonidBudgetState): Promise<void> {
  const sb = isDbReady();
  if (!sb) return;
  try {
    await sb.from('app_settings').upsert(
      {
        key: 'reddit_monid_budget_state',
        value: budget,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    );
  } catch {
    // Non-fatal
  }
}

export async function saveFomoBudgetToDb(budget: FomoBudgetState): Promise<void> {
  const sb = isDbReady();
  if (!sb) return;
  try {
    await sb.from('app_settings').upsert(
      {
        key: 'fomo_budget_state',
        value: budget,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    );
  } catch {
    // Non-fatal
  }
}

export async function saveSocialScanBudgetToDb(budget: SocialScanBudgetState): Promise<void> {
  const sb = isDbReady();
  if (!sb) return;
  try {
    await sb.from('app_settings').upsert(
      {
        key: 'socialscan_budget_state',
        value: budget,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'key' }
    );
  } catch {
    // Non-fatal
  }
}

export interface BootHydrationBundle {
  criteria: FilterCriteria | null;
  monidBudget: Partial<MonidBudgetState> | null;
  apifyBudget: Partial<ApifyBudgetState> | null;
  redditBudget: Partial<RedditMonidBudgetState> | null;
  fomoBudget: Partial<FomoBudgetState> | null;
  socialscanBudget: Partial<SocialScanBudgetState> | null;
  socialscanEnrichments: Array<{ mint: string; enrichment: TokenSocialScanEnrichment }>;
  standardStrategy: StrategyRecord | null;
  sandboxStrategy: StrategyRecord | null;
  standardPositions: PaperTradePosition[];
  sandboxPositions: PaperTradePosition[];
  recentAlerts: PushAlertEvent[];
  kols: KolProfile[];
  customHunterSources: KolHunterSource[];
}

export async function hydrateBootStateFromDb(): Promise<BootHydrationBundle | null> {
  const sb = isDbReady();
  if (!sb) return null;

  await ensureDefaultSeeds();
  await dedupeDeployOverlapTradesInDb();

  // Purge garbage / unverified / zero-follower / placeholder KOL rows BEFORE loading into memory
  try {
    await Promise.all([
      sb.from('kols').delete().is('manual_override', null).is('followers_count', null),
      sb.from('kols').delete().is('manual_override', null).lte('followers_count', 0),
      sb
        .from('kols')
        .delete()
        .is('manual_override', null)
        .or('handle.like.rd\\_%,handle.in.(fomotrending,fomotrader,larpcheckfeed,webradar)'),
    ]);
  } catch {
    // Non-fatal cleanup
  }

  const recentCutoffIso = new Date(Date.now() - 6 * 60 * 60_000).toISOString();
  const [
    criteriaRes,
    monidBudgetRes,
    apifyBudgetRes,
    redditBudgetRes,
    fomoBudgetRes,
    socialscanBudgetRes,
    socialscanTokensRes,
    stdStrat,
    sbxStrat,
    stdTradesRes,
    sbxTradesRes,
    alertsRes,
    kolsRes,
    customSrcRes,
  ] = await Promise.all([
    sb.from('app_settings').select('value').eq('key', 'radar_criteria').maybeSingle(),
    sb.from('app_settings').select('value').eq('key', 'monid_budget_state').maybeSingle(),
    sb.from('app_settings').select('value').eq('key', 'apify_budget_state').maybeSingle(),
    sb.from('app_settings').select('value').eq('key', 'reddit_monid_budget_state').maybeSingle(),
    sb.from('app_settings').select('value').eq('key', 'fomo_budget_state').maybeSingle(),
    sb.from('app_settings').select('value').eq('key', 'socialscan_budget_state').maybeSingle(),
    sb
      .from('tokens')
      .select('mint, payload')
      .not('payload->socialscan', 'is', null)
      .gte('updated_at', recentCutoffIso)
      .order('updated_at', { ascending: false })
      .limit(200),
    getActiveStrategyRecord('standard'),
    getActiveStrategyRecord('sandbox'),
    sb
      .from('paper_trades')
      .select('payload')
      .eq('strategy_kind', 'standard')
      .order('entry_at', { ascending: false })
      .limit(400),
    sb
      .from('paper_trades')
      .select('payload')
      .eq('strategy_kind', 'sandbox')
      .order('entry_at', { ascending: false })
      .limit(400),
    sb
      .from('alerts')
      .select('payload')
      .order('created_at', { ascending: false })
      .limit(100),
    sb
      .from('kols')
      .select('payload')
      .order('followers_count', { ascending: false, nullsFirst: false })
      .limit(2500),
    sb
      .from('hunter_sources')
      .select('*')
      .eq('built_in', false)
      .order('created_at', { ascending: true }),
  ]);

  const extractPayloads = <T>(rows: Array<{ payload?: unknown }> | null | undefined): T[] =>
    (rows ?? [])
      .map((r) => r.payload as T | undefined)
      .filter((x): x is T => Boolean(x && typeof x === 'object'));

  const socialscanEnrichments: Array<{ mint: string; enrichment: TokenSocialScanEnrichment }> = [];
  for (const row of socialscanTokensRes.data ?? []) {
    const mint = typeof row.mint === 'string' ? row.mint : '';
    const payloadObj =
      row.payload && typeof row.payload === 'object'
        ? (row.payload as { socialscan?: unknown })
        : null;
    const ss = payloadObj?.socialscan as TokenSocialScanEnrichment | null | undefined;
    if (mint && ss && typeof ss === 'object' && typeof ss.fetchedAt === 'string') {
      socialscanEnrichments.push({ mint, enrichment: ss });
    }
  }

  const customHunterSources: KolHunterSource[] = (customSrcRes.data ?? []).map((row) => ({
    id: String(row.external_id || row.name),
    kind: (row.source_kind as KolHunterSource['kind']) || 'telegram_channel',
    label: String(row.label || row.target),
    target: String(row.target || ''),
    builtIn: false,
    enabled: Boolean(row.enabled),
    status: row.circuit_open_until ? 'error' : row.enabled ? 'active' : 'idle',
    lastRunAt: row.last_polled_at ? String(row.last_polled_at) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    discoveredKolsCount: Number(row.discovered_kols_count ?? 0),
    discoveredCasCount: Number(row.discovered_cas_count ?? 0),
    consecutiveErrors: Number(row.consecutive_errors ?? 0),
    circuitOpenUntil: row.circuit_open_until ? String(row.circuit_open_until) : null,
  }));

  return {
    criteria: (criteriaRes.data?.value as FilterCriteria | undefined) ?? null,
    monidBudget: (monidBudgetRes.data?.value as Partial<MonidBudgetState> | undefined) ?? null,
    apifyBudget: (apifyBudgetRes.data?.value as Partial<ApifyBudgetState> | undefined) ?? null,
    redditBudget: (redditBudgetRes.data?.value as Partial<RedditMonidBudgetState> | undefined) ?? null,
    fomoBudget: (fomoBudgetRes.data?.value as Partial<FomoBudgetState> | undefined) ?? null,
    socialscanBudget:
      (socialscanBudgetRes.data?.value as Partial<SocialScanBudgetState> | undefined) ?? null,
    socialscanEnrichments,
    standardStrategy: stdStrat,
    sandboxStrategy: sbxStrat,
    standardPositions: extractPayloads<PaperTradePosition>(stdTradesRes.data),
    sandboxPositions: extractPayloads<PaperTradePosition>(sbxTradesRes.data),
    recentAlerts: extractPayloads<PushAlertEvent>(alertsRes.data),
    kols: extractPayloads<KolProfile>(kolsRes.data),
    customHunterSources,
  };
}

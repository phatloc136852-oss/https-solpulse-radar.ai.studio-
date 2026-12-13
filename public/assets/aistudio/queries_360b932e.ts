import { supabase } from './client';
import type {
  NormalizedSignal,
  EnrichedToken,
  GateReport,
  CallClass,
  CaiDecisionOutput,
  Strategy,
} from '../types';

/** true nếu lỗi là do vi phạm UNIQUE constraint của Postgres (code 23505). */
function isDuplicateKeyError(error: { code?: string } | null): boolean {
  return error?.code === '23505';
}

// ---------------------------------------------------------------
// raw_events — lớp idempotency đầu tiên, trước mọi xử lý.
// ---------------------------------------------------------------
export async function insertRawEvent(signal: NormalizedSignal): Promise<{ isNew: boolean }> {
  const { error } = await supabase.from('raw_events').insert({
    source: signal.source,
    source_event_id: signal.sourceEventId,
    mint: signal.mint,
    payload: signal.raw,
  });
  if (error) {
    if (isDuplicateKeyError(error)) return { isNew: false }; // đã xử lý event này rồi, bỏ qua im lặng
    throw error;
  }
  return { isNew: true };
}

// ---------------------------------------------------------------
// hunter_sources — health/circuit breaker
// ---------------------------------------------------------------
export async function markSourceSuccess(name: string): Promise<void> {
  await supabase
    .from('hunter_sources')
    .update({ last_polled_at: new Date().toISOString(), last_error: null, consecutive_errors: 0 })
    .eq('name', name);
}

export async function markSourceError(name: string, errorMessage: string): Promise<number> {
  const { data } = await supabase
    .from('hunter_sources')
    .select('consecutive_errors')
    .eq('name', name)
    .single();
  const nextCount = (data?.consecutive_errors ?? 0) + 1;
  await supabase
    .from('hunter_sources')
    .update({
      last_polled_at: new Date().toISOString(),
      last_error: errorMessage,
      consecutive_errors: nextCount,
    })
    .eq('name', name);
  return nextCount;
}

export async function openCircuitBreaker(name: string, untilIso: string): Promise<void> {
  await supabase.from('hunter_sources').update({ circuit_open_until: untilIso }).eq('name', name);
}

export async function isCircuitOpen(name: string): Promise<boolean> {
  const { data } = await supabase
    .from('hunter_sources')
    .select('circuit_open_until')
    .eq('name', name)
    .single();
  if (!data?.circuit_open_until) return false;
  return new Date(data.circuit_open_until).getTime() > Date.now();
}

// ---------------------------------------------------------------
// tokens
// ---------------------------------------------------------------
export async function upsertTokenSeen(signal: NormalizedSignal): Promise<void> {
  await supabase.from('tokens').upsert(
    {
      mint: signal.mint,
      chain: signal.chain,
      first_seen_source: signal.source,
      age_minutes_at_detection: signal.ageMinutes ?? null,
    },
    { onConflict: 'mint', ignoreDuplicates: true }
  );
}

export async function enrichToken(enriched: EnrichedToken): Promise<void> {
  await supabase
    .from('tokens')
    .update({
      mint_authority_renounced: enriched.mintAuthorityRenounced,
      freeze_authority_renounced: enriched.freezeAuthorityRenounced,
      is_token2022: enriched.isToken2022,
      lp_locked: enriched.lpLocked,
      lp_owner: enriched.lpOwner,
      bundler_pct: enriched.bundlerPct,
      holder_count: enriched.holderCount,
      rug_checked_at: new Date().toISOString(),
      rug_check_raw: enriched.rugCheckRaw ?? null,
      updated_at: new Date().toISOString(),
    })
    .eq('mint', enriched.mint);
}

// ---------------------------------------------------------------
// token_calls — UNIQUE(mint, handle, tweet_id) chống trùng kèo
// ---------------------------------------------------------------
export async function insertTokenCall(
  signal: NormalizedSignal,
  callClass: CallClass
): Promise<{ isNew: boolean }> {
  const { error } = await supabase.from('token_calls').insert({
    mint: signal.mint,
    source: signal.source,
    handle: signal.handle ?? null,
    tweet_id: signal.tweetId ?? null,
    call_class: callClass,
    price_usd_at_call: signal.priceUsd ?? null,
    mc_usd_at_call: signal.mcUsd ?? null,
    lp_usd_at_call: signal.lpUsd ?? null,
    buy_sell_ratio_at_call: signal.buySellRatio ?? null,
    raw_text: signal.rawText ?? null,
    called_at: signal.detectedAt,
  });
  if (error) {
    if (isDuplicateKeyError(error)) return { isNew: false };
    throw error;
  }
  return { isNew: true };
}

export async function countPriorCallsInWindow(mint: string, sinceIso: string): Promise<number> {
  const { count } = await supabase
    .from('token_calls')
    .select('id', { count: 'exact', head: true })
    .eq('mint', mint)
    .gte('called_at', sinceIso);
  return count ?? 0;
}

// ---------------------------------------------------------------
// alerts — UNIQUE(dedupe_key) chống lặp thông báo
// ---------------------------------------------------------------
export async function insertAlert(params: {
  mint: string;
  dedupeKey: string;
  gateReport: GateReport;
  payload: Record<string, unknown>;
  cooldownUntilIso: string;
}): Promise<{ id: string; isNew: boolean }> {
  const { data, error } = await supabase
    .from('alerts')
    .insert({
      mint: params.mint,
      dedupe_key: params.dedupeKey,
      gates_passed: params.gateReport.gatesPassed,
      gates_failed: params.gateReport.gatesFailed,
      score: params.gateReport.score,
      payload: params.payload,
      cooldown_until: params.cooldownUntilIso,
    })
    .select('id')
    .single();
  if (error) {
    if (isDuplicateKeyError(error)) {
      const { data: existing } = await supabase
        .from('alerts')
        .select('id')
        .eq('dedupe_key', params.dedupeKey)
        .single();
      return { id: existing?.id ?? '', isNew: false };
    }
    throw error;
  }
  return { id: data.id, isNew: true };
}

// ---------------------------------------------------------------
// strategies — không UPDATE đè, luôn bump version để giữ lịch sử
// ---------------------------------------------------------------
export async function getActiveStrategy(name: string, kind: 'standard' | 'sandbox'): Promise<Strategy | null> {
  const { data } = await supabase
    .from('strategies')
    .select('*')
    .eq('name', name)
    .eq('kind', kind)
    .eq('is_active', true)
    .order('version', { ascending: false })
    .limit(1)
    .single();
  if (!data) return null;
  return {
    id: data.id,
    name: data.name,
    kind: data.kind,
    version: data.version,
    params: data.params,
    isActive: data.is_active,
  };
}

export async function createStrategyVersion(
  name: string,
  kind: 'standard' | 'sandbox',
  params: Strategy['params']
): Promise<Strategy> {
  const { data: last } = await supabase
    .from('strategies')
    .select('version')
    .eq('name', name)
    .eq('kind', kind)
    .order('version', { ascending: false })
    .limit(1)
    .single();
  const nextVersion = (last?.version ?? 0) + 1;
  // Tắt active ở bản cũ để chỉ 1 version active tại 1 thời điểm cho mỗi (name, kind)
  await supabase.from('strategies').update({ is_active: false }).eq('name', name).eq('kind', kind);
  const { data, error } = await supabase
    .from('strategies')
    .insert({ name, kind, version: nextVersion, params, is_active: true })
    .select('*')
    .single();
  if (error) throw error;
  return {
    id: data.id,
    name: data.name,
    kind: data.kind,
    version: data.version,
    params: data.params,
    isActive: data.is_active,
  };
}

// ---------------------------------------------------------------
// paper_trades
// ---------------------------------------------------------------
export async function openPaperTrade(params: {
  mint: string;
  alertId: string;
  strategyId: string;
  entryPrice: number;
  entrySlippagePct: number;
  positionSizeUsd: number;
}): Promise<string> {
  const { data, error } = await supabase
    .from('paper_trades')
    .insert({
      mint: params.mint,
      alert_id: params.alertId,
      strategy_id: params.strategyId,
      status: 'open',
      entry_price: params.entryPrice,
      entry_at: new Date().toISOString(),
      entry_slippage_pct: params.entrySlippagePct,
      position_size_usd: params.positionSizeUsd,
      peak_price: params.entryPrice,
      peak_at: new Date().toISOString(),
      checkpoint: [{ t: Date.now(), price: params.entryPrice, pnlPct: 0 }],
    })
    .select('id')
    .single();
  if (error) throw error;
  return data.id;
}

export async function appendCheckpoint(tradeId: string, point: { t: number; price: number; pnlPct: number }): Promise<void> {
  const { data } = await supabase.from('paper_trades').select('checkpoint').eq('id', tradeId).single();
  const checkpoint = Array.isArray(data?.checkpoint) ? data!.checkpoint : [];
  checkpoint.push(point);
  await supabase.from('paper_trades').update({ checkpoint, updated_at: new Date().toISOString() }).eq('id', tradeId);
}

export async function closePaperTrade(
  tradeId: string,
  params: { exitPrice: number; exitReason: string; realizedPnlUsd: number; realizedPnlPct: number }
): Promise<void> {
  await supabase
    .from('paper_trades')
    .update({
      status: 'closed',
      exit_price: params.exitPrice,
      exit_at: new Date().toISOString(),
      exit_reason: params.exitReason,
      realized_pnl_usd: params.realizedPnlUsd,
      realized_pnl_pct: params.realizedPnlPct,
      updated_at: new Date().toISOString(),
    })
    .eq('id', tradeId);
}

// ---------------------------------------------------------------
// cai_decisions / cai_memory
// ---------------------------------------------------------------
export async function recordCaiDecision(params: {
  mint: string;
  alertId: string;
  output: CaiDecisionOutput;
  inputSnapshot: Record<string, unknown>;
}): Promise<void> {
  await supabase.from('cai_decisions').insert({
    mint: params.mint,
    alert_id: params.alertId,
    decision: params.output.decision,
    confidence: params.output.confidence,
    reasons: params.output.reasons,
    model_version: params.output.modelVersion,
    input_snapshot: params.inputSnapshot,
  });
}

export async function getCaiMemory(key: string, scope: string, modelVersion: string): Promise<unknown | null> {
  const { data } = await supabase
    .from('cai_memory')
    .select('value')
    .eq('key', key)
    .eq('scope', scope)
    .eq('model_version', modelVersion)
    .single();
  return data?.value ?? null;
}

export async function setCaiMemory(key: string, scope: string, modelVersion: string, value: unknown): Promise<void> {
  // Không UPDATE đè version cũ — mỗi model_version giữ bản ghi riêng (xem UNIQUE(key, scope, model_version))
  await supabase.from('cai_memory').upsert(
    { key, scope, model_version: modelVersion, value },
    { onConflict: 'key,scope,model_version' }
  );
}

import type {
  FilterCriteria,
  SocialScanBudgetStatus,
  SocialScanCandleStructure,
  SocialScanHolderBreakdown,
  SocialScanNotableWallet,
  SocialScanOhlcvSummary,
  SocialScanTradesSummary,
  TokenSocialScanEnrichment,
} from '../src/shared/types.ts';

/**
 * SocialScan On-Chain Data API v1 client (https://data.socialscan.sh/v1).
 * Official OpenAPI 3.1 contract:
 * - Auth: Authorization: Bearer <SOCIALSCAN_API_KEY> (server-side ONLY)
 * - GET /v1/tokens -> 1 credit for up to 100 tokens
 * - GET /v1/holders -> 1 credit per token (max 10 tokens, limit 1..150)
 * - GET /v1/ohlcv -> 1 credit per token (max 10 tokens, timeframe 5m, metric price/marketCap)
 * - GET /v1/trades -> 1 credit per token (max 10 tokens, limit 1..100)
 * - GET /v1/positions -> 1 credit per wallet (max 100 wallets)
 *
 * Strategy: STRICT fallback + priority-token enrichment with a daily credit cap
 * so the 25,000-credit free allowance lasts the full 30-day period.
 */

const SOCIALSCAN_API_BASE = 'https://data.socialscan.sh/v1';
const REQUEST_TIMEOUT_MS = 10_000;
const MIN_REQUEST_GAP_MS = 250;
const SOL_MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const TOKEN_SNAPSHOT_TTL_MS = 8 * 60_000;
const TOKEN_MISS_TTL_MS = 30 * 60_000;
const HOLDERS_FALLBACK_TTL_MS = 8 * 60_000;
const ENRICHMENT_TTL_MS = 45 * 60_000;
const ENRICHMENT_MISS_TTL_MS = 15 * 60_000;

const MAX_TOKEN_CACHE = 500;
const MAX_TOKEN_MISS_CACHE = 800;
const MAX_HOLDERS_CACHE = 400;
const MAX_ENRICHMENT_CACHE = 400;

const EXCLUDED_HOLDER_FLAGS = new Set([
  'liquidity_pool',
  'locker',
  'token_contract',
  'system',
  'marketplace',
]);

const SMART_TRADER_FLAGS = new Set(['kol', 'fomo', 'pro_trader', 'whale']);

interface UiMoney {
  native?: string | number | null;
  usd?: string | number | null;
}

interface UiTokenWindowStats {
  buyCount?: number | null;
  sellCount?: number | null;
  buyVolume?: UiMoney | null;
  sellVolume?: UiMoney | null;
  priceChangePct?: string | number | null;
  volume?: UiMoney | null;
}

interface UiTokenHolders {
  count?: number | null;
  top10Pct?: string | number | null;
  bundlerPct?: string | number | null;
  insiderPct?: string | number | null;
  devPct?: string | number | null;
  freshWalletPct?: string | number | null;
  sniperPct?: string | number | null;
  phishingPct?: string | number | null;
  fomoPct?: string | number | null;
  fomoCount?: number | null;
  proTraderPct?: string | number | null;
  proTraderCount?: number | null;
}

interface UiTokenSecurity {
  lpBurntPct?: string | number | null;
  rugPct?: string | number | null;
}

interface UiTokenPool {
  dex?: string | null;
  pool?: string | null;
  liquidity?: UiMoney | null;
  volume24h?: UiMoney | null;
}

interface UiSpotTokenRaw {
  address?: string;
  chain?: string;
  symbol?: string | null;
  name?: string | null;
  logo?: string | null;
  createdAt?: number | null;
  price?: UiMoney | null;
  marketCap?: UiMoney | null;
  fdv?: UiMoney | null;
  liquidity?: UiMoney | null;
  holders?: UiTokenHolders | null;
  security?: UiTokenSecurity | null;
  stats?: {
    '5m'?: UiTokenWindowStats | null;
    '1h'?: UiTokenWindowStats | null;
    '24h'?: UiTokenWindowStats | null;
  } | null;
  pools?: UiTokenPool[] | null;
  metadata?: {
    website?: string | null;
    twitter?: string | null;
  } | null;
}

interface UiSpotHolderRaw {
  address?: string;
  supplyPct?: string | number | null;
  flags?: string[] | null;
}

interface UiHolderSeriesRaw {
  address?: string;
  chain?: string;
  holderCount?: number | null;
  holders?: UiSpotHolderRaw[] | null;
}

interface UiCandleRaw {
  time?: number;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  volume?: number;
}

interface UiCandleSeriesRaw {
  address?: string;
  chain?: string;
  candles?: UiCandleRaw[] | null;
}

interface UiWalletIdentityRaw {
  label?: string | null;
  handle?: string | null;
  name?: string | null;
}

interface UiSpotTradeRaw {
  side?: string;
  timestamp?: number;
  trader?: string;
  flags?: string[] | null;
  identities?: UiWalletIdentityRaw[] | null;
  volume?: UiMoney | null;
}

interface UiSpotTradesRaw {
  trades?: UiSpotTradeRaw[] | null;
}

interface UiSpotPositionRaw {
  walletAddress?: string;
  token?: string;
  realizedPnl?: UiMoney | null;
  unrealizedPnl?: UiMoney | null;
  totalPnl?: UiMoney | null;
  pnlPct?: string | number | null;
}

interface UiSpotPositionsRaw {
  positions?: UiSpotPositionRaw[] | null;
}

export interface SocialScanTokenSnapshot {
  mint: string;
  symbol: string | null;
  name: string | null;
  imageUrl: string | null;
  dexId: string | null;
  pairAddress: string | null;
  pairCreatedAt: number | null;
  priceUsd: number | null;
  marketCap: number | null;
  fdv: number | null;
  liquidityUsd: number | null;
  priceChange5m: number | null;
  priceChange1h: number | null;
  priceChange24h: number | null;
  volume24h: number | null;
  buys5m: number | null;
  sells5m: number | null;
  buys1h: number | null;
  sells1h: number | null;
  buys24h: number | null;
  sells24h: number | null;
  websiteUrl: string | null;
  holders: number | null;
  top10Pct: number | null;
  holderBreakdown: SocialScanHolderBreakdown;
}

export interface SocialScanHoldersFallbackResult {
  holders: number | null;
  top10Pct: number | null;
  lpLockedPct: number | null;
}

function currentUtcDayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function getDailyCreditBudget(): number {
  const parsed = Number(process.env.SOCIALSCAN_DAILY_CREDIT_BUDGET);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return Math.round(parsed);
  }
  return 750; // ~22,500 credits / 30 days -> safe margin inside 25,000 free credits
}

function parseFinite(val: unknown): number | null {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseMoneyUsd(m: UiMoney | null | undefined): number | null {
  return m ? parseFinite(m.usd) : null;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

let lastRequestAtMs = 0;
let utcDayKey = currentUtcDayKey();
let creditsUsedToday = 0;
let creditsRemainingServer: number | null = null;
let lastCreditCost: number | null = null;
let rateLimitRemaining: number | null = null;
let keyBlockedUntilMs = 0;
let exhaustedUntilMs = 0;
let rateCooldownUntilMs = 0;
let lastErrorMsg: string | null = null;
let lastUpdatedAt: string | null = null;

export interface SocialScanBudgetState {
  utcDayKey: string;
  creditsUsedToday: number;
  creditsRemainingServer: number | null;
  lastCreditCost: number | null;
  lastUpdatedAt: string | null;
}

let budgetSyncHandler: ((state: SocialScanBudgetState) => void) | null = null;

export function setSocialScanBudgetSyncHandler(
  cb: ((state: SocialScanBudgetState) => void) | null
): void {
  budgetSyncHandler = cb;
}

function emitBudgetSync(): void {
  if (!budgetSyncHandler) return;
  try {
    budgetSyncHandler({
      utcDayKey,
      creditsUsedToday,
      creditsRemainingServer,
      lastCreditCost,
      lastUpdatedAt,
    });
  } catch {
    // Non-fatal persistence callback
  }
}

export function hydrateSocialScanBudgetState(saved: Partial<SocialScanBudgetState>): void {
  const today = currentUtcDayKey();
  if (typeof saved.utcDayKey === 'string' && saved.utcDayKey === today) {
    if (typeof saved.creditsUsedToday === 'number' && Number.isFinite(saved.creditsUsedToday)) {
      creditsUsedToday = Math.max(0, Math.round(saved.creditsUsedToday));
    }
    utcDayKey = today;
  } else {
    utcDayKey = today;
    creditsUsedToday = 0;
  }
  if (
    typeof saved.creditsRemainingServer === 'number' &&
    Number.isFinite(saved.creditsRemainingServer) &&
    saved.creditsRemainingServer >= 0
  ) {
    creditsRemainingServer = Math.round(saved.creditsRemainingServer);
  }
  if (typeof saved.lastCreditCost === 'number' && Number.isFinite(saved.lastCreditCost)) {
    lastCreditCost = Math.max(0, Math.round(saved.lastCreditCost));
  }
  if (typeof saved.lastUpdatedAt === 'string' && saved.lastUpdatedAt) {
    lastUpdatedAt = saved.lastUpdatedAt;
  }
}

const tokenSnapshotCache = new Map<string, { data: SocialScanTokenSnapshot; expiresAtMs: number }>();
const tokenMissCache = new Map<string, number>();
const holdersFallbackCache = new Map<
  string,
  { data: SocialScanHoldersFallbackResult; expiresAtMs: number }
>();
const enrichmentCache = new Map<
  string,
  { data: TokenSocialScanEnrichment; expiresAtMs: number }
>();

function rolloverUtcDayIfNeeded(): void {
  const today = currentUtcDayKey();
  if (today !== utcDayKey) {
    utcDayKey = today;
    creditsUsedToday = 0;
  }
}

export function hasSocialScanApiKey(): boolean {
  return Boolean(process.env.SOCIALSCAN_API_KEY?.trim());
}

function getSocialScanApiKey(): string {
  return process.env.SOCIALSCAN_API_KEY?.trim() || '';
}

export function getSocialScanBlockStatusMessage(): string | null {
  if (!hasSocialScanApiKey()) return null;
  rolloverUtcDayIfNeeded();
  const now = Date.now();
  if (now < keyBlockedUntilMs) {
    return lastErrorMsg || 'SOCIALSCAN_API_KEY không hợp lệ hoặc bị từ chối (401/403).';
  }
  if (now < exhaustedUntilMs) {
    return lastErrorMsg || 'SocialScan đã hết credits (402 CREDITS_EXHAUSTED).';
  }
  if (now < rateCooldownUntilMs) {
    const waitSec = Math.max(1, Math.ceil((rateCooldownUntilMs - now) / 1000));
    return `SocialScan đang tạm nghỉ ${waitSec}s (429).`;
  }
  const budget = getDailyCreditBudget();
  if (budget > 0 && creditsUsedToday >= budget) {
    return `Đã chạm trần ngân sách SocialScan hôm nay (${creditsUsedToday}/${budget} credits).`;
  }
  return null;
}

export function getSocialScanBudgetStatus(): SocialScanBudgetStatus {
  rolloverUtcDayIfNeeded();
  return {
    configured: hasSocialScanApiKey(),
    dailyBudget: getDailyCreditBudget(),
    creditsUsedToday,
    creditsRemainingServer,
    lastCreditCost,
    rateLimitRemaining,
    blockedReason: getSocialScanBlockStatusMessage(),
    utcDayKey,
    lastUpdatedAt,
  };
}

export function pruneExpiredSocialScanCaches(nowMs = Date.now()): void {
  for (const [k, v] of tokenSnapshotCache.entries()) {
    if (nowMs >= v.expiresAtMs) tokenSnapshotCache.delete(k);
  }
  for (const [k, exp] of tokenMissCache.entries()) {
    if (nowMs >= exp) tokenMissCache.delete(k);
  }
  for (const [k, v] of holdersFallbackCache.entries()) {
    if (nowMs >= v.expiresAtMs) holdersFallbackCache.delete(k);
  }
  for (const [k, v] of enrichmentCache.entries()) {
    if (nowMs >= v.expiresAtMs) enrichmentCache.delete(k);
  }
}

export function getCachedSocialScanHolderBreakdown(mint: string): SocialScanHolderBreakdown | null {
  const hit = tokenSnapshotCache.get(mint);
  if (!hit || Date.now() >= hit.expiresAtMs) return null;
  return hit.data.holderBreakdown;
}

export function getCachedSocialScanEnrichment(mint: string): TokenSocialScanEnrichment | null {
  const hit = enrichmentCache.get(mint);
  if (!hit || Date.now() >= hit.expiresAtMs) return null;
  return hit.data;
}

export function hydrateSocialScanEnrichmentCache(
  entries: Array<{ mint: string; enrichment: TokenSocialScanEnrichment }>
): number {
  const now = Date.now();
  let loaded = 0;
  for (const item of entries) {
    const mint = typeof item?.mint === 'string' ? item.mint.trim() : '';
    const enr = item?.enrichment;
    if (!SOL_MINT_RE.test(mint) || !enr || typeof enr.fetchedAt !== 'string') continue;
    const fetchedMs = Date.parse(enr.fetchedAt);
    if (!Number.isFinite(fetchedMs)) continue;
    const ttlMs = enr.ohlcv || enr.trades ? ENRICHMENT_TTL_MS : ENRICHMENT_MISS_TTL_MS;
    const expiresAtMs = fetchedMs + ttlMs;
    if (now >= expiresAtMs) continue;
    setBounded(enrichmentCache, mint, { data: enr, expiresAtMs }, MAX_ENRICHMENT_CACHE);
    loaded += 1;
  }
  return loaded;
}

function canSpendCredits(estimatedCost: number): boolean {
  if (!hasSocialScanApiKey()) return false;
  if (getSocialScanBlockStatusMessage()) return false;
  const budget = getDailyCreditBudget();
  if (budget > 0 && creditsUsedToday + estimatedCost > budget) {
    return false;
  }
  if (creditsRemainingServer !== null && creditsRemainingServer < estimatedCost) {
    return false;
  }
  return true;
}

async function socialScanRequestJson<T>(
  method: 'GET' | 'POST',
  endpointPath: string,
  estimatedCredits = 1,
  body?: unknown
): Promise<{
  ok: boolean;
  status: number;
  data: T | null;
  error: string | null;
  rateLimited?: boolean;
  chargedCredits?: number;
}> {
  const key = getSocialScanApiKey();
  if (!key) {
    return { ok: false, status: 0, data: null, error: 'Chưa cấu hình SOCIALSCAN_API_KEY.' };
  }
  rolloverUtcDayIfNeeded();
  const blockMsg = getSocialScanBlockStatusMessage();
  if (blockMsg) {
    return { ok: false, status: 0, data: null, error: blockMsg, rateLimited: true };
  }
  if (!canSpendCredits(estimatedCredits)) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: `Không đủ ngân sách credits SocialScan hôm nay (${creditsUsedToday}/${getDailyCreditBudget()}).`,
      rateLimited: true,
    };
  }

  const now = Date.now();
  const elapsed = now - lastRequestAtMs;
  if (elapsed < MIN_REQUEST_GAP_MS) {
    await new Promise((r) => setTimeout(r, MIN_REQUEST_GAP_MS - elapsed));
  }
  lastRequestAtMs = Date.now();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${key}`,
      'User-Agent': 'SolPulseRadar/1.0',
    };
    const init: RequestInit = {
      method,
      signal: controller.signal,
      headers,
    };
    if (method === 'POST' && body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const res = await fetch(`${SOCIALSCAN_API_BASE}${endpointPath}`, init);

    const rlRemHeader = res.headers.get('x-ratelimit-remaining');
    if (rlRemHeader !== null) {
      const rlNum = Number.parseInt(rlRemHeader, 10);
      if (Number.isFinite(rlNum)) rateLimitRemaining = rlNum;
    }

    if (res.status === 401 || res.status === 403) {
      keyBlockedUntilMs = Date.now() + 10 * 60_000;
      lastErrorMsg = `SocialScan từ chối API key (HTTP ${res.status}).`;
      lastUpdatedAt = new Date().toISOString();
      return { ok: false, status: res.status, data: null, error: lastErrorMsg };
    }

    if (res.status === 402) {
      exhaustedUntilMs = Date.now() + 6 * 60 * 60_000;
      creditsRemainingServer = 0;
      lastErrorMsg = 'SocialScan đã hết credits (HTTP 402 CREDITS_EXHAUSTED).';
      lastUpdatedAt = new Date().toISOString();
      emitBudgetSync();
      return { ok: false, status: 402, data: null, error: lastErrorMsg, rateLimited: true };
    }

    if (res.status === 429) {
      const retryRaw = res.headers.get('retry-after');
      const retrySec = retryRaw ? Number.parseInt(retryRaw, 10) : NaN;
      const waitMs =
        Number.isFinite(retrySec) && retrySec > 0 ? Math.min(300, retrySec) * 1000 : 60_000;
      rateCooldownUntilMs = Date.now() + waitMs;
      lastErrorMsg = `SocialScan chạm rate limit (HTTP 429), tạm nghỉ ${Math.round(waitMs / 1000)}s.`;
      lastUpdatedAt = new Date().toISOString();
      return { ok: false, status: 429, data: null, error: lastErrorMsg, rateLimited: true };
    }

    if (!res.ok) {
      lastErrorMsg = `SocialScan HTTP ${res.status}`;
      lastUpdatedAt = new Date().toISOString();
      return { ok: false, status: res.status, data: null, error: lastErrorMsg };
    }

    const costHeader = res.headers.get('x-credits-cost');
    const remHeader = res.headers.get('x-credits-remaining');
    const parsedCost = costHeader !== null ? Number.parseInt(costHeader, 10) : NaN;
    const charged = Number.isFinite(parsedCost) && parsedCost >= 0 ? parsedCost : estimatedCredits;
    lastCreditCost = charged;
    creditsUsedToday += charged;
    if (remHeader !== null) {
      const parsedRem = Number.parseInt(remHeader, 10);
      if (Number.isFinite(parsedRem) && parsedRem >= 0) {
        creditsRemainingServer = parsedRem;
      }
    }

    const data = (await res.json()) as T;
    lastErrorMsg = null;
    lastUpdatedAt = new Date().toISOString();
    emitBudgetSync();
    return { ok: true, status: res.status, data, error: null, chargedCredits: charged };
  } catch (err) {
    const msg =
      err instanceof Error ? `SocialScan lỗi kết nối: ${err.message}` : 'SocialScan lỗi mạng';
    lastErrorMsg = msg;
    lastUpdatedAt = new Date().toISOString();
    return { ok: false, status: 0, data: null, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

async function socialScanGetJson<T>(
  endpointPath: string,
  estimatedCredits = 1
): Promise<{
  ok: boolean;
  status: number;
  data: T | null;
  error: string | null;
  rateLimited?: boolean;
  chargedCredits?: number;
}> {
  return socialScanRequestJson<T>('GET', endpointPath, estimatedCredits);
}

function buildHolderBreakdownFromToken(raw: UiSpotTokenRaw): SocialScanHolderBreakdown {
  return {
    bundlerPct: parseFinite(raw.holders?.bundlerPct),
    insiderPct: parseFinite(raw.holders?.insiderPct),
    devPct: parseFinite(raw.holders?.devPct),
    freshWalletPct: parseFinite(raw.holders?.freshWalletPct),
    sniperPct: parseFinite(raw.holders?.sniperPct),
    phishingPct: parseFinite(raw.holders?.phishingPct),
    fomoPct: parseFinite(raw.holders?.fomoPct),
    fomoCount: parseFinite(raw.holders?.fomoCount),
    proTraderPct: parseFinite(raw.holders?.proTraderPct),
    proTraderCount: parseFinite(raw.holders?.proTraderCount),
    lpBurntPct: parseFinite(raw.security?.lpBurntPct),
    rugPct: parseFinite(raw.security?.rugPct),
  };
}

function mapRawTokenToSnapshot(raw: UiSpotTokenRaw): SocialScanTokenSnapshot | null {
  const mint = typeof raw.address === 'string' ? raw.address.trim() : '';
  if (!SOL_MINT_RE.test(mint)) return null;
  const topPool = Array.isArray(raw.pools) && raw.pools.length > 0 ? raw.pools[0] : null;
  const liquidityUsd = parseMoneyUsd(raw.liquidity) ?? parseMoneyUsd(topPool?.liquidity);
  const volume24h = parseMoneyUsd(raw.stats?.['24h']?.volume) ?? parseMoneyUsd(topPool?.volume24h);
  const top10Pct = parseFinite(raw.holders?.top10Pct);

  return {
    mint,
    symbol: typeof raw.symbol === 'string' && raw.symbol.trim() ? raw.symbol.trim() : null,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : null,
    imageUrl: typeof raw.logo === 'string' && raw.logo.trim() ? raw.logo.trim() : null,
    dexId: typeof topPool?.dex === 'string' && topPool.dex.trim() ? topPool.dex.trim() : null,
    pairAddress:
      typeof topPool?.pool === 'string' && topPool.pool.trim() ? topPool.pool.trim() : null,
    pairCreatedAt:
      typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : null,
    priceUsd: parseMoneyUsd(raw.price),
    marketCap: parseMoneyUsd(raw.marketCap),
    fdv: parseMoneyUsd(raw.fdv),
    liquidityUsd,
    priceChange5m: parseFinite(raw.stats?.['5m']?.priceChangePct),
    priceChange1h: parseFinite(raw.stats?.['1h']?.priceChangePct),
    priceChange24h: parseFinite(raw.stats?.['24h']?.priceChangePct),
    volume24h,
    buys5m: parseFinite(raw.stats?.['5m']?.buyCount),
    sells5m: parseFinite(raw.stats?.['5m']?.sellCount),
    buys1h: parseFinite(raw.stats?.['1h']?.buyCount),
    sells1h: parseFinite(raw.stats?.['1h']?.sellCount),
    buys24h: parseFinite(raw.stats?.['24h']?.buyCount),
    sells24h: parseFinite(raw.stats?.['24h']?.sellCount),
    websiteUrl:
      typeof raw.metadata?.website === 'string' && raw.metadata.website.startsWith('http')
        ? raw.metadata.website
        : null,
    holders: parseFinite(raw.holders?.count),
    top10Pct: top10Pct !== null ? Number(top10Pct.toFixed(2)) : null,
    holderBreakdown: buildHolderBreakdownFromToken(raw),
  };
}

/**
 * Batch price/MC/liquidity fallback: 1 credit covers up to 100 Solana tokens.
 * Intended strictly for mints omitted or failed by DexScreener.
 */
export async function fetchSocialScanTokensFallback(
  mints: string[]
): Promise<Map<string, SocialScanTokenSnapshot>> {
  const result = new Map<string, SocialScanTokenSnapshot>();
  if (!hasSocialScanApiKey() || mints.length === 0) return result;

  const validUnique = Array.from(new Set(mints.map((m) => m.trim()).filter((m) => SOL_MINT_RE.test(m))));
  const now = Date.now();
  const toFetch: string[] = [];

  for (const mint of validUnique) {
    const cached = tokenSnapshotCache.get(mint);
    if (cached && now < cached.expiresAtMs) {
      result.set(mint, cached.data);
      continue;
    }
    const missUntil = tokenMissCache.get(mint);
    if (missUntil !== undefined && now < missUntil) {
      continue;
    }
    if (missUntil !== undefined) {
      tokenMissCache.delete(mint);
    }
    toFetch.push(mint);
  }

  if (toFetch.length === 0 || !canSpendCredits(1)) return result;

  const chunkSize = 100;
  for (let i = 0; i < toFetch.length; i += chunkSize) {
    if (!canSpendCredits(1)) break;
    const chunk = toFetch.slice(i, i + chunkSize);
    const qs = `tokens=${encodeURIComponent(chunk.join(','))}&chains=solana`;
    const res = await socialScanGetJson<UiSpotTokenRaw[]>(`/tokens?${qs}`, 1);
    if (!res.ok || !Array.isArray(res.data)) {
      if (res.rateLimited) break;
      continue;
    }
    const nowAfter = Date.now();
    const expiresAtMs = nowAfter + TOKEN_SNAPSHOT_TTL_MS;
    const missExpiresAtMs = nowAfter + TOKEN_MISS_TTL_MS;
    const foundMints = new Set<string>();
    for (const raw of res.data) {
      const snap = mapRawTokenToSnapshot(raw);
      if (!snap) continue;
      foundMints.add(snap.mint);
      tokenMissCache.delete(snap.mint);
      setBounded(tokenSnapshotCache, snap.mint, { data: snap, expiresAtMs }, MAX_TOKEN_CACHE);
      result.set(snap.mint, snap);
    }
    for (const requestedMint of chunk) {
      if (!foundMints.has(requestedMint)) {
        setBounded(tokenMissCache, requestedMint, missExpiresAtMs, MAX_TOKEN_MISS_CACHE);
      }
    }
  }

  return result;
}

/**
 * Holders & Top 10 fallback: 1 credit per token.
 * Intended strictly when both RugCheck and GeckoTerminal miss holders or top10Pct.
 */
export async function fetchSocialScanHoldersFallback(
  mint: string
): Promise<SocialScanHoldersFallbackResult | null> {
  if (!hasSocialScanApiKey() || !SOL_MINT_RE.test(mint)) return null;

  const now = Date.now();
  const cached = holdersFallbackCache.get(mint);
  if (cached && now < cached.expiresAtMs) {
    return cached.data;
  }

  // Zero-credit hit if already hydrated via /v1/tokens fallback cache
  const cachedToken = tokenSnapshotCache.get(mint);
  if (
    cachedToken &&
    now < cachedToken.expiresAtMs &&
    cachedToken.data.holders !== null &&
    cachedToken.data.top10Pct !== null
  ) {
    const quick: SocialScanHoldersFallbackResult = {
      holders: cachedToken.data.holders,
      top10Pct: cachedToken.data.top10Pct,
      lpLockedPct: cachedToken.data.holderBreakdown.lpBurntPct,
    };
    setBounded(
      holdersFallbackCache,
      mint,
      { data: quick, expiresAtMs: now + HOLDERS_FALLBACK_TTL_MS },
      MAX_HOLDERS_CACHE
    );
    return quick;
  }

  if (!canSpendCredits(1)) return null;

  const qs = `tokens=${encodeURIComponent(mint)}&chains=solana&limit=30`;
  const res = await socialScanGetJson<UiHolderSeriesRaw[]>(`/holders?${qs}`, 1);
  if (!res.ok || !Array.isArray(res.data) || res.data.length === 0) {
    return null;
  }

  const series = res.data.find((s) => s.address === mint) ?? res.data[0];
  const holders =
    typeof series?.holderCount === 'number' && Number.isFinite(series.holderCount)
      ? Math.round(series.holderCount)
      : null;

  let top10Pct: number | null = null;
  if (Array.isArray(series?.holders) && series.holders.length > 0) {
    const nonPool = series.holders.filter((h) => {
      const flags = Array.isArray(h.flags) ? h.flags : [];
      return !flags.some((f) => EXCLUDED_HOLDER_FLAGS.has(String(f).toLowerCase()));
    });
    const sum10 = nonPool
      .slice(0, 10)
      .reduce((acc, h) => acc + (parseFinite(h.supplyPct) ?? 0), 0);
    if (sum10 > 0) top10Pct = Number(Math.min(100, sum10).toFixed(2));
  }

  const lpLockedPct = cachedToken?.data.holderBreakdown.lpBurntPct ?? null;
  const out: SocialScanHoldersFallbackResult = { holders, top10Pct, lpLockedPct };
  setBounded(
    holdersFallbackCache,
    mint,
    { data: out, expiresAtMs: Date.now() + HOLDERS_FALLBACK_TTL_MS },
    MAX_HOLDERS_CACHE
  );
  return out;
}

function analyzeOhlcvCandles(rawCandles: UiCandleRaw[]): SocialScanOhlcvSummary {
  const candles = rawCandles
    .filter(
      (c) =>
        typeof c.open === 'number' &&
        typeof c.high === 'number' &&
        typeof c.low === 'number' &&
        typeof c.close === 'number' &&
        c.low > 0 &&
        c.high >= c.low
    )
    .sort((a, b) => (a.time ?? 0) - (b.time ?? 0));

  if (candles.length < 8) {
    return {
      timeframe: '5m',
      candlesCount: candles.length,
      rangePct: null,
      boxPositionPct: null,
      efficiencyRatio: null,
      priceChangePct: null,
      volumeRatio: null,
      structure: 'insufficient',
    };
  }

  const firstClose = candles[0].close as number;
  const lastClose = candles[candles.length - 1].close as number;
  const highs = candles.map((c) => c.high as number);
  const lows = candles.map((c) => c.low as number);
  const maxHigh = Math.max(...highs);
  const minLow = Math.min(...lows);
  const span = Math.max(0, maxHigh - minLow);
  const rangePct = Number(((span / minLow) * 100).toFixed(1));
  const boxPositionPct =
    span > 0 ? Number((((lastClose - minLow) / span) * 100).toFixed(1)) : 50;
  const priceChangePct = Number((((lastClose - firstClose) / firstClose) * 100).toFixed(1));

  let totalPath = 0;
  for (let i = 1; i < candles.length; i += 1) {
    totalPath += Math.abs((candles[i].close as number) - (candles[i - 1].close as number));
  }
  const efficiencyRatio =
    totalPath > 0 ? Number((Math.abs(lastClose - firstClose) / totalPath).toFixed(2)) : 0;

  const splitIdx = Math.max(1, Math.floor(candles.length * 0.66));
  const earlyVols = candles.slice(0, splitIdx).map((c) => c.volume ?? 0);
  const recentVols = candles.slice(splitIdx).map((c) => c.volume ?? 0);
  const avgEarly = earlyVols.reduce((a, b) => a + b, 0) / Math.max(1, earlyVols.length);
  const avgRecent = recentVols.reduce((a, b) => a + b, 0) / Math.max(1, recentVols.length);
  const volumeRatio = avgEarly > 0 ? Number((avgRecent / avgEarly).toFixed(2)) : null;

  let structure: SocialScanCandleStructure = 'sideway_wide';
  if (
    priceChangePct <= -18 ||
    (boxPositionPct < 15 && priceChangePct <= -10) ||
    (priceChangePct <= -10 && efficiencyRatio >= 0.35)
  ) {
    structure = 'dumping';
  } else if (
    (priceChangePct >= 22 && boxPositionPct >= 75) ||
    (priceChangePct > 12 && boxPositionPct >= 60 && efficiencyRatio >= 0.3)
  ) {
    structure = 'breakout_up';
  } else if (rangePct <= 30 && efficiencyRatio <= 0.3 && Math.abs(priceChangePct) <= 12) {
    structure = 'sideway_tight';
  } else {
    structure = 'sideway_wide';
  }

  return {
    timeframe: '5m',
    candlesCount: candles.length,
    rangePct,
    boxPositionPct,
    efficiencyRatio,
    priceChangePct,
    volumeRatio,
    structure,
  };
}

function summarizeTrades(tradesRaw: UiSpotTradeRaw[]): SocialScanTradesSummary {
  let buyCount = 0;
  let sellCount = 0;
  let buyVolumeUsd = 0;
  let sellVolumeUsd = 0;
  let smartBuyCount = 0;
  let smartSellCount = 0;

  const walletMap = new Map<
    string,
    {
      wallet: string;
      flags: Set<string>;
      buyCount: number;
      sellCount: number;
      netVolumeUsd: number;
      label: string | null;
    }
  >();

  for (const t of tradesRaw) {
    const side = String(t.side || '').toLowerCase();
    const isBuy = side === 'buy';
    const isSell = side === 'sell';
    if (!isBuy && !isSell) continue;

    const volUsd = Math.max(0, parseMoneyUsd(t.volume) ?? 0);
    const flags = Array.isArray(t.flags)
      ? t.flags.map((f) => String(f).toLowerCase()).filter(Boolean)
      : [];
    const isSmart = flags.some((f) => SMART_TRADER_FLAGS.has(f));

    if (isBuy) {
      buyCount += 1;
      buyVolumeUsd += volUsd;
      if (isSmart) smartBuyCount += 1;
    } else {
      sellCount += 1;
      sellVolumeUsd += volUsd;
      if (isSmart) smartSellCount += 1;
    }

    const wallet = typeof t.trader === 'string' ? t.trader.trim() : '';
    if (!wallet || !SOL_MINT_RE.test(wallet)) continue;
    const isInteresting =
      isSmart ||
      flags.includes('bundler') ||
      flags.includes('insider') ||
      flags.includes('dev') ||
      flags.includes('sniper');
    if (!isInteresting) continue;

    let entry = walletMap.get(wallet);
    if (!entry) {
      const idObj = Array.isArray(t.identities) ? t.identities[0] : null;
      const label =
        (idObj && typeof idObj.handle === 'string' && idObj.handle.trim()) ||
        (idObj && typeof idObj.name === 'string' && idObj.name.trim()) ||
        (idObj && typeof idObj.label === 'string' && idObj.label.trim()) ||
        null;
      entry = {
        wallet,
        flags: new Set<string>(),
        buyCount: 0,
        sellCount: 0,
        netVolumeUsd: 0,
        label,
      };
      walletMap.set(wallet, entry);
    }
    for (const f of flags) entry.flags.add(f);
    if (isBuy) {
      entry.buyCount += 1;
      entry.netVolumeUsd += volUsd;
    } else {
      entry.sellCount += 1;
      entry.netVolumeUsd -= volUsd;
    }
  }

  const notableWallets: SocialScanNotableWallet[] = Array.from(walletMap.values())
    .sort((a, b) => Math.abs(b.netVolumeUsd) - Math.abs(a.netVolumeUsd))
    .slice(0, 6)
    .map((w) => ({
      wallet: w.wallet,
      flags: Array.from(w.flags).slice(0, 4),
      buyCount: w.buyCount,
      sellCount: w.sellCount,
      netVolumeUsd: Number(w.netVolumeUsd.toFixed(2)),
      label: w.label,
    }));

  return {
    sampleSize: buyCount + sellCount,
    buyCount,
    sellCount,
    buyVolumeUsd: Number(buyVolumeUsd.toFixed(2)),
    sellVolumeUsd: Number(sellVolumeUsd.toFixed(2)),
    smartBuyCount,
    smartSellCount,
    notableWallets,
  };
}

/**
 * Priority-token enrichment (typically 3-6 credits per token, cached 45 min):
 * - GET /v1/tokens (1 credit, skipped if cached) -> holder breakdown & security %
 * - GET /v1/ohlcv (1 credit) -> 28 × 5m candles structure analysis
 * - GET /v1/trades (1 credit) -> last 100 trades + smart-flagged wallet flow
 * - GET /v1/positions (up to 3 credits, only when includePositions=true) -> realized/unrealized PnL
 */
export async function enrichTokenWithSocialScan(
  mint: string,
  options?: { force?: boolean; includePositions?: boolean }
): Promise<{
  enrichment: TokenSocialScanEnrichment | null;
  error: string | null;
  rateLimited?: boolean;
}> {
  if (!hasSocialScanApiKey() || !SOL_MINT_RE.test(mint)) {
    return { enrichment: null, error: 'Chưa cấu hình SOCIALSCAN_API_KEY.' };
  }

  const now = Date.now();
  const cached = enrichmentCache.get(mint);
  if (!options?.force && cached && now < cached.expiresAtMs) {
    return { enrichment: cached.data, error: null };
  }

  const blockMsg = getSocialScanBlockStatusMessage();
  if (blockMsg) {
    return { enrichment: cached?.data ?? null, error: blockMsg, rateLimited: true };
  }

  // 1. Holder/security breakdown from /v1/tokens (0 credit if already cached)
  let holderBreakdown: SocialScanHolderBreakdown | null = getCachedSocialScanHolderBreakdown(mint);
  if (!holderBreakdown && canSpendCredits(1)) {
    const snapMap = await fetchSocialScanTokensFallback([mint]);
    holderBreakdown = snapMap.get(mint)?.holderBreakdown ?? null;
  }

  // 2. 5m OHLCV structure (1 credit)
  let ohlcv: SocialScanOhlcvSummary | null = null;
  if (canSpendCredits(1)) {
    const ohlcvQs = `tokens=${encodeURIComponent(mint)}&chains=solana&timeframe=5m&metric=price&denomination=usd&countBack=28`;
    const ohlcvRes = await socialScanGetJson<UiCandleSeriesRaw[]>(`/ohlcv?${ohlcvQs}`, 1);
    if (ohlcvRes.ok && Array.isArray(ohlcvRes.data) && ohlcvRes.data.length > 0) {
      const series = ohlcvRes.data.find((s) => s.address === mint) ?? ohlcvRes.data[0];
      ohlcv = analyzeOhlcvCandles(Array.isArray(series?.candles) ? series.candles : []);
    } else if (ohlcvRes.rateLimited) {
      return { enrichment: cached?.data ?? null, error: ohlcvRes.error, rateLimited: true };
    }
  }

  // 3. Recent trades + smart wallet activity (1 credit)
  let trades: SocialScanTradesSummary | null = null;
  if (canSpendCredits(1)) {
    const tradesQs = `tokens=${encodeURIComponent(mint)}&chains=solana&limit=100`;
    const tradesRes = await socialScanGetJson<UiSpotTradesRaw>(`/trades?${tradesQs}`, 1);
    if (tradesRes.ok && tradesRes.data && Array.isArray(tradesRes.data.trades)) {
      trades = summarizeTrades(tradesRes.data.trades);
    } else if (tradesRes.rateLimited) {
      return { enrichment: cached?.data ?? null, error: tradesRes.error, rateLimited: true };
    }
  }

  // 4. Optional wallet PnL check for top 3 notable wallets (max 3 credits)
  if (
    options?.includePositions &&
    trades &&
    trades.notableWallets.length > 0 &&
    canSpendCredits(1)
  ) {
    const maxWallets = Math.min(
      3,
      trades.notableWallets.length,
      Math.max(0, getDailyCreditBudget() - creditsUsedToday)
    );
    if (maxWallets > 0) {
      const wallets = trades.notableWallets.slice(0, maxWallets).map((w) => w.wallet);
      const posQs = `wallets=${encodeURIComponent(wallets.join(','))}&chains=solana&limit=100`;
      const posRes = await socialScanGetJson<UiSpotPositionsRaw>(`/positions?${posQs}`, wallets.length);
      if (posRes.ok && Array.isArray(posRes.data?.positions)) {
        const pnlByWallet = new Map<string, UiSpotPositionRaw>();
        for (const p of posRes.data.positions) {
          if (p.walletAddress && p.token === mint && !pnlByWallet.has(p.walletAddress)) {
            pnlByWallet.set(p.walletAddress, p);
          }
        }
        trades.notableWallets = trades.notableWallets.map((w) => {
          const hit = pnlByWallet.get(w.wallet);
          if (!hit) return w;
          return {
            ...w,
            realizedPnlUsd: parseMoneyUsd(hit.realizedPnl),
            unrealizedPnlUsd: parseMoneyUsd(hit.unrealizedPnl),
            pnlPct: parseFinite(hit.pnlPct),
          };
        });
      }
    }
  }

  const hasData = Boolean(ohlcv || trades || holderBreakdown);
  if (!hasData) {
    return {
      enrichment: null,
      error: lastErrorMsg || 'SocialScan chưa trả dữ liệu cho token này.',
    };
  }

  const enrichment: TokenSocialScanEnrichment = {
    fetchedAt: new Date().toISOString(),
    ohlcv,
    trades,
    holders: holderBreakdown,
  };

  setBounded(
    enrichmentCache,
    mint,
    {
      data: enrichment,
      expiresAtMs: Date.now() + (ohlcv || trades ? ENRICHMENT_TTL_MS : ENRICHMENT_MISS_TTL_MS),
    },
    MAX_ENRICHMENT_CACHE
  );

  return { enrichment, error: null };
}

interface UiSpotTrendingDeltaRaw {
  address?: string;
  chain?: string;
  rank?: number | null;
  data?: UiSpotTokenRaw | null;
}

export interface SocialScanTrendingItem {
  rank: number;
  window: '1h';
  snapshot: SocialScanTokenSnapshot;
  twitterUrl: string | null;
}

const TRENDING_POLL_INTERVAL_MS = 30 * 60_000;
const TRENDING_MANUAL_GUARD_MS = 60_000;
const TRENDING_MAX_SAFE_COST = 5;
const TRENDING_WINDOW = '1h' as const;

let lastTrendingPollAtMs = 0;
let trendingCostPausedReason: string | null = null;
let lastTrendingCostCredits: number | null = null;

export function getSocialScanTrendingBlockMessage(): string | null {
  if (trendingCostPausedReason) return trendingCostPausedReason;
  return getSocialScanBlockStatusMessage();
}

export function getSocialScanTrendingTelemetryTarget(): string {
  const costNote =
    lastTrendingCostCredits !== null ? ` · ${lastTrendingCostCredits}cr/lần` : '';
  return `solana · ${TRENDING_WINDOW} · 30p/lần${costNote}`;
}

/**
 * Polls POST /v1/trending with Radar's live criteria pushed down to SocialScan servers.
 * - Default cadence: every 30 minutes (~48 credits/day at 1 credit/call)
 * - Auto-pauses if server charges > 5 credits/call (protects daily budget for /v1/tokens batch)
 */
export async function pollSocialScanTrending(
  criteria: FilterCriteria,
  force = false
): Promise<{
  items: SocialScanTrendingItem[];
  error: string | null;
  needsKey?: boolean;
  skipped?: boolean;
}> {
  if (!hasSocialScanApiKey()) {
    return {
      items: [],
      error: 'Chưa cấu hình SOCIALSCAN_API_KEY trong biến môi trường server',
      needsKey: true,
    };
  }

  if (trendingCostPausedReason) {
    return { items: [], error: trendingCostPausedReason, skipped: true };
  }

  const blockMsg = getSocialScanBlockStatusMessage();
  if (blockMsg) {
    return { items: [], error: null, skipped: true };
  }

  const now = Date.now();
  const minGapMs = force ? TRENDING_MANUAL_GUARD_MS : TRENDING_POLL_INTERVAL_MS;
  if (lastTrendingPollAtMs > 0 && now - lastTrendingPollAtMs < minGapMs) {
    return { items: [], error: null, skipped: true };
  }

  const filters: Record<string, unknown> = {
    marketCapUsd: {
      min: String(Math.max(0, Math.round(criteria.mcMin))),
      max: String(Math.max(Math.round(criteria.mcMin), Math.round(criteria.mcMax))),
    },
    ageMinutes: {
      min: Math.max(0, Math.floor(criteria.ageMinMinutes)),
      max: Math.max(Math.floor(criteria.ageMinMinutes), Math.ceil(criteria.ageMaxMinutes)),
    },
    bundlerSupplyPercent: {
      max: '25',
    },
    withAtLeastOneSocial: false,
  };
  if (criteria.minHolders > 0) {
    filters.holderCount = { min: Math.floor(criteria.minHolders) };
  }
  const maxTop10 = Math.min(100, Math.max(1, criteria.maxTop10Pct ?? 30));
  filters.top10HoldersPercent = { max: maxTop10 };

  const res = await socialScanRequestJson<UiSpotTrendingDeltaRaw[]>('POST', '/trending', 1, {
    chains: ['solana'],
    window: TRENDING_WINDOW,
    limit: 50,
    filters,
  });

  if (!res.ok) {
    return {
      items: [],
      error: res.rateLimited ? null : res.error,
      skipped: Boolean(res.rateLimited),
    };
  }

  lastTrendingPollAtMs = Date.now();
  if (typeof res.chargedCredits === 'number') {
    lastTrendingCostCredits = res.chargedCredits;
    if (res.chargedCredits > TRENDING_MAX_SAFE_COST) {
      trendingCostPausedReason = `Đã tự tạm dừng Trending vì SocialScan tính ${res.chargedCredits} credits/lần (> ${TRENDING_MAX_SAFE_COST}).`;
    }
  }

  const rawRows = Array.isArray(res.data) ? res.data : [];
  const items: SocialScanTrendingItem[] = [];
  const cacheExpMs = Date.now() + TOKEN_SNAPSHOT_TTL_MS;

  for (const row of rawRows) {
    if (!row?.data || typeof row.rank !== 'number' || row.rank <= 0) continue;
    const snap = mapRawTokenToSnapshot(row.data);
    if (!snap) continue;
    setBounded(tokenSnapshotCache, snap.mint, { data: snap, expiresAtMs: cacheExpMs }, MAX_TOKEN_CACHE);
    const twitterRaw =
      typeof row.data.metadata?.twitter === 'string' && row.data.metadata.twitter.startsWith('http')
        ? row.data.metadata.twitter
        : null;
    items.push({
      rank: row.rank,
      window: TRENDING_WINDOW,
      snapshot: snap,
      twitterUrl: twitterRaw,
    });
  }

  items.sort((a, b) => a.rank - b.rank);
  return { items, error: null };
}

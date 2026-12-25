import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import type { FilterCriteria, MonitoredToken } from '../src/shared/types.ts';

// GMGN OpenAPI enforces IPv4; forcing IPv4-first prevents 401/403 in dual-stack containers.
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // Ignore if unsupported by runtime
}

const GMGN_HOST = 'https://openapi.gmgn.ai';
const REQUEST_TIMEOUT_MS = 9000;
const MIN_GAP_MS = 2200;
const CACHE_TTL_MS = 8 * 60_000;
const RANK_MIN_INTERVAL_MS = 2 * 60_000;
const CALLOUT_MIN_INTERVAL_MS = 2 * 60_000;

let cooldownUntilMs = 0;
let lastRequestAtMs = 0;
let lastRankFetchAtMs = 0;
let lastCalloutFetchAtMs = 0;
let queueTail: Promise<void> = Promise.resolve();
let rankRotationCursor = 0;

export interface GmgnTokenSnapshot {
  mint: string;
  symbol: string | null;
  name: string | null;
  logo: string | null;
  priceUsd: number | null;
  marketCap: number | null;
  liquidity: number | null;
  volume1h: number | null;
  priceChange5m: number | null;
  priceChange1h: number | null;
  buys1h: number | null;
  sells1h: number | null;
  holders: number | null;
  top10Pct: number | null;
  lpLockedPct: number | null;
  smartDegenCount: number | null;
  renownedCount: number | null;
  rugRatio: number | null;
  bundlerRate: number | null;
  openTimestampSec: number | null;
  twitterRaw: string | null;
  fetchedAtMs: number;
}

export interface GmgnCalloutEntry {
  mint: string;
  symbol: string | null;
  logo: string | null;
  twitterRaw: string | null;
  callMc: number | null;
  multiplier: number | null;
  createdAtIso: string;
  thesis: string | null;
  isKol: boolean;
  isSafe: string | null;
  currentHoldingUsd: number | null;
}

const TOKEN_SNAPSHOT_CACHE_MAX_SIZE = 300;
const tokenSnapshotCache = new Map<string, GmgnTokenSnapshot>();

export function pruneExpiredGmgnCaches(nowMs = Date.now()): void {
  for (const [k, v] of tokenSnapshotCache.entries()) {
    if (nowMs - v.fetchedAtMs > CACHE_TTL_MS) {
      tokenSnapshotCache.delete(k);
    }
  }
}

function setBoundedGmgnSnapshot(mint: string, snap: GmgnTokenSnapshot): void {
  if (tokenSnapshotCache.size >= TOKEN_SNAPSHOT_CACHE_MAX_SIZE) {
    pruneExpiredGmgnCaches();
    while (tokenSnapshotCache.size >= TOKEN_SNAPSHOT_CACHE_MAX_SIZE) {
      const oldest = tokenSnapshotCache.keys().next().value;
      if (!oldest) break;
      tokenSnapshotCache.delete(oldest);
    }
  }
  tokenSnapshotCache.set(mint, snap);
}

function getGmgnKeyFromEnv(): string | undefined {
  const existing = process.env.GMGN_API_KEY?.trim();
  if (existing) return existing;

  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
  }
  return process.env.GMGN_API_KEY?.trim() || undefined;
}

export function hasGmgnApiKey(): boolean {
  return Boolean(getGmgnKeyFromEnv());
}

export function isGmgnInCooldown(): boolean {
  return Date.now() < cooldownUntilMs;
}

export function getGmgnCachedSnapshot(mint: string): GmgnTokenSnapshot | null {
  const entry = tokenSnapshotCache.get(mint);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAtMs > CACHE_TTL_MS) return null;
  return entry;
}

export function applyGmgnSnapshotToToken(
  token: MonitoredToken,
  snap: GmgnTokenSnapshot | null
): MonitoredToken {
  if (!snap) return token;

  const liveAgeMinutes =
    snap.openTimestampSec !== null && snap.openTimestampSec > 0
      ? Math.max(0, (Date.now() - snap.openTimestampSec * 1000) / 60_000)
      : token.liveAgeMinutes;

  return {
    ...token,
    symbol: token.symbol || snap.symbol || token.symbol,
    name: token.name || snap.name || token.name,
    imageUrl: token.imageUrl || snap.logo,
    priceUsd: token.priceUsd ?? snap.priceUsd,
    priceChange5m: token.priceChange5m ?? snap.priceChange5m,
    priceChange1h: token.priceChange1h ?? snap.priceChange1h,
    buys1h: token.buys1h ?? snap.buys1h ?? null,
    sells1h: token.sells1h ?? snap.sells1h ?? null,
    liveMc: token.liveMc ?? snap.marketCap,
    liveLp: token.liveLp ?? snap.liquidity,
    liveAgeMinutes: token.liveAgeMinutes ?? liveAgeMinutes,
    holders: snap.holders !== null ? snap.holders : token.holders,
    holdersSource:
      snap.holders !== null ? (token.holdersSource ?? 'gmgn') : token.holdersSource,
    top10Pct:
      token.top10Pct !== null && token.holdersSource === 'rugcheck'
        ? token.top10Pct
        : snap.top10Pct !== null
          ? snap.top10Pct
          : token.top10Pct,
    lpLockedPct:
      snap.lpLockedPct !== null && token.lpLockedPct === null
        ? snap.lpLockedPct
        : token.lpLockedPct,
    gmgnSmartDegenCount:
      snap.smartDegenCount !== null
        ? snap.smartDegenCount
        : (token.gmgnSmartDegenCount ?? null),
    gmgnRenownedCount:
      snap.renownedCount !== null ? snap.renownedCount : (token.gmgnRenownedCount ?? null),
    gmgnRugRatio: snap.rugRatio !== null ? snap.rugRatio : (token.gmgnRugRatio ?? null),
    gmgnBundlerRate:
      snap.bundlerRate !== null ? snap.bundlerRate : (token.gmgnBundlerRate ?? null),
  };
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function enqueueGmgn<T>(fn: () => Promise<T>): Promise<T> {
  const run = queueTail.then(async () => {
    const now = Date.now();
    if (now < cooldownUntilMs) {
      throw new Error(`GMGN_COOLDOWN:${Math.ceil((cooldownUntilMs - now) / 1000)}`);
    }
    const elapsed = now - lastRequestAtMs;
    if (elapsed < MIN_GAP_MS) {
      await new Promise((r) => setTimeout(r, MIN_GAP_MS - elapsed));
    }
    lastRequestAtMs = Date.now();
    return fn();
  });
  queueTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

interface GmgnApiErrorPayload {
  code?: number;
  error?: string;
  message?: string;
  reset_at?: number;
}

async function callGmgnOpenApi<T>(
  method: 'GET' | 'POST',
  subPath: string,
  queryExtra: Record<string, string | number | string[]> = {},
  body: Record<string, unknown> | null = null
): Promise<{ ok: boolean; data: T | null; error: string | null; needsKey?: boolean }> {
  const apiKey = getGmgnKeyFromEnv();
  if (!apiKey) {
    return {
      ok: false,
      data: null,
      needsKey: true,
      error: 'Chưa cấu hình biến môi trường GMGN_API_KEY trên server',
    };
  }

  if (Date.now() < cooldownUntilMs) {
    const waitSec = Math.max(1, Math.ceil((cooldownUntilMs - Date.now()) / 1000));
    return {
      ok: false,
      data: null,
      error: `GMGN đang tạm nghỉ giới hạn tốc độ (${waitSec}s).`,
    };
  }

  try {
    return await enqueueGmgn(async () => {
      const timestamp = Math.floor(Date.now() / 1000);
      const client_id = crypto.randomUUID();
      const url = new URL(`${GMGN_HOST}${subPath}`);
      for (const [k, v] of Object.entries({ ...queryExtra, timestamp, client_id })) {
        if (Array.isArray(v)) {
          for (const item of v) url.searchParams.append(k, String(item));
        } else {
          url.searchParams.set(k, String(v));
        }
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const res = await fetch(url.toString(), {
          method,
          signal: controller.signal,
          headers: {
            'X-APIKEY': apiKey,
            'Content-Type': 'application/json',
            'User-Agent': 'SolPulseRadar/1.0',
          },
          body: body ? JSON.stringify(body) : undefined,
        });

        const payload = (await res.json().catch(() => null)) as
          | (GmgnApiErrorPayload & { data?: unknown })
          | null;

        if (res.status === 429 || payload?.code === 429) {
          const resetHeader = res.headers.get('X-RateLimit-Reset');
          const parsedHeaderSec = resetHeader ? Number.parseInt(resetHeader, 10) : NaN;
          const resetSec =
            (typeof payload?.reset_at === 'number' && payload.reset_at > 0 ? payload.reset_at : null) ??
            (Number.isFinite(parsedHeaderSec) && parsedHeaderSec > 0 ? parsedHeaderSec : null) ??
            Math.floor(Date.now() / 1000) + 45;
          const minBackoffMs = Date.now() + 30_000;
          cooldownUntilMs = Math.max(cooldownUntilMs, minBackoffMs, (resetSec + 3) * 1000);
          const waitSec = Math.max(1, Math.ceil((cooldownUntilMs - Date.now()) / 1000));
          return {
            ok: false,
            data: null,
            error: `GMGN giới hạn tần suất (429), tự động chờ ${waitSec}s trước khi gọi lại.`,
          };
        }

        if (res.status === 401 || res.status === 403) {
          return {
            ok: false,
            data: null,
            error: `GMGN từ chối xác thực (${res.status}): ${payload?.message || 'Kiểm tra lại GMGN_API_KEY.'}`,
          };
        }

        if (!res.ok || !payload || payload.code !== 0) {
          return {
            ok: false,
            data: null,
            error: payload?.message || `GMGN trả về mã HTTP ${res.status}.`,
          };
        }

        return { ok: true, data: payload.data as T, error: null };
      } finally {
        clearTimeout(timer);
      }
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.startsWith('GMGN_COOLDOWN:')) {
      return {
        ok: false,
        data: null,
        error: `GMGN đang tạm nghỉ giới hạn tốc độ (${msg.split(':')[1]}s).`,
      };
    }
    return {
      ok: false,
      data: null,
      error: 'Không kết nối được tới máy chủ GMGN OpenAPI.',
    };
  }
}

interface GmgnRankRawItem {
  address?: string;
  symbol?: string;
  name?: string;
  logo?: string;
  price?: number | string;
  market_cap?: number | string;
  liquidity?: number | string;
  volume?: number | string;
  price_change_percent5m?: number | string;
  price_change_percent1h?: number | string;
  buys?: number;
  sells?: number;
  holder_count?: number;
  top_10_holder_rate?: number | string;
  burn_ratio?: number | string;
  lock_percent?: number | string;
  smart_degen_count?: number;
  renowned_count?: number;
  rug_ratio?: number | string;
  bundler_rate?: number | string;
  open_timestamp?: number;
  creation_timestamp?: number;
  twitter_username?: string;
}

interface GmgnRankPayload {
  rank?: GmgnRankRawItem[];
  data?: {
    rank?: GmgnRankRawItem[];
  };
}

export async function fetchGmgnSolanaRank(criteria: FilterCriteria): Promise<{
  snapshots: GmgnTokenSnapshot[];
  error: string | null;
  needsKey?: boolean;
  skipped?: boolean;
}> {
  const nowCheckMs = Date.now();
  if (lastRankFetchAtMs > 0 && nowCheckMs - lastRankFetchAtMs < RANK_MIN_INTERVAL_MS) {
    return { snapshots: [], error: null, skipped: true };
  }
  if (nowCheckMs < cooldownUntilMs) {
    return { snapshots: [], error: null, skipped: true };
  }
  lastRankFetchAtMs = nowCheckMs;

  const modes: Array<{ interval: string; orderby: string }> = [
    { interval: '1h', orderby: 'renowned_count' },
    { interval: '5m', orderby: 'smart_degen_count' },
    { interval: '6h', orderby: 'renowned_count' },
    { interval: '1h', orderby: 'volume' },
  ];
  const mode = modes[rankRotationCursor % modes.length];
  rankRotationCursor += 1;

  const ageMinMins = Math.max(1, Math.round(criteria.ageMinMinutes));
  const ageMaxMins = Math.max(ageMinMins + 60, Math.round(criteria.ageMaxMinutes));

  const res = await callGmgnOpenApi<GmgnRankPayload>('GET', '/v1/market/rank', {
    chain: 'sol',
    interval: mode.interval,
    limit: 50,
    orderby: mode.orderby,
    direction: 'desc',
    min_marketcap: Math.max(1000, Math.floor(criteria.mcMin)),
    max_marketcap: Math.max(Math.floor(criteria.mcMin), Math.ceil(criteria.mcMax)),
    min_created: `${ageMinMins}m`,
    max_created: `${ageMaxMins}m`,
    min_holder_count: Math.max(0, Math.floor(criteria.minHolders)),
    filters: ['has_social'],
  });

  if (!res.ok || !res.data) {
    return { snapshots: [], error: res.error, needsKey: res.needsKey };
  }

  const rawList = Array.isArray(res.data.data?.rank)
    ? res.data.data.rank
    : Array.isArray(res.data.rank)
      ? res.data.rank
      : [];

  const nowMs = Date.now();
  const snapshots: GmgnTokenSnapshot[] = [];

  for (const item of rawList) {
    const mint = item.address?.trim();
    if (!mint || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) continue;

    const top10Rate = toFiniteNumber(item.top_10_holder_rate);
    const top10Pct =
      top10Rate !== null && top10Rate <= 1 ? Number((top10Rate * 100).toFixed(2)) : top10Rate;

    const lockPctRaw = toFiniteNumber(item.lock_percent) ?? toFiniteNumber(item.burn_ratio);
    const lpLockedPct =
      lockPctRaw !== null
        ? lockPctRaw <= 1
          ? Number((lockPctRaw * 100).toFixed(1))
          : lockPctRaw
        : null;

    const snap: GmgnTokenSnapshot = {
      mint,
      symbol: item.symbol || null,
      name: item.name || null,
      logo: item.logo || null,
      priceUsd: toFiniteNumber(item.price),
      marketCap: toFiniteNumber(item.market_cap),
      liquidity: toFiniteNumber(item.liquidity),
      volume1h: toFiniteNumber(item.volume),
      priceChange5m: toFiniteNumber(item.price_change_percent5m),
      priceChange1h: toFiniteNumber(item.price_change_percent1h),
      buys1h: typeof item.buys === 'number' ? item.buys : null,
      sells1h: typeof item.sells === 'number' ? item.sells : null,
      holders: typeof item.holder_count === 'number' ? item.holder_count : null,
      top10Pct,
      lpLockedPct,
      smartDegenCount:
        typeof item.smart_degen_count === 'number' ? item.smart_degen_count : null,
      renownedCount: typeof item.renowned_count === 'number' ? item.renowned_count : null,
      rugRatio: toFiniteNumber(item.rug_ratio),
      bundlerRate: toFiniteNumber(item.bundler_rate),
      openTimestampSec:
        typeof item.open_timestamp === 'number' && item.open_timestamp > 0
          ? item.open_timestamp
          : typeof item.creation_timestamp === 'number'
            ? item.creation_timestamp
            : null,
      twitterRaw: item.twitter_username?.trim() || null,
      fetchedAtMs: nowMs,
    };
    setBoundedGmgnSnapshot(mint, snap);
    snapshots.push(snap);
  }

  return { snapshots, error: null };
}

interface GmgnCalloutGlobalPayload {
  list?: Array<{
    chain?: string;
    call_token?: string;
    token_symbol?: string;
    token_logo?: string;
    call_mc?: string | number;
    multiplier?: string | number;
    create_time?: number;
    is_kol?: boolean;
    is_safe?: string;
    twitter_username?: string;
    current_holding_usd?: string | number;
    call_thesis?: {
      source_content?: string;
    };
  }>;
}

export async function fetchGmgnCalloutGlobal(): Promise<{
  entries: GmgnCalloutEntry[];
  error: string | null;
  needsKey?: boolean;
  skipped?: boolean;
}> {
  const nowCheckMs = Date.now();
  if (lastCalloutFetchAtMs > 0 && nowCheckMs - lastCalloutFetchAtMs < CALLOUT_MIN_INTERVAL_MS) {
    return { entries: [], error: null, skipped: true };
  }
  if (nowCheckMs < cooldownUntilMs) {
    return { entries: [], error: null, skipped: true };
  }
  lastCalloutFetchAtMs = nowCheckMs;

  const res = await callGmgnOpenApi<GmgnCalloutGlobalPayload>(
    'POST',
    '/v1/callout/global',
    {},
    { chains: ['sol'], limit: 50 }
  );

  if (!res.ok || !res.data) {
    return { entries: [], error: res.error, needsKey: res.needsKey };
  }

  const list = Array.isArray(res.data.list) ? res.data.list : [];
  const entries: GmgnCalloutEntry[] = [];

  for (const row of list) {
    if (row.chain && row.chain !== 'sol') continue;
    const mint = row.call_token?.trim();
    if (!mint || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) continue;

    const createdMs =
      typeof row.create_time === 'number' && row.create_time > 0
        ? row.create_time > 1e12
          ? row.create_time
          : row.create_time * 1000
        : Date.now();

    entries.push({
      mint,
      symbol: row.token_symbol?.trim() || null,
      logo: row.token_logo?.trim() || null,
      twitterRaw: row.twitter_username?.trim() || null,
      callMc: toFiniteNumber(row.call_mc),
      multiplier: toFiniteNumber(row.multiplier),
      createdAtIso: new Date(createdMs).toISOString(),
      thesis: row.call_thesis?.source_content?.trim().slice(0, 260) || null,
      isKol: Boolean(row.is_kol),
      isSafe: row.is_safe || null,
      currentHoldingUsd: toFiniteNumber(row.current_holding_usd),
    });
  }

  return { entries, error: null };
}

interface GmgnTokenInfoPayload {
  address?: string;
  symbol?: string;
  name?: string;
  logo?: string;
  holder_count?: number;
  circulating_supply?: string | number;
  liquidity?: string | number;
  open_timestamp?: number;
  creation_timestamp?: number;
  locked_ratio?: string | number;
  price?: {
    price?: string | number;
    price_5m?: string | number;
    price_1h?: string | number;
    volume_1h?: string | number;
    buys_1h?: number;
    sells_1h?: number;
  };
  dev?: {
    top_10_holder_rate?: string | number;
  };
  link?: {
    twitter_username?: string;
  };
  wallet_tags_stat?: {
    smart_degen_count?: number;
    renowned_count?: number;
  };
}

export async function fetchGmgnTokenInfoCached(mint: string): Promise<GmgnTokenSnapshot | null> {
  const cached = getGmgnCachedSnapshot(mint);
  if (cached) return cached;
  if (!hasGmgnApiKey() || Date.now() < cooldownUntilMs) return null;

  const res = await callGmgnOpenApi<GmgnTokenInfoPayload>('GET', '/v1/token/info', {
    chain: 'sol',
    address: mint,
  });
  if (!res.ok || !res.data) return null;

  const d = res.data;
  const priceUsd = toFiniteNumber(d.price?.price);
  const supply = toFiniteNumber(d.circulating_supply);
  const marketCap = priceUsd !== null && supply !== null ? priceUsd * supply : null;

  const top10Rate = toFiniteNumber(d.dev?.top_10_holder_rate);
  const top10Pct =
    top10Rate !== null && top10Rate <= 1 ? Number((top10Rate * 100).toFixed(2)) : top10Rate;

  const lockRate = toFiniteNumber(d.locked_ratio);
  const lpLockedPct =
    lockRate !== null && lockRate <= 1 ? Number((lockRate * 100).toFixed(1)) : lockRate;

  const price5mRef = toFiniteNumber(d.price?.price_5m);
  const price1hRef = toFiniteNumber(d.price?.price_1h);
  const computePctFromRefPrice = (ref: number | null): number | null => {
    if (priceUsd === null || !(priceUsd > 0) || ref === null || !(ref > 0)) return null;
    const ratio = ref / priceUsd;
    if (ratio < 0.05 || ratio > 20) return null;
    return Number((((priceUsd - ref) / ref) * 100).toFixed(2));
  };

  const snap: GmgnTokenSnapshot = {
    mint,
    symbol: d.symbol || null,
    name: d.name || null,
    logo: d.logo || null,
    priceUsd,
    marketCap,
    liquidity: toFiniteNumber(d.liquidity),
    volume1h: toFiniteNumber(d.price?.volume_1h),
    priceChange5m: computePctFromRefPrice(price5mRef),
    priceChange1h: computePctFromRefPrice(price1hRef),
    buys1h: typeof d.price?.buys_1h === 'number' ? d.price.buys_1h : null,
    sells1h: typeof d.price?.sells_1h === 'number' ? d.price.sells_1h : null,
    holders: typeof d.holder_count === 'number' ? d.holder_count : null,
    top10Pct,
    lpLockedPct,
    smartDegenCount:
      typeof d.wallet_tags_stat?.smart_degen_count === 'number'
        ? d.wallet_tags_stat.smart_degen_count
        : null,
    renownedCount:
      typeof d.wallet_tags_stat?.renowned_count === 'number'
        ? d.wallet_tags_stat.renowned_count
        : null,
    rugRatio: null,
    bundlerRate: null,
    openTimestampSec:
      typeof d.open_timestamp === 'number' && d.open_timestamp > 0
        ? d.open_timestamp
        : typeof d.creation_timestamp === 'number'
          ? d.creation_timestamp
          : null,
    twitterRaw: d.link?.twitter_username?.trim() || null,
    fetchedAtMs: Date.now(),
  };
  setBoundedGmgnSnapshot(mint, snap);
  return snap;
}

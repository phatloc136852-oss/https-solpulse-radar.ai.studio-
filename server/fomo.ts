import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FomoKolVerification, KolProfile, MonitoredToken } from '../src/shared/types.ts';

/**
 * Isolated FOMO API v2 client (api.fomoapi.io).
 * Free tier budget: 250,000 credits/month.
 *
 * Class 1 (Background CA Discovery ~170k-190k cr/mo):
 * - GET /v2/alerts?chain=solana (125 cr, every 25m)
 * - GET /v2/leaderboard/24h & /v2/leaderboard/tokens/trending (250 cr, every 60m)
 * - GET /v2/users/{handle}/trades (250 cr, every 20m rotating top traders)
 *
 * Class 2 (On-Demand KOL X Wallet & Self-Buy Verification on 4-5 gate tokens):
 * - GET /v2/users/{handle} (2,500 cr ONCE per KOL -> permanently cached in Supabase kols.payload)
 * - GET /v2/users/{handle}/trades (250 cr per KOL+mint with cooldown)
 */

const FOMO_API_BASE = 'https://api.fomoapi.io';
const TIMEOUT_MS = 15_000;
const FOMO_MONTHLY_CREDIT_LIMIT = Math.max(
  10_000,
  Number(process.env.FOMO_MONTHLY_BUDGET) || 250_000
);
const FOMO_DAILY_DISCOVERY_CAP = Math.max(
  1_000,
  Number(process.env.FOMO_DAILY_DISCOVERY_CAP) || 6_250
);
const FOMO_DAILY_VERIFY_CAP = Math.max(
  500,
  Number(process.env.FOMO_DAILY_VERIFY_CAP) || 7_500
);

const ALERTS_INTERVAL_MS = 25 * 60_000; // 25 minutes (~57 calls/day * 125 = 7,125 cr max; capped at daily cap)
const LEADERBOARD_INTERVAL_MS = 60 * 60_000; // 60 minutes (~24 calls/day)
const TOP_TRADER_TRADES_INTERVAL_MS = 20 * 60_000; // 20 minutes
const MANUAL_GUARD_MS = 60_000;
const NOT_FOUND_CACHE_MS = 14 * 24 * 60 * 60_000; // 14 days negative cache for non-FOMO handles
const MINT_VERIFY_COOLDOWN_MS = 30 * 60_000; // 30 minutes per KOL+mint trade verification

const COST_ALERTS = 125;
const COST_STANDARD = 250;
const COST_RESOLVE_WALLET = 2500;

const FOMO_BUDGET_PATH = path.resolve(process.cwd(), '.data', 'fomo_budget.json');
const SOL_MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export interface FomoTopTraderCached {
  handle: string;
  solWallet: string | null;
  pnlUsd: number | null;
  volumeUsd: number | null;
  followers: number | null;
}

export interface FomoBudgetState {
  monthKey: string;
  dayKey: string;
  keyFingerprint?: string;
  creditsUsedMonth: number;
  creditsUsedTodayDiscovery: number;
  creditsUsedTodayVerify: number;
  creditsRemainingServer: number | null;
  lastAlertsAtMs: number;
  lastLeaderboardAtMs: number;
  lastTopTradesAtMs: number;
  topTraderCursor: number;
  paymentRequiredUntilMs: number;
  lastError: string | null;
  cachedTopTraders?: FomoTopTraderCached[];
}

function getMonthKey(): string {
  return new Date().toISOString().slice(0, 7);
}

function getDayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function computeKeyFingerprint(): string {
  const key = process.env.FOMO_API_KEY?.trim() || '';
  if (!key) return '';
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
}

function createCleanBudgetState(monthKey: string, dayKey: string, fp: string): FomoBudgetState {
  return {
    monthKey,
    dayKey,
    keyFingerprint: fp,
    creditsUsedMonth: 0,
    creditsUsedTodayDiscovery: 0,
    creditsUsedTodayVerify: 0,
    creditsRemainingServer: null,
    lastAlertsAtMs: 0,
    lastLeaderboardAtMs: 0,
    lastTopTradesAtMs: 0,
    topTraderCursor: 0,
    paymentRequiredUntilMs: 0,
    lastError: null,
    cachedTopTraders: [],
  };
}

function loadBudgetState(): FomoBudgetState {
  const monthKey = getMonthKey();
  const dayKey = getDayKey();
  const currentFp = computeKeyFingerprint();
  try {
    if (fs.existsSync(FOMO_BUDGET_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(FOMO_BUDGET_PATH, 'utf8')) as Partial<FomoBudgetState>;
      const storedFp = typeof parsed.keyFingerprint === 'string' ? parsed.keyFingerprint : '';
      if (currentFp && storedFp && currentFp !== storedFp) {
        return createCleanBudgetState(monthKey, dayKey, currentFp);
      }
      const sameMonth = parsed.monthKey === monthKey;
      const sameDay = parsed.dayKey === dayKey;
      return {
        monthKey,
        dayKey,
        keyFingerprint: currentFp || storedFp,
        creditsUsedMonth: sameMonth && typeof parsed.creditsUsedMonth === 'number' ? parsed.creditsUsedMonth : 0,
        creditsUsedTodayDiscovery:
          sameDay && typeof parsed.creditsUsedTodayDiscovery === 'number' ? parsed.creditsUsedTodayDiscovery : 0,
        creditsUsedTodayVerify:
          sameDay && typeof parsed.creditsUsedTodayVerify === 'number' ? parsed.creditsUsedTodayVerify : 0,
        creditsRemainingServer:
          sameMonth && typeof parsed.creditsRemainingServer === 'number' ? parsed.creditsRemainingServer : null,
        lastAlertsAtMs: typeof parsed.lastAlertsAtMs === 'number' ? parsed.lastAlertsAtMs : 0,
        lastLeaderboardAtMs: typeof parsed.lastLeaderboardAtMs === 'number' ? parsed.lastLeaderboardAtMs : 0,
        lastTopTradesAtMs: typeof parsed.lastTopTradesAtMs === 'number' ? parsed.lastTopTradesAtMs : 0,
        topTraderCursor: typeof parsed.topTraderCursor === 'number' ? parsed.topTraderCursor : 0,
        paymentRequiredUntilMs:
          typeof parsed.paymentRequiredUntilMs === 'number' && parsed.paymentRequiredUntilMs > Date.now()
            ? parsed.paymentRequiredUntilMs
            : 0,
        lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
        cachedTopTraders: Array.isArray(parsed.cachedTopTraders) ? parsed.cachedTopTraders.slice(0, 15) : [],
      };
    }
  } catch {
    // fallback below
  }
  return createCleanBudgetState(monthKey, dayKey, currentFp);
}

let fomoBudgetSyncHook: ((state: FomoBudgetState) => void) | null = null;
let fomoBudgetState: FomoBudgetState = loadBudgetState();
let topTradersCache: FomoTopTraderCached[] = fomoBudgetState.cachedTopTraders ?? [];
const seenAlertEventIds = new Set<string>();

export function setFomoBudgetSyncHandler(cb: ((state: FomoBudgetState) => void) | null): void {
  fomoBudgetSyncHook = cb;
}

function saveBudgetState(state: FomoBudgetState, syncDb = true): void {
  try {
    const dir = path.dirname(FOMO_BUDGET_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${FOMO_BUDGET_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, FOMO_BUDGET_PATH);
  } catch {
    // Non-fatal
  }
  if (syncDb && fomoBudgetSyncHook) {
    try {
      fomoBudgetSyncHook({ ...state });
    } catch {
      // Ignore DB sync callback errors
    }
  }
}

function refreshAndGetBudget(): FomoBudgetState {
  const monthKey = getMonthKey();
  const dayKey = getDayKey();
  const currentFp = computeKeyFingerprint();
  const storedFp = fomoBudgetState.keyFingerprint || '';

  if (currentFp && storedFp && currentFp !== storedFp) {
    fomoBudgetState = createCleanBudgetState(monthKey, dayKey, currentFp);
    saveBudgetState(fomoBudgetState);
    return fomoBudgetState;
  }
  if (currentFp && !storedFp) {
    fomoBudgetState.keyFingerprint = currentFp;
  }

  if (fomoBudgetState.monthKey !== monthKey) {
    fomoBudgetState = createCleanBudgetState(monthKey, dayKey, currentFp || storedFp);
  } else if (fomoBudgetState.dayKey !== dayKey) {
    fomoBudgetState.dayKey = dayKey;
    fomoBudgetState.creditsUsedTodayDiscovery = 0;
    fomoBudgetState.creditsUsedTodayVerify = 0;
  }

  if (fomoBudgetState.paymentRequiredUntilMs > 0 && Date.now() >= fomoBudgetState.paymentRequiredUntilMs) {
    fomoBudgetState.paymentRequiredUntilMs = 0;
    fomoBudgetState.lastError = null;
  }
  return fomoBudgetState;
}

export function hydrateFomoBudgetState(cloud: Partial<FomoBudgetState> | null | undefined): void {
  if (!cloud || typeof cloud !== 'object') return;
  const monthKey = getMonthKey();
  const dayKey = getDayKey();
  const currentFp = computeKeyFingerprint();
  const cloudFp = typeof cloud.keyFingerprint === 'string' ? cloud.keyFingerprint : '';
  if (cloud.monthKey !== monthKey) return;
  if (currentFp && cloudFp && cloudFp !== currentFp) return;

  const local = refreshAndGetBudget();
  const sameDay = cloud.dayKey === dayKey;
  fomoBudgetState = {
    monthKey,
    dayKey,
    keyFingerprint: currentFp || local.keyFingerprint || cloudFp,
    creditsUsedMonth: Math.max(local.creditsUsedMonth, Number(cloud.creditsUsedMonth) || 0),
    creditsUsedTodayDiscovery: sameDay
      ? Math.max(local.creditsUsedTodayDiscovery, Number(cloud.creditsUsedTodayDiscovery) || 0)
      : local.creditsUsedTodayDiscovery,
    creditsUsedTodayVerify: sameDay
      ? Math.max(local.creditsUsedTodayVerify, Number(cloud.creditsUsedTodayVerify) || 0)
      : local.creditsUsedTodayVerify,
    creditsRemainingServer:
      typeof cloud.creditsRemainingServer === 'number'
        ? local.creditsRemainingServer !== null
          ? Math.min(local.creditsRemainingServer, cloud.creditsRemainingServer)
          : cloud.creditsRemainingServer
        : local.creditsRemainingServer,
    lastAlertsAtMs: Math.max(local.lastAlertsAtMs, Number(cloud.lastAlertsAtMs) || 0),
    lastLeaderboardAtMs: Math.max(local.lastLeaderboardAtMs, Number(cloud.lastLeaderboardAtMs) || 0),
    lastTopTradesAtMs: Math.max(local.lastTopTradesAtMs, Number(cloud.lastTopTradesAtMs) || 0),
    topTraderCursor: Math.max(local.topTraderCursor, Number(cloud.topTraderCursor) || 0),
    paymentRequiredUntilMs: Math.max(
      local.paymentRequiredUntilMs,
      typeof cloud.paymentRequiredUntilMs === 'number' && cloud.paymentRequiredUntilMs > Date.now()
        ? cloud.paymentRequiredUntilMs
        : 0
    ),
    lastError: local.lastError || (typeof cloud.lastError === 'string' ? cloud.lastError : null),
    cachedTopTraders:
      (local.cachedTopTraders?.length ?? 0) >= (Array.isArray(cloud.cachedTopTraders) ? cloud.cachedTopTraders.length : 0)
        ? local.cachedTopTraders
        : (cloud.cachedTopTraders ?? []).slice(0, 15),
  };
  if ((fomoBudgetState.cachedTopTraders?.length ?? 0) > 0 && topTradersCache.length === 0) {
    topTradersCache = fomoBudgetState.cachedTopTraders ?? [];
  }
  saveBudgetState(fomoBudgetState, false);
}

export function hasFomoApiKey(): boolean {
  return Boolean(process.env.FOMO_API_KEY?.trim());
}

function getFomoApiKey(): string {
  return process.env.FOMO_API_KEY?.trim() || '';
}

function canSpendCredits(kind: 'discovery' | 'verify', cost: number): boolean {
  const st = refreshAndGetBudget();
  if (!hasFomoApiKey()) return false;
  if (Date.now() < st.paymentRequiredUntilMs) return false;
  if (st.creditsRemainingServer !== null && st.creditsRemainingServer < cost) return false;
  if (st.creditsUsedMonth + cost > FOMO_MONTHLY_CREDIT_LIMIT) return false;
  if (kind === 'discovery' && st.creditsUsedTodayDiscovery + cost > FOMO_DAILY_DISCOVERY_CAP) return false;
  if (kind === 'verify' && st.creditsUsedTodayVerify + cost > FOMO_DAILY_VERIFY_CAP) return false;
  return true;
}

function recordSpend(kind: 'discovery' | 'verify', cost: number, remainingHeader?: number | null): void {
  const st = refreshAndGetBudget();
  st.creditsUsedMonth += cost;
  if (kind === 'discovery') st.creditsUsedTodayDiscovery += cost;
  else st.creditsUsedTodayVerify += cost;
  if (typeof remainingHeader === 'number' && Number.isFinite(remainingHeader) && remainingHeader >= 0) {
    st.creditsRemainingServer = remainingHeader;
  }
  saveBudgetState(st);
}

export function getFomoQuotaStats() {
  const st = refreshAndGetBudget();
  const estRemaining =
    st.creditsRemainingServer !== null
      ? st.creditsRemainingServer
      : Math.max(0, FOMO_MONTHLY_CREDIT_LIMIT - st.creditsUsedMonth);
  return {
    hasKey: hasFomoApiKey(),
    creditsUsedMonth: st.creditsUsedMonth,
    monthlyLimit: FOMO_MONTHLY_CREDIT_LIMIT,
    creditsRemaining: estRemaining,
    creditsUsedTodayDiscovery: st.creditsUsedTodayDiscovery,
    dailyDiscoveryCap: FOMO_DAILY_DISCOVERY_CAP,
    creditsUsedTodayVerify: st.creditsUsedTodayVerify,
    dailyVerifyCap: FOMO_DAILY_VERIFY_CAP,
    inPaymentCooldown: Date.now() < st.paymentRequiredUntilMs,
    lastError: st.lastError,
  };
}

export function getFomoTelemetryTarget(): string {
  if (!hasFomoApiKey()) {
    return 'FOMO_API_KEY · Alerts + Leaderboard + Soi ví KOL X';
  }
  const q = getFomoQuotaStats();
  const remK = Math.round(q.creditsRemaining / 1000);
  const discK = (q.creditsUsedTodayDiscovery / 1000).toFixed(1);
  const capK = (q.dailyDiscoveryCap / 1000).toFixed(1);
  const statusTag = q.inPaymentCooldown
    ? 'Hết credit / 402'
    : q.creditsRemaining < 500
      ? 'Sắp hết quỹ tháng'
      : `Còn ~${remK}K cr`;
  return `FOMO Free ${statusTag} · Hôm nay ${discK}K/${capK}K cr`;
}

export function getFomoBlockStatusMessage(): string | null {
  if (!hasFomoApiKey()) return null;
  const q = getFomoQuotaStats();
  if (q.inPaymentCooldown) {
    return q.lastError || 'FOMO API đang tạm nghỉ do hết credits (HTTP 402).';
  }
  if (q.creditsRemaining < COST_ALERTS) {
    return `Đã chạm giới hạn credits tháng FOMO (${q.creditsUsedMonth.toLocaleString('en-US')}/${q.monthlyLimit.toLocaleString('en-US')}).`;
  }
  if (q.creditsUsedTodayDiscovery + COST_ALERTS > q.dailyDiscoveryCap) {
    return `Đã đạt mức giới hạn cào CA ngày (${(q.creditsUsedTodayDiscovery / 1000).toFixed(1)}K/${(q.dailyDiscoveryCap / 1000).toFixed(1)}K cr) — ưu tiên giữ credit cho soi ví KOL 4–5 cổng.`;
  }
  return null;
}

async function fetchFomoGet<T>(
  pathAndQuery: string,
  expectedKind: 'discovery' | 'verify' | 'free',
  cost: number
): Promise<{ status: number; data: T | null; remaining: number | null; errorText?: string }> {
  const key = getFomoApiKey();
  if (!key) return { status: 0, data: null, remaining: null };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${FOMO_API_BASE}${pathAndQuery}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    const remRaw = res.headers.get('x-credits-remaining');
    const remaining = remRaw !== null && Number.isFinite(Number(remRaw)) ? Number(remRaw) : null;

    if (res.status === 402) {
      const st = refreshAndGetBudget();
      st.paymentRequiredUntilMs = Date.now() + 6 * 3_600_000;
      st.creditsRemainingServer = remaining ?? 0;
      st.lastError = 'FOMO API báo hết credits tháng (HTTP 402).';
      saveBudgetState(st);
      return { status: 402, data: null, remaining, errorText: st.lastError };
    }

    if (res.status === 404) {
      // Unresolved handle is billed standard call cost or 0 depending on endpoint; keep conservative
      if (expectedKind !== 'free') {
        recordSpend(expectedKind, Math.min(cost, COST_STANDARD), remaining);
      }
      return { status: 404, data: null, remaining };
    }

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return { status: res.status, data: null, remaining, errorText: txt.slice(0, 140) };
    }

    if (expectedKind !== 'free') {
      recordSpend(expectedKind, cost, remaining);
    } else if (remaining !== null) {
      const st = refreshAndGetBudget();
      st.creditsRemainingServer = remaining;
      saveBudgetState(st);
    }

    const data = (await res.json()) as T;
    return { status: res.status, data, remaining };
  } catch (err: unknown) {
    clearTimeout(timer);
    return {
      status: 0,
      data: null,
      remaining: null,
      errorText: err instanceof Error ? err.message : 'timeout',
    };
  }
}

export async function syncFomoAccountCredits(): Promise<void> {
  if (!hasFomoApiKey()) return;
  const res = await fetchFomoGet<Record<string, unknown>>('/v2/me', 'free', 0);
  if (res.status === 200 && res.data) {
    const cr =
      typeof res.data.creditsRemaining === 'number'
        ? res.data.creditsRemaining
        : typeof res.data.credits_remaining === 'number'
          ? res.data.credits_remaining
          : res.remaining;
    if (typeof cr === 'number' && Number.isFinite(cr)) {
      const st = refreshAndGetBudget();
      st.creditsRemainingServer = cr;
      saveBudgetState(st);
    }
  }
}

export interface FomoDiscoveredSignal {
  mint: string;
  symbolHint?: string;
  handle: string;
  eventId: string | null;
  calledAtIso: string;
  text: string | null;
  authorFollowers?: number | null;
  solWallet?: string | null;
  pnlUsd?: number | null;
}

function cleanHandle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const h = raw.trim().replace(/^@/, '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 30);
  return /^[A-Za-z0-9_]{1,30}$/.test(h) ? h : '';
}

function extractSolWallet(obj: Record<string, unknown>): string | null {
  const direct = obj.solanaWallet || obj.solana_wallet || obj.solWallet || obj.wallet || obj.address;
  if (typeof direct === 'string' && SOL_MINT_RE.test(direct.trim())) {
    return direct.trim();
  }
  const wallets = obj.wallets as Record<string, unknown> | undefined;
  if (wallets && typeof wallets === 'object') {
    const sol = wallets.solana || wallets.sol;
    if (typeof sol === 'string' && SOL_MINT_RE.test(sol.trim())) return sol.trim();
    if (Array.isArray(sol)) {
      const first = sol.find((w): w is string => typeof w === 'string' && SOL_MINT_RE.test(w.trim()));
      if (first) return first.trim();
    }
  }
  return null;
}

function extractEvmWallet(obj: Record<string, unknown>): string | null {
  const direct = obj.evmWallet || obj.evm_wallet || obj.ethWallet;
  if (typeof direct === 'string' && /^0x[a-fA-F0-9]{40}$/.test(direct.trim())) return direct.trim();
  const wallets = obj.wallets as Record<string, unknown> | undefined;
  if (wallets && typeof wallets === 'object') {
    const evm = wallets.evm || wallets.ethereum || wallets.base;
    if (typeof evm === 'string' && /^0x[a-fA-F0-9]{40}$/.test(evm.trim())) return evm.trim();
  }
  return null;
}

function extractIsoTimestamp(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw < 10_000_000_000 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  if (typeof raw === 'string' && Number.isFinite(Date.parse(raw))) {
    return new Date(Date.parse(raw)).toISOString();
  }
  return new Date().toISOString();
}

export async function pollFomoSolanaDiscovery(force = false): Promise<{
  signals: FomoDiscoveredSignal[];
  leaderboardTraders: FomoTopTraderCached[];
  skipped?: boolean;
  needsKey?: boolean;
  error: string | null;
}> {
  if (!hasFomoApiKey()) {
    return {
      signals: [],
      leaderboardTraders: [],
      needsKey: true,
      error: 'Chưa cấu hình FOMO_API_KEY trong biến môi trường server',
    };
  }

  const nowMs = Date.now();
  const st = refreshAndGetBudget();
  if (nowMs < st.paymentRequiredUntilMs) {
    return { signals: [], leaderboardTraders: [], skipped: true, error: st.lastError };
  }

  const signals: FomoDiscoveredSignal[] = [];
  const seenKey = new Set<string>();
  let didAnyCall = false;
  let lastCallError: string | null = null;

  const alertsElapsed = st.lastAlertsAtMs > 0 ? nowMs - st.lastAlertsAtMs : ALERTS_INTERVAL_MS;
  const alertsDue = force ? alertsElapsed >= MANUAL_GUARD_MS : alertsElapsed >= ALERTS_INTERVAL_MS;
  if (alertsDue && canSpendCredits('discovery', COST_ALERTS)) {
    st.lastAlertsAtMs = nowMs;
    saveBudgetState(st);
    didAnyCall = true;

    const res = await fetchFomoGet<unknown>('/v2/alerts?chain=solana', 'discovery', COST_ALERTS);
    if (res.data) {
      const root = res.data as Record<string, unknown>;
      const list = Array.isArray(res.data)
        ? res.data
        : Array.isArray(root.alerts)
          ? root.alerts
          : Array.isArray(root.data)
            ? root.data
            : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const a = item as Record<string, unknown>;
        const chain = String(a.chain || 'solana').toLowerCase();
        if (chain !== 'solana') continue;
        const alertType = String(a.alertType || a.type || 'buy').toLowerCase();
        if (alertType === 'sell' || alertType === 'transfer') continue;

        const mint = String(a.tokenAddress || a.mint || a.token_address || '').trim();
        if (!SOL_MINT_RE.test(mint)) continue;

        const eventId = String(a.eventId || a.tradeId || '').trim() || null;
        if (eventId && seenAlertEventIds.has(eventId)) continue;
        if (eventId) {
          if (seenAlertEventIds.size >= 1500) {
            const oldest = seenAlertEventIds.values().next().value;
            if (oldest) seenAlertEventIds.delete(oldest);
          }
          seenAlertEventIds.add(eventId);
        }

        const trader = cleanHandle(a.trader || a.username || a.handle) || 'FomoTrader';
        const dedupeKey = `${mint}:${trader.toLowerCase()}:${eventId ?? 'alert'}`;
        if (seenKey.has(dedupeKey)) continue;
        seenKey.add(dedupeKey);

        signals.push({
          mint,
          symbolHint: typeof a.token === 'string' ? a.token : undefined,
          handle: trader,
          eventId: eventId ? `fomo_${eventId}` : null,
          calledAtIso: extractIsoTimestamp(a.ts || a.createdAt || a.timestamp),
          text: typeof a.text === 'string' ? `[FOMO ${alertType.toUpperCase()}] ${a.text}` : `[FOMO ${alertType.toUpperCase()}]`,
        });
      }
    } else if (res.errorText) {
      lastCallError = `FOMO Alerts: ${res.errorText}`;
    }
  }

  // Hourly Leaderboard (Traders 24h + Trending Tokens)
  const lbElapsed = st.lastLeaderboardAtMs > 0 ? nowMs - st.lastLeaderboardAtMs : LEADERBOARD_INTERVAL_MS;
  const lbDue = force ? lbElapsed >= 15 * 60_000 : lbElapsed >= LEADERBOARD_INTERVAL_MS;
  if (lbDue && canSpendCredits('discovery', COST_STANDARD)) {
    st.lastLeaderboardAtMs = nowMs;
    saveBudgetState(st);
    didAnyCall = true;

    const lbRes = await fetchFomoGet<unknown>('/v2/leaderboard/24h?chain=solana', 'discovery', COST_STANDARD);
    if (lbRes.data) {
      const root = lbRes.data as Record<string, unknown>;
      const list = Array.isArray(lbRes.data)
        ? lbRes.data
        : Array.isArray(root.traders)
          ? root.traders
          : Array.isArray(root.leaderboard)
            ? root.leaderboard
            : Array.isArray(root.data)
              ? root.data
              : [];

      const parsedTraders: FomoTopTraderCached[] = [];
      for (const item of list.slice(0, 20)) {
        if (!item || typeof item !== 'object') continue;
        const row = item as Record<string, unknown>;
        const handle = cleanHandle(row.twitterHandle || row.twitter || row.handle || row.username || row.trader);
        if (!handle) continue;
        parsedTraders.push({
          handle,
          solWallet: extractSolWallet(row),
          pnlUsd: typeof row.pnlUsd === 'number' ? row.pnlUsd : typeof row.pnl === 'number' ? row.pnl : null,
          volumeUsd: typeof row.volumeUsd === 'number' ? row.volumeUsd : typeof row.volume === 'number' ? row.volume : null,
          followers:
            typeof row.followers === 'number'
              ? row.followers
              : typeof row.followerCount === 'number'
                ? row.followerCount
                : null,
        });
      }
      if (parsedTraders.length > 0) {
        topTradersCache = parsedTraders.slice(0, 15);
        st.cachedTopTraders = topTradersCache;
        saveBudgetState(st);
      }
    }

    if (canSpendCredits('discovery', COST_STANDARD)) {
      const trendRes = await fetchFomoGet<unknown>(
        '/v2/leaderboard/tokens/trending?chain=solana',
        'discovery',
        COST_STANDARD
      );
      if (trendRes.data) {
        const root = trendRes.data as Record<string, unknown>;
        const list = Array.isArray(trendRes.data)
          ? trendRes.data
          : Array.isArray(root.tokens)
            ? root.tokens
            : Array.isArray(root.data)
              ? root.data
              : [];
        for (const item of list.slice(0, 25)) {
          if (!item || typeof item !== 'object') continue;
          const tk = item as Record<string, unknown>;
          const mint = String(tk.tokenAddress || tk.address || tk.mint || '').trim();
          if (!SOL_MINT_RE.test(mint)) continue;
          const key = `${mint}:FomoTrending:lb`;
          if (seenKey.has(key)) continue;
          seenKey.add(key);
          signals.push({
            mint,
            symbolHint: typeof tk.symbol === 'string' ? tk.symbol : undefined,
            handle: 'FomoTrending',
            eventId: `fomo_trend_${mint.slice(0, 8)}`,
            calledAtIso: new Date().toISOString(),
            text: `[FOMO Trending Solana] $${String(tk.symbol || '')}`.trim(),
          });
        }
      }
    }
  }

  // Rotate Top Leaderboard Trader recent trades every 20m (250 cr)
  const tradesElapsed = st.lastTopTradesAtMs > 0 ? nowMs - st.lastTopTradesAtMs : TOP_TRADER_TRADES_INTERVAL_MS;
  if (
    topTradersCache.length > 0 &&
    tradesElapsed >= TOP_TRADER_TRADES_INTERVAL_MS &&
    canSpendCredits('discovery', COST_STANDARD)
  ) {
    const trader = topTradersCache[st.topTraderCursor % Math.min(8, topTradersCache.length)];
    st.topTraderCursor = (st.topTraderCursor + 1) % 1000;
    st.lastTopTradesAtMs = nowMs;
    saveBudgetState(st);
    didAnyCall = true;

    const trRes = await fetchFomoGet<unknown>(
      `/v2/users/${encodeURIComponent(trader.handle)}/trades?chain=solana&limit=15`,
      'discovery',
      COST_STANDARD
    );
    if (trRes.data) {
      const root = trRes.data as Record<string, unknown>;
      const list = Array.isArray(trRes.data)
        ? trRes.data
        : Array.isArray(root.trades)
          ? root.trades
          : Array.isArray(root.data)
            ? root.data
            : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const tr = item as Record<string, unknown>;
        const side = String(tr.side || tr.type || tr.action || 'buy').toLowerCase();
        if (side === 'sell' || side === 'transfer') continue;
        const chain = String(tr.chain || 'solana').toLowerCase();
        if (chain !== 'solana') continue;
        const mint = String(tr.tokenAddress || tr.mint || tr.address || '').trim();
        if (!SOL_MINT_RE.test(mint)) continue;

        const tradeId = String(tr.tradeId || tr.id || '').trim() || null;
        const key = `${mint}:${trader.handle.toLowerCase()}:${tradeId ?? 'trade'}`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);

        signals.push({
          mint,
          symbolHint: typeof tr.symbol === 'string' ? tr.symbol : typeof tr.token === 'string' ? tr.token : undefined,
          handle: trader.handle,
          eventId: tradeId ? `fomo_tr_${tradeId}` : null,
          calledAtIso: extractIsoTimestamp(tr.ts || tr.createdAt || tr.timestamp),
          text: `[FOMO Top Trader Buy] @${trader.handle}${trader.pnlUsd != null ? ` (PnL $${Math.round(trader.pnlUsd).toLocaleString('en-US')})` : ''}`,
          authorFollowers: trader.followers,
          solWallet: trader.solWallet,
          pnlUsd: trader.pnlUsd,
        });
      }
    }
  }

  if (!didAnyCall) {
    return { signals: [], leaderboardTraders: topTradersCache, skipped: true, error: null };
  }

  if (signals.length === 0 && lastCallError) {
    return { signals: [], leaderboardTraders: topTradersCache, error: lastCallError };
  }

  return { signals, leaderboardTraders: topTradersCache, error: null };
}

/**
 * Class 2: Verify an X KOL's real FOMO wallet (cached permanently in DB)
 * and whether they actually bought or hold the target Solana mint.
 */
export async function verifyKolAndMintWithFomo(params: {
  kol: KolProfile;
  token: MonitoredToken;
}): Promise<{
  updatedKol: KolProfile;
  kolChanged: boolean;
  verification: NonNullable<MonitoredToken['fomoVerification']> | null;
}> {
  const { kol, token } = params;
  if (!hasFomoApiKey()) {
    return { updatedKol: kol, kolChanged: false, verification: null };
  }

  const handle = cleanHandle(kol.handle);
  if (!handle || handle.startsWith('rd_') || handle === 'FomoTrending' || handle === 'WebRadar') {
    return { updatedKol: kol, kolChanged: false, verification: null };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let nextKol: KolProfile = kol;
  let kolChanged = false;

  // Step A: Resolve FOMO Wallet (2,500 cr ONCE per KOL -> permanently cached in kol.fomo)
  const existingFomo = kol.fomo ?? null;
  const cachedNotFoundFresh =
    existingFomo?.status === 'not_found' &&
    nowMs - (Date.parse(existingFomo.resolvedAt) || 0) < NOT_FOUND_CACHE_MS;

  if (!existingFomo || (existingFomo.status === 'not_found' && !cachedNotFoundFresh)) {
    // Check in-memory leaderboard cache first for free!
    const lbHit = topTradersCache.find((t) => t.handle.toLowerCase() === handle.toLowerCase());
    if (lbHit && lbHit.solWallet) {
      nextKol = {
        ...nextKol,
        fomo: {
          status: 'verified',
          fomoHandle: lbHit.handle,
          solWallet: lbHit.solWallet,
          pnlUsd: lbHit.pnlUsd,
          volumeUsd: lbHit.volumeUsd,
          resolvedAt: nowIso,
          boughtMints: existingFomo?.boughtMints ?? {},
          checkedMintsAt: existingFomo?.checkedMintsAt ?? {},
        },
      };
      kolChanged = true;
    } else if (canSpendCredits('verify', COST_RESOLVE_WALLET)) {
      const userRes = await fetchFomoGet<Record<string, unknown>>(
        `/v2/users/${encodeURIComponent(handle)}`,
        'verify',
        COST_RESOLVE_WALLET
      );

      if (userRes.status === 200 && userRes.data) {
        const u = (userRes.data.user as Record<string, unknown> | undefined) ?? userRes.data;
        const solWallet = extractSolWallet(u);
        const evmWallet = extractEvmWallet(u);
        const resolvedFomo: FomoKolVerification = {
          status: solWallet || u.handle || u.username ? 'verified' : 'not_found',
          fomoHandle: cleanHandle(u.handle || u.username) || handle,
          solWallet,
          evmWallet,
          pnlUsd: typeof u.pnlUsd === 'number' ? u.pnlUsd : typeof u.pnl === 'number' ? u.pnl : null,
          volumeUsd:
            typeof u.volumeUsd === 'number' ? u.volumeUsd : typeof u.volume === 'number' ? u.volume : null,
          avgHoldSeconds:
            typeof u.avgHoldSeconds === 'number'
              ? u.avgHoldSeconds
              : typeof u.avg_hold_seconds === 'number'
                ? u.avg_hold_seconds
                : null,
          resolvedAt: nowIso,
          boughtMints: existingFomo?.boughtMints ?? {},
          checkedMintsAt: existingFomo?.checkedMintsAt ?? {},
        };
        nextKol = { ...nextKol, fomo: resolvedFomo };
        kolChanged = true;
      } else if (userRes.status === 404) {
        nextKol = {
          ...nextKol,
          fomo: {
            status: 'not_found',
            resolvedAt: nowIso,
          },
        };
        kolChanged = true;
      }
    }
  }

  const fomoInfo = nextKol.fomo ?? null;
  if (!fomoInfo) {
    return { updatedKol: nextKol, kolChanged, verification: null };
  }

  if (fomoInfo.status === 'not_found') {
    return {
      updatedKol: nextKol,
      kolChanged,
      verification: {
        handle,
        verdict: 'no_fomo_profile',
        solWallet: null,
        checkedAt: fomoInfo.resolvedAt,
        detail: `@${handle} chưa có hồ sơ/ví liên kết trên FOMO`,
      },
    };
  }

  // Already confirmed bought this mint in DB cache -> 0 credits!
  const cachedBuy = fomoInfo.boughtMints?.[token.mint];
  if (cachedBuy) {
    return {
      updatedKol: nextKol,
      kolChanged,
      verification: {
        handle,
        verdict: 'self_bought',
        solWallet: fomoInfo.solWallet ?? null,
        checkedAt: cachedBuy.at,
        detail: cachedBuy.text || `@${handle} đã tự mua $${token.symbol} bằng ví FOMO`,
      },
    };
  }

  const lastMintCheckMs = fomoInfo.checkedMintsAt?.[token.mint] ?? 0;
  if (nowMs - lastMintCheckMs >= MINT_VERIFY_COOLDOWN_MS && canSpendCredits('verify', COST_STANDARD)) {
    const fomoHandle = fomoInfo.fomoHandle || handle;
    const tradesRes = await fetchFomoGet<unknown>(
      `/v2/users/${encodeURIComponent(fomoHandle)}/trades?chain=solana&limit=30`,
      'verify',
      COST_STANDARD
    );

    const nextChecked = { ...(fomoInfo.checkedMintsAt ?? {}), [token.mint]: nowMs };
    // Prune checkedMintsAt map to max 60 entries to keep kols.payload lean
    const keys = Object.keys(nextChecked);
    if (keys.length > 60) {
      for (const oldK of keys.slice(0, keys.length - 60)) delete nextChecked[oldK];
    }

    let boughtAtIso: string | null = null;
    let boughtText: string | null = null;

    if (tradesRes.data) {
      const root = tradesRes.data as Record<string, unknown>;
      const list = Array.isArray(tradesRes.data)
        ? tradesRes.data
        : Array.isArray(root.trades)
          ? root.trades
          : Array.isArray(root.data)
            ? root.data
            : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const tr = item as Record<string, unknown>;
        const trMint = String(tr.tokenAddress || tr.mint || tr.address || '').trim();
        const side = String(tr.side || tr.type || tr.action || 'buy').toLowerCase();
        if (trMint === token.mint && side !== 'sell' && side !== 'transfer') {
          boughtAtIso = extractIsoTimestamp(tr.ts || tr.createdAt || tr.timestamp);
          const usdVal = typeof tr.usdValue === 'number' ? tr.usdValue : typeof tr.amountUsd === 'number' ? tr.amountUsd : null;
          boughtText = usdVal
            ? `@${handle} tự mua ~$${Math.round(usdVal).toLocaleString('en-US')} trên ví FOMO`
            : `@${handle} có lệnh mua $${token.symbol} trên ví FOMO`;
          break;
        }
      }
    }

    const nextBought = { ...(fomoInfo.boughtMints ?? {}) };
    if (boughtAtIso) {
      const bKeys = Object.keys(nextBought);
      if (bKeys.length >= 40) delete nextBought[bKeys[0]];
      nextBought[token.mint] = { at: boughtAtIso, text: boughtText };
    }

    nextKol = {
      ...nextKol,
      fomo: {
        ...fomoInfo,
        boughtMints: nextBought,
        checkedMintsAt: nextChecked,
      },
    };
    kolChanged = true;
  }

  const finalBought = nextKol.fomo?.boughtMints?.[token.mint];
  if (finalBought) {
    return {
      updatedKol: nextKol,
      kolChanged,
      verification: {
        handle,
        verdict: 'self_bought',
        solWallet: nextKol.fomo?.solWallet ?? null,
        checkedAt: finalBought.at,
        detail: finalBought.text || `@${handle} đã tự mua $${token.symbol} bằng ví FOMO`,
      },
    };
  }

  return {
    updatedKol: nextKol,
    kolChanged,
    verification: {
      handle,
      verdict: 'no_buy_found',
      solWallet: nextKol.fomo?.solWallet ?? null,
      checkedAt: nowIso,
      detail: `Có ví FOMO nhưng chưa thấy lệnh mua $${token.symbol} gần đây`,
    },
  };
}

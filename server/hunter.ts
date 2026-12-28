import fs from 'node:fs';
import path from 'node:path';
import type {
  DiscoverySourceKind,
  FilterCriteria,
  KolHunterSource,
  TokenLarpcheckVerification,
} from '../src/shared/types.ts';
import {
  fetchGmgnCalloutGlobal,
  fetchGmgnSolanaRank,
  hasGmgnApiKey,
} from './gmgn.ts';
import { fetchDexScreenerBatch, fetchDexScreenerJson } from './liveFetcher.ts';
import {
  getMonidTelemetryTarget,
  hasMonidApiKey,
  isMonidQuotaBlocked,
  searchWebWithTinyFish,
  searchXWithMonid,
} from './monid.ts';
import {
  fetchRedditSolanaPosts,
  getRedditTelemetryTarget,
  hasRedditMonidApiKey,
} from './reddit.ts';
import {
  getFomoTelemetryTarget,
  hasFomoApiKey,
  pollFomoSolanaDiscovery,
} from './fomo.ts';
import {
  getLarpcheckTelemetryTarget,
  hasLarpcheckApiKey,
  pollLarpcheckFeedDiscovery,
} from './larpcheck.ts';
import {
  getSocialScanTrendingTelemetryTarget,
  hasSocialScanApiKey,
  pollSocialScanTrending,
  type SocialScanTrendingItem,
} from './socialscan.ts';

let monidSniperCursor = 0;
let monidDiscoveryCursor = 0;
let lastMonidDiscoveryAtMs = 0;
const MONID_SNIPER_COOLDOWN_MS = 12 * 60_000;
const MONID_DISCOVERY_MIN_INTERVAL_MS = 12 * 60_000;
const monidSnipedAtMs = new Map<string, number>();
const MONID_DISCOVERY_QUERIES = [
  'pump.fun solana',
  'dexscreener.com/solana',
  'gmgn.ai/sol/token',
  'solana memecoin ca',
  'debot.ai/token/solana',
];

const REQUEST_TIMEOUT_MS = 8000;
const APIFY_TIMEOUT_MS = 60000;
const APIFY_MIN_INTERVAL_MS = Math.max(
  10 * 60_000,
  (Number(process.env.APIFY_INTERVAL_MINUTES) || 18) * 60_000
);
const APIFY_MAX_ITEMS = Math.min(
  25,
  Math.max(5, Number(process.env.APIFY_MAX_ITEMS) || 10)
);
const APIFY_DAILY_TWEET_BUDGET = Math.max(
  50,
  Number(process.env.APIFY_DAILY_TWEET_BUDGET) || 280
);
const APIFY_MANUAL_GUARD_MS = 90_000;
const APIFY_SNIPER_HIT_COOLDOWN_MS = 24 * 60 * 60_000;
const APIFY_SNIPER_FAIL_COOLDOWN_MS = 90 * 60_000;
const APIFY_BUDGET_PATH = path.resolve(process.cwd(), '.data', 'apify_budget.json');

export interface ApifyBudgetState {
  dayKey: string;
  tweetsUsed: number;
  lastRunMs: number;
  queryCursor: number;
  snipedMints: Record<string, number>; // Stores eligibleUntilMs (or legacy timestamp)
}

export interface Gate5SniperTarget {
  mint: string;
  symbol: string;
  handles: string[];
}

function getUtcDayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function pruneSnipedMints(raw: Record<string, number> | undefined, nowMs: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw || typeof raw !== 'object') return out;
  const maxFutureMs = nowMs + 48 * 60 * 60_000;
  for (const [mint, val] of Object.entries(raw)) {
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    // Legacy entries stored attempt timestamp; new entries store unlock timestamp
    const unlockAtMs = val <= nowMs ? val + APIFY_SNIPER_FAIL_COOLDOWN_MS : val;
    if (unlockAtMs > nowMs && unlockAtMs <= maxFutureMs) {
      out[mint] = unlockAtMs;
    }
  }
  return out;
}

function loadApifyBudgetState(): ApifyBudgetState {
  const today = getUtcDayKey();
  const nowMs = Date.now();
  try {
    if (fs.existsSync(APIFY_BUDGET_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(APIFY_BUDGET_PATH, 'utf8')) as Partial<ApifyBudgetState>;
      const sameDay = parsed.dayKey === today;
      return {
        dayKey: today,
        tweetsUsed: sameDay && typeof parsed.tweetsUsed === 'number' ? parsed.tweetsUsed : 0,
        lastRunMs: typeof parsed.lastRunMs === 'number' ? parsed.lastRunMs : 0,
        queryCursor: typeof parsed.queryCursor === 'number' ? parsed.queryCursor : 0,
        snipedMints: pruneSnipedMints(parsed.snipedMints, nowMs),
      };
    }
  } catch {
    // fallback below
  }
  return { dayKey: today, tweetsUsed: 0, lastRunMs: 0, queryCursor: 0, snipedMints: {} };
}

let apifyBudgetSyncHook: ((state: ApifyBudgetState) => void) | null = null;

export function setApifyBudgetSyncHandler(cb: ((state: ApifyBudgetState) => void) | null): void {
  apifyBudgetSyncHook = cb;
}

function saveApifyBudgetState(state: ApifyBudgetState, syncDb = true): void {
  try {
    const dir = path.dirname(APIFY_BUDGET_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    state.snipedMints = pruneSnipedMints(state.snipedMints, Date.now());
    const tmp = `${APIFY_BUDGET_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, APIFY_BUDGET_PATH);
  } catch {
    // non-fatal
  }
  if (syncDb && apifyBudgetSyncHook) {
    try {
      apifyBudgetSyncHook({
        ...state,
        snipedMints: { ...state.snipedMints },
      });
    } catch {
      // Non-fatal DB sync error
    }
  }
}

let apifyBudgetState: ApifyBudgetState = loadApifyBudgetState();

export function hydrateApifyBudgetState(cloud: Partial<ApifyBudgetState> | null | undefined): void {
  if (!cloud || typeof cloud !== 'object') return;
  const nowMs = Date.now();
  const today = getUtcDayKey();
  const sameDay = cloud.dayKey === today;

  const cloudSniped = pruneSnipedMints(cloud.snipedMints, nowMs);
  const mergedSniped = pruneSnipedMints(apifyBudgetState.snipedMints, nowMs);
  for (const [mint, unlockAt] of Object.entries(cloudSniped)) {
    mergedSniped[mint] = Math.max(mergedSniped[mint] ?? 0, unlockAt);
  }

  apifyBudgetState = {
    dayKey: today,
    tweetsUsed: sameDay
      ? Math.max(apifyBudgetState.tweetsUsed, Number(cloud.tweetsUsed) || 0)
      : apifyBudgetState.tweetsUsed,
    lastRunMs: Math.max(apifyBudgetState.lastRunMs, Number(cloud.lastRunMs) || 0),
    queryCursor: Math.max(apifyBudgetState.queryCursor, Number(cloud.queryCursor) || 0),
    snipedMints: mergedSniped,
  };
  saveApifyBudgetState(apifyBudgetState, false);
}

export function hasMonidSearchKey(): boolean {
  return Boolean(
    hasMonidApiKey() ||
      process.env.TWITTERAPI_IO_KEY?.trim() ||
      process.env.X_BEARER_TOKEN?.trim()
  );
}

export function hasApifyKey(): boolean {
  return Boolean(process.env.APIFY_API_TOKEN?.trim());
}

export function hasXSearchKey(): boolean {
  return Boolean(hasMonidSearchKey() || hasApifyKey());
}

export function getApifyTelemetryTarget(): string {
  const nowMs = Date.now();
  const today = getUtcDayKey();
  const used = apifyBudgetState.dayKey === today ? apifyBudgetState.tweetsUsed : 0;
  const elapsedMs = apifyBudgetState.lastRunMs > 0 ? nowMs - apifyBudgetState.lastRunMs : APIFY_MIN_INTERVAL_MS;
  const waitMin = Math.max(0, Math.ceil((APIFY_MIN_INTERVAL_MS - elapsedMs) / 60_000));
  const quotaStatus =
    used >= APIFY_DAILY_TWEET_BUDGET
      ? 'Đủ hạn mức ngày'
      : waitMin > 0
        ? `Chờ ${waitMin}p`
        : 'Sẵn sàng bắn Gate 5';
  const intervalMin = Math.round(APIFY_MIN_INTERVAL_MS / 60_000);
  return `Gate 5 On-Demand · ${used}/${APIFY_DAILY_TWEET_BUDGET} tweets · ${APIFY_MAX_ITEMS} items/${intervalMin}p · ${quotaStatus}`;
}

const RESERVED_X_HANDLES = new Set([
  'i',
  'intent',
  'search',
  'hashtag',
  'home',
  'explore',
  'share',
  'compose',
  'settings',
  'tos',
  'privacy',
  'notifications',
  'messages',
]);

export interface HuntedSignalCandidate {
  mint: string;
  symbolHint?: string;
  handle: string;
  tweetId: string | null;
  tweetUrl: string | null;
  calledAt: string;
  mcAtCall?: number | null;
  text: string | null;
  discoveredVia: DiscoverySourceKind;
  sourceId: string;
  gmgnIsKol?: boolean;
  likes?: number | null;
  retweets?: number | null;
  replies?: number | null;
  views?: number | null;
  authorFollowers?: number | null;
  authorFollowing?: number | null;
  authorName?: string | null;
  authorAvatar?: string | null;
  authorVerified?: boolean;
  authorBio?: string | null;
  authorJoined?: string | null;
}

export function getDefaultHunterSources(): KolHunterSource[] {
  const hasMonidOrX = hasMonidSearchKey();
  const hasApify = hasApifyKey();
  const hasGmgn = hasGmgnApiKey();
  const gmgnMissingMsg =
    'Chưa có GMGN_API_KEY trong file .env (thư mục gốc) hoặc biến môi trường server';

  return [
    {
      id: 'builtin-gmgn-smart-rank',
      kind: 'gmgn_smart_rank',
      label: 'GMGN Solana KOL & Smart Money Rank',
      target: 'SOL Rank · Lọc MC/Tuổi/Holders · Xếp hạng Ví KOL',
      builtIn: true,
      enabled: hasGmgn,
      status: hasGmgn ? 'active' : 'needs_key',
      lastRunAt: null,
      lastError: hasGmgn ? null : gmgnMissingMsg,
      discoveredKolsCount: 0,
      discoveredCasCount: 0,
    },
    {
      id: 'builtin-gmgn-callout',
      kind: 'gmgn_kol_feed',
      label: 'GMGN Global Callouts (Kèo gọi real-time)',
      target: 'Solana Live Callouts · Kèm @X & Thesis',
      builtIn: true,
      enabled: hasGmgn,
      status: hasGmgn ? 'active' : 'needs_key',
      lastRunAt: null,
      lastError: hasGmgn ? null : gmgnMissingMsg,
      discoveredKolsCount: 0,
      discoveredCasCount: 0,
    },
    {
      id: 'builtin-dex-x-feed',
      kind: 'dex_x_feed',
      label: 'DexScreener X-Call & CTO Feed',
      target: 'CTO · Profiles · Boosts (Solana)',
      builtIn: true,
      enabled: true,
      status: 'active',
      lastRunAt: null,
      lastError: null,
      discoveredKolsCount: 0,
      discoveredCasCount: 0,
    },
    {
      id: 'builtin-gecko-solana',
      kind: 'gecko_solana_feed',
      label: 'GeckoTerminal Trending & New Pools',
      target: 'Solana Trending + New Pools → X Socials',
      builtIn: true,
      enabled: true,
      status: 'active',
      lastRunAt: null,
      lastError: null,
      discoveredKolsCount: 0,
      discoveredCasCount: 0,
    },
    {
      id: 'builtin-dex-kw-pump',
      kind: 'dex_keyword_search',
      label: 'DexScreener Social Sweep (Xoay vòng từ khóa)',
      target: 'pump,cto,sol,ai,meme,cat,dog,pepe',
      builtIn: true,
      enabled: true,
      status: 'active',
      lastRunAt: null,
      lastError: null,
      discoveredKolsCount: 0,
      discoveredCasCount: 0,
    },
    {
      id: 'builtin-x-search-api',
      kind: 'x_search_api',
      label: 'Monid Free X Search (Quét & Snipe nhẹ)',
      target: hasMonidApiKey() ? getMonidTelemetryTarget() : '("pump" OR "dexscreener.com/solana")',
      builtIn: true,
      enabled: hasMonidOrX,
      status: hasMonidOrX ? 'active' : 'needs_key',
      lastRunAt: null,
      lastError: hasMonidOrX
        ? null
        : 'Chưa cấu hình MONID_API_KEY, TWITTERAPI_IO_KEY hoặc X_BEARER_TOKEN trên server',
      discoveredKolsCount: 0,
      discoveredCasCount: 0,
    },
    {
      id: 'builtin-apify-x',
      kind: 'apify_x_sniper',
      label: 'Apify Free Sniper (Chuyên Gate 5)',
      target: getApifyTelemetryTarget(),
      builtIn: true,
      enabled: hasApify,
      status: hasApify ? 'active' : 'needs_key',
      lastRunAt: null,
      lastError: hasApify
        ? null
        : 'Chưa cấu hình APIFY_API_TOKEN trong .env trên server',
      discoveredKolsCount: 0,
      discoveredCasCount: 0,
    },
    {
      id: 'builtin-reddit-feed',
      kind: 'reddit_feed',
      label: 'Reddit Solana CA Hunter (Monid phụ)',
      target: getRedditTelemetryTarget(),
      builtIn: true,
      enabled: hasRedditMonidApiKey(),
      status: hasRedditMonidApiKey() ? 'active' : 'needs_key',
      lastRunAt: null,
      lastError: hasRedditMonidApiKey()
        ? null
        : 'Chưa cấu hình MONID_REDDIT_API_KEY trong biến môi trường server',
      discoveredKolsCount: 0,
      discoveredCasCount: 0,
    },
    {
      id: 'builtin-fomo-feed',
      kind: 'fomo_feed',
      label: 'FOMO Solana CA & Kiểm chứng Ví KOL X',
      target: getFomoTelemetryTarget(),
      builtIn: true,
      enabled: hasFomoApiKey(),
      status: hasFomoApiKey() ? 'active' : 'needs_key',
      lastRunAt: null,
      lastError: hasFomoApiKey()
        ? null
        : 'Chưa cấu hình FOMO_API_KEY trong biến môi trường server',
      discoveredKolsCount: 0,
      discoveredCasCount: 0,
    },
    {
      id: 'builtin-larpcheck-feed',
      kind: 'larpcheck_feed',
      label: 'Larpcheck Anti-LARP Feed & Xác minh CA (Free)',
      target: getLarpcheckTelemetryTarget(),
      builtIn: true,
      enabled: hasLarpcheckApiKey(),
      status: hasLarpcheckApiKey() ? 'active' : 'needs_key',
      lastRunAt: null,
      lastError: hasLarpcheckApiKey()
        ? null
        : 'Chưa cấu hình LARPCHECK_API_KEY trong biến môi trường server',
      discoveredKolsCount: 0,
      discoveredCasCount: 0,
    },
    {
      id: 'builtin-socialscan-trending',
      kind: 'socialscan_trending',
      label: 'SocialScan Solana Trending (1h · Lọc sẵn)',
      target: getSocialScanTrendingTelemetryTarget(),
      builtIn: true,
      enabled: hasSocialScanApiKey(),
      status: hasSocialScanApiKey() ? 'active' : 'needs_key',
      lastRunAt: null,
      lastError: hasSocialScanApiKey()
        ? null
        : 'Chưa cấu hình SOCIALSCAN_API_KEY trong biến môi trường server',
      discoveredKolsCount: 0,
      discoveredCasCount: 0,
    },
  ];
}

export function loadHunterSources(persistPath: string): KolHunterSource[] {
  const defaults = getDefaultHunterSources();
  try {
    if (!fs.existsSync(persistPath)) return defaults;
    const raw = fs.readFileSync(persistPath, 'utf8');
    const parsed = JSON.parse(raw) as KolHunterSource[];
    if (!Array.isArray(parsed) || parsed.length === 0) return defaults;

    const hasMonidOrX = hasMonidSearchKey();
    const hasApify = hasApifyKey();
    const hasGmgn = hasGmgnApiKey();
    const gmgnMissingMsg =
      'Chưa có GMGN_API_KEY trong file .env (thư mục gốc) hoặc biến môi trường server';
    const monidMissingMsg =
      'Chưa cấu hình MONID_API_KEY, TWITTERAPI_IO_KEY hoặc X_BEARER_TOKEN trên server';
    const apifyMissingMsg =
      'Chưa cấu hình APIFY_API_TOKEN trong .env trên server';

    const byId = new Map<string, KolHunterSource>();
    for (const d of defaults) byId.set(d.id, d);
    for (const item of parsed) {
      if (!item || typeof item.id !== 'string' || typeof item.kind !== 'string') continue;
      if (item.id === 'builtin-dex-kw-pump' && item.target === 'pump') {
        byId.set(item.id, {
          ...item,
          label: 'DexScreener Social Sweep (Xoay vòng từ khóa)',
          target: 'pump,cto,sol,ai,meme,cat,dog,pepe',
        });
      } else if (item.id === 'builtin-gmgn-smart-rank' || item.id === 'builtin-gmgn-callout') {
        const shouldAutoEnable =
          hasGmgn && (item.status === 'needs_key' ? true : item.enabled);
        byId.set(item.id, {
          ...item,
          enabled: shouldAutoEnable,
          status: hasGmgn ? (shouldAutoEnable ? 'active' : 'idle') : 'needs_key',
          lastError: hasGmgn
            ? item.status === 'needs_key'
              ? null
              : item.lastError
            : gmgnMissingMsg,
        });
      } else if (item.id === 'builtin-x-search-api') {
        const shouldAutoEnable =
          hasMonidOrX && (item.status === 'needs_key' ? true : item.enabled);
        byId.set(item.id, {
          ...item,
          label: 'Monid Free X Search (Quét & Snipe nhẹ)',
          target: hasMonidApiKey() ? getMonidTelemetryTarget() : item.target,
          enabled: shouldAutoEnable,
          status: hasMonidOrX ? (shouldAutoEnable ? 'active' : 'idle') : 'needs_key',
          lastError: hasMonidOrX
            ? item.status === 'needs_key'
              ? null
              : item.lastError
            : monidMissingMsg,
        });
      } else if (item.id === 'builtin-apify-x') {
        const shouldAutoEnable =
          hasApify && (item.status === 'needs_key' ? true : item.enabled);
        byId.set(item.id, {
          ...item,
          kind: 'apify_x_sniper',
          label: 'Apify Free Sniper (Chuyên Gate 5)',
          target: getApifyTelemetryTarget(),
          enabled: shouldAutoEnable,
          status: hasApify ? (shouldAutoEnable ? 'active' : 'idle') : 'needs_key',
          lastError: hasApify
            ? item.status === 'needs_key'
              ? null
              : item.lastError
            : apifyMissingMsg,
        });
      } else if (item.id === 'builtin-reddit-feed') {
        const hasReddit = hasRedditMonidApiKey();
        const shouldAutoEnable =
          hasReddit && (item.status === 'needs_key' ? true : item.enabled);
        byId.set(item.id, {
          ...item,
          kind: 'reddit_feed',
          label: 'Reddit Solana CA Hunter (Monid phụ)',
          target: getRedditTelemetryTarget(),
          enabled: shouldAutoEnable,
          status: hasReddit ? (shouldAutoEnable ? 'active' : 'idle') : 'needs_key',
          lastError: hasReddit
            ? item.status === 'needs_key'
              ? null
              : item.lastError
            : 'Chưa cấu hình MONID_REDDIT_API_KEY trong biến môi trường server',
        });
      } else if (item.id === 'builtin-fomo-feed') {
        const hasFomo = hasFomoApiKey();
        const shouldAutoEnable =
          hasFomo && (item.status === 'needs_key' ? true : item.enabled);
        byId.set(item.id, {
          ...item,
          kind: 'fomo_feed',
          label: 'FOMO Solana CA & Kiểm chứng Ví KOL X',
          target: getFomoTelemetryTarget(),
          enabled: shouldAutoEnable,
          status: hasFomo ? (shouldAutoEnable ? 'active' : 'idle') : 'needs_key',
          lastError: hasFomo
            ? item.status === 'needs_key'
              ? null
              : item.lastError
            : 'Chưa cấu hình FOMO_API_KEY trong biến môi trường server',
        });
      } else if (item.id === 'builtin-larpcheck-feed') {
        const hasLarp = hasLarpcheckApiKey();
        const shouldAutoEnable =
          hasLarp && (item.status === 'needs_key' ? true : item.enabled);
        byId.set(item.id, {
          ...item,
          kind: 'larpcheck_feed',
          label: 'Larpcheck Anti-LARP Feed & Xác minh CA (Free)',
          target: getLarpcheckTelemetryTarget(),
          enabled: shouldAutoEnable,
          status: hasLarp ? (shouldAutoEnable ? 'active' : 'idle') : 'needs_key',
          lastError: hasLarp
            ? item.status === 'needs_key'
              ? null
              : item.lastError
            : 'Chưa cấu hình LARPCHECK_API_KEY trong biến môi trường server',
        });
      } else if (item.id === 'builtin-socialscan-trending') {
        const hasSs = hasSocialScanApiKey();
        const shouldAutoEnable =
          hasSs && (item.status === 'needs_key' ? true : item.enabled);
        byId.set(item.id, {
          ...item,
          kind: 'socialscan_trending',
          label: 'SocialScan Solana Trending (1h · Lọc sẵn)',
          target: getSocialScanTrendingTelemetryTarget(),
          enabled: shouldAutoEnable,
          status: hasSs ? (shouldAutoEnable ? 'active' : 'idle') : 'needs_key',
          lastError: hasSs
            ? item.status === 'needs_key'
              ? null
              : item.lastError
            : 'Chưa cấu hình SOCIALSCAN_API_KEY trong biến môi trường server',
        });
      } else {
        byId.set(item.id, item);
      }
    }
    return Array.from(byId.values());
  } catch {
    return defaults;
  }
}

export function saveHunterSources(persistPath: string, sources: KolHunterSource[]): void {
  try {
    const dir = path.dirname(persistPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${persistPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(sources, null, 2), 'utf8');
    fs.renameSync(tmpPath, persistPath);
  } catch {
    // Non-fatal persistence error
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        'User-Agent': 'SolPulseRadar/1.0',
        ...(init.headers || {}),
      },
    });
    return res;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function extractXHandleOrStatus(rawUrl: string): {
  handle: string;
  tweetId: string | null;
  tweetUrl: string | null;
} | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'x.com' && host !== 'twitter.com') return null;

    const statusMatch = parsed.pathname.match(/^\/([A-Za-z0-9_]{1,30})\/status\/(\d+)/);
    if (statusMatch) {
      const handle = statusMatch[1];
      const tweetId = statusMatch[2];
      if (RESERVED_X_HANDLES.has(handle.toLowerCase())) return null;
      return {
        handle,
        tweetId,
        tweetUrl: `https://x.com/${handle}/status/${tweetId}`,
      };
    }

    const profileMatch = parsed.pathname.match(/^\/([A-Za-z0-9_]{1,30})\/?$/);
    if (profileMatch) {
      const handle = profileMatch[1];
      if (RESERVED_X_HANDLES.has(handle.toLowerCase())) return null;
      return {
        handle,
        tweetId: null,
        tweetUrl: null,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function parseFlexibleXRef(rawInput: string | null | undefined): {
  handle: string;
  tweetId: string | null;
  tweetUrl: string | null;
} | null {
  if (!rawInput) return null;
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    return extractXHandleOrStatus(trimmed);
  }

  const handle = trimmed.replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{1,30}$/.test(handle) || RESERVED_X_HANDLES.has(handle.toLowerCase())) {
    return null;
  }
  return {
    handle,
    tweetId: null,
    tweetUrl: `https://x.com/${handle}`,
  };
}

export async function runGmgnRankHunterSource(
  sourceId: string,
  criteria: FilterCriteria
): Promise<{
  candidates: HuntedSignalCandidate[];
  error: string | null;
  needsKey?: boolean;
  skipped?: boolean;
}> {
  const rankRes = await fetchGmgnSolanaRank(criteria);
  if (rankRes.skipped) {
    return { candidates: [], error: null, skipped: true };
  }
  if (rankRes.needsKey || rankRes.error) {
    return { candidates: [], error: rankRes.error, needsKey: rankRes.needsKey };
  }

  const candidates: HuntedSignalCandidate[] = [];
  const seenKeys = new Set<string>();
  const nowIso = new Date().toISOString();

  for (const snap of rankRes.snapshots) {
    const parsedX = parseFlexibleXRef(snap.twitterRaw);
    if (!parsedX) continue;

    const key = `${snap.mint}:${parsedX.handle.toLowerCase()}:${parsedX.tweetId ?? 'profile'}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const summaryParts: string[] = [];
    if ((snap.renownedCount ?? 0) > 0) summaryParts.push(`${snap.renownedCount} ví KOL`);
    if ((snap.smartDegenCount ?? 0) > 0) summaryParts.push(`${snap.smartDegenCount} Smart Money`);

    candidates.push({
      mint: snap.mint,
      symbolHint: snap.symbol || undefined,
      handle: parsedX.handle,
      tweetId: parsedX.tweetId,
      tweetUrl: parsedX.tweetUrl ?? `https://x.com/${parsedX.handle}`,
      calledAt: nowIso,
      mcAtCall: snap.marketCap,
      text: summaryParts.length > 0 ? `GMGN Rank: ${summaryParts.join(' · ')}` : null,
      discoveredVia: 'gmgn_smart_rank',
      sourceId,
    });
  }

  return { candidates, error: null };
}

export async function runGmgnCalloutHunterSource(
  sourceId: string
): Promise<{
  candidates: HuntedSignalCandidate[];
  error: string | null;
  needsKey?: boolean;
  skipped?: boolean;
}> {
  const calloutRes = await fetchGmgnCalloutGlobal();
  if (calloutRes.skipped) {
    return { candidates: [], error: null, skipped: true };
  }
  if (calloutRes.needsKey || calloutRes.error) {
    return { candidates: [], error: calloutRes.error, needsKey: calloutRes.needsKey };
  }

  const candidates: HuntedSignalCandidate[] = [];
  const seenKeys = new Set<string>();

  for (const entry of calloutRes.entries) {
    const parsedX = parseFlexibleXRef(entry.twitterRaw);
    if (!parsedX) continue;

    const key = `${entry.mint}:${parsedX.handle.toLowerCase()}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const badgePrefix = entry.isKol ? '[GMGN KOL] ' : '';
    const thesis = entry.thesis ? `${badgePrefix}${entry.thesis}` : entry.isKol ? 'GMGN Verified KOL Callout' : null;

    candidates.push({
      mint: entry.mint,
      symbolHint: entry.symbol || undefined,
      handle: parsedX.handle,
      tweetId: parsedX.tweetId,
      tweetUrl: parsedX.tweetUrl ?? `https://x.com/${parsedX.handle}`,
      calledAt: entry.createdAtIso,
      mcAtCall: entry.callMc,
      text: thesis,
      discoveredVia: 'gmgn_kol_feed',
      sourceId,
      gmgnIsKol: entry.isKol,
    });
  }

  return { candidates, error: null };
}

interface DexFeedEntry {
  chainId?: string;
  tokenAddress?: string;
  links?: Array<{ type?: string; label?: string; url?: string }>;
}

export async function runDexXFeedSource(
  sourceId: string
): Promise<{ candidates: HuntedSignalCandidate[]; error: string | null }> {
  const endpoints = [
    'https://api.dexscreener.com/community-takeovers/latest/v1',
    'https://api.dexscreener.com/token-profiles/latest/v1',
    'https://api.dexscreener.com/token-boosts/latest/v1',
    'https://api.dexscreener.com/token-boosts/top/v1',
  ];

  const responses: Array<DexFeedEntry[] | null> = [];
  for (const url of endpoints) {
    responses.push(await fetchDexScreenerJson<DexFeedEntry[]>(url));
  }

  const okCount = responses.filter((r) => Array.isArray(r)).length;
  if (okCount === 0) {
    return { candidates: [], error: 'Không kết nối được API DexScreener.' };
  }

  const seenKeys = new Set<string>();
  const candidates: HuntedSignalCandidate[] = [];
  const nowIso = new Date().toISOString();

  for (const list of responses) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item.chainId !== 'solana' || !item.tokenAddress) continue;
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(item.tokenAddress)) continue;
      if (!Array.isArray(item.links)) continue;

      for (const link of item.links) {
        if (!link.url) continue;
        const parsedX = extractXHandleOrStatus(link.url);
        if (!parsedX) continue;
        // Prioritize real tweet status links, also allow direct profile handles
        const key = `${item.tokenAddress}:${parsedX.handle.toLowerCase()}:${parsedX.tweetId ?? 'profile'}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        candidates.push({
          mint: item.tokenAddress,
          handle: parsedX.handle,
          tweetId: parsedX.tweetId,
          tweetUrl: parsedX.tweetUrl ?? `https://x.com/${parsedX.handle}`,
          calledAt: nowIso,
          text: null,
          discoveredVia: 'dex_x_feed',
          sourceId,
        });
      }
    }
  }

  return { candidates: candidates.slice(0, 90), error: null };
}

interface GeckoPoolListResponse {
  included?: Array<{
    type?: string;
    attributes?: {
      address?: string;
      symbol?: string;
    };
  }>;
}

export async function runGeckoSolanaFeedSource(
  sourceId: string
): Promise<{ candidates: HuntedSignalCandidate[]; error: string | null }> {
  const endpoints = [
    'https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?include=base_token',
    'https://api.geckoterminal.com/api/v2/networks/solana/new_pools?include=base_token',
  ];

  const responses = await Promise.all(
    endpoints.map(async (url) => {
      const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } });
      if (!res || !res.ok) return null;
      try {
        return (await res.json()) as GeckoPoolListResponse;
      } catch {
        return null;
      }
    })
  );

  const okCount = responses.filter(Boolean).length;
  if (okCount === 0) {
    return { candidates: [], error: null };
  }

  const mintSet = new Set<string>();
  for (const resp of responses) {
    for (const inc of resp?.included ?? []) {
      const addr = inc?.attributes?.address;
      if (inc?.type === 'token' && addr && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) {
        mintSet.add(addr);
      }
    }
  }

  const mints = Array.from(mintSet).slice(0, 60);
  if (mints.length === 0) {
    return { candidates: [], error: null };
  }

  const dexMap = await fetchDexScreenerBatch(mints);
  const candidates: HuntedSignalCandidate[] = [];
  const seenKeys = new Set<string>();
  const nowIso = new Date().toISOString();

  for (const [mint, pair] of dexMap.entries()) {
    const socials = pair.info?.socials ?? [];
    for (const s of socials) {
      if (!s.url) continue;
      const parsedX = extractXHandleOrStatus(s.url);
      if (!parsedX) continue;
      const key = `${mint}:${parsedX.handle.toLowerCase()}:${parsedX.tweetId ?? 'profile'}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      candidates.push({
        mint,
        symbolHint: pair.baseToken?.symbol,
        handle: parsedX.handle,
        tweetId: parsedX.tweetId,
        tweetUrl: parsedX.tweetUrl ?? `https://x.com/${parsedX.handle}`,
        calledAt: nowIso,
        text: null,
        discoveredVia: 'gecko_solana_feed',
        sourceId,
      });
    }
  }

  return { candidates, error: null };
}

interface DexSearchResponse {
  pairs?: Array<{
    chainId?: string;
    baseToken?: { address?: string; symbol?: string };
    marketCap?: number;
    fdv?: number;
    info?: {
      socials?: Array<{ type?: string; url?: string }>;
    };
  }>;
}

let keywordCursor = 0;

export async function runDexKeywordSource(
  sourceId: string,
  keywordExpr: string
): Promise<{ candidates: HuntedSignalCandidate[]; error: string | null }> {
  const tokens = keywordExpr
    .split(',')
    .map((k) => k.trim())
    .filter((k) => /^[A-Za-z0-9 _-]{2,40}$/.test(k));
  if (tokens.length === 0) {
    return { candidates: [], error: 'Từ khóa tìm kiếm không hợp lệ.' };
  }

  // Rotate through up to 2 keywords per run so continuous polling sweeps broad Solana pairs
  const activeKeywords: string[] = [];
  const batchLen = Math.min(2, tokens.length);
  for (let i = 0; i < batchLen; i++) {
    activeKeywords.push(tokens[(keywordCursor + i) % tokens.length]);
  }
  keywordCursor = (keywordCursor + batchLen) % tokens.length;

  const searchResults: Array<DexSearchResponse | null> = [];
  for (const kw of activeKeywords) {
    const url = `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(kw)}`;
    searchResults.push(await fetchDexScreenerJson<DexSearchResponse>(url));
  }

  if (searchResults.every((r) => r === null)) {
    return { candidates: [], error: 'DexScreener Search không phản hồi.' };
  }

  const candidates: HuntedSignalCandidate[] = [];
  const seenKeys = new Set<string>();
  const nowIso = new Date().toISOString();

  for (const data of searchResults) {
    const pairs = Array.isArray(data?.pairs) ? data.pairs : [];
    for (const pair of pairs) {
      if (pair.chainId !== 'solana' || !pair.baseToken?.address) continue;
      const mint = pair.baseToken.address;
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) continue;

      const socials = pair.info?.socials ?? [];
      for (const s of socials) {
        if (!s.url) continue;
        const parsedX = extractXHandleOrStatus(s.url);
        if (!parsedX) continue;
        const key = `${mint}:${parsedX.handle.toLowerCase()}:${parsedX.tweetId ?? 'profile'}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        candidates.push({
          mint,
          symbolHint: pair.baseToken.symbol,
          handle: parsedX.handle,
          tweetId: parsedX.tweetId,
          tweetUrl: parsedX.tweetUrl ?? `https://x.com/${parsedX.handle}`,
          calledAt: nowIso,
          text: null,
          discoveredVia: 'dex_x_feed',
          sourceId,
        });
      }
    }
  }

  // Dual-Engine Sweep: Also query TinyFish Web Search for the active keyword in the background
  try {
    const webHits = await searchWebWithTinyFish(`solana memecoin ${activeKeywords[0] || 'pump'}`, 720);
    if (webHits && webHits.length > 0) {
      const webMintSet = new Set<string>();
      for (const h of webHits) {
        const text = `${h.title} ${h.snippet} ${h.url}`;
        const found = extractSolanaMintsFromText(text);
        for (const m of found) webMintSet.add(m);
      }
      const webMints = Array.from(webMintSet).slice(0, 10);
      if (webMints.length > 0) {
        const webDexMap = await fetchDexScreenerBatch(webMints);
        for (const [mint, pair] of webDexMap.entries()) {
          const socials = pair.info?.socials ?? [];
          let hasSocial = false;
          for (const s of socials) {
            if (!s.url) continue;
            const parsedX = extractXHandleOrStatus(s.url);
            if (!parsedX) continue;
            const key = `${mint}:${parsedX.handle.toLowerCase()}:${parsedX.tweetId ?? 'profile'}`;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);

            candidates.push({
              mint,
              symbolHint: pair.baseToken?.symbol,
              handle: parsedX.handle,
              tweetId: parsedX.tweetId,
              tweetUrl: parsedX.tweetUrl ?? `https://x.com/${parsedX.handle}`,
              calledAt: nowIso,
              text: pair.baseToken?.name ? `Token: ${pair.baseToken.name}` : null,
              discoveredVia: 'dex_x_feed',
              sourceId,
            });
            hasSocial = true;
          }

          if (!hasSocial) {
            const key = `${mint}:web_sweep`;
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              candidates.push({
                mint,
                symbolHint: pair.baseToken?.symbol,
                handle: 'WebRadar',
                tweetId: null,
                tweetUrl: pair.url || `https://dexscreener.com/solana/${mint}`,
                calledAt: nowIso,
                text: `Phát hiện trên Web/Tin tức: ${pair.baseToken?.name || ''} ($${pair.baseToken?.symbol || ''})`,
                discoveredVia: 'dex_x_feed',
                sourceId,
              });
            }
          }
        }
      }
    }
  } catch {
    // Non-fatal, DexScreener candidates continue
  }

  return { candidates: candidates.slice(0, 60), error: null };
}

function decodeBasicEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function normalizeTelegramSlug(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  let slug = trimmed;
  if (trimmed.startsWith('@')) {
    slug = trimmed.slice(1);
  } else if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const host = u.hostname.toLowerCase();
      if (host !== 't.me' && host !== 'telegram.me') return null;
      const parts = u.pathname.split('/').filter(Boolean);
      slug = parts[0] === 's' ? (parts[1] ?? '') : (parts[0] ?? '');
    } catch {
      return null;
    }
  }
  if (!/^[A-Za-z0-9_]{4,40}$/.test(slug)) return null;
  return slug;
}

export async function runTelegramChannelSource(
  sourceId: string,
  channelSlug: string
): Promise<{ candidates: HuntedSignalCandidate[]; error: string | null }> {
  const slug = normalizeTelegramSlug(channelSlug);
  if (!slug) {
    return { candidates: [], error: 'Tên kênh Telegram công khai không hợp lệ.' };
  }

  // Hardcoded https://t.me/s/ prefix prevents SSRF to arbitrary hosts
  const url = `https://t.me/s/${encodeURIComponent(slug)}`;
  const res = await fetchWithTimeout(url, {
    headers: {
      Accept: 'text/html',
      'User-Agent': 'Mozilla/5.0 (compatible; SolPulseRadar/1.0)',
    },
  });
  if (!res || !res.ok) {
    return { candidates: [], error: `Không tải được xem trước công khai t.me/s/${slug}.` };
  }

  const html = await res.text();
  if (!html.includes('tgme_widget_message_wrap')) {
    return {
      candidates: [],
      error: `Kênh @${slug} không bật xem trước công khai (t.me/s) hoặc chưa có bài đăng.`,
    };
  }

  const blocks = html.split('tgme_widget_message_wrap').slice(1);
  const candidates: HuntedSignalCandidate[] = [];
  const seenKeys = new Set<string>();

  for (const block of blocks.slice(-40)) {
    const dtMatch = block.match(/datetime="([^"]+)"/);
    const calledAt =
      dtMatch && Number.isFinite(Date.parse(dtMatch[1]))
        ? new Date(Date.parse(dtMatch[1])).toISOString()
        : new Date().toISOString();

    const textBlockMatch = block.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/);
    const rawSegment = textBlockMatch ? textBlockMatch[1] : block;
    const decoded = decodeBasicEntities(rawSegment);

    // Extract Solana mints in message text or dexscreener/debot/pump URLs
    const mints = Array.from(
      new Set(decoded.match(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g) ?? [])
    ).filter((m) => !m.startsWith('http') && /[a-z]/.test(m) && /[A-Z0-9]/.test(m));

    if (mints.length === 0) continue;

    // Extract X tweet status URLs or @handles in message
    const xStatusMatches = Array.from(
      decoded.matchAll(/https?:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,30})\/status\/(\d+)/gi)
    );
    const xHandleMentions = Array.from(decoded.matchAll(/@([A-Za-z0-9_]{3,30})\b/g))
      .map((m) => m[1])
      .filter((h) => h.toLowerCase() !== slug.toLowerCase() && !RESERVED_X_HANDLES.has(h.toLowerCase()));

    const cleanText = decoded.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 280);

    for (const mint of mints.slice(0, 3)) {
      if (xStatusMatches.length > 0) {
        for (const xm of xStatusMatches.slice(0, 3)) {
          const handle = xm[1];
          const tweetId = xm[2];
          if (RESERVED_X_HANDLES.has(handle.toLowerCase())) continue;
          const key = `${mint}:${handle.toLowerCase()}:${tweetId}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);

          candidates.push({
            mint,
            handle,
            tweetId,
            tweetUrl: `https://x.com/${handle}/status/${tweetId}`,
            calledAt,
            text: cleanText,
            discoveredVia: 'telegram_channel',
            sourceId,
          });
        }
      } else if (xHandleMentions.length > 0) {
        const handle = xHandleMentions[0];
        const key = `${mint}:${handle.toLowerCase()}:tg`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        candidates.push({
          mint,
          handle,
          tweetId: null,
          tweetUrl: `https://x.com/${handle}`,
          calledAt,
          text: cleanText,
          discoveredVia: 'telegram_channel',
          sourceId,
        });
      }
    }
  }

  return { candidates, error: null };
}

interface TwitterApiIoResponse {
  tweets?: Array<{
    id?: string;
    url?: string;
    text?: string;
    createdAt?: string;
    likeCount?: number;
    retweetCount?: number;
    replyCount?: number;
    viewCount?: number;
    author?: {
      userName?: string;
      name?: string;
      profilePicture?: string;
      followers?: number;
      following?: number;
      isBlueVerified?: boolean;
      description?: string;
      createdAt?: string;
    };
  }>;
}

interface XApiV2Response {
  data?: Array<{
    id: string;
    text: string;
    author_id: string;
    created_at?: string;
    public_metrics?: {
      like_count?: number;
      retweet_count?: number;
      reply_count?: number;
      impression_count?: number;
    };
  }>;
  includes?: {
    users?: Array<{
      id: string;
      username: string;
      name: string;
      profile_image_url?: string;
      verified?: boolean;
      description?: string;
      created_at?: string;
      public_metrics?: {
        followers_count?: number;
        following_count?: number;
      };
    }>;
  };
}

interface ApifyUrlEntity {
  url?: string;
  expanded_url?: string;
  display_url?: string;
}

interface ApifyTweetItem {
  id?: string;
  id_str?: string;
  url?: string;
  twitterUrl?: string;
  text?: string;
  fullText?: string;
  createdAt?: string;
  likeCount?: number;
  retweetCount?: number;
  replyCount?: number;
  viewCount?: number;
  entities?: {
    urls?: ApifyUrlEntity[];
  };
  extendedEntities?: {
    urls?: ApifyUrlEntity[];
  };
  quoted_tweet?: {
    text?: string;
    entities?: {
      urls?: ApifyUrlEntity[];
    };
  };
  quotedTweet?: {
    text?: string;
    entities?: {
      urls?: ApifyUrlEntity[];
    };
  };
  author?: {
    userName?: string;
    username?: string;
    name?: string;
    profilePicture?: string;
    avatar?: string;
    followers?: number;
    followersCount?: number;
    following?: number;
    followingCount?: number;
    isBlueVerified?: boolean;
    isVerified?: boolean;
    verified?: boolean;
    description?: string;
    biography?: string;
    createdAt?: string;
    joined?: string;
  };
  username?: string;
  userName?: string;
  demo?: boolean;
  noResults?: boolean;
  error?: string | { message?: string };
  message?: string;
}

const tcoExpandCache = new Map<string, string>();
const dexSlugMintCache = new Map<string, string | null>();
const TCO_EXPAND_TIMEOUT_MS = 2800;

async function expandTcoUrl(shortUrl: string): Promise<string> {
  const cached = tcoExpandCache.get(shortUrl);
  if (cached) return cached;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TCO_EXPAND_TIMEOUT_MS);
  try {
    const res = await fetch(shortUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        'User-Agent': 'SolPulseRadar/1.0',
      },
    });
    const loc = res.headers.get('location');
    if (loc && /^https?:\/\//i.test(loc)) {
      if (tcoExpandCache.size >= 500) {
        const firstKey = tcoExpandCache.keys().next().value;
        if (firstKey) tcoExpandCache.delete(firstKey);
      }
      tcoExpandCache.set(shortUrl, loc);
      return loc;
    }
  } catch {
    // Non-fatal timeout/network error
  } finally {
    clearTimeout(timer);
  }
  return shortUrl;
}

async function resolveDexSlugToMint(slug: string): Promise<string | null> {
  const key = slug.toLowerCase();
  if (dexSlugMintCache.has(key)) {
    return dexSlugMintCache.get(key) ?? null;
  }

  let resolvedMint: string | null = null;
  try {
    const pairRes = await fetchWithTimeout(
      `https://api.dexscreener.com/latest/dex/pairs/solana/${encodeURIComponent(slug)}`,
      { headers: { Accept: 'application/json' } },
      4500
    );
    if (pairRes && pairRes.ok) {
      const json = (await pairRes.json()) as {
        pair?: { chainId?: string; baseToken?: { address?: string } };
        pairs?: Array<{ chainId?: string; baseToken?: { address?: string } }>;
      };
      const p = json.pair || json.pairs?.[0];
      if (p?.chainId === 'solana' && p.baseToken?.address && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(p.baseToken.address)) {
        resolvedMint = p.baseToken.address;
      }
    }

    if (!resolvedMint) {
      const searchRes = await fetchWithTimeout(
        `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(slug)}`,
        { headers: { Accept: 'application/json' } },
        4500
      );
      if (searchRes && searchRes.ok) {
        const json = (await searchRes.json()) as {
          pairs?: Array<{ chainId?: string; baseToken?: { address?: string } }>;
        };
        const solPair = json.pairs?.find((p) => p.chainId === 'solana' && p.baseToken?.address);
        if (solPair?.baseToken?.address && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(solPair.baseToken.address)) {
          resolvedMint = solPair.baseToken.address;
        }
      }
    }
  } catch {
    // Non-fatal
  }

  if (dexSlugMintCache.size >= 500) {
    const firstKey = dexSlugMintCache.keys().next().value;
    if (firstKey) dexSlugMintCache.delete(firstKey);
  }
  dexSlugMintCache.set(key, resolvedMint);
  return resolvedMint;
}

function extractSolanaMintsFromText(text: string): string[] {
  const found = new Set<string>();
  const urlPatterns = [
    /(?:dexscreener\.com\/solana|pump\.fun\/(?:coin\/)?|debot\.ai\/token\/solana|gmgn\.ai\/sol\/token|birdeye\.so\/token)\/([1-9A-HJ-NP-Za-km-z]{32,44})/gi,
  ];
  for (const re of urlPatterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[1]) found.add(m[1]);
    }
  }
  const rawMatches = text.match(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g) ?? [];
  for (const cand of rawMatches) {
    if (/[a-z]/.test(cand) && /[A-Z0-9]/.test(cand)) {
      found.add(cand);
    }
  }
  return Array.from(found);
}

async function extractSolanaMintsWithLinkResolution(texts: string[]): Promise<string[]> {
  const combinedInitial = texts.filter(Boolean).join(' ');
  const tcoLinks = Array.from(
    new Set(combinedInitial.match(/https?:\/\/t\.co\/[A-Za-z0-9]+/gi) ?? [])
  ).slice(0, 12);

  const expandedUrls =
    tcoLinks.length > 0 ? await Promise.all(tcoLinks.map((u) => expandTcoUrl(u))) : [];

  const fullCombined = [combinedInitial, ...expandedUrls].join(' ');
  const found = new Set<string>(extractSolanaMintsFromText(fullCombined));

  // Catch lowercase DexScreener pair/token slugs produced by t.co URL normalization
  const dexSlugs = new Set<string>();
  const slugRe = /dexscreener\.com\/solana\/([a-z0-9]{32,44})/gi;
  let sm: RegExpExecArray | null;
  while ((sm = slugRe.exec(fullCombined)) !== null) {
    if (sm[1]) dexSlugs.add(sm[1]);
  }

  for (const slug of Array.from(dexSlugs).slice(0, 4)) {
    const isAllLowerOrHasInvalidBase58 = slug === slug.toLowerCase() || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(slug);
    if (isAllLowerOrHasInvalidBase58) {
      const mint = await resolveDexSlugToMint(slug);
      if (mint) found.add(mint);
    }
  }

  return Array.from(found);
}

function matchTweetToSniperTargets(
  combinedText: string,
  handle: string,
  targets: Gate5SniperTarget[],
  isRecentTweet: boolean
): string[] {
  if (!isRecentTweet || targets.length === 0) return [];
  const out: string[] = [];
  const lowerHandle = handle.toLowerCase();
  const hasSolContext = /\b(?:solana|sol|pump\.fun|dexscreener|gmgn)\b/i.test(combinedText);

  for (const target of targets) {
    const cleanSym = target.symbol.replace(/[^A-Za-z0-9_]/g, '');
    if (cleanSym.length < 2) continue;
    const escaped = cleanSym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const handleMatches = target.handles.some((h) => h.toLowerCase() === lowerHandle);
    if (handleMatches) {
      const symRegex = new RegExp(`(?:\\$|\\b)${escaped}\\b`, 'i');
      if (symRegex.test(combinedText)) {
        out.push(target.mint);
      }
      continue;
    }
    // Require explicit $TICKER + Solana context + length >= 4 when handle isn't pre-matched to avoid ticker collisions
    if (cleanSym.length >= 4 && hasSolContext) {
      const cashtagRegex = new RegExp(`\\$${escaped}\\b`, 'i');
      if (cashtagRegex.test(combinedText)) {
        out.push(target.mint);
      }
    }
  }
  return out;
}

function pickMonidSearchPlan(
  sniperTargets: Gate5SniperTarget[],
  nowMs: number,
  force = false
): { query: string; sniperTarget: Gate5SniperTarget | null; isDiscovery: boolean } | null {
  const eligibleSniper = sniperTargets.filter(
    (t) => nowMs - (monidSnipedAtMs.get(t.mint) ?? 0) >= MONID_SNIPER_COOLDOWN_MS
  );
  const chosenPool = eligibleSniper.length > 0 ? eligibleSniper : force ? sniperTargets : [];
  if (chosenPool.length > 0) {
    const idx = monidSniperCursor % chosenPool.length;
    const modeCursor = Math.floor(monidSniperCursor / chosenPool.length);
    monidSniperCursor = (monidSniperCursor + 1) % 1000;

    const target = chosenPool[idx];
    const cleanSym = target.symbol.replace(/[^A-Za-z0-9_]/g, '').slice(0, 16);
    const primaryHandle = target.handles.find((h) => /^[A-Za-z0-9_]{1,30}$/.test(h));
    // Alternate between exact CA and handle + $SYMBOL so Google-backed X Search catches symbol-only KOL tweets
    if (primaryHandle && cleanSym.length >= 2 && modeCursor % 2 === 1) {
      return { query: `${primaryHandle} ${cleanSym}`, sniperTarget: target, isDiscovery: false };
    }
    if (cleanSym.length >= 3 && modeCursor % 3 === 2) {
      return { query: `$${cleanSym} solana`, sniperTarget: target, isDiscovery: false };
    }
    return { query: target.mint, sniperTarget: target, isDiscovery: false };
  }

  // Light discovery fallback when no Gate 5 sniper targets are due
  if (force || nowMs - lastMonidDiscoveryAtMs >= MONID_DISCOVERY_MIN_INTERVAL_MS) {
    lastMonidDiscoveryAtMs = nowMs;
    const query = MONID_DISCOVERY_QUERIES[monidDiscoveryCursor % MONID_DISCOVERY_QUERIES.length];
    monidDiscoveryCursor = (monidDiscoveryCursor + 1) % 1000;
    return { query, sniperTarget: null, isDiscovery: true };
  }

  return null;
}

interface ApifyRunRecord {
  id?: string;
  status?: string;
  statusMessage?: string;
  defaultDatasetId?: string;
}

const APIFY_WAIT_FOR_FINISH_INIT_SECS = 25;
const APIFY_WAIT_FOR_FINISH_POLL_SECS = 20;
const APIFY_RUN_TIMEOUT_SECS = 75;
const APIFY_POLL_DEADLINE_MS = 100_000;

export async function runApifySniperSource(
  sourceId: string,
  force = false,
  sniperTargets: Gate5SniperTarget[] = []
): Promise<{
  candidates: HuntedSignalCandidate[];
  error: string | null;
  needsKey?: boolean;
  skipped?: boolean;
  skipReason?: 'cooldown' | 'budget' | 'no_targets';
}> {
  const apifyToken = process.env.APIFY_API_TOKEN?.trim();
  if (!apifyToken) {
    return {
      candidates: [],
      needsKey: true,
      error: 'Chưa cấu hình APIFY_API_TOKEN trong .env trên server',
    };
  }

  const nowMs = Date.now();
  const today = getUtcDayKey();
  if (apifyBudgetState.dayKey !== today) {
    apifyBudgetState = {
      dayKey: today,
      tweetsUsed: 0,
      lastRunMs: apifyBudgetState.lastRunMs,
      queryCursor: apifyBudgetState.queryCursor,
      snipedMints: pruneSnipedMints(apifyBudgetState.snipedMints, nowMs),
    };
    saveApifyBudgetState(apifyBudgetState);
  }

  const elapsedMs = nowMs - apifyBudgetState.lastRunMs;
  if (!force && apifyBudgetState.lastRunMs > 0 && elapsedMs < APIFY_MIN_INTERVAL_MS) {
    return { candidates: [], error: null, skipped: true, skipReason: 'cooldown' };
  }
  if (force && apifyBudgetState.lastRunMs > 0 && elapsedMs < APIFY_MANUAL_GUARD_MS) {
    return { candidates: [], error: null, skipped: true, skipReason: 'cooldown' };
  }
  if (!force && apifyBudgetState.tweetsUsed >= APIFY_DAILY_TWEET_BUDGET) {
    return { candidates: [], error: null, skipped: true, skipReason: 'budget' };
  }

  const eligibleSniper = sniperTargets.filter((t) => {
    const unlockAt = apifyBudgetState.snipedMints[t.mint] || 0;
    return nowMs >= unlockAt;
  });

  // Pure On-Demand Gate 5 Sniper: do NOT burn free credits on generic queries when 0 tokens need Gate 5
  const sniperBatch =
    eligibleSniper.length > 0 ? eligibleSniper.slice(0, 2) : force ? sniperTargets.slice(0, 2) : [];
  if (sniperBatch.length === 0) {
    return { candidates: [], error: null, skipped: true, skipReason: 'no_targets' };
  }

  const sniperTerms: string[] = [];
  for (const target of sniperBatch) {
    sniperTerms.push(target.mint);
    const cleanSym = target.symbol.replace(/[^A-Za-z0-9_]/g, '').slice(0, 16);
    const primaryHandle = target.handles.find((h) => /^[A-Za-z0-9_]{1,30}$/.test(h));
    if (primaryHandle && cleanSym.length >= 2) {
      sniperTerms.push(`from:${primaryHandle} (${cleanSym} OR solana OR pump)`);
    } else if (
      cleanSym.length >= 4 &&
      !/^(meme|coin|pump|token|pepe|solana|crypto|doge|trump)$/i.test(cleanSym)
    ) {
      sniperTerms.push(`$${cleanSym} (solana OR pump.fun OR dexscreener)`);
    }
    // Tentatively mark short fail cooldown (90m); promoted to 24h below if tweets are found
    apifyBudgetState.snipedMints[target.mint] = nowMs + APIFY_SNIPER_FAIL_COOLDOWN_MS;
  }

  const joined = sniperTerms.map((term) => (term.includes(' ') ? `(${term})` : term)).join(' OR ');
  const chosenQuery =
    joined.length <= 420
      ? `(${joined}) -filter:retweets`
      : `(${sniperBatch.map((t) => t.mint).join(' OR ')}) -filter:retweets`;

  apifyBudgetState.lastRunMs = nowMs;
  apifyBudgetState.queryCursor = (apifyBudgetState.queryCursor + 1) % 1000;
  saveApifyBudgetState(apifyBudgetState);

  const configuredActorId = process.env.APIFY_TWITTER_ACTOR_ID?.trim().replace(/\//g, '~');
  const actorId =
    !configuredActorId || configuredActorId.startsWith('kaitoeasyapi~')
      ? 'xquik~x-tweet-scraper'
      : configuredActorId;

  const requestBody = actorId.includes('apidojo')
    ? {
        searchTerms: [chosenQuery],
        sort: 'Latest',
        maxItems: APIFY_MAX_ITEMS,
      }
    : actorId.startsWith('xquik~')
      ? {
          mode: 'search',
          searchTerms: sniperTerms.slice(0, 4),
          queryType: 'Latest',
          maxItems: APIFY_MAX_ITEMS,
          tweetTypes: { excludeRetweets: true },
          time: { withinTime: '3d' },
          inputStatus: false,
          outputVariant: 'rich',
          fieldStyle: 'camelCase',
          outputPreset: 'nested',
        }
      : {
          searchTerms: [chosenQuery],
          queryType: 'Latest',
          maxItems: APIFY_MAX_ITEMS,
        };

  const startUrl = `https://api.apify.com/v2/acts/${encodeURIComponent(actorId)}/runs?token=${encodeURIComponent(apifyToken)}&waitForFinish=${APIFY_WAIT_FOR_FINISH_INIT_SECS}&timeout=${APIFY_RUN_TIMEOUT_SECS}`;
  const startRes = await fetchWithTimeout(
    startUrl,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(requestBody),
    },
    (APIFY_WAIT_FOR_FINISH_INIT_SECS + 15) * 1000
  );

  if (!startRes) {
    console.warn(`[Hunter] Apify start request timeout on actor ${actorId}`);
    return {
      candidates: [],
      error: `Apify Free Sniper lỗi HTTP timeout khi khởi chạy actor ${actorId}.`,
    };
  }

  if (!startRes.ok) {
    let apifyErrDetail = '';
    try {
      const errBody = (await startRes.json()) as { error?: { message?: string } };
      if (errBody?.error?.message) {
        apifyErrDetail = ` (${errBody.error.message.slice(0, 160)})`;
      }
    } catch {
      // ignore JSON parse failure
    }
    console.warn(`[Hunter] Apify HTTP ${startRes.status} on actor ${actorId}${apifyErrDetail}`);
    return {
      candidates: [],
      error: `Apify Free Sniper lỗi HTTP ${startRes.status}${apifyErrDetail}.`,
    };
  }

  let runData: ApifyRunRecord | null = null;
  try {
    const startJson = (await startRes.json()) as { data?: ApifyRunRecord };
    runData = startJson?.data ?? null;
  } catch {
    runData = null;
  }

  const runId = runData?.id;
  if (!runId) {
    return {
      candidates: [],
      error: `Apify Free Sniper không trả về run ID cho actor ${actorId}.`,
    };
  }

  const pollDeadlineMs = Date.now() + APIFY_POLL_DEADLINE_MS;
  while (
    (runData?.status === 'READY' || runData?.status === 'RUNNING') &&
    Date.now() < pollDeadlineMs
  ) {
    const pollUrl = `https://api.apify.com/v2/actor-runs/${encodeURIComponent(runId)}?token=${encodeURIComponent(apifyToken)}&waitForFinish=${APIFY_WAIT_FOR_FINISH_POLL_SECS}`;
    const pollRes = await fetchWithTimeout(
      pollUrl,
      { headers: { Accept: 'application/json' } },
      (APIFY_WAIT_FOR_FINISH_POLL_SECS + 15) * 1000
    );
    if (pollRes && pollRes.ok) {
      try {
        const pollJson = (await pollRes.json()) as { data?: ApifyRunRecord };
        if (pollJson?.data) {
          runData = pollJson.data;
          continue;
        }
      } catch {
        // retry on next tick
      }
    }
    await new Promise((r) => setTimeout(r, 1500));
  }

  const finalStatus = runData?.status || 'UNKNOWN';
  if (finalStatus === 'READY' || finalStatus === 'RUNNING') {
    void fetchWithTimeout(
      `https://api.apify.com/v2/actor-runs/${encodeURIComponent(runId)}/abort?token=${encodeURIComponent(apifyToken)}`,
      { method: 'POST' },
      5000
    );
    console.warn(`[Hunter] Apify run ${runId} stalled in ${finalStatus} beyond deadline`);
    return {
      candidates: [],
      error: `Apify Free Sniper lỗi HTTP timeout (run ID: ${runId}, status: ${finalStatus}).`,
    };
  }

  const canReadDataset =
    Boolean(runData?.defaultDatasetId) &&
    (finalStatus === 'SUCCEEDED' || finalStatus === 'TIMED-OUT');

  if (!canReadDataset) {
    const detail = runData?.statusMessage ? ` · ${runData.statusMessage.slice(0, 120)}` : '';
    console.warn(`[Hunter] Apify run ${runId} failed with status ${finalStatus}${detail}`);
    return {
      candidates: [],
      error: `Apify Free Sniper lỗi Actor (run ID: ${runId}, status: ${finalStatus}${detail}).`,
    };
  }

  const datasetUrl = `https://api.apify.com/v2/datasets/${encodeURIComponent(runData!.defaultDatasetId!)}/items?token=${encodeURIComponent(apifyToken)}&clean=true&limit=${APIFY_MAX_ITEMS}`;
  const datasetRes = await fetchWithTimeout(
    datasetUrl,
    { headers: { Accept: 'application/json' } },
    APIFY_TIMEOUT_MS
  );

  if (!datasetRes || !datasetRes.ok) {
    console.warn(
      `[Hunter] Apify dataset fetch HTTP ${datasetRes?.status ?? 'timeout'} (run ID: ${runId})`
    );
    return {
      candidates: [],
      error: `Apify Free Sniper lỗi đọc dataset HTTP ${datasetRes?.status ?? 'timeout'} (run ID: ${runId}).`,
    };
  }

  let items: ApifyTweetItem[] = [];
  try {
    const parsed = (await datasetRes.json()) as unknown;
    if (Array.isArray(parsed)) {
      items = parsed as ApifyTweetItem[];
    }
  } catch {
    items = [];
  }

  let demoFlag = false;
  let itemErrorMsg: string | null = null;
  let validTweetCount = 0;
  const candidates: HuntedSignalCandidate[] = [];
  const seenKeys = new Set<string>();
  const matchedMints = new Set<string>();

  for (const tw of items) {
    const rowType = (tw as { resultType?: string; result_type?: string }).resultType ??
      (tw as { result_type?: string }).result_type;
    if (rowType === 'diagnostics' || rowType === 'inputStatus') continue;

    if (tw.demo) demoFlag = true;
    if (!itemErrorMsg && (tw.error || tw.message)) {
      itemErrorMsg =
        typeof tw.error === 'string'
          ? tw.error
          : tw.error?.message || tw.message || null;
    }

    const text = tw.text || tw.fullText || '';
    const rawUrl = tw.url || tw.twitterUrl || '';
    const parsedFromUrl = rawUrl ? extractXHandleOrStatus(rawUrl) : null;
    const handle =
      tw.author?.userName ||
      tw.author?.username ||
      tw.username ||
      tw.userName ||
      parsedFromUrl?.handle;
    const tweetId = tw.id || tw.id_str || parsedFromUrl?.tweetId;
    if (!handle || !tweetId || RESERVED_X_HANDLES.has(handle.toLowerCase())) continue;

    validTweetCount += 1;

    const entityUrls = [
      ...(tw.entities?.urls ?? []),
      ...(tw.extendedEntities?.urls ?? []),
      ...(tw.quoted_tweet?.entities?.urls ?? []),
      ...(tw.quotedTweet?.entities?.urls ?? []),
    ]
      .flatMap((u) => [u.expanded_url, u.url, u.display_url])
      .filter((v): v is string => Boolean(v));

    const combinedText = [
      text,
      rawUrl,
      tw.quoted_tweet?.text ?? tw.quotedTweet?.text ?? '',
      ...entityUrls,
    ]
      .filter(Boolean)
      .join(' ');

    const tweetCreatedMs =
      tw.createdAt && Number.isFinite(Date.parse(tw.createdAt))
        ? Date.parse(tw.createdAt)
        : nowMs;
    const isRecentTweet = nowMs - tweetCreatedMs <= 48 * 60 * 60_000;

    const mintSet = new Set(await extractSolanaMintsWithLinkResolution([combinedText]));
    for (const m of matchTweetToSniperTargets(combinedText, handle, sniperBatch, isRecentTweet)) {
      mintSet.add(m);
    }

    for (const mint of mintSet) {
      matchedMints.add(mint);
      const key = `${mint}:${handle.toLowerCase()}:${tweetId}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const followersVal =
        typeof tw.author?.followers === 'number'
          ? tw.author.followers
          : typeof tw.author?.followersCount === 'number'
            ? tw.author.followersCount
            : null;
      const followingVal =
        typeof tw.author?.following === 'number'
          ? tw.author.following
          : typeof tw.author?.followingCount === 'number'
            ? tw.author.followingCount
            : null;

      candidates.push({
        mint,
        handle,
        tweetId,
        tweetUrl: `https://x.com/${handle}/status/${tweetId}`,
        calledAt: new Date(tweetCreatedMs).toISOString(),
        text,
        discoveredVia: 'x_search_api',
        sourceId,
        likes: typeof tw.likeCount === 'number' ? tw.likeCount : 0,
        retweets: typeof tw.retweetCount === 'number' ? tw.retweetCount : 0,
        replies: typeof tw.replyCount === 'number' ? tw.replyCount : 0,
        views: typeof tw.viewCount === 'number' ? tw.viewCount : null,
        authorFollowers: followersVal,
        authorFollowing: followingVal,
        authorName: tw.author?.name ?? null,
        authorAvatar: tw.author?.profilePicture ?? tw.author?.avatar ?? null,
        authorVerified: Boolean(
          tw.author?.isBlueVerified ?? tw.author?.isVerified ?? tw.author?.verified
        ),
        authorBio: tw.author?.biography ?? tw.author?.description ?? null,
        authorJoined: tw.author?.joined ?? tw.author?.createdAt ?? null,
      });
    }
  }

  // Mints that got a real /status/ hit hand off to free FxTwitter for 24h; dry ones retry in 90m
  for (const mint of matchedMints) {
    apifyBudgetState.snipedMints[mint] = nowMs + APIFY_SNIPER_HIT_COOLDOWN_MS;
  }
  if (validTweetCount > 0) {
    apifyBudgetState.tweetsUsed += validTweetCount;
  }
  saveApifyBudgetState(apifyBudgetState);

  if (finalStatus === 'TIMED-OUT' && validTweetCount === 0) {
    return {
      candidates: [],
      error: `Apify Free Sniper hết giờ trước khi có kết quả (run ID: ${runId}).`,
    };
  }

  if (validTweetCount === 0 && (demoFlag || itemErrorMsg)) {
    const reason = demoFlag
      ? `Apify actor (${actorId}) chỉ chạy Demo hoặc hết credit Free.`
      : `Apify actor báo lỗi: ${String(itemErrorMsg).slice(0, 180)}`;
    console.warn(`[Hunter] Apify warning: ${reason}`);
    return { candidates: [], error: reason };
  }

  return { candidates, error: null };
}

export async function runXSearchApiSource(
  sourceId: string,
  query: string,
  force = false,
  sniperTargets: Gate5SniperTarget[] = []
): Promise<{
  candidates: HuntedSignalCandidate[];
  error: string | null;
  needsKey?: boolean;
  skipped?: boolean;
}> {
  const hasMonid = hasMonidApiKey();
  const twitterIoKey = process.env.TWITTERAPI_IO_KEY?.trim();
  const xBearer = process.env.X_BEARER_TOKEN?.trim();

  if (!hasMonid && !twitterIoKey && !xBearer) {
    return {
      candidates: [],
      needsKey: true,
      error: 'Chưa cấu hình MONID_API_KEY, TWITTERAPI_IO_KEY hoặc X_BEARER_TOKEN trên server',
    };
  }

  const candidates: HuntedSignalCandidate[] = [];
  const seenKeys = new Set<string>();

  if (hasMonid) {
    if (isMonidQuotaBlocked()) {
      if (!twitterIoKey && !xBearer) {
        return { candidates: [], error: null, skipped: true };
      }
    } else {
      const nowMs = Date.now();
      const plan = pickMonidSearchPlan(sniperTargets, nowMs, force);
      if (!plan) {
        if (!twitterIoKey && !xBearer) {
          return { candidates: [], error: null, skipped: true };
        }
      } else {
        try {
          if (plan.sniperTarget) {
            monidSnipedAtMs.set(plan.sniperTarget.mint, nowMs);
            if (monidSnipedAtMs.size > 200) {
              const oldest = monidSnipedAtMs.keys().next().value;
              if (oldest) monidSnipedAtMs.delete(oldest);
            }
          }

          const tweets = await searchXWithMonid(plan.query, 10, force);
          const resolvedTweets = await Promise.all(
            tweets.map(async (tw) => {
              const text = tw.text || '';
              const handle = (tw.author?.username || '').replace(/^@/, '').trim();
              if (!handle || RESERVED_X_HANDLES.has(handle.toLowerCase())) {
                return { tw, handle: '', mints: [] as string[] };
              }
              const combinedText = [text, tw.url || ''].filter(Boolean).join(' ');
              const mintSet = new Set(await extractSolanaMintsWithLinkResolution([text, tw.url || '']));
              for (const m of matchTweetToSniperTargets(combinedText, handle, sniperTargets, true)) {
                mintSet.add(m);
              }
              return { tw, handle, mints: Array.from(mintSet) };
            })
          );

          for (const { tw, handle, mints } of resolvedTweets) {
            if (!handle || mints.length === 0) continue;
            const text = tw.text || '';

            for (const mint of mints) {
              const key = `${mint}:${handle}:${tw.id || ''}`;
              if (seenKeys.has(key)) continue;
              seenKeys.add(key);

              candidates.push({
                mint,
                handle,
                tweetId: tw.id || null,
                tweetUrl: tw.url || (tw.id ? `https://x.com/${handle}/status/${tw.id}` : null),
                calledAt: tw.createdAt || new Date().toISOString(),
                text: text.slice(0, 420),
                discoveredVia: 'x_search_api',
                sourceId,
                likes: tw.likes ?? 0,
                retweets: tw.retweets ?? 0,
                replies: tw.replies ?? 0,
                views: tw.views ?? null,
                authorFollowers: tw.author?.followers ?? null,
                authorFollowing: tw.author?.following ?? null,
                authorName: tw.author?.name ?? null,
                authorAvatar: tw.author?.avatarUrl ?? null,
                authorVerified: tw.author?.verified ?? false,
                authorBio: tw.author?.description ?? null,
                authorJoined: tw.author?.joined ?? null,
              });
            }
          }
        } catch {
          // Non-fatal fallback
        }
        if (candidates.length > 0 || (!twitterIoKey && !xBearer)) {
          if (candidates.length === 0 && isMonidQuotaBlocked()) {
            return { candidates: [], error: null, skipped: true };
          }
          return { candidates, error: null };
        }
      }
    }
  }

  if (twitterIoKey) {
    const url = `https://api.twitterapi.io/twitter/tweet/advanced_search?query=${encodeURIComponent(query)}&queryType=Latest`;
    const res = await fetchWithTimeout(url, {
      headers: {
        'X-API-Key': twitterIoKey,
        Accept: 'application/json',
      },
    });
    if (!res || !res.ok) {
      return { candidates: [], error: `TwitterAPI.io trả về mã ${res?.status ?? 'timeout'}.` };
    }
    const data = (await res.json()) as TwitterApiIoResponse;
    for (const tw of data.tweets ?? []) {
      const handle = tw.author?.userName;
      const tweetId = tw.id;
      const text = tw.text || '';
      if (!handle || !tweetId) continue;

      const mints = extractSolanaMintsFromText(text);
      for (const mint of mints) {
        const key = `${mint}:${handle.toLowerCase()}:${tweetId}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        candidates.push({
          mint,
          handle,
          tweetId,
          tweetUrl: `https://x.com/${handle}/status/${tweetId}`,
          calledAt:
            tw.createdAt && Number.isFinite(Date.parse(tw.createdAt))
              ? new Date(Date.parse(tw.createdAt)).toISOString()
              : new Date().toISOString(),
          text,
          discoveredVia: 'x_search_api',
          sourceId,
          likes: tw.likeCount ?? 0,
          retweets: tw.retweetCount ?? 0,
          replies: tw.replyCount ?? 0,
          views: tw.viewCount ?? 0,
          authorFollowers: tw.author?.followers ?? null,
          authorFollowing: tw.author?.following ?? null,
          authorName: tw.author?.name ?? null,
          authorAvatar: tw.author?.profilePicture ?? null,
          authorVerified: Boolean(tw.author?.isBlueVerified),
          authorBio: tw.author?.description ?? null,
          authorJoined: tw.author?.createdAt ?? null,
        });
      }
    }
    return { candidates, error: null };
  }

  // Official X API v2 Recent Search
  if (xBearer) {
    const url = `https://api.x.com/2/tweets/search/recent?query=${encodeURIComponent(`${query} -is:retweet`)}&max_results=25&tweet.fields=created_at,public_metrics,author_id&expansions=author_id&user.fields=username,name,profile_image_url,public_metrics,verified,description,created_at`;
    const res = await fetchWithTimeout(url, {
      headers: {
        Authorization: `Bearer ${xBearer}`,
        Accept: 'application/json',
      },
    });
    if (!res || !res.ok) {
      return { candidates: [], error: `X Search API v2 trả về mã ${res?.status ?? 'timeout'}.` };
    }

    const data = (await res.json()) as XApiV2Response;
    const userMap = new Map((data.includes?.users ?? []).map((u) => [u.id, u]));

    for (const tw of data.data ?? []) {
      const user = userMap.get(tw.author_id);
      if (!user?.username) continue;
      const mints = extractSolanaMintsFromText(tw.text);
      for (const mint of mints) {
        const key = `${mint}:${user.username.toLowerCase()}:${tw.id}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        candidates.push({
          mint,
          handle: user.username,
          tweetId: tw.id,
          tweetUrl: `https://x.com/${user.username}/status/${tw.id}`,
          calledAt: tw.created_at || new Date().toISOString(),
          text: tw.text,
          discoveredVia: 'x_search_api',
          sourceId,
          likes: tw.public_metrics?.like_count ?? 0,
          retweets: tw.public_metrics?.retweet_count ?? 0,
          replies: tw.public_metrics?.reply_count ?? 0,
          views: tw.public_metrics?.impression_count ?? 0,
          authorFollowers: user.public_metrics?.followers_count ?? null,
          authorFollowing: user.public_metrics?.following_count ?? null,
          authorName: user.name ?? null,
          authorAvatar: user.profile_image_url ?? null,
          authorVerified: Boolean(user.verified),
          authorBio: user.description ?? null,
          authorJoined: user.created_at ?? null,
        });
      }
    }
  }

  return { candidates, error: null };
}

export interface HuntedSignalCandidateWithFomo extends HuntedSignalCandidate {
  fomoSolWallet?: string | null;
  fomoPnlUsd?: number | null;
  larpcheckVerification?: TokenLarpcheckVerification | null;
  socialscanTrending?: SocialScanTrendingItem | null;
}

export async function runRedditHunterSource(
  sourceId: string,
  force = false
): Promise<{
  candidates: HuntedSignalCandidateWithFomo[];
  error: string | null;
  needsKey?: boolean;
  skipped?: boolean;
}> {
  const res = await fetchRedditSolanaPosts(force);
  if (res.needsKey) {
    return { candidates: [], error: res.error, needsKey: true };
  }
  if (res.skipped) {
    return { candidates: [], error: null, skipped: true };
  }
  if (res.error) {
    return { candidates: [], error: res.error };
  }

  const candidates: HuntedSignalCandidateWithFomo[] = [];
  const seenKeys = new Set<string>();

  for (const post of res.posts) {
    const combined = `${post.title} ${post.text} ${post.url} ${post.permalink}`;
    const mints = extractSolanaMintsFromText(combined);
    if (mints.length === 0) continue;

    const cleanAuthor = post.author.replace(/[^A-Za-z0-9_]/g, '').slice(0, 24) || 'user';
    const syntheticHandle = `rd_${cleanAuthor}`;

    for (const mint of mints.slice(0, 3)) {
      const key = `${mint}:${syntheticHandle.toLowerCase()}:${post.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      candidates.push({
        mint,
        handle: syntheticHandle,
        tweetId: `reddit_${post.id}`,
        tweetUrl: post.permalink,
        calledAt: post.createdAtIso,
        text: `[r/${post.subreddit}] ${post.title}`.slice(0, 280),
        discoveredVia: 'reddit_feed',
        sourceId,
      });
    }
  }

  return { candidates, error: null };
}

export async function runFomoHunterSource(
  sourceId: string,
  force = false
): Promise<{
  candidates: HuntedSignalCandidateWithFomo[];
  error: string | null;
  needsKey?: boolean;
  skipped?: boolean;
}> {
  const res = await pollFomoSolanaDiscovery(force);
  if (res.needsKey) {
    return { candidates: [], error: res.error, needsKey: true };
  }
  if (res.skipped) {
    return { candidates: [], error: res.error ?? null, skipped: true };
  }
  if (res.error && res.signals.length === 0) {
    return { candidates: [], error: res.error };
  }

  const candidates: HuntedSignalCandidateWithFomo[] = res.signals.map((s) => ({
    mint: s.mint,
    symbolHint: s.symbolHint,
    handle: s.handle,
    tweetId: s.eventId,
    tweetUrl: `https://x.com/${s.handle}`,
    calledAt: s.calledAtIso,
    text: s.text,
    discoveredVia: 'fomo_feed',
    sourceId,
    authorFollowers: s.authorFollowers ?? undefined,
    fomoSolWallet: s.solWallet ?? null,
    fomoPnlUsd: s.pnlUsd ?? null,
  }));

  return { candidates, error: null };
}

export async function runLarpcheckHunterSource(
  sourceId: string,
  force = false
): Promise<{
  candidates: HuntedSignalCandidateWithFomo[];
  error: string | null;
  needsKey?: boolean;
  skipped?: boolean;
}> {
  const res = await pollLarpcheckFeedDiscovery(force);
  if (res.needsKey) {
    return { candidates: [], error: res.error, needsKey: true };
  }
  if (res.skipped) {
    return { candidates: [], error: res.error ?? null, skipped: true };
  }
  if (res.error && res.signals.length === 0) {
    return { candidates: [], error: res.error };
  }

  const candidates: HuntedSignalCandidateWithFomo[] = res.signals.map((s) => ({
    mint: s.mint,
    symbolHint: s.symbolHint,
    handle: 'LarpcheckFeed',
    tweetId: s.eventId,
    tweetUrl: s.checkUrl,
    calledAt: s.calledAtIso,
    text: `[Larpcheck ${s.verdict}${s.score !== null ? ` ${s.score}/100` : ''}] ${s.headline || ''}`.trim().slice(0, 280),
    discoveredVia: 'larpcheck_feed',
    sourceId,
    larpcheckVerification: s.verification,
  }));

  return { candidates, error: null };
}

export async function runSocialScanTrendingHunterSource(
  sourceId: string,
  criteria: FilterCriteria,
  force = false
): Promise<{
  candidates: HuntedSignalCandidateWithFomo[];
  error: string | null;
  needsKey?: boolean;
  skipped?: boolean;
}> {
  const res = await pollSocialScanTrending(criteria, force);
  if (res.needsKey) {
    return { candidates: [], error: res.error, needsKey: true };
  }
  if (res.skipped) {
    return { candidates: [], error: res.error ?? null, skipped: true };
  }
  if (res.error && res.items.length === 0) {
    return { candidates: [], error: res.error };
  }

  const nowIso = new Date().toISOString();
  const candidates: HuntedSignalCandidateWithFomo[] = res.items.map((item) => {
    const snap = item.snapshot;
    const hTxt = snap.holders !== null ? ` · ${snap.holders}H` : '';
    const bTxt =
      snap.holderBreakdown.bundlerPct !== null
        ? ` · Bundler ${snap.holderBreakdown.bundlerPct.toFixed(1)}%`
        : '';
    return {
      mint: snap.mint,
      symbolHint: snap.symbol ?? undefined,
      handle: 'SocialScanTrending',
      tweetId: '',
      tweetUrl: item.twitterUrl || `https://dexscreener.com/solana/${snap.mint}`,
      calledAt: nowIso,
      mcAtCall: snap.marketCap ?? undefined,
      text: `[SocialScan Trending #${item.rank} · ${item.window}]${hTxt}${bTxt}`.slice(0, 280),
      discoveredVia: 'socialscan_trending',
      sourceId,
      socialscanTrending: item,
    };
  });

  return { candidates, error: null };
}

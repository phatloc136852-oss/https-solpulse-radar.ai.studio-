import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FxAuthorData } from './liveFetcher.ts';

const MONID_API_BASE = 'https://api.monid.ai';
const TINYFISH_DIRECT_API_BASE = 'https://agent.tinyfish.ai/v1';
const TIMEOUT_MS = 35_000;
export const MONID_SEARCH_MIN_INTERVAL_MS = 360_000; // 6 minutes between background Gate 5 X searches
export const MONID_DAILY_SFT_BUDGET = Math.max(
  20,
  Number(process.env.MONID_DAILY_SFT_BUDGET) || 120
);
export const MONID_HOURLY_SFT_BUDGET = Math.max(
  5,
  Number(process.env.MONID_HOURLY_SFT_BUDGET) || 20
);
const MONID_BUDGET_PATH = path.resolve(process.cwd(), '.data', 'monid_budget.json');
const PROFILE_CACHE_TTL_MS = 60 * 60_000; // 1 hour profile cache
const SEARCH_CACHE_TTL_MS = 4 * 60_000; // 4 minutes search cache

export interface MonidBudgetState {
  dayKey: string;
  keyFingerprint?: string;
  sftCallsToday: number;
  sftSearchCallsToday: number;
  sftProfileCallsToday: number;
  sft429CountToday: number;
  sftRecentHourCallsMs: number[];
  sftCooldownUntilMs: number;
  lastCallAtMs: number;
  last429AtMs: number;
  last429Reason: string | null;
}

function computeMonidKeyFingerprint(): string {
  const key = process.env.MONID_API_KEY?.trim() || '';
  if (!key) return '';
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
}

function getUtcDayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function pruneHourCalls(list: unknown, nowMs: number): number[] {
  if (!Array.isArray(list)) return [];
  const cutoff = nowMs - 3_600_000;
  return list.filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts) && ts > cutoff && ts <= nowMs + 60_000);
}

function createCleanBudgetState(today: string, keyFingerprint: string): MonidBudgetState {
  return {
    dayKey: today,
    keyFingerprint,
    sftCallsToday: 0,
    sftSearchCallsToday: 0,
    sftProfileCallsToday: 0,
    sft429CountToday: 0,
    sftRecentHourCallsMs: [],
    sftCooldownUntilMs: 0,
    lastCallAtMs: 0,
    last429AtMs: 0,
    last429Reason: null,
  };
}

function loadMonidBudgetState(): MonidBudgetState {
  const today = getUtcDayKey();
  const nowMs = Date.now();
  const currentFp = computeMonidKeyFingerprint();
  try {
    if (fs.existsSync(MONID_BUDGET_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(MONID_BUDGET_PATH, 'utf8')) as Partial<MonidBudgetState>;
      const storedFp = typeof parsed.keyFingerprint === 'string' ? parsed.keyFingerprint : '';
      const keyChanged = Boolean(currentFp && storedFp && currentFp !== storedFp);
      if (keyChanged) {
        return createCleanBudgetState(today, currentFp);
      }
      const sameDay = parsed.dayKey === today;
      return {
        dayKey: today,
        keyFingerprint: currentFp || storedFp,
        sftCallsToday: sameDay && typeof parsed.sftCallsToday === 'number' ? parsed.sftCallsToday : 0,
        sftSearchCallsToday:
          sameDay && typeof parsed.sftSearchCallsToday === 'number' ? parsed.sftSearchCallsToday : 0,
        sftProfileCallsToday:
          sameDay && typeof parsed.sftProfileCallsToday === 'number' ? parsed.sftProfileCallsToday : 0,
        sft429CountToday:
          sameDay && typeof parsed.sft429CountToday === 'number' ? parsed.sft429CountToday : 0,
        sftRecentHourCallsMs: sameDay ? pruneHourCalls(parsed.sftRecentHourCallsMs, nowMs) : [],
        sftCooldownUntilMs:
          sameDay && typeof parsed.sftCooldownUntilMs === 'number' && parsed.sftCooldownUntilMs > nowMs
            ? Math.min(parsed.sftCooldownUntilMs, nowMs + 24 * 3_600_000)
            : 0,
        lastCallAtMs: typeof parsed.lastCallAtMs === 'number' ? parsed.lastCallAtMs : 0,
        last429AtMs: sameDay && typeof parsed.last429AtMs === 'number' ? parsed.last429AtMs : 0,
        last429Reason: sameDay && typeof parsed.last429Reason === 'string' ? parsed.last429Reason : null,
      };
    }
  } catch {
    // fallback below
  }
  return createCleanBudgetState(today, currentFp);
}

let monidBudgetSyncHook: ((state: MonidBudgetState) => void) | null = null;

export function setMonidBudgetSyncHandler(cb: ((state: MonidBudgetState) => void) | null): void {
  monidBudgetSyncHook = cb;
}

function saveMonidBudgetState(state: MonidBudgetState, syncDb = true): void {
  try {
    const dir = path.dirname(MONID_BUDGET_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    state.sftRecentHourCallsMs = pruneHourCalls(state.sftRecentHourCallsMs, Date.now());
    const tmp = `${MONID_BUDGET_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, MONID_BUDGET_PATH);
  } catch {
    // Non-fatal persistence error
  }
  if (syncDb && monidBudgetSyncHook) {
    try {
      monidBudgetSyncHook({
        ...state,
        sftRecentHourCallsMs: [...state.sftRecentHourCallsMs],
      });
    } catch {
      // Ignore sync callback errors
    }
  }
}

let monidBudgetState: MonidBudgetState = loadMonidBudgetState();
let tinyfishCooldownUntilMs = 0; // TinyFish 500/hr limit
let lastMonidSearchAtMs = 0;

function refreshAndGetBudgetState(): MonidBudgetState {
  const nowMs = Date.now();
  const today = getUtcDayKey();
  const currentFp = computeMonidKeyFingerprint();
  const storedFp = monidBudgetState.keyFingerprint || '';

  if (currentFp && storedFp && currentFp !== storedFp) {
    monidBudgetState = createCleanBudgetState(today, currentFp);
    saveMonidBudgetState(monidBudgetState);
    return monidBudgetState;
  }
  if (currentFp && !storedFp) {
    monidBudgetState.keyFingerprint = currentFp;
  }

  if (monidBudgetState.dayKey !== today) {
    monidBudgetState = createCleanBudgetState(today, currentFp || storedFp);
  }
  monidBudgetState.sftRecentHourCallsMs = pruneHourCalls(
    monidBudgetState.sftRecentHourCallsMs,
    nowMs
  );
  if (monidBudgetState.sftCooldownUntilMs > nowMs + 24 * 3_600_000) {
    monidBudgetState.sftCooldownUntilMs = nowMs + 24 * 3_600_000;
  }
  if (monidBudgetState.sftCooldownUntilMs > 0 && nowMs >= monidBudgetState.sftCooldownUntilMs) {
    monidBudgetState.sftCooldownUntilMs = 0;
  }
  return monidBudgetState;
}

export function hydrateMonidBudgetState(cloud: Partial<MonidBudgetState> | null | undefined): void {
  if (!cloud || typeof cloud !== 'object') return;
  const nowMs = Date.now();
  const today = getUtcDayKey();
  const currentFp = computeMonidKeyFingerprint();
  const cloudFp = typeof cloud.keyFingerprint === 'string' ? cloud.keyFingerprint : '';

  if (cloud.dayKey !== today) return;
  if (currentFp && cloudFp && cloudFp !== currentFp) {
    // Cloud state belongs to a previous API key; preserve fresh counters for new key
    return;
  }

  const local = refreshAndGetBudgetState();
  const mergedHourCalls = Array.from(
    new Set([
      ...local.sftRecentHourCallsMs,
      ...pruneHourCalls(cloud.sftRecentHourCallsMs, nowMs),
    ])
  ).sort((a, b) => a - b);

  const cloudCooldown =
    typeof cloud.sftCooldownUntilMs === 'number' && cloud.sftCooldownUntilMs > nowMs
      ? Math.min(cloud.sftCooldownUntilMs, nowMs + 24 * 3_600_000)
      : 0;

  monidBudgetState = {
    dayKey: today,
    keyFingerprint: currentFp || local.keyFingerprint || cloudFp,
    sftCallsToday: Math.max(local.sftCallsToday, Number(cloud.sftCallsToday) || 0),
    sftSearchCallsToday: Math.max(local.sftSearchCallsToday, Number(cloud.sftSearchCallsToday) || 0),
    sftProfileCallsToday: Math.max(local.sftProfileCallsToday, Number(cloud.sftProfileCallsToday) || 0),
    sft429CountToday: Math.max(local.sft429CountToday, Number(cloud.sft429CountToday) || 0),
    sftRecentHourCallsMs: mergedHourCalls,
    sftCooldownUntilMs: Math.max(local.sftCooldownUntilMs, cloudCooldown),
    lastCallAtMs: Math.max(local.lastCallAtMs, Number(cloud.lastCallAtMs) || 0),
    last429AtMs: Math.max(local.last429AtMs, Number(cloud.last429AtMs) || 0),
    last429Reason: local.last429Reason || (typeof cloud.last429Reason === 'string' ? cloud.last429Reason : null),
  };
  saveMonidBudgetState(monidBudgetState, false);
}

const PROFILE_CACHE_MAX_SIZE = 300;
const SEARCH_CACHE_MAX_SIZE = 150;
const TINYFISH_CACHE_MAX_SIZE = 150;

interface ProfileCacheItem {
  data: MonidProfileResult;
  cachedAtMs: number;
}
const profileCache = new Map<string, ProfileCacheItem>();

interface SearchCacheItem {
  tweets: MonidTweetItem[];
  cachedAtMs: number;
}
const searchCache = new Map<string, SearchCacheItem>();

export function pruneExpiredMonidCaches(nowMs = Date.now()): void {
  for (const [k, v] of profileCache.entries()) {
    if (nowMs - v.cachedAtMs >= PROFILE_CACHE_TTL_MS) profileCache.delete(k);
  }
  for (const [k, v] of searchCache.entries()) {
    if (nowMs - v.cachedAtMs >= SEARCH_CACHE_TTL_MS) searchCache.delete(k);
  }
  for (const [k, v] of tinyfishCache.entries()) {
    if (nowMs - v.cachedAtMs >= TINYFISH_CACHE_TTL_MS) tinyfishCache.delete(k);
  }
}

export function hasMonidApiKey(): boolean {
  return Boolean(process.env.MONID_API_KEY?.trim());
}

export function getMonidApiKey(): string {
  return process.env.MONID_API_KEY?.trim() || '';
}

export function hasTinyFishDirectKey(): boolean {
  return Boolean(process.env.TINYFISH_API_KEY?.trim());
}

export function getTinyFishDirectKey(): string {
  return process.env.TINYFISH_API_KEY?.trim() || '';
}

export function hasAnyTinyFishCapability(): boolean {
  // Pure TinyFish separation: do NOT borrow MONID_API_KEY for TinyFish web scraping
  return hasTinyFishDirectKey();
}

export function isMonidInCooldown(): boolean {
  const state = refreshAndGetBudgetState();
  return Date.now() < state.sftCooldownUntilMs;
}

export function getMonidCooldownRemainingSec(): number {
  const state = refreshAndGetBudgetState();
  return Math.max(0, Math.ceil((state.sftCooldownUntilMs - Date.now()) / 1000));
}

export function setMonidCooldown(seconds: number): void {
  const state = refreshAndGetBudgetState();
  const boundedSec = Math.min(24 * 3600, Math.max(10, seconds + 5));
  state.sftCooldownUntilMs = Date.now() + boundedSec * 1000;
  saveMonidBudgetState(state);
}

export interface MonidQuotaStats {
  hasKey: boolean;
  callsToday: number;
  dailyBudget: number;
  callsInHour: number;
  hourlyBudget: number;
  searchCallsToday: number;
  profileCallsToday: number;
  error429Today: number;
  inCooldown: boolean;
  cooldownRemainingSec: number;
  dailyExhausted: boolean;
  hourlyExhausted: boolean;
  lastCallAtMs: number;
  last429AtMs: number;
  last429Reason: string | null;
}

export function getMonidQuotaStats(): MonidQuotaStats {
  const state = refreshAndGetBudgetState();
  const callsInHour = state.sftRecentHourCallsMs.length;
  const cooldownRemainingSec = Math.max(0, Math.ceil((state.sftCooldownUntilMs - Date.now()) / 1000));
  const inCooldown = cooldownRemainingSec > 0;
  const dailyExhausted = state.sftCallsToday >= MONID_DAILY_SFT_BUDGET;
  const hourlyExhausted = callsInHour >= MONID_HOURLY_SFT_BUDGET;
  return {
    hasKey: hasMonidApiKey(),
    callsToday: state.sftCallsToday,
    dailyBudget: MONID_DAILY_SFT_BUDGET,
    callsInHour,
    hourlyBudget: MONID_HOURLY_SFT_BUDGET,
    searchCallsToday: state.sftSearchCallsToday,
    profileCallsToday: state.sftProfileCallsToday,
    error429Today: state.sft429CountToday,
    inCooldown,
    cooldownRemainingSec,
    dailyExhausted,
    hourlyExhausted,
    lastCallAtMs: state.lastCallAtMs,
    last429AtMs: state.last429AtMs,
    last429Reason: state.last429Reason,
  };
}

export function isMonidQuotaBlocked(): boolean {
  const q = getMonidQuotaStats();
  return q.inCooldown || q.dailyExhausted || q.hourlyExhausted;
}

export function getMonidBlockStatusMessage(): string | null {
  const q = getMonidQuotaStats();
  if (!q.hasKey) return null;
  if (q.dailyExhausted) {
    return `Đã chạm giới hạn ngày Monid SFT (${q.callsToday}/${q.dailyBudget} lượt). Tự mở lại khi sang ngày UTC mới.`;
  }
  if (q.inCooldown) {
    const waitLabel =
      q.cooldownRemainingSec >= 60
        ? `${Math.ceil(q.cooldownRemainingSec / 60)}p`
        : `${q.cooldownRemainingSec}s`;
    return `Monid SFT đang tạm nghỉ ${waitLabel} do HTTP 429 (${q.callsToday}/${q.dailyBudget} hôm nay · ${q.error429Today} lần 429).`;
  }
  if (q.hourlyExhausted) {
    return `Đã chạm ngưỡng ${q.callsInHour}/${q.hourlyBudget} lượt/giờ để giữ quota ngày Monid.`;
  }
  return null;
}

export function getMonidTelemetryTarget(waitingGate5 = false): string {
  const q = getMonidQuotaStats();
  const statusTag = q.dailyExhausted
    ? 'Hết quota ngày'
    : q.inCooldown
      ? `Cooldown ${q.cooldownRemainingSec >= 60 ? `${Math.ceil(q.cooldownRemainingSec / 60)}p` : `${q.cooldownRemainingSec}s`}`
      : q.hourlyExhausted
        ? 'Chờ reset giờ'
        : waitingGate5
          ? 'Discovery X · Sẵn sàng Gate 5'
          : 'Sẵn sàng bắn Gate 5';
  return `SFT ${q.callsToday}/${q.dailyBudget}/ngày · ${q.callsInHour}/${q.hourlyBudget}/h · 429:${q.error429Today} · ${statusTag}`;
}

export interface MonidTweetItem {
  id?: string;
  tweetId?: string;
  text?: string;
  full_text?: string;
  createdAt?: string;
  created_at?: string;
  likes?: number;
  likeCount?: number;
  retweets?: number;
  retweetCount?: number;
  replies?: number;
  replyCount?: number;
  views?: number | null;
  viewCount?: number | null;
  author?: {
    username?: string;
    userName?: string;
    screen_name?: string;
    name?: string;
    followers?: number;
    following?: number;
    avatarUrl?: string;
    profilePicture?: string;
    description?: string;
    joined?: string;
    verified?: boolean;
    isBlueVerified?: boolean;
  };
  username?: string;
  url?: string;
}

export interface MonidProfileResult {
  username?: string;
  name?: string;
  followers?: number;
  following?: number;
  avatarUrl?: string;
  description?: string;
  joinedAt?: string;
  verified?: boolean;
  tweetsCount?: number;
  location?: string | null;
  website?: string | null;
}

export interface MonidReplyItem {
  id?: string;
  text?: string;
  username?: string;
  createdAt?: string;
  likes?: number;
  reposts?: number;
  comments?: number;
  views?: number | null;
  url?: string;
}

export interface TinyFishSearchResult {
  title: string;
  url: string;
  snippet: string;
  siteName?: string;
  date?: string;
}

interface MonidRunResponse<T = unknown> {
  runId?: string;
  status?: string;
  provider?: string;
  endpoint?: string;
  output?: T;
  providerResponse?: {
    httpStatus?: number;
  };
  price?: {
    type?: string;
    amount?: {
      value?: number;
      currency?: string;
    };
  };
  errorCode?: string;
  message?: string;
}

/**
 * Call Monid unified broker: POST https://api.monid.ai/v1/run
 */
async function callMonidRun<T>(
  provider: string,
  endpoint: string,
  inputPayload: {
    body?: Record<string, unknown>;
    queryParams?: Record<string, unknown>;
    pathParams?: Record<string, unknown>;
  }
): Promise<T | null> {
  const key = getMonidApiKey();
  if (!key) return null;

  if (provider === 'sft') {
    const state = refreshAndGetBudgetState();
    if (Date.now() < state.sftCooldownUntilMs) {
      return null;
    }
    if (state.sftCallsToday >= MONID_DAILY_SFT_BUDGET) {
      return null;
    }
    if (state.sftRecentHourCallsMs.length >= MONID_HOURLY_SFT_BUDGET) {
      return null;
    }
    const nowMs = Date.now();
    state.sftCallsToday += 1;
    if (endpoint === '/free/x/search') state.sftSearchCallsToday += 1;
    else if (endpoint === '/free/x/profile') state.sftProfileCallsToday += 1;
    state.sftRecentHourCallsMs.push(nowMs);
    state.lastCallAtMs = nowMs;
    saveMonidBudgetState(state);
  }
  if (provider === 'tinyfish' && Date.now() < tinyfishCooldownUntilMs) {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(`${MONID_API_BASE}/v1/run`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        provider,
        endpoint,
        input: inputPayload,
      }),
      signal: controller.signal,
    });

    clearTimeout(timer);

    if (res.status === 404) {
      return null;
    }

    if (res.status === 429) {
      const errText = await res.text().catch(() => '');
      let rawCooldownSec = 60;
      const match = errText.match(/retry after\s+(\d+)\s*s/i);
      if (match) {
        rawCooldownSec = Number.parseInt(match[1], 10);
      } else {
        const retryHeader = res.headers.get('retry-after');
        if (retryHeader) {
          const parsed = Number.parseInt(retryHeader, 10);
          if (!Number.isNaN(parsed) && parsed > 0) rawCooldownSec = parsed;
        }
      }
      if (provider === 'sft') {
        const state = refreshAndGetBudgetState();
        state.sft429CountToday += 1;
        // Only backoff short burst limits (<= 60s); never multiply server-provided multi-hour daily resets!
        const adjustedCooldown =
          rawCooldownSec > 60
            ? Math.min(24 * 3600, rawCooldownSec)
            : Math.min(1800, Math.max(120, rawCooldownSec * Math.pow(2, Math.min(4, state.sft429CountToday - 1))));
        setMonidCooldown(adjustedCooldown);
        state.last429AtMs = Date.now();
        state.last429Reason = errText.slice(0, 140) || `HTTP 429 (chờ ${adjustedCooldown}s)`;
        saveMonidBudgetState(state);
        console.warn(
          `[Monid] HTTP 429 on ${endpoint} -> cooldown ${adjustedCooldown}s (hôm nay: ${state.sftCallsToday}/${MONID_DAILY_SFT_BUDGET}, 1h: ${state.sftRecentHourCallsMs.length}/${MONID_HOURLY_SFT_BUDGET}, 429#: ${state.sft429CountToday})`
        );
      } else if (provider === 'tinyfish') {
        tinyfishCooldownUntilMs = Date.now() + Math.min(3600, Math.max(60, rawCooldownSec + 10)) * 1000;
      }
      return null;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`[Monid] API returned HTTP ${res.status} on ${endpoint}:`, errText.slice(0, 160));
      return null;
    }

    const json = (await res.json()) as MonidRunResponse<T>;
    if (json.output !== undefined && json.output !== null) {
      return json.output;
    }

    return null;
  } catch {
    clearTimeout(timer);
    return null;
  }
}

/**
 * Sanitize query for Monid Google-backed X Search.
 */
function sanitizeMonidSearchQuery(rawQuery: string): string {
  return rawQuery
    .replace(/\b(?:since|until|lang|filter):\S+/gi, '')
    .replace(/[()]/g, ' ')
    .replace(/\bOR\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Free X post search via Monid /free/x/search (Simple Free Tools provider).
 */
export async function searchXWithMonid(
  query: string,
  limit = 10,
  force = false
): Promise<MonidTweetItem[]> {
  if (!hasMonidApiKey()) return [];

  const cleanQuery = sanitizeMonidSearchQuery(query);
  if (!cleanQuery) return [];

  const cached = searchCache.get(cleanQuery);
  if (cached && Date.now() - cached.cachedAtMs < SEARCH_CACHE_TTL_MS) {
    return cached.tweets;
  }

  if (isMonidQuotaBlocked()) {
    return cached?.tweets ?? [];
  }

  if (!force && Date.now() - lastMonidSearchAtMs < MONID_SEARCH_MIN_INTERVAL_MS) {
    return cached?.tweets ?? [];
  }

  lastMonidSearchAtMs = Date.now();
  const clampedLimit = Math.min(10, Math.max(1, Math.round(limit)));

  interface SftSearchOutput {
    query?: string;
    posts?: Array<{
      id?: string;
      url?: string;
      author?: {
        handle?: string;
        displayName?: string;
      };
      text?: string;
      likes?: number;
      comments?: number;
      reposts?: number;
      views?: number | null;
      postedAt?: string;
      thumbnailUrl?: string | null;
    }>;
  }

  const output = await callMonidRun<SftSearchOutput>('sft', '/free/x/search', {
    body: {
      query: cleanQuery,
      limit: clampedLimit,
    },
  });

  if (!output || !Array.isArray(output.posts)) {
    return [];
  }

  const tweets: MonidTweetItem[] = output.posts.map((p) => {
    const tweetId = String(p.id || '').trim();
    const handle = String(p.author?.handle || '').replace(/^@/, '').trim();
    const displayName = String(p.author?.displayName || handle || '').trim();
    const text = String(p.text || '').trim();

    return {
      id: tweetId,
      tweetId,
      text,
      createdAt: p.postedAt || new Date().toISOString(),
      likes: typeof p.likes === 'number' ? p.likes : 0,
      retweets: typeof p.reposts === 'number' ? p.reposts : 0,
      replies: typeof p.comments === 'number' ? p.comments : 0,
      views: typeof p.views === 'number' ? p.views : null,
      url: p.url || (handle && tweetId ? `https://x.com/${handle}/status/${tweetId}` : ''),
      username: handle,
      author: {
        username: handle,
        name: displayName,
        avatarUrl: p.thumbnailUrl || undefined,
        verified: false,
      },
    };
  });

  if (searchCache.size >= SEARCH_CACHE_MAX_SIZE) {
    pruneExpiredMonidCaches();
    while (searchCache.size >= SEARCH_CACHE_MAX_SIZE) {
      const oldest = searchCache.keys().next().value;
      if (!oldest) break;
      searchCache.delete(oldest);
    }
  }
  searchCache.set(cleanQuery, { tweets, cachedAtMs: Date.now() });
  return tweets;
}

/**
 * Free X profile lookup via Monid /free/x/profile (Simple Free Tools provider).
 */
export async function fetchProfileWithMonid(
  username: string
): Promise<MonidProfileResult | null> {
  if (!hasMonidApiKey()) return null;
  const cleanHandle = username.replace(/^@/, '').trim();
  if (!cleanHandle) return null;

  const cached = profileCache.get(cleanHandle.toLowerCase());
  if (cached && Date.now() - cached.cachedAtMs < PROFILE_CACHE_TTL_MS) {
    return cached.data;
  }

  if (isMonidQuotaBlocked()) {
    return cached?.data ?? null;
  }

  interface SftProfileOutput {
    handle?: string;
    displayName?: string;
    bio?: string;
    followers?: number;
    following?: number;
    posts?: number;
    verified?: boolean;
    private?: boolean | null;
    avatarUrl?: string | null;
    url?: string;
    location?: string | null;
    website?: string | null;
    joinedAt?: string | null;
  }

  const output = await callMonidRun<SftProfileOutput>('sft', '/free/x/profile', {
    body: {
      handle: cleanHandle,
    },
  });

  if (!output) return null;

  const parsedUsername = String(output.handle || cleanHandle).replace(/^@/, '');

  const result: MonidProfileResult = {
    username: parsedUsername,
    name: typeof output.displayName === 'string' && output.displayName ? output.displayName : parsedUsername,
    followers: typeof output.followers === 'number' ? output.followers : undefined,
    following: typeof output.following === 'number' ? output.following : undefined,
    avatarUrl: typeof output.avatarUrl === 'string' && output.avatarUrl ? output.avatarUrl : undefined,
    description: typeof output.bio === 'string' ? output.bio : undefined,
    joinedAt: typeof output.joinedAt === 'string' ? output.joinedAt : undefined,
    verified: Boolean(output.verified),
    tweetsCount: typeof output.posts === 'number' ? output.posts : undefined,
    location: output.location ?? null,
    website: output.website ?? null,
  };

  if (profileCache.size >= PROFILE_CACHE_MAX_SIZE) {
    pruneExpiredMonidCaches();
    while (profileCache.size >= PROFILE_CACHE_MAX_SIZE) {
      const oldest = profileCache.keys().next().value;
      if (!oldest) break;
      profileCache.delete(oldest);
    }
  }
  profileCache.set(cleanHandle.toLowerCase(), { data: result, cachedAtMs: Date.now() });
  return result;
}

/**
 * Free X post replies lookup via Monid /free/x/replies (Simple Free Tools provider).
 */
export async function fetchRepliesWithMonid(
  tweetIdOrUrl: string,
  limit = 20
): Promise<MonidReplyItem[]> {
  if (!hasMonidApiKey() || isMonidInCooldown()) return [];

  const clampedLimit = Math.min(50, Math.max(1, Math.round(limit)));
  const postTarget = tweetIdOrUrl.startsWith('http')
    ? tweetIdOrUrl
    : `https://x.com/i/status/${tweetIdOrUrl.replace(/^\D+/, '')}`;

  interface SftRepliesOutput {
    postId?: string;
    replies?: Array<{
      id?: string;
      url?: string;
      author?: {
        handle?: string;
        displayName?: string;
      };
      text?: string;
      likes?: number;
      comments?: number;
      reposts?: number;
      views?: number | null;
      postedAt?: string;
      thumbnailUrl?: string | null;
    }>;
  }

  const output = await callMonidRun<SftRepliesOutput>('sft', '/free/x/replies', {
    body: {
      post: postTarget,
      limit: clampedLimit,
    },
  });

  if (!output || !Array.isArray(output.replies)) return [];

  return output.replies.map((r) => ({
    id: String(r.id || ''),
    text: String(r.text || ''),
    username: String(r.author?.handle || '').replace(/^@/, ''),
    createdAt: r.postedAt || undefined,
    likes: typeof r.likes === 'number' ? r.likes : 0,
    reposts: typeof r.reposts === 'number' ? r.reposts : 0,
    comments: typeof r.comments === 'number' ? r.comments : 0,
    views: typeof r.views === 'number' ? r.views : null,
    url: r.url || undefined,
  }));
}

// ==========================================
// TinyFish Dual-Key Engine (Direct + Monid)
// ==========================================

const tinyfishCache = new Map<string, { results: TinyFishSearchResult[]; cachedAtMs: number }>();
const TINYFISH_CACHE_TTL_MS = 6 * 60_000; // 6 minutes cache
let lastTinyFishSearchAtMs = 0;
export const TINYFISH_MIN_INTERVAL_MS = 180_000; // 3 minutes interval (~20 calls/hr max)

/**
 * TinyFish Web Search with Dual-Key resolution:
 * 1. Checks TINYFISH_API_KEY (direct agent.tinyfish.ai API)
 * 2. Falls back automatically to MONID_API_KEY (api.monid.ai provider: tinyfish)
 * Throttled to ~20 requests/hour with 6-minute cache to guarantee quota is never exhausted.
 */
export async function searchWebWithTinyFish(
  query: string,
  recencyMinutes = 720
): Promise<TinyFishSearchResult[]> {
  if (!hasAnyTinyFishCapability() || Date.now() < tinyfishCooldownUntilMs) return [];

  const cleanQuery = query.trim();
  if (!cleanQuery) return [];

  const cached = tinyfishCache.get(cleanQuery);
  if (cached && Date.now() - cached.cachedAtMs < TINYFISH_CACHE_TTL_MS) {
    return cached.results;
  }

  if (Date.now() - lastTinyFishSearchAtMs < TINYFISH_MIN_INTERVAL_MS) {
    return cached?.results ?? [];
  }

  lastTinyFishSearchAtMs = Date.now();

  // Route 1: Direct TinyFish if TINYFISH_API_KEY is configured
  const directKey = getTinyFishDirectKey();
  if (directKey) {
    try {
      const searchUrl = `${TINYFISH_DIRECT_API_BASE}/search?query=${encodeURIComponent(cleanQuery)}&recency_minutes=${recencyMinutes}&domain_type=web`;
      const directRes = await fetch(searchUrl, {
        method: 'GET',
        headers: {
          'X-API-Key': directKey,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(12000),
      });

      if (directRes.ok) {
        const json = (await directRes.json()) as {
          results?: Array<{
            title?: string;
            url?: string;
            snippet?: string;
            site_name?: string;
            date?: string;
          }>;
        };

        if (Array.isArray(json.results)) {
          const results: TinyFishSearchResult[] = json.results.map((r) => ({
            title: r.title || '',
            url: r.url || '',
            snippet: r.snippet || '',
            siteName: r.site_name,
            date: r.date,
          }));
          if (tinyfishCache.size >= TINYFISH_CACHE_MAX_SIZE) {
            pruneExpiredMonidCaches();
            while (tinyfishCache.size >= TINYFISH_CACHE_MAX_SIZE) {
              const oldest = tinyfishCache.keys().next().value;
              if (!oldest) break;
              tinyfishCache.delete(oldest);
            }
          }
          tinyfishCache.set(cleanQuery, { results, cachedAtMs: Date.now() });
          return results;
        }
      }
    } catch {
      // Fallback to Monid below
    }
  }

  // TinyFish direct key only (do not route TinyFish traffic onto MONID_API_KEY)
  return cached?.results ?? [];
}

/**
 * TinyFish Web Fetcher with Dual-Key resolution:
 * 1. Checks TINYFISH_API_KEY (direct agent.tinyfish.ai API)
 * 2. Falls back automatically to MONID_API_KEY (api.monid.ai provider: tinyfish)
 * Renders pages in a real browser and extracts clean Markdown for token lore/whitepapers.
 */
export async function fetchWebPageWithTinyFish(
  urls: string[]
): Promise<Array<{ url: string; markdown: string; title?: string }>> {
  if (!hasAnyTinyFishCapability() || Date.now() < tinyfishCooldownUntilMs || urls.length === 0) {
    return [];
  }

  const validUrls = urls.filter((u) => typeof u === 'string' && u.startsWith('http')).slice(0, 5);
  if (validUrls.length === 0) return [];

  // Route 1: Direct TinyFish if TINYFISH_API_KEY is configured
  const directKey = getTinyFishDirectKey();
  if (directKey) {
    try {
      const directRes = await fetch(`${TINYFISH_DIRECT_API_BASE}/fetch`, {
        method: 'POST',
        headers: {
          'X-API-Key': directKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          urls: validUrls,
          format: 'markdown',
        }),
        signal: AbortSignal.timeout(20000),
      });

      if (directRes.ok) {
        const json = (await directRes.json()) as {
          results?: Array<{
            url?: string;
            text?: string;
            title?: string;
          }>;
        };

        if (Array.isArray(json.results)) {
          return json.results.map((r) => ({
            url: r.url || '',
            markdown: r.text || '',
            title: r.title,
          }));
        }
      }
    } catch {
      // Fallback to Monid below
    }
  }

  // TinyFish direct key only (do not route TinyFish traffic onto MONID_API_KEY)
  return [];
}

/**
 * Quick diagnostic test to verify Monid API key & connection health.
 */
export async function testMonidConnection(): Promise<{
  connected: boolean;
  handle?: string;
  followers?: number;
  latencyMs: number;
  inCooldown?: boolean;
  cooldownRemainingSec?: number;
  error?: string;
}> {
  if (isMonidInCooldown()) {
    return {
      connected: true,
      inCooldown: true,
      cooldownRemainingSec: getMonidCooldownRemainingSec(),
      latencyMs: 0,
    };
  }

  const start = Date.now();
  try {
    const profile = await fetchProfileWithMonid('solana');
    const latencyMs = Date.now() - start;
    if (profile && profile.username) {
      return {
        connected: true,
        handle: profile.username,
        followers: profile.followers,
        latencyMs,
      };
    }
    if (isMonidInCooldown()) {
      return {
        connected: true,
        inCooldown: true,
        cooldownRemainingSec: getMonidCooldownRemainingSec(),
        latencyMs,
      };
    }
    return {
      connected: false,
      latencyMs,
      error: 'Monid endpoint responded but returned no profile data',
    };
  } catch (err: unknown) {
    const latencyMs = Date.now() - start;
    return {
      connected: false,
      latencyMs,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

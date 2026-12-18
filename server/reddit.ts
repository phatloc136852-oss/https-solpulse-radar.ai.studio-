import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Isolated Monid Reddit client.
 * STRICTLY uses MONID_REDDIT_API_KEY (separate secondary Monid account)
 * and NEVER touches MONID_API_KEY or monid_budget.json.
 */

const MONID_API_BASE = 'https://api.monid.ai';
const TIMEOUT_MS = 30_000;
export const REDDIT_POLL_MIN_INTERVAL_MS = Math.max(
  10 * 60_000,
  (Number(process.env.REDDIT_POLL_MINUTES) || 22) * 60_000
);
const REDDIT_MANUAL_GUARD_MS = 60_000;
export const REDDIT_DAILY_BUDGET = Math.max(
  20,
  Number(process.env.REDDIT_DAILY_BUDGET) || 120
);
export const REDDIT_HOURLY_BUDGET = Math.max(
  4,
  Number(process.env.REDDIT_HOURLY_BUDGET) || 15
);
const REDDIT_BUDGET_PATH = path.resolve(process.cwd(), '.data', 'reddit_monid_budget.json');

export interface RedditMonidBudgetState {
  dayKey: string;
  keyFingerprint?: string;
  callsToday: number;
  error429CountToday: number;
  recentHourCallsMs: number[];
  cooldownUntilMs: number;
  lastCallAtMs: number;
  lastQueryCursor: number;
  last429AtMs: number;
  last429Reason: string | null;
}

export interface RedditSearchPost {
  id: string;
  title: string;
  text: string;
  subreddit: string;
  author: string;
  url: string;
  permalink: string;
  createdAtIso: string;
  score: number;
  numComments: number;
}

type RedditHuntPlan =
  | {
      mode: 'subreddit_posts';
      subreddit: string;
      sort: 'new' | 'hot';
      limit: number;
    }
  | {
      mode: 'search';
      query: string;
      postedWithin: 'day' | 'week';
      limit: number;
    };

const REDDIT_HUNT_PLANS: RedditHuntPlan[] = [
  { mode: 'subreddit_posts', subreddit: 'SolanaMemeCoins', sort: 'new', limit: 25 },
  { mode: 'subreddit_posts', subreddit: 'solana', sort: 'new', limit: 25 },
  { mode: 'subreddit_posts', subreddit: 'SolanaMemeCoins', sort: 'hot', limit: 25 },
  { mode: 'subreddit_posts', subreddit: 'CryptoMoonShots', sort: 'new', limit: 25 },
  { mode: 'search', query: 'pump.fun solana', postedWithin: 'week', limit: 10 },
];

const seenRedditPostIds = new Set<string>();

function computeRedditKeyFingerprint(): string {
  const key = process.env.MONID_REDDIT_API_KEY?.trim() || '';
  if (!key) return '';
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
}

function getUtcDayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function pruneHourCalls(list: unknown, nowMs: number): number[] {
  if (!Array.isArray(list)) return [];
  const cutoff = nowMs - 3_600_000;
  return list.filter(
    (ts): ts is number =>
      typeof ts === 'number' && Number.isFinite(ts) && ts > cutoff && ts <= nowMs + 60_000
  );
}

function createCleanBudgetState(today: string, keyFingerprint: string): RedditMonidBudgetState {
  return {
    dayKey: today,
    keyFingerprint,
    callsToday: 0,
    error429CountToday: 0,
    recentHourCallsMs: [],
    cooldownUntilMs: 0,
    lastCallAtMs: 0,
    lastQueryCursor: 0,
    last429AtMs: 0,
    last429Reason: null,
  };
}

function loadBudgetState(): RedditMonidBudgetState {
  const today = getUtcDayKey();
  const nowMs = Date.now();
  const currentFp = computeRedditKeyFingerprint();
  try {
    if (fs.existsSync(REDDIT_BUDGET_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(REDDIT_BUDGET_PATH, 'utf8')) as Partial<RedditMonidBudgetState>;
      const storedFp = typeof parsed.keyFingerprint === 'string' ? parsed.keyFingerprint : '';
      if (currentFp && storedFp && currentFp !== storedFp) {
        return createCleanBudgetState(today, currentFp);
      }
      const sameDay = parsed.dayKey === today;
      return {
        dayKey: today,
        keyFingerprint: currentFp || storedFp,
        callsToday: sameDay && typeof parsed.callsToday === 'number' ? parsed.callsToday : 0,
        error429CountToday:
          sameDay && typeof parsed.error429CountToday === 'number' ? parsed.error429CountToday : 0,
        recentHourCallsMs: sameDay ? pruneHourCalls(parsed.recentHourCallsMs, nowMs) : [],
        cooldownUntilMs:
          sameDay && typeof parsed.cooldownUntilMs === 'number' && parsed.cooldownUntilMs > nowMs
            ? Math.min(parsed.cooldownUntilMs, nowMs + 24 * 3_600_000)
            : 0,
        lastCallAtMs: typeof parsed.lastCallAtMs === 'number' ? parsed.lastCallAtMs : 0,
        lastQueryCursor: typeof parsed.lastQueryCursor === 'number' ? parsed.lastQueryCursor : 0,
        last429AtMs: sameDay && typeof parsed.last429AtMs === 'number' ? parsed.last429AtMs : 0,
        last429Reason: sameDay && typeof parsed.last429Reason === 'string' ? parsed.last429Reason : null,
      };
    }
  } catch {
    // fallback below
  }
  return createCleanBudgetState(today, currentFp);
}

let budgetSyncHook: ((state: RedditMonidBudgetState) => void) | null = null;
let redditBudgetState: RedditMonidBudgetState = loadBudgetState();

export function setRedditBudgetSyncHandler(cb: ((state: RedditMonidBudgetState) => void) | null): void {
  budgetSyncHook = cb;
}

function saveBudgetState(state: RedditMonidBudgetState, syncDb = true): void {
  try {
    const dir = path.dirname(REDDIT_BUDGET_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    state.recentHourCallsMs = pruneHourCalls(state.recentHourCallsMs, Date.now());
    const tmp = `${REDDIT_BUDGET_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, REDDIT_BUDGET_PATH);
  } catch {
    // Non-fatal persistence error
  }
  if (syncDb && budgetSyncHook) {
    try {
      budgetSyncHook({
        ...state,
        recentHourCallsMs: [...state.recentHourCallsMs],
      });
    } catch {
      // Ignore sync error
    }
  }
}

function refreshAndGetBudget(): RedditMonidBudgetState {
  const nowMs = Date.now();
  const today = getUtcDayKey();
  const currentFp = computeRedditKeyFingerprint();
  const storedFp = redditBudgetState.keyFingerprint || '';

  if (currentFp && storedFp && currentFp !== storedFp) {
    redditBudgetState = createCleanBudgetState(today, currentFp);
    saveBudgetState(redditBudgetState);
    return redditBudgetState;
  }
  if (currentFp && !storedFp) {
    redditBudgetState.keyFingerprint = currentFp;
  }
  if (redditBudgetState.dayKey !== today) {
    const prevCursor = redditBudgetState.lastQueryCursor;
    redditBudgetState = createCleanBudgetState(today, currentFp || storedFp);
    redditBudgetState.lastQueryCursor = prevCursor;
  }
  redditBudgetState.recentHourCallsMs = pruneHourCalls(redditBudgetState.recentHourCallsMs, nowMs);
  if (redditBudgetState.cooldownUntilMs > nowMs + 24 * 3_600_000) {
    redditBudgetState.cooldownUntilMs = nowMs + 24 * 3_600_000;
  }
  if (redditBudgetState.cooldownUntilMs > 0 && nowMs >= redditBudgetState.cooldownUntilMs) {
    redditBudgetState.cooldownUntilMs = 0;
  }
  return redditBudgetState;
}

export function hydrateRedditBudgetState(cloud: Partial<RedditMonidBudgetState> | null | undefined): void {
  if (!cloud || typeof cloud !== 'object') return;
  const nowMs = Date.now();
  const today = getUtcDayKey();
  const currentFp = computeRedditKeyFingerprint();
  const cloudFp = typeof cloud.keyFingerprint === 'string' ? cloud.keyFingerprint : '';

  if (cloud.dayKey !== today) return;
  if (currentFp && cloudFp && cloudFp !== currentFp) return;

  const local = refreshAndGetBudget();
  const mergedHourCalls = Array.from(
    new Set([...local.recentHourCallsMs, ...pruneHourCalls(cloud.recentHourCallsMs, nowMs)])
  ).sort((a, b) => a - b);

  const cloudCooldown =
    typeof cloud.cooldownUntilMs === 'number' && cloud.cooldownUntilMs > nowMs
      ? Math.min(cloud.cooldownUntilMs, nowMs + 24 * 3_600_000)
      : 0;

  redditBudgetState = {
    dayKey: today,
    keyFingerprint: currentFp || local.keyFingerprint || cloudFp,
    callsToday: Math.max(local.callsToday, Number(cloud.callsToday) || 0),
    error429CountToday: Math.max(local.error429CountToday, Number(cloud.error429CountToday) || 0),
    recentHourCallsMs: mergedHourCalls,
    cooldownUntilMs: Math.max(local.cooldownUntilMs, cloudCooldown),
    lastCallAtMs: Math.max(local.lastCallAtMs, Number(cloud.lastCallAtMs) || 0),
    lastQueryCursor: Math.max(local.lastQueryCursor, Number(cloud.lastQueryCursor) || 0),
    last429AtMs: Math.max(local.last429AtMs, Number(cloud.last429AtMs) || 0),
    last429Reason: local.last429Reason || (typeof cloud.last429Reason === 'string' ? cloud.last429Reason : null),
  };
  saveBudgetState(redditBudgetState, false);
}

export function hasRedditMonidApiKey(): boolean {
  return Boolean(process.env.MONID_REDDIT_API_KEY?.trim());
}

function getRedditMonidApiKey(): string {
  return process.env.MONID_REDDIT_API_KEY?.trim() || '';
}

export function getRedditQuotaStats() {
  const state = refreshAndGetBudget();
  const callsInHour = state.recentHourCallsMs.length;
  const cooldownRemainingSec = Math.max(0, Math.ceil((state.cooldownUntilMs - Date.now()) / 1000));
  const dailyExhausted = state.callsToday >= REDDIT_DAILY_BUDGET;
  const hourlyExhausted = callsInHour >= REDDIT_HOURLY_BUDGET;
  return {
    hasKey: hasRedditMonidApiKey(),
    callsToday: state.callsToday,
    dailyBudget: REDDIT_DAILY_BUDGET,
    callsInHour,
    hourlyBudget: REDDIT_HOURLY_BUDGET,
    error429Today: state.error429CountToday,
    inCooldown: cooldownRemainingSec > 0,
    cooldownRemainingSec,
    dailyExhausted,
    hourlyExhausted,
    lastCallAtMs: state.lastCallAtMs,
  };
}

export function getRedditTelemetryTarget(): string {
  if (!hasRedditMonidApiKey()) {
    return 'MONID_REDDIT_API_KEY · r/SolanaMemeCoins, r/solana';
  }
  const q = getRedditQuotaStats();
  const intervalMin = Math.round(REDDIT_POLL_MIN_INTERVAL_MS / 60_000);
  const waitMin =
    q.lastCallAtMs > 0
      ? Math.max(0, Math.ceil((REDDIT_POLL_MIN_INTERVAL_MS - (Date.now() - q.lastCallAtMs)) / 60_000))
      : 0;
  const tag = q.dailyExhausted
    ? 'Đủ quota ngày'
    : q.inCooldown
      ? `Cooldown ${Math.ceil(q.cooldownRemainingSec / 60)}p`
      : q.hourlyExhausted
        ? 'Chờ reset giờ'
        : waitMin > 0
          ? `Chờ ${waitMin}p`
          : 'Sẵn sàng quét';
  return `Reddit ${q.callsToday}/${q.dailyBudget}/ngày · ${q.callsInHour}/${q.hourlyBudget}/h · mỗi ${intervalMin}p · ${tag}`;
}

export function getRedditBlockStatusMessage(): string | null {
  const q = getRedditQuotaStats();
  if (!q.hasKey) return null;
  if (q.dailyExhausted) {
    return `Đã chạm giới hạn ngày Monid Reddit (${q.callsToday}/${q.dailyBudget} lượt).`;
  }
  if (q.inCooldown) {
    return `Monid Reddit đang tạm nghỉ ${Math.ceil(q.cooldownRemainingSec / 60)}p do HTTP 429.`;
  }
  if (q.hourlyExhausted) {
    return `Đã chạm ngưỡng ${q.callsInHour}/${q.hourlyBudget} lượt/giờ cho Reddit.`;
  }
  return null;
}

function normalizeRedditPosts(rawOutput: unknown, defaultSubreddit = 'solana'): RedditSearchPost[] {
  if (!rawOutput || typeof rawOutput !== 'object') return [];
  const obj = rawOutput as Record<string, unknown>;
  const listRaw = Array.isArray(rawOutput)
    ? rawOutput
    : Array.isArray(obj.posts)
      ? obj.posts
      : Array.isArray(obj.results)
        ? obj.results
        : Array.isArray(obj.data)
          ? obj.data
          : [];

  const posts: RedditSearchPost[] = [];
  for (const item of listRaw) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    const rawAuthor =
      typeof p.author === 'string'
        ? p.author
        : p.author && typeof p.author === 'object'
          ? String((p.author as Record<string, unknown>).username || (p.author as Record<string, unknown>).name || '')
          : '';
    const author = rawAuthor.replace(/^u\//i, '').trim() || 'redditor';
    const id = String(p.id || p.postId || p.name || '').trim();
    const title = String(p.title || '').trim();
    const text = String(p.selftext || p.body || p.text || p.snippet || '').trim();
    const subreddit = String(p.subreddit || p.subredditName || defaultSubreddit)
      .replace(/^r\//i, '')
      .trim();
    const permalinkRaw = String(p.permalink || p.url || '').trim();
    const permalink = permalinkRaw.startsWith('http')
      ? permalinkRaw
      : permalinkRaw.startsWith('/')
        ? `https://www.reddit.com${permalinkRaw}`
        : `https://www.reddit.com/r/${subreddit}`;

    let createdAtIso = new Date().toISOString();
    const createdRaw = p.createdAt || p.postedAt || p.created_at || p.created_utc || p.createdUtc;
    if (typeof createdRaw === 'number' && Number.isFinite(createdRaw)) {
      const ms = createdRaw < 10_000_000_000 ? createdRaw * 1000 : createdRaw;
      createdAtIso = new Date(ms).toISOString();
    } else if (typeof createdRaw === 'string' && Number.isFinite(Date.parse(createdRaw))) {
      createdAtIso = new Date(Date.parse(createdRaw)).toISOString();
    }

    const postId = id || crypto.createHash('sha1').update(`${title}|${permalink}`).digest('hex').slice(0, 14);
    posts.push({
      id: postId,
      title,
      text,
      subreddit,
      author,
      url: String(p.url || permalink),
      permalink,
      createdAtIso,
      score:
        typeof p.score === 'number'
          ? p.score
          : typeof p.likes === 'number'
            ? p.likes
            : typeof p.upvotes === 'number'
              ? p.upvotes
              : 0,
      numComments:
        typeof p.numComments === 'number'
          ? p.numComments
          : typeof p.comments === 'number'
            ? p.comments
            : 0,
    });
  }
  return posts;
}

export async function fetchRedditSolanaPosts(force = false): Promise<{
  posts: RedditSearchPost[];
  skipped?: boolean;
  needsKey?: boolean;
  error: string | null;
}> {
  const key = getRedditMonidApiKey();
  if (!key) {
    return {
      posts: [],
      needsKey: true,
      error: 'Chưa cấu hình MONID_REDDIT_API_KEY trong biến môi trường server',
    };
  }

  const nowMs = Date.now();
  const state = refreshAndGetBudget();
  if (
    nowMs < state.cooldownUntilMs ||
    state.callsToday >= REDDIT_DAILY_BUDGET ||
    state.recentHourCallsMs.length >= REDDIT_HOURLY_BUDGET
  ) {
    return { posts: [], skipped: true, error: null };
  }

  const elapsed = state.lastCallAtMs > 0 ? nowMs - state.lastCallAtMs : REDDIT_POLL_MIN_INTERVAL_MS;
  if (!force && elapsed < REDDIT_POLL_MIN_INTERVAL_MS) {
    return { posts: [], skipped: true, error: null };
  }
  if (force && state.lastCallAtMs > 0 && elapsed < REDDIT_MANUAL_GUARD_MS) {
    return { posts: [], skipped: true, error: null };
  }

  const plan = REDDIT_HUNT_PLANS[state.lastQueryCursor % REDDIT_HUNT_PLANS.length];
  state.lastQueryCursor = (state.lastQueryCursor + 1) % REDDIT_HUNT_PLANS.length;
  state.callsToday += 1;
  state.recentHourCallsMs.push(nowMs);
  state.lastCallAtMs = nowMs;
  saveBudgetState(state);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const endpoint =
      plan.mode === 'subreddit_posts' ? '/free/reddit/subreddit-posts' : '/free/reddit/search';
    const bodyPayload: Record<string, unknown> =
      plan.mode === 'subreddit_posts'
        ? {
            subreddit: plan.subreddit,
            sort: plan.sort,
            limit: Math.min(25, Math.max(1, plan.limit)),
          }
        : {
            query: plan.query,
            postedWithin: plan.postedWithin,
            limit: Math.min(10, Math.max(1, plan.limit)),
          };

    const res = await fetch(`${MONID_API_BASE}/v1/run`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        provider: 'sft',
        endpoint,
        input: {
          body: bodyPayload,
        },
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (res.status === 404) {
      return { posts: [], error: null };
    }

    if (res.status === 429) {
      const errText = await res.text().catch(() => '');
      let rawCooldownSec = 300;
      const match = errText.match(/retry after\s+(\d+)\s*s/i);
      if (match) rawCooldownSec = Number.parseInt(match[1], 10);
      const st = refreshAndGetBudget();
      st.error429CountToday += 1;
      const adj =
        rawCooldownSec > 60
          ? Math.min(24 * 3600, rawCooldownSec)
          : Math.min(1800, Math.max(180, rawCooldownSec));
      st.cooldownUntilMs = Date.now() + adj * 1000;
      st.last429AtMs = Date.now();
      st.last429Reason = errText.slice(0, 140) || `HTTP 429 (${adj}s)`;
      saveBudgetState(st);
      return { posts: [], skipped: true, error: null };
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return {
        posts: [],
        error: `Monid Reddit lỗi HTTP ${res.status}${errText ? `: ${errText.slice(0, 100)}` : ''}`,
      };
    }

    const json = (await res.json()) as { output?: unknown };
    const fallbackSub = plan.mode === 'subreddit_posts' ? plan.subreddit : 'solana';
    const rawPosts = normalizeRedditPosts(json.output, fallbackSub);
    const freshPosts: RedditSearchPost[] = [];
    for (const post of rawPosts) {
      if (seenRedditPostIds.has(post.id)) continue;
      if (seenRedditPostIds.size >= 1500) {
        const oldest = seenRedditPostIds.values().next().value;
        if (oldest) seenRedditPostIds.delete(oldest);
      }
      seenRedditPostIds.add(post.id);
      freshPosts.push(post);
    }

    return { posts: freshPosts, error: null };
  } catch (err: unknown) {
    clearTimeout(timer);
    return {
      posts: [],
      error: `Không kết nối được Monid Reddit (${err instanceof Error ? err.message : 'timeout'})`,
    };
  }
}
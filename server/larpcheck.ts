import type { LarpcheckVerdict, TokenLarpcheckStamp, TokenLarpcheckVerification } from '../src/shared/types.ts';

/**
 * Larpcheck Free Read-Only API v1 client (https://larpcheck.app/api/v1).
 * Uses ONLY free read endpoints (no credit consumption, no paid POST /checks):
 * - GET /me -> validates key and reads rate/plan status
 * - GET /checks -> discovers recently checked Solana coins rated REAL / LIKELY REAL / PARTLY REAL
 * - GET /coins/{address} -> fetches cached Anti-LARP verdict, score, headline, call, and stamps
 */

const LARPCHECK_API_BASE = 'https://larpcheck.app/api/v1';
const REQUEST_TIMEOUT_MS = 12_000;
const FEED_POLL_INTERVAL_MS = 12 * 60_000; // 12 minutes for GET /checks feed
const ME_POLL_INTERVAL_MS = 30 * 60_000; // 30 minutes for GET /me status
const MIN_REQUEST_GAP_MS = 1_200; // gentle spacing for fair-use rate limit
const CHECKED_CACHE_TTL_MS = 45 * 60_000; // 45 minutes if no freshUntil is returned
const UNCHECKED_CACHE_TTL_MS = 25 * 60_000; // 25 minutes before re-checking an UNCHECKED coin

const SOL_MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export interface LarpcheckFeedSignal {
  eventId: string;
  mint: string;
  symbolHint?: string;
  verdict: LarpcheckVerdict;
  score: number | null;
  headline: string | null;
  checkUrl: string;
  calledAtIso: string;
}

interface LarpcheckStampRaw {
  id?: unknown;
  word?: unknown;
  score?: unknown;
  line?: unknown;
}

interface LarpcheckRowRaw {
  id?: unknown;
  url?: unknown;
  input?: unknown;
  kind?: unknown;
  status?: unknown;
  created?: unknown;
  title?: unknown;
  verdict?: unknown;
  score?: unknown;
  total?: unknown;
  headline?: unknown;
  stamps?: unknown;
  call?: unknown;
  coin?: unknown;
  freshUntil?: unknown;
}

interface LarpcheckCoinRaw {
  address?: unknown;
  chain?: unknown;
  symbol?: unknown;
  name?: unknown;
  checked?: unknown;
  latest?: LarpcheckRowRaw | null;
  checks?: LarpcheckRowRaw[];
  page?: unknown;
}

let lastRequestAtMs = 0;
let lastFeedPollAtMs = 0;
let lastMePollAtMs = 0;
let rateCooldownUntilMs = 0;
let keyBlockedUntilMs = 0;
let lastErrorMsg: string | null = null;
let accountPlanLabel: string | null = null;
let accountRateLabel: string | null = null;
let freeReadsCount = 0;

const coinMemoryCache = new Map<string, { verification: TokenLarpcheckVerification; expiresAtMs: number }>();

export function hasLarpcheckApiKey(): boolean {
  return Boolean(process.env.LARPCHECK_API_KEY?.trim());
}

function getLarpcheckApiKey(): string {
  return process.env.LARPCHECK_API_KEY?.trim() || '';
}

export function getLarpcheckTelemetryTarget(): string {
  if (!hasLarpcheckApiKey()) {
    return 'LARPCHECK_API_KEY · Đọc Anti-LARP Free (Fair Use)';
  }
  const now = Date.now();
  if (now < keyBlockedUntilMs) {
    return 'LARPCHECK_API_KEY · Key không hợp lệ (401/403)';
  }
  if (now < rateCooldownUntilMs) {
    const waitSec = Math.max(1, Math.ceil((rateCooldownUntilMs - now) / 1000));
    return `Larpcheck Free · Chờ rate limit (${waitSec}s)`;
  }
  const planTag = accountPlanLabel ? ` (${accountPlanLabel})` : '';
  const rateTag = accountRateLabel ? ` · ${accountRateLabel}` : '';
  return `Larpcheck Free Read${planTag}${rateTag} · ${freeReadsCount} lượt đọc`;
}

export function getLarpcheckBlockStatusMessage(): string | null {
  if (!hasLarpcheckApiKey()) return null;
  const now = Date.now();
  if (now < keyBlockedUntilMs) {
    return lastErrorMsg || 'LARPCHECK_API_KEY không hợp lệ hoặc đã bị thu hồi.';
  }
  if (now < rateCooldownUntilMs) {
    const waitSec = Math.max(1, Math.ceil((rateCooldownUntilMs - now) / 1000));
    return `Larpcheck đang tạm nghỉ ${waitSec}s theo giới hạn Fair Use (429).`;
  }
  return null;
}

function normalizeVerdict(raw: unknown, checked: boolean): LarpcheckVerdict {
  if (!checked) return 'UNCHECKED';
  const str = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (
    str === 'REAL' ||
    str === 'LIKELY REAL' ||
    str === 'PARTLY REAL' ||
    str === 'UNCLEAR' ||
    str === 'LIKELY LARP' ||
    str === 'LARP' ||
    str === 'SCAM'
  ) {
    return str;
  }
  return 'UNCLEAR';
}

function parseStamps(raw: unknown): TokenLarpcheckStamp[] {
  if (!Array.isArray(raw)) return [];
  const out: TokenLarpcheckStamp[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const s = item as LarpcheckStampRaw;
    const word = typeof s.word === 'string' ? s.word.trim() : '';
    if (!word) continue;
    out.push({
      word,
      score: typeof s.score === 'number' && Number.isFinite(s.score) ? s.score : null,
      line: typeof s.line === 'string' && s.line.trim() ? s.line.trim() : null,
    });
  }
  return out.slice(0, 8);
}

async function larpcheckFetchJson<T>(
  endpointPath: string
): Promise<{
  ok: boolean;
  status: number;
  data: T | null;
  error: string | null;
  needsKey?: boolean;
  rateLimited?: boolean;
}> {
  const key = getLarpcheckApiKey();
  if (!key) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: 'Chưa cấu hình LARPCHECK_API_KEY trong biến môi trường server',
      needsKey: true,
    };
  }

  const now = Date.now();
  if (now < keyBlockedUntilMs) {
    return {
      ok: false,
      status: 401,
      data: null,
      error: lastErrorMsg || 'LARPCHECK_API_KEY không hợp lệ',
      needsKey: true,
    };
  }
  if (now < rateCooldownUntilMs) {
    return {
      ok: false,
      status: 429,
      data: null,
      error: getLarpcheckBlockStatusMessage(),
      rateLimited: true,
    };
  }

  const elapsed = now - lastRequestAtMs;
  if (elapsed < MIN_REQUEST_GAP_MS) {
    await new Promise((r) => setTimeout(r, MIN_REQUEST_GAP_MS - elapsed));
  }
  lastRequestAtMs = Date.now();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(`${LARPCHECK_API_BASE}${endpointPath}`, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${key}`,
        'User-Agent': 'SolPulseRadar/1.0',
      },
    });

    if (res.status === 401 || res.status === 403) {
      let msg = `Larpcheck API từ chối key (HTTP ${res.status})`;
      try {
        const body = (await res.json()) as { error?: string; code?: string };
        if (body?.error) msg = `Larpcheck: ${body.error}`;
      } catch {
        // ignore parse failure
      }
      keyBlockedUntilMs = Date.now() + 10 * 60_000;
      lastErrorMsg = msg;
      return { ok: false, status: res.status, data: null, error: msg, needsKey: true };
    }

    if (res.status === 429) {
      const retryAfterRaw = res.headers.get('retry-after');
      const retrySec = retryAfterRaw ? Number.parseInt(retryAfterRaw, 10) : NaN;
      const waitMs =
        Number.isFinite(retrySec) && retrySec > 0 ? Math.min(300, retrySec) * 1000 : 60_000;
      rateCooldownUntilMs = Date.now() + waitMs;
      const msg = `Larpcheck chạm giới hạn tốc độ (HTTP 429), chờ ${Math.round(waitMs / 1000)}s`;
      lastErrorMsg = msg;
      return { ok: false, status: 429, data: null, error: msg, rateLimited: true };
    }

    if (!res.ok) {
      let msg = `Larpcheck HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { error?: string };
        if (body?.error) msg = `Larpcheck: ${body.error}`;
      } catch {
        // ignore
      }
      lastErrorMsg = msg;
      return { ok: false, status: res.status, data: null, error: msg };
    }

    const data = (await res.json()) as T;
    freeReadsCount += 1;
    lastErrorMsg = null;
    return { ok: true, status: res.status, data, error: null };
  } catch (err) {
    const msg = err instanceof Error ? `Larpcheck lỗi kết nối: ${err.message}` : 'Larpcheck lỗi mạng';
    lastErrorMsg = msg;
    return { ok: false, status: 0, data: null, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLarpcheckMe(force = false): Promise<void> {
  if (!hasLarpcheckApiKey()) return;
  const now = Date.now();
  if (!force && lastMePollAtMs > 0 && now - lastMePollAtMs < ME_POLL_INTERVAL_MS) {
    return;
  }
  lastMePollAtMs = now;

  const res = await larpcheckFetchJson<Record<string, unknown>>('/me');
  if (!res.ok || !res.data || typeof res.data !== 'object') return;

  const planObj =
    typeof res.data.plan === 'string'
      ? res.data.plan
      : res.data.plan && typeof res.data.plan === 'object' && typeof (res.data.plan as Record<string, unknown>).name === 'string'
        ? String((res.data.plan as Record<string, unknown>).name)
        : null;
  if (planObj) {
    accountPlanLabel = planObj;
  } else {
    accountPlanLabel = 'Free';
  }

  const rateObj = res.data.rate;
  if (typeof rateObj === 'string' || typeof rateObj === 'number') {
    accountRateLabel = `${rateObj} req`;
  } else if (rateObj && typeof rateObj === 'object') {
    const r = rateObj as Record<string, unknown>;
    const limit = typeof r.limit === 'number' ? r.limit : typeof r.perMinute === 'number' ? r.perMinute : null;
    const rem = typeof r.remaining === 'number' ? r.remaining : null;
    if (limit !== null && rem !== null) {
      accountRateLabel = `${rem}/${limit} req`;
    } else if (limit !== null) {
      accountRateLabel = `${limit} req/p`;
    }
  }
}

export async function lookupTokenWithLarpcheck(
  mint: string,
  force = false
): Promise<{
  verification: TokenLarpcheckVerification | null;
  error: string | null;
  rateLimited?: boolean;
}> {
  if (!hasLarpcheckApiKey() || !SOL_MINT_RE.test(mint)) {
    return { verification: null, error: null };
  }

  const now = Date.now();
  const cached = coinMemoryCache.get(mint);
  if (!force && cached && now < cached.expiresAtMs) {
    return { verification: cached.verification, error: null };
  }

  const res = await larpcheckFetchJson<LarpcheckCoinRaw>(`/coins/${encodeURIComponent(mint)}`);
  if (!res.ok || !res.data) {
    return {
      verification: cached?.verification ?? null,
      error: res.error,
      rateLimited: res.rateLimited,
    };
  }

  const payload = res.data;
  const latest = payload.latest ?? (Array.isArray(payload.checks) ? payload.checks[0] : null) ?? null;
  const isChecked = Boolean(payload.checked && latest);
  const verdict = normalizeVerdict(latest?.verdict, isChecked);
  const score =
    isChecked && typeof latest?.score === 'number' && Number.isFinite(latest.score)
      ? Math.round(latest.score)
      : null;
  const total =
    isChecked && typeof latest?.total === 'number' && Number.isFinite(latest.total)
      ? Math.round(latest.total)
      : null;
  const freshUntil =
    latest && typeof latest.freshUntil === 'string' && latest.freshUntil.trim()
      ? latest.freshUntil.trim()
      : null;

  const verification: TokenLarpcheckVerification = {
    checked: isChecked,
    verdict,
    score,
    total,
    headline:
      isChecked && typeof latest?.headline === 'string' && latest.headline.trim()
        ? latest.headline.trim()
        : isChecked && typeof latest?.title === 'string' && latest.title.trim()
          ? latest.title.trim()
          : null,
    call:
      isChecked && typeof latest?.call === 'string' && latest.call.trim()
        ? latest.call.trim()
        : null,
    stamps: isChecked ? parseStamps(latest?.stamps) : [],
    url:
      (latest && typeof latest.url === 'string' && latest.url.trim()) ||
      (typeof payload.page === 'string' && payload.page.trim()) ||
      `https://larpcheck.app/coin/${mint}`,
    freshUntil,
    checkedAt: new Date().toISOString(),
  };

  let expiresAtMs = now + (isChecked ? CHECKED_CACHE_TTL_MS : UNCHECKED_CACHE_TTL_MS);
  if (freshUntil) {
    const parsedFresh = Date.parse(freshUntil);
    if (Number.isFinite(parsedFresh) && parsedFresh > now) {
      expiresAtMs = Math.min(parsedFresh, now + 6 * 60 * 60_000);
    }
  }

  if (coinMemoryCache.size >= 600) {
    const oldest = coinMemoryCache.keys().next().value;
    if (oldest) coinMemoryCache.delete(oldest);
  }
  coinMemoryCache.set(mint, { verification, expiresAtMs });

  return { verification, error: null };
}

export async function pollLarpcheckFeedDiscovery(force = false): Promise<{
  signals: LarpcheckFeedSignal[];
  error: string | null;
  needsKey?: boolean;
  skipped?: boolean;
}> {
  if (!hasLarpcheckApiKey()) {
    return {
      signals: [],
      error: 'Chưa cấu hình LARPCHECK_API_KEY trong biến môi trường server',
      needsKey: true,
    };
  }

  const now = Date.now();
  if (now < keyBlockedUntilMs || now < rateCooldownUntilMs) {
    return { signals: [], error: getLarpcheckBlockStatusMessage(), skipped: true };
  }

  if (!force && lastFeedPollAtMs > 0 && now - lastFeedPollAtMs < FEED_POLL_INTERVAL_MS) {
    return { signals: [], error: null, skipped: true };
  }

  lastFeedPollAtMs = now;
  await fetchLarpcheckMe(force);

  const res = await larpcheckFetchJson<{ rows?: LarpcheckRowRaw[]; checks?: LarpcheckRowRaw[] } | LarpcheckRowRaw[]>(
    '/checks'
  );
  if (!res.ok || !res.data) {
    return {
      signals: [],
      error: res.error,
      needsKey: res.needsKey,
      skipped: res.rateLimited,
    };
  }

  const rows: LarpcheckRowRaw[] = Array.isArray(res.data)
    ? res.data
    : Array.isArray(res.data.rows)
      ? res.data.rows
      : Array.isArray(res.data.checks)
        ? res.data.checks
        : [];

  const signals: LarpcheckFeedSignal[] = [];
  const seenMints = new Set<string>();

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (row.status !== 'done') continue;
    if (row.kind !== 'coin' && typeof row.coin !== 'string') continue;

    const mintRaw = typeof row.coin === 'string' ? row.coin.trim() : typeof row.input === 'string' ? row.input.trim() : '';
    if (!SOL_MINT_RE.test(mintRaw)) continue;
    if (seenMints.has(mintRaw)) continue;

    const verdict = normalizeVerdict(row.verdict, true);
    const score = typeof row.score === 'number' && Number.isFinite(row.score) ? Math.round(row.score) : null;

    // Only pull legitimate / non-LARP Solana coins into Radar discovery
    const isPromising =
      verdict === 'REAL' ||
      verdict === 'LIKELY REAL' ||
      (verdict === 'PARTLY REAL' && (score ?? 0) >= 60);
    if (!isPromising) continue;

    seenMints.add(mintRaw);
    const checkId = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : mintRaw;
    const checkUrl =
      typeof row.url === 'string' && row.url.trim()
        ? row.url.trim()
        : `https://larpcheck.app/coin/${mintRaw}`;

    const headline =
      typeof row.headline === 'string' && row.headline.trim()
        ? row.headline.trim()
        : typeof row.title === 'string' && row.title.trim()
          ? row.title.trim()
          : null;

    const callLine = typeof row.call === 'string' && row.call.trim() ? row.call.trim() : null;

    // Prime coin cache from feed row so Radar doesn't need an extra GET /coins call right away
    if (!coinMemoryCache.has(mintRaw)) {
      coinMemoryCache.set(mintRaw, {
        verification: {
          checked: true,
          verdict,
          score,
          total: typeof row.total === 'number' && Number.isFinite(row.total) ? Math.round(row.total) : null,
          headline,
          call: callLine,
          stamps: parseStamps(row.stamps),
          url: checkUrl,
          freshUntil: typeof row.freshUntil === 'string' ? row.freshUntil : null,
          checkedAt: new Date().toISOString(),
        },
        expiresAtMs: Date.now() + CHECKED_CACHE_TTL_MS,
      });
    }

    signals.push({
      eventId: `larpcheck-${checkId}`,
      mint: mintRaw,
      verdict,
      score,
      headline: headline || callLine || `Larpcheck ${verdict}`,
      checkUrl,
      calledAtIso:
        typeof row.created === 'string' && Number.isFinite(Date.parse(row.created))
          ? row.created
          : new Date().toISOString(),
    });
  }

  return { signals, error: null };
}

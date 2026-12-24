import type {
  LarpcheckTier,
  LarpcheckVerdict,
  TokenLarpcheckStamp,
  TokenLarpcheckVerification,
} from '../src/shared/types.ts';

/**
 * Larpcheck Free Read-Only API v1 client (https://larpcheck.app/api/v1).
 * Uses ONLY free read endpoints (0 credit consumption, no paid POST /checks):
 * - GET /me -> validates key and reads rate/plan status
 * - GET /checks -> discovers recently checked Solana coins AND caches both clean & scam verdicts
 * - GET /coins/{address} -> fetches Narrative (story), Holder (coin fairness), Total score & stamps
 * - GET /holders/{address} -> free summary panel for Insider % on high-priority (>=4 gate) tokens
 */

const LARPCHECK_API_BASE = 'https://larpcheck.app/api/v1';
const REQUEST_TIMEOUT_MS = 12_000;
const FEED_POLL_INTERVAL_MS = Math.max(
  3 * 60_000,
  (Number(process.env.LARPCHECK_FEED_INTERVAL_MINUTES) || 6) * 60_000
); // Default 6 minutes (~240 calls/day), lightweight & fair-use safe
const ME_POLL_INTERVAL_MS = 30 * 60_000;
const MIN_REQUEST_GAP_MS = 1_200;
const CHECKED_CACHE_TTL_MS = 45 * 60_000;
const UNCHECKED_CACHE_TTL_MS = 25 * 60_000;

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
  verification: TokenLarpcheckVerification;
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

export function getCachedLarpcheckVerification(mint: string): TokenLarpcheckVerification | null {
  const hit = coinMemoryCache.get(mint);
  if (!hit || Date.now() >= hit.expiresAtMs) return null;
  return hit.verification;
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
    const id = typeof s.id === 'string' && s.id.trim() ? s.id.trim().toLowerCase() : null;
    out.push({
      id,
      word: word.toUpperCase(),
      score: typeof s.score === 'number' && Number.isFinite(s.score) ? Math.round(s.score) : null,
      line:
        typeof s.line === 'string' && s.line.trim()
          ? s.line.trim().slice(0, 140)
          : null,
    });
  }
  // Keep payload compact for Render outbound bandwidth (prioritize story & coin stamps)
  return out.slice(0, 4);
}

export function computeLarpcheckTier(input: {
  checked: boolean;
  verdict: LarpcheckVerdict;
  score: number | null;
  coinWord?: string | null;
  coinScore?: number | null;
  insiderPct?: number | null;
  total: number | null;
}): LarpcheckTier {
  if (!input.checked) return 'unchecked';

  const v = input.verdict;
  const cw = (input.coinWord || '').toUpperCase();

  if (
    v === 'LARP' ||
    v === 'LIKELY LARP' ||
    v === 'SCAM' ||
    cw === 'RIGGED' ||
    (input.total !== null && input.total < 40) ||
    (typeof input.insiderPct === 'number' && input.insiderPct >= 20)
  ) {
    return 'danger';
  }

  const narrativeStrong =
    v === 'REAL' || v === 'LIKELY REAL' || (input.score !== null && input.score >= 60);
  const holderOk =
    cw === 'OK' ||
    (input.coinScore !== null && input.coinScore !== undefined && input.coinScore >= 60) ||
    (!cw && (input.total ?? input.score ?? 0) >= 65);
  const insiderSafe =
    input.insiderPct === null || input.insiderPct === undefined || input.insiderPct < 10;

  if (narrativeStrong && holderOk && insiderSafe) {
    return 'clean';
  }

  return 'caution';
}

function buildVerificationFromRow(params: {
  checked: boolean;
  row: LarpcheckRowRaw | null;
  pageUrl: string;
  insiderPct?: number | null;
}): TokenLarpcheckVerification {
  const { checked, row, pageUrl, insiderPct = null } = params;
  const stamps = checked ? parseStamps(row?.stamps) : [];
  const storyStamp = stamps.find((s) => s.id === 'story') ?? null;
  const coinStamp = stamps.find((s) => s.id === 'coin') ?? null;

  const verdict = normalizeVerdict(row?.verdict ?? storyStamp?.word, checked);
  const scoreRaw =
    typeof row?.score === 'number' && Number.isFinite(row.score)
      ? Math.round(row.score)
      : storyStamp?.score ?? null;
  const totalRaw =
    typeof row?.total === 'number' && Number.isFinite(row.total)
      ? Math.round(row.total)
      : null;

  const coinWord = coinStamp?.word ?? null;
  const coinScore = coinStamp?.score ?? null;
  const freshUntil =
    row && typeof row.freshUntil === 'string' && row.freshUntil.trim()
      ? row.freshUntil.trim()
      : null;

  const tier = computeLarpcheckTier({
    checked,
    verdict,
    score: scoreRaw,
    coinWord,
    coinScore,
    insiderPct,
    total: totalRaw,
  });

  const rawHeadline =
    checked && typeof row?.headline === 'string' && row.headline.trim()
      ? row.headline.trim()
      : checked && typeof row?.title === 'string' && row.title.trim()
        ? row.title.trim()
        : null;
  const rawCall =
    checked && typeof row?.call === 'string' && row.call.trim() ? row.call.trim() : null;

  return {
    checked,
    verdict,
    score: scoreRaw,
    coinWord,
    coinScore,
    insiderPct,
    total: totalRaw,
    tier,
    headline: rawHeadline ? rawHeadline.slice(0, 140) : null,
    call: rawCall ? rawCall.slice(0, 140) : null,
    stamps,
    url: (row && typeof row.url === 'string' && row.url.trim()) || pageUrl,
    freshUntil,
    checkedAt: new Date().toISOString(),
  };
}

function extractInsiderPctFromHolderPanel(obj: unknown): number | null {
  if (!obj || typeof obj !== 'object') return null;
  const queue: unknown[] = [obj];
  const visited = new Set<unknown>();
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || visited.has(cur)) continue;
    visited.add(cur);
    const rec = cur as Record<string, unknown>;
    for (const key of [
      'insiderPct',
      'insidersPct',
      'insider_pct',
      'insiders_pct',
      'insiderPercentage',
      'insidersPercentage',
      'insiderSharePct',
      'insidersHoldPct',
    ]) {
      const val = rec[key];
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 100) {
        return Number(val.toFixed(1));
      }
    }
    if (rec.insiders && typeof rec.insiders === 'object') {
      const ins = rec.insiders as Record<string, unknown>;
      for (const k of ['pct', 'percent', 'percentage', 'share']) {
        const val = ins[k];
        if (typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 100) {
          return Number(val.toFixed(1));
        }
      }
    }
    for (const v of Object.values(rec)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        queue.push(v);
      }
    }
  }
  return null;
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
      : res.data.plan &&
          typeof res.data.plan === 'object' &&
          typeof (res.data.plan as Record<string, unknown>).name === 'string'
        ? String((res.data.plan as Record<string, unknown>).name)
        : null;
  accountPlanLabel = planObj || 'Free';

  const rateObj = res.data.rate;
  if (typeof rateObj === 'string' || typeof rateObj === 'number') {
    accountRateLabel = `${rateObj} req`;
  } else if (rateObj && typeof rateObj === 'object') {
    const r = rateObj as Record<string, unknown>;
    const limit =
      typeof r.limit === 'number'
        ? r.limit
        : typeof r.perMinute === 'number'
          ? r.perMinute
          : null;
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
  force = false,
  includeHolders = false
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
  if (
    !force &&
    cached &&
    now < cached.expiresAtMs &&
    (!includeHolders || cached.verification.insiderPct !== undefined)
  ) {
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
  const latest =
    payload.latest ?? (Array.isArray(payload.checks) ? payload.checks[0] : null) ?? null;
  const isChecked = Boolean(payload.checked && latest);
  const pageUrl =
    (typeof payload.page === 'string' && payload.page.trim()) ||
    `https://larpcheck.app/coin/${mint}`;

  let insiderPct: number | null = cached?.verification.insiderPct ?? null;
  if (includeHolders && isChecked) {
    const holderRes = await larpcheckFetchJson<Record<string, unknown>>(
      `/holders/${encodeURIComponent(mint)}`
    );
    if (holderRes.ok && holderRes.data) {
      insiderPct = extractInsiderPctFromHolderPanel(holderRes.data);
    }
  }

  const verification = buildVerificationFromRow({
    checked: isChecked,
    row: latest,
    pageUrl,
    insiderPct,
  });

  let expiresAtMs = now + (isChecked ? CHECKED_CACHE_TTL_MS : UNCHECKED_CACHE_TTL_MS);
  if (verification.freshUntil) {
    const parsedFresh = Date.parse(verification.freshUntil);
    if (Number.isFinite(parsedFresh) && parsedFresh > now) {
      expiresAtMs = Math.min(parsedFresh, now + 6 * 60 * 60_000);
    }
  }

  if (coinMemoryCache.size >= 800) {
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

  const res = await larpcheckFetchJson<
    { rows?: LarpcheckRowRaw[]; checks?: LarpcheckRowRaw[] } | LarpcheckRowRaw[]
  >('/checks');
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

    const mintRaw =
      typeof row.coin === 'string'
        ? row.coin.trim()
        : typeof row.input === 'string'
          ? row.input.trim()
          : '';
    if (!SOL_MINT_RE.test(mintRaw)) continue;
    if (seenMints.has(mintRaw)) continue;
    seenMints.add(mintRaw);

    const checkUrl =
      typeof row.url === 'string' && row.url.trim()
        ? row.url.trim()
        : `https://larpcheck.app/coin/${mintRaw}`;

    const verification = buildVerificationFromRow({
      checked: true,
      row,
      pageUrl: checkUrl,
    });

    // Cache ALL rows (both clean and LARP/SCAM/RIGGED) so other hunters immediately see danger flags with 0 extra API calls
    if (coinMemoryCache.size >= 800) {
      const oldest = coinMemoryCache.keys().next().value;
      if (oldest) coinMemoryCache.delete(oldest);
    }
    coinMemoryCache.set(mintRaw, {
      verification,
      expiresAtMs: Date.now() + CHECKED_CACHE_TTL_MS,
    });

    // Only emit clean/promising coins into Radar discovery (never seed LARP/SCAM/RIGGED from feed)
    const isPromising =
      verification.tier === 'clean' ||
      verification.verdict === 'REAL' ||
      verification.verdict === 'LIKELY REAL' ||
      (verification.verdict === 'PARTLY REAL' && (verification.score ?? 0) >= 60);

    if (!isPromising || verification.tier === 'danger') continue;

    const checkId = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : mintRaw;

    signals.push({
      eventId: `larpcheck-${checkId}`,
      mint: mintRaw,
      verdict: verification.verdict,
      score: verification.score,
      headline:
        verification.headline ||
        verification.call ||
        `Larpcheck ${verification.verdict}`,
      checkUrl,
      calledAtIso:
        typeof row.created === 'string' && Number.isFinite(Date.parse(row.created))
          ? row.created
          : new Date().toISOString(),
      verification,
    });
  }

  return { signals, error: null };
}

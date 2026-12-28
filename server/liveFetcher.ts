import type { KolProfile, MonitoredToken, XCallPost } from '../src/shared/types.ts';
import {
  fetchProfileWithMonid,
  fetchWebPageWithTinyFish,
  hasAnyTinyFishCapability,
  hasMonidApiKey,
} from './monid.ts';
import {
  fetchSocialScanHoldersFallback,
  fetchSocialScanTokensFallback,
  hasSocialScanApiKey,
  pruneExpiredSocialScanCaches,
} from './socialscan.ts';

const REQUEST_TIMEOUT_MS = 12_000;
const DEX_MIN_GAP_MS = 280;
let dexQueueTail: Promise<void> = Promise.resolve();
let lastDexRequestAtMs = 0;
let dexCooldownUntilMs = 0;

function enqueueDexScreener<T>(fn: () => Promise<T>): Promise<T> {
  const run = dexQueueTail.then(async () => {
    const now = Date.now();
    if (now < dexCooldownUntilMs) {
      await new Promise((r) => setTimeout(r, Math.min(5000, dexCooldownUntilMs - now)));
    }
    const elapsed = Date.now() - lastDexRequestAtMs;
    if (elapsed < DEX_MIN_GAP_MS) {
      await new Promise((r) => setTimeout(r, DEX_MIN_GAP_MS - elapsed));
    }
    lastDexRequestAtMs = Date.now();
    return fn();
  });
  dexQueueTail = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function fetchJsonWithTimeout<T>(url: string): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'SolPulseRadar/1.0',
        Accept: 'application/json',
      },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchDexScreenerJson<T>(url: string, retries = 1): Promise<T | null> {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const outcome = await enqueueDexScreener(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const res = await fetch(url, {
          signal: controller.signal,
          headers: {
            'User-Agent': 'SolPulseRadar/1.0',
            Accept: 'application/json',
          },
        });
        if (res.status === 429) {
          const retryAfter = Number.parseInt(res.headers.get('retry-after') || '', 10);
          const backoffMs =
            Number.isFinite(retryAfter) && retryAfter > 0
              ? Math.min(15_000, retryAfter * 1000)
              : 4_000;
          dexCooldownUntilMs = Math.max(dexCooldownUntilMs, Date.now() + backoffMs);
          return { retryable: true, data: null as T | null };
        }
        if (res.status >= 500) {
          return { retryable: true, data: null as T | null };
        }
        if (!res.ok) {
          return { retryable: false, data: null as T | null };
        }
        const data = (await res.json()) as T;
        return { retryable: false, data };
      } catch {
        return { retryable: true, data: null as T | null };
      } finally {
        clearTimeout(timer);
      }
    });

    if (outcome.data !== null) return outcome.data;
    if (!outcome.retryable || attempt >= retries) return null;
    await new Promise((r) => setTimeout(r, 900));
  }
  return null;
}

export interface DexPair {
  chainId: string;
  dexId?: string;
  url?: string;
  pairAddress?: string;
  baseToken?: {
    address?: string;
    name?: string;
    symbol?: string;
  };
  priceUsd?: string;
  txns?: {
    m5?: { buys?: number; sells?: number };
    h1?: { buys?: number; sells?: number };
    h24?: { buys?: number; sells?: number };
  };
  volume?: {
    h24?: number;
  };
  priceChange?: {
    m5?: number;
    h1?: number;
    h24?: number;
  };
  liquidity?: {
    usd?: number;
  };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
  info?: {
    imageUrl?: string;
    websites?: Array<{ label?: string; url?: string }>;
    socials?: Array<{ type?: string; url?: string }>;
  };
}

export function computeTokenBuySellRatio(
  token: Pick<MonitoredToken, 'buys5m' | 'sells5m' | 'buys1h' | 'sells1h' | 'buys24h' | 'sells24h'>
): number | null {
  const b5 = token.buys5m;
  const s5 = token.sells5m;
  if (typeof b5 === 'number' && typeof s5 === 'number' && b5 + s5 >= 5) {
    if (s5 > 0) return Number((b5 / s5).toFixed(2));
    if (b5 >= 3) return 3.0;
  }
  const b1 = token.buys1h;
  const s1 = token.sells1h;
  if (typeof b1 === 'number' && typeof s1 === 'number' && b1 + s1 >= 8) {
    if (s1 > 0) return Number((b1 / s1).toFixed(2));
    if (b1 >= 5) return 3.0;
  }
  if (typeof token.buys24h === 'number' && typeof token.sells24h === 'number' && token.sells24h > 0) {
    return Number((token.buys24h / token.sells24h).toFixed(2));
  }
  return null;
}

export async function fetchDexScreenerBatch(
  mints: string[],
  options?: { allowSocialScanFallback?: boolean }
): Promise<Map<string, DexPair>> {
  const result = new Map<string, DexPair>();
  const chunkSize = 30;

  for (let i = 0; i < mints.length; i += chunkSize) {
    const chunk = mints.slice(i, i + chunkSize);
    const url = `https://api.dexscreener.com/tokens/v1/solana/${chunk.join(',')}`;
    const pairs = await fetchDexScreenerJson<DexPair[]>(url);
    if (!Array.isArray(pairs)) continue;

    for (const pair of pairs) {
      if (pair.chainId !== 'solana' || !pair.baseToken?.address) continue;
      const addr = pair.baseToken.address;
      const existing = result.get(addr);
      const pairLiq = pair.liquidity?.usd ?? 0;
      const existingLiq = existing?.liquidity?.usd ?? -1;
      if (!existing || pairLiq > existingLiq) {
        result.set(addr, pair);
      }
    }
  }

  // Fallback to SocialScan /v1/tokens ONLY when explicitly enabled (monitored radar scans, not raw scrapes)
  const missingMints = options?.allowSocialScanFallback
    ? mints.filter((m) => !result.has(m))
    : [];
  if (missingMints.length > 0 && hasSocialScanApiKey()) {
    try {
      const ssMap = await fetchSocialScanTokensFallback(missingMints);
      for (const [addr, snap] of ssMap.entries()) {
        if (result.has(addr)) continue;
        result.set(addr, {
          chainId: 'solana',
          dexId: snap.dexId ?? 'socialscan',
          url: `https://dexscreener.com/solana/${addr}`,
          pairAddress: snap.pairAddress ?? undefined,
          baseToken: {
            address: addr,
            name: snap.name ?? undefined,
            symbol: snap.symbol ?? undefined,
          },
          priceUsd: snap.priceUsd !== null ? String(snap.priceUsd) : undefined,
          txns: {
            m5: {
              buys: snap.buys5m ?? undefined,
              sells: snap.sells5m ?? undefined,
            },
            h1: {
              buys: snap.buys1h ?? undefined,
              sells: snap.sells1h ?? undefined,
            },
            h24: {
              buys: snap.buys24h ?? undefined,
              sells: snap.sells24h ?? undefined,
            },
          },
          volume: snap.volume24h !== null ? { h24: snap.volume24h } : undefined,
          priceChange: {
            m5: snap.priceChange5m ?? undefined,
            h1: snap.priceChange1h ?? undefined,
            h24: snap.priceChange24h ?? undefined,
          },
          liquidity: snap.liquidityUsd !== null ? { usd: snap.liquidityUsd } : undefined,
          fdv: snap.fdv ?? undefined,
          marketCap: snap.marketCap ?? undefined,
          pairCreatedAt: snap.pairCreatedAt ?? undefined,
          info:
            snap.imageUrl || snap.websiteUrl
              ? {
                  imageUrl: snap.imageUrl ?? undefined,
                  websites: snap.websiteUrl ? [{ label: 'Website', url: snap.websiteUrl }] : undefined,
                }
              : undefined,
        });
      }
    } catch {
      // Non-fatal fallback error
    }
  }

  return result;
}

export function applyDexPairToToken(token: MonitoredToken, pair: DexPair | undefined): MonitoredToken {
  if (!pair) return token;
  const mc = pair.marketCap ?? pair.fdv ?? null;
  const lp = pair.liquidity?.usd ?? null;
  const created = pair.pairCreatedAt ?? null;
  const liveAgeMinutes = created !== null ? Math.max(0, (Date.now() - created) / 60_000) : token.liveAgeMinutes;
  const priceUsd = pair.priceUsd ? Number.parseFloat(pair.priceUsd) : token.priceUsd;
  const websiteUrl = pair.info?.websites?.[0]?.url || token.websiteUrl || null;

  return {
    ...token,
    name: pair.baseToken?.name || token.name,
    symbol: pair.baseToken?.symbol || token.symbol,
    imageUrl: pair.info?.imageUrl || token.imageUrl,
    dexUrl: pair.url || token.dexUrl,
    dexId: pair.dexId || token.dexId,
    priceUsd: Number.isFinite(priceUsd) ? priceUsd : token.priceUsd,
    priceChange5m: pair.priceChange?.m5 ?? token.priceChange5m,
    priceChange1h: pair.priceChange?.h1 ?? token.priceChange1h,
    priceChange24h: pair.priceChange?.h24 ?? token.priceChange24h,
    volume24h: pair.volume?.h24 ?? token.volume24h,
    buys5m: pair.txns?.m5?.buys ?? token.buys5m ?? null,
    sells5m: pair.txns?.m5?.sells ?? token.sells5m ?? null,
    buys1h: pair.txns?.h1?.buys ?? token.buys1h ?? null,
    sells1h: pair.txns?.h1?.sells ?? token.sells1h ?? null,
    buys24h: pair.txns?.h24?.buys ?? token.buys24h,
    sells24h: pair.txns?.h24?.sells ?? token.sells24h,
    liveMc: mc !== null && Number.isFinite(mc) ? mc : token.liveMc,
    liveLp: lp !== null && Number.isFinite(lp) ? lp : token.liveLp,
    pairCreatedAt: created ?? token.pairCreatedAt,
    liveAgeMinutes,
    websiteUrl,
    websiteLore: token.websiteLore ?? null,
    lastUpdatedAt: new Date().toISOString(),
  };
}

const WEBSITE_LORE_CACHE_TTL_MS = 60 * 60_000;
const WEBSITE_LORE_CACHE_MAX_SIZE = 250;
const websiteLoreCache = new Map<string, { lore: string; cachedAtMs: number }>();

export interface TokenHoldersAndRisk {
  holders: number | null;
  holdersSource: 'rugcheck' | 'geckoterminal' | 'socialscan' | null;
  top10Pct: number | null;
  lpLockedPct: number | null;
  rugScore: number | null;
  imageUrl: string | null;
}

const HOLDERS_RISK_CACHE_TTL_MS = 8 * 60_000;
const HOLDERS_RISK_MISS_TTL_MS = 2 * 60_000;
const HOLDERS_RISK_CACHE_MAX_SIZE = 400;
const holdersRiskCache = new Map<
  string,
  { data: TokenHoldersAndRisk; cachedAtMs: number; ttlMs: number }
>();

export function pruneExpiredLiveFetcherCaches(nowMs = Date.now()): void {
  for (const [k, v] of websiteLoreCache.entries()) {
    if (nowMs - v.cachedAtMs >= WEBSITE_LORE_CACHE_TTL_MS) {
      websiteLoreCache.delete(k);
    }
  }
  for (const [k, v] of holdersRiskCache.entries()) {
    if (nowMs - v.cachedAtMs >= v.ttlMs) {
      holdersRiskCache.delete(k);
    }
  }
  pruneExpiredSocialScanCaches(nowMs);
}

/**
 * Uses TinyFetch (direct TinyFish or Monid fallback) to extract clean Markdown lore from the token's official site.
 */
export async function fetchTokenWebsiteLore(
  mint: string,
  websiteUrl: string
): Promise<string | null> {
  if (!websiteUrl || !websiteUrl.startsWith('http') || !hasAnyTinyFishCapability()) return null;

  const cached = websiteLoreCache.get(mint);
  if (cached && Date.now() - cached.cachedAtMs < WEBSITE_LORE_CACHE_TTL_MS) {
    return cached.lore;
  }

  try {
    const pages = await fetchWebPageWithTinyFish([websiteUrl]);
    if (!pages || pages.length === 0 || !pages[0].markdown) return null;

    const clean = pages[0].markdown
      .replace(/[#*`_\[\]()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 360);

    if (clean.length > 20) {
      if (websiteLoreCache.size >= WEBSITE_LORE_CACHE_MAX_SIZE) {
        pruneExpiredLiveFetcherCaches();
        while (websiteLoreCache.size >= WEBSITE_LORE_CACHE_MAX_SIZE) {
          const oldest = websiteLoreCache.keys().next().value;
          if (!oldest) break;
          websiteLoreCache.delete(oldest);
        }
      }
      websiteLoreCache.set(mint, { lore: clean, cachedAtMs: Date.now() });
      return clean;
    }
  } catch {
    // Non-fatal lore fetch
  }
  return null;
}

interface RugCheckKnownAccount {
  name?: string;
  type?: string;
}

interface RugCheckTopHolder {
  address?: string;
  owner?: string;
  pct?: number;
  insider?: boolean;
}

interface RugCheckMarket {
  pubkey?: string;
  marketType?: string;
  liquidityA?: string;
  liquidityB?: string;
  lp?: { lpLockedPct?: number };
}

interface RugCheckReport {
  totalHolders?: number;
  score?: number;
  lpLockedPct?: number;
  topHolders?: RugCheckTopHolder[];
  knownAccounts?: Record<string, RugCheckKnownAccount>;
  markets?: RugCheckMarket[];
}

const KNOWN_POOL_OR_BURN_ADDRESSES = new Set<string>([
  '11111111111111111111111111111111',
  '1nc1nerator11111111111111111111111111111111',
  '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1', // Raydium Authority V4
  'GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL', // Raydium Vault Authority #2
  '2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c', // Lifinity / AMM authority
]);

const EXCLUDED_KNOWN_ACCOUNT_TYPES = new Set<string>([
  'AMM',
  'LP',
  'POOL',
  'LIQUIDITY_POOL',
  'BONDING_CURVE',
  'BURN',
]);

function isExcludedKnownAccount(meta: RugCheckKnownAccount | undefined): boolean {
  if (!meta) return false;
  const typeUpper = typeof meta.type === 'string' ? meta.type.trim().toUpperCase() : '';
  if (typeUpper) {
    if (EXCLUDED_KNOWN_ACCOUNT_TYPES.has(typeUpper)) return true;
    if (typeUpper === 'CREATOR' || typeUpper === 'INSIDER' || typeUpper === 'LOCKER') {
      return false;
    }
  }
  const name = typeof meta.name === 'string' ? meta.name.trim() : '';
  if (!name) return false;
  return (
    /\b(amm|liquidity\s*pool|dlmm|clmm|cpmm|whirlpool|bonding\s*curve|burn)\b/i.test(name) ||
    /^(pump\s*fun|raydium|meteora|orca)(\s+amm|\s+pool)?$/i.test(name)
  );
}

function buildExcludedTopHolderAddresses(rug: RugCheckReport | null | undefined): Set<string> {
  const excluded = new Set<string>(KNOWN_POOL_OR_BURN_ADDRESSES);
  if (!rug) return excluded;

  if (Array.isArray(rug.markets)) {
    for (const m of rug.markets) {
      if (typeof m?.pubkey === 'string' && m.pubkey) excluded.add(m.pubkey);
      if (typeof m?.liquidityA === 'string' && m.liquidityA) excluded.add(m.liquidityA);
      if (typeof m?.liquidityB === 'string' && m.liquidityB) excluded.add(m.liquidityB);
    }
  }

  if (rug.knownAccounts && typeof rug.knownAccounts === 'object') {
    for (const [addr, meta] of Object.entries(rug.knownAccounts)) {
      if (addr && isExcludedKnownAccount(meta)) {
        excluded.add(addr);
      }
    }
  }

  return excluded;
}

interface GeckoTokenInfo {
  data?: {
    attributes?: {
      image_url?: string;
      holders?: {
        count?: number;
        distribution_percentage?: {
          top_10?: string;
        };
      };
    };
  };
}

export async function fetchTokenHoldersAndRisk(mint: string): Promise<TokenHoldersAndRisk> {
  const nowMs = Date.now();
  const cached = holdersRiskCache.get(mint);
  if (cached && nowMs - cached.cachedAtMs < cached.ttlMs) {
    return cached.data;
  }

  const rug = await fetchJsonWithTimeout<RugCheckReport>(
    `https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report`
  );

  let holders: number | null =
    typeof rug?.totalHolders === 'number' && Number.isFinite(rug.totalHolders) ? rug.totalHolders : null;
  let holdersSource: 'rugcheck' | 'geckoterminal' | 'socialscan' | null =
    holders !== null ? 'rugcheck' : null;
  let top10Pct: number | null = null;
  let lpLockedPct: number | null =
    typeof rug?.lpLockedPct === 'number' ? rug.lpLockedPct : null;

  if (lpLockedPct === null && Array.isArray(rug?.markets) && rug.markets.length > 0) {
    const locked = rug.markets[0]?.lp?.lpLockedPct;
    if (typeof locked === 'number') lpLockedPct = locked;
  }

  if (Array.isArray(rug?.topHolders) && rug.topHolders.length > 0) {
    const excludedAddresses = buildExcludedTopHolderAddresses(rug);
    const nonPoolHolders = rug.topHolders.filter((h) => {
      if (h.address && excludedAddresses.has(h.address)) return false;
      if (h.owner && excludedAddresses.has(h.owner)) return false;
      return true;
    });
    const sum10 = nonPoolHolders
      .slice(0, 10)
      .reduce((acc, h) => acc + (typeof h.pct === 'number' ? h.pct : 0), 0);
    if (sum10 > 0) top10Pct = Number(sum10.toFixed(2));
  }

  let imageUrl: string | null = null;

  // Fallback to GeckoTerminal if RugCheck didn't provide holders
  if (holders === null) {
    const gecko = await fetchJsonWithTimeout<GeckoTokenInfo>(
      `https://api.geckoterminal.com/api/v2/networks/solana/tokens/${encodeURIComponent(mint)}/info`
    );
    const gHolders = gecko?.data?.attributes?.holders?.count;
    if (typeof gHolders === 'number' && Number.isFinite(gHolders)) {
      holders = gHolders;
      holdersSource = 'geckoterminal';
    }
    const gTop10 = gecko?.data?.attributes?.holders?.distribution_percentage?.top_10;
    if (top10Pct === null && gTop10) {
      const parsed = Number.parseFloat(gTop10);
      if (Number.isFinite(parsed)) top10Pct = Number(parsed.toFixed(2));
    }
    imageUrl = gecko?.data?.attributes?.image_url || null;
  }

  // Fallback to SocialScan /v1/holders only when both RugCheck and GeckoTerminal missed holders or Top 10
  if ((holders === null || top10Pct === null) && hasSocialScanApiKey()) {
    try {
      const ssHolders = await fetchSocialScanHoldersFallback(mint);
      if (ssHolders) {
        if (holders === null && ssHolders.holders !== null) {
          holders = ssHolders.holders;
          holdersSource = 'socialscan';
        }
        if (top10Pct === null && ssHolders.top10Pct !== null) {
          top10Pct = ssHolders.top10Pct;
        }
        if (lpLockedPct === null && ssHolders.lpLockedPct !== null) {
          lpLockedPct = ssHolders.lpLockedPct;
        }
      }
    } catch {
      // Non-fatal fallback error
    }
  }

  const result: TokenHoldersAndRisk = {
    holders,
    holdersSource,
    top10Pct,
    lpLockedPct,
    rugScore: typeof rug?.score === 'number' ? rug.score : null,
    imageUrl,
  };

  if (holdersRiskCache.size >= HOLDERS_RISK_CACHE_MAX_SIZE) {
    pruneExpiredLiveFetcherCaches();
    while (holdersRiskCache.size >= HOLDERS_RISK_CACHE_MAX_SIZE) {
      const oldest = holdersRiskCache.keys().next().value;
      if (!oldest) break;
      holdersRiskCache.delete(oldest);
    }
  }
  const hasUsefulData = result.holders !== null || result.rugScore !== null;
  holdersRiskCache.set(mint, {
    data: result,
    cachedAtMs: Date.now(),
    ttlMs: hasUsefulData ? HOLDERS_RISK_CACHE_TTL_MS : HOLDERS_RISK_MISS_TTL_MS,
  });

  return result;
}

interface FxUserResponse {
  code?: number;
  user?: {
    screen_name?: string;
    name?: string;
    avatar_url?: string;
    followers?: number;
    following?: number;
    tweets?: number;
    joined?: string;
    description?: string;
    verification?: { verified?: boolean };
  };
  meta?: unknown;
}

export interface FxProfileFetchResult {
  profile: KolProfile;
  status: 'found' | 'not_found' | 'error';
}

export async function fetchFxTwitterProfileDetailed(
  handle: string,
  base: KolProfile,
  options?: { allowMonidFallback?: boolean }
): Promise<FxProfileFetchResult> {
  const cleanHandle = handle.replace(/^@/, '').trim();
  if (!cleanHandle || !/^[A-Za-z0-9_]{1,25}$/.test(cleanHandle) || cleanHandle.toLowerCase().startsWith('rd_')) {
    return {
      profile: {
        ...base,
        lastCheckedAt: new Date().toISOString(),
      },
      status: 'not_found',
    };
  }

  let fxStatus: 'found' | 'not_found' | 'error' = 'error';
  let fxUser: FxUserResponse['user'] | null = null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`https://api.fxtwitter.com/${encodeURIComponent(cleanHandle)}`, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'SolPulseRadar/1.0',
        Accept: 'application/json',
      },
    });

    if (res.status === 404) {
      fxStatus = 'not_found';
    } else if (res.ok) {
      const ct = res.headers.get('content-type') || '';
      if (ct.includes('application/json')) {
        const data = (await res.json()) as FxUserResponse;
        const metaTitle =
          data?.meta && typeof data.meta === 'object' && 'title' in data.meta
            ? String((data.meta as { title?: unknown }).title ?? '')
            : '';
        if (data?.user && typeof data.user === 'object') {
          fxUser = data.user;
          fxStatus = 'found';
        } else if (data?.code === 404 || /fxembed/i.test(metaTitle)) {
          fxStatus = 'not_found';
        } else {
          fxStatus = 'error';
        }
      } else {
        // Non-JSON 200 (e.g. Cloudflare challenge / rate-limit HTML) must NOT delete valid KOLs
        fxStatus = 'error';
      }
    } else {
      fxStatus = 'error';
    }
  } catch {
    fxStatus = 'error';
  } finally {
    clearTimeout(timer);
  }

  if (fxStatus === 'found' && fxUser) {
    return {
      profile: {
        ...base,
        name: fxUser.name || base.name,
        avatarUrl: fxUser.avatar_url || base.avatarUrl,
        followers: typeof fxUser.followers === 'number' ? fxUser.followers : base.followers,
        following: typeof fxUser.following === 'number' ? fxUser.following : base.following,
        tweetsCount: typeof fxUser.tweets === 'number' ? fxUser.tweets : base.tweetsCount,
        joinedAt: fxUser.joined || base.joinedAt,
        verified: Boolean(fxUser.verification?.verified),
        description: fxUser.description || base.description,
        lastCheckedAt: new Date().toISOString(),
      },
      status: 'found',
    };
  }

  if (fxStatus === 'error' && options?.allowMonidFallback && hasMonidApiKey()) {
    try {
      const monidUser = await fetchProfileWithMonid(cleanHandle);
      if (monidUser) {
        return {
          profile: {
            ...base,
            name: monidUser.name || base.name,
            avatarUrl: monidUser.avatarUrl || base.avatarUrl,
            followers: typeof monidUser.followers === 'number' ? monidUser.followers : base.followers,
            following: typeof monidUser.following === 'number' ? monidUser.following : base.following,
            tweetsCount:
              typeof monidUser.tweetsCount === 'number' ? monidUser.tweetsCount : base.tweetsCount,
            joinedAt: monidUser.joinedAt || base.joinedAt,
            verified: Boolean(monidUser.verified),
            description: monidUser.description || base.description,
            lastCheckedAt: new Date().toISOString(),
          },
          status: 'found',
        };
      }
    } catch {
      // Fallback
    }
  }

  return {
    profile: {
      ...base,
      lastCheckedAt: fxStatus === 'not_found' ? new Date().toISOString() : base.lastCheckedAt,
    },
    status: fxStatus,
  };
}

export async function fetchFxTwitterProfile(
  handle: string,
  base: KolProfile,
  options?: { allowMonidFallback?: boolean }
): Promise<KolProfile> {
  const res = await fetchFxTwitterProfileDetailed(handle, base, options);
  return res.profile;
}

export interface FxAuthorData {
  screen_name?: string;
  name?: string;
  followers?: number;
  following?: number;
  avatar_url?: string;
  joined?: string;
  description?: string;
  verification?: { verified?: boolean };
}

interface FxTweetResponse {
  code?: number;
  tweet?: {
    id?: string;
    text?: string;
    likes?: number;
    retweets?: number;
    replies?: number;
    bookmarks?: number;
    views?: number;
    created_at?: string;
    author?: FxAuthorData;
  };
}

interface VxTweetResponse {
  tweetID?: string;
  text?: string;
  likes?: number;
  retweets?: number;
  replies?: number;
  user_name?: string;
  user_screen_name?: string;
  user_profile_image_url?: string;
}

export async function fetchFxTwitterPost(call: XCallPost): Promise<{
  updatedCall: XCallPost;
  authorData?: FxAuthorData;
}> {
  if (!/^\d+$/.test(call.tweetId)) {
    return { updatedCall: call };
  }
  const data = await fetchJsonWithTimeout<FxTweetResponse>(
    `https://api.fxtwitter.com/${encodeURIComponent(call.handle)}/status/${encodeURIComponent(call.tweetId)}`
  );
  if (data?.tweet) {
    const t = data.tweet;
    const likes = typeof t.likes === 'number' ? t.likes : 0;
    const retweets = typeof t.retweets === 'number' ? t.retweets : 0;
    const replies = typeof t.replies === 'number' ? t.replies : 0;
    const bookmarks = typeof t.bookmarks === 'number' ? t.bookmarks : 0;
    const views = typeof t.views === 'number' ? t.views : 0;

    return {
      updatedCall: {
        ...call,
        text: t.text ?? call.text,
        likes,
        retweets,
        replies,
        bookmarks,
        views,
        totalInteractions: likes + retweets + replies,
        engagementLoaded: true,
      },
      authorData: t.author,
    };
  }

  // Fallback to VxTwitter if FxTwitter failed or rate-limited
  const vx = await fetchJsonWithTimeout<VxTweetResponse>(
    `https://api.vxtwitter.com/${encodeURIComponent(call.handle)}/status/${encodeURIComponent(call.tweetId)}`
  );
  if (!vx || (!vx.tweetID && typeof vx.likes !== 'number')) {
    return { updatedCall: call };
  }

  const likes = typeof vx.likes === 'number' ? vx.likes : 0;
  const retweets = typeof vx.retweets === 'number' ? vx.retweets : 0;
  const replies = typeof vx.replies === 'number' ? vx.replies : 0;

  return {
    updatedCall: {
      ...call,
      text: vx.text ?? call.text,
      likes,
      retweets,
      replies,
      bookmarks: call.bookmarks,
      views: call.views,
      totalInteractions: likes + retweets + replies,
      engagementLoaded: true,
    },
    authorData: vx.user_screen_name
      ? {
          screen_name: vx.user_screen_name,
          name: vx.user_name,
          avatar_url: vx.user_profile_image_url,
        }
      : undefined,
  };
}

interface DexProfileItem {
  chainId?: string;
  tokenAddress?: string;
  description?: string;
  icon?: string;
  links?: Array<{ type?: string; label?: string; url?: string }>;
}

export async function fetchDexTrendingSolanaWithX(): Promise<Array<{ mint: string; twitterUrl: string | null }>> {
  const profiles = await fetchDexScreenerJson<DexProfileItem[]>(
    'https://api.dexscreener.com/token-profiles/latest/v1'
  );
  const boosts = await fetchDexScreenerJson<DexProfileItem[]>(
    'https://api.dexscreener.com/token-boosts/latest/v1'
  );

  const combined = [...(Array.isArray(profiles) ? profiles : []), ...(Array.isArray(boosts) ? boosts : [])];
  const seen = new Set<string>();
  const out: Array<{ mint: string; twitterUrl: string | null }> = [];

  for (const item of combined) {
    if (item.chainId !== 'solana' || !item.tokenAddress) continue;
    if (seen.has(item.tokenAddress)) continue;
    seen.add(item.tokenAddress);

    const xLink = item.links?.find(
      (l) =>
        l.type === 'twitter' ||
        (l.url && (l.url.includes('x.com/') || l.url.includes('twitter.com/')))
    );

    out.push({
      mint: item.tokenAddress,
      twitterUrl: xLink?.url ?? null,
    });
  }

  return out.slice(0, 30);
}

export interface GeckoOhlcvCandle {
  tsMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

interface GeckoOhlcvResponse {
  data?: {
    attributes?: {
      ohlcv_list?: Array<[number, number, number, number, number, number]>;
    };
  };
}

export async function fetchPoolOhlcvCandles(
  pairAddress: string,
  aggregateMinutes: 1 | 5 | 15 = 1,
  limit = 1000,
  tokenMint?: string
): Promise<GeckoOhlcvCandle[]> {
  if (!pairAddress) return [];
  const cleanLimit = Math.min(1000, Math.max(10, Math.round(limit)));
  const tokenParam = tokenMint ? `&token=${encodeURIComponent(tokenMint)}` : '';
  const url = `https://api.geckoterminal.com/api/v2/networks/solana/pools/${encodeURIComponent(
    pairAddress
  )}/ohlcv/minute?aggregate=${aggregateMinutes}&limit=${cleanLimit}&currency=usd${tokenParam}`;
  const data = await fetchJsonWithTimeout<GeckoOhlcvResponse>(url);
  const rows = data?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(rows)) return [];

  const candles: GeckoOhlcvCandle[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const [tsSec, open, high, low, close] = row;
    if (
      typeof tsSec === 'number' &&
      typeof open === 'number' &&
      typeof high === 'number' &&
      typeof low === 'number' &&
      typeof close === 'number' &&
      open > 0 &&
      high > 0 &&
      low > 0 &&
      close > 0
    ) {
      candles.push({
        tsMs: tsSec * 1000,
        open,
        high,
        low,
        close,
      });
    }
  }
  candles.sort((a, b) => a.tsMs - b.tsMs);
  return candles;
}


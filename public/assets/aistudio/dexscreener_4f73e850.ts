import type { NormalizedSignal } from '../types';

// LƯU Ý: DexScreener không yêu cầu API key cho các endpoint public, nhưng có
// rate-limit (thường ~300 req/phút cho /latest/dex/*). Trước khi chạy production,
// đối chiếu lại endpoint/giới hạn hiện tại với docs chính thức — API public hay
// đổi path mà không báo trước.
const BASE_URL = 'https://api.dexscreener.com';

interface DexScreenerPair {
  chainId: string;
  pairAddress: string;
  baseToken: { address: string; symbol: string; name: string };
  priceUsd?: string;
  liquidity?: { usd?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number; // epoch ms
  txns?: { h1?: { buys: number; sells: number } };
}

/**
 * Poll các pair Solana mới nhất theo từ khoá cấu hình (vd 'pump') hoặc theo
 * danh sách mint muốn theo dõi. Trả về NormalizedSignal cho mỗi pair hợp lệ.
 */
export async function pollDexScreener(config: {
  searchQuery?: string;
  watchMints?: string[];
}): Promise<NormalizedSignal[]> {
  const pairs: DexScreenerPair[] = [];

  if (config.searchQuery) {
    const res = await fetch(`${BASE_URL}/latest/dex/search?q=${encodeURIComponent(config.searchQuery)}`);
    if (!res.ok) throw new Error(`DexScreener search ${res.status}`);
    const json = (await res.json()) as { pairs?: DexScreenerPair[] };
    pairs.push(...(json.pairs ?? []).filter((p) => p.chainId === 'solana'));
  }

  if (config.watchMints?.length) {
    const addresses = config.watchMints.join(',');
    const res = await fetch(`${BASE_URL}/latest/dex/tokens/${addresses}`);
    if (!res.ok) throw new Error(`DexScreener tokens ${res.status}`);
    const json = (await res.json()) as { pairs?: DexScreenerPair[] };
    pairs.push(...(json.pairs ?? []).filter((p) => p.chainId === 'solana'));
  }

  const now = Date.now();
  return pairs.map((p) => {
    const ageMinutes = p.pairCreatedAt ? (now - p.pairCreatedAt) / 60000 : undefined;
    const h1 = p.txns?.h1;
    const buySellRatio = h1 && h1.sells > 0 ? h1.buys / h1.sells : undefined;
    const signal: NormalizedSignal = {
      source: 'dexscreener',
      sourceEventId: `dexscreener:${p.pairAddress}`,
      mint: p.baseToken.address,
      chain: 'solana',
      detectedAt: new Date().toISOString(),
      kind: 'onchain_pump',
      priceUsd: p.priceUsd ? Number(p.priceUsd) : undefined,
      mcUsd: p.marketCap ?? p.fdv,
      lpUsd: p.liquidity?.usd,
      buySellRatio,
      ageMinutes,
      raw: p,
    };
    return signal;
  });
}

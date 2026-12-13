import type { NormalizedSignal, OhlcvCandle } from '../types';

// Xác nhận lại path/giới hạn hiện tại với docs GeckoTerminal trước khi chạy
// production (free tier có rate-limit thấp, ~30 req/phút).
const BASE_URL = 'https://api.geckoterminal.com/api/v2';

interface GeckoPool {
  id: string;
  attributes: {
    address: string;
    base_token_price_usd: string;
    market_cap_usd?: string;
    reserve_in_usd?: string;
    pool_created_at: string;
    volume_usd?: { h1?: string };
  };
  relationships: { base_token: { data: { id: string } } };
}

export async function pollGeckoTerminalNewPools(): Promise<NormalizedSignal[]> {
  const res = await fetch(`${BASE_URL}/networks/solana/new_pools?page=1`);
  if (!res.ok) throw new Error(`GeckoTerminal new_pools ${res.status}`);
  const json = (await res.json()) as { data?: GeckoPool[] };
  const now = Date.now();

  return (json.data ?? []).map((pool) => {
    const mint = pool.relationships.base_token.data.id.replace('solana_', '');
    const createdAt = new Date(pool.attributes.pool_created_at).getTime();
    const signal: NormalizedSignal = {
      source: 'geckoterminal',
      sourceEventId: `geckoterminal:${pool.id}`,
      mint,
      chain: 'solana',
      detectedAt: new Date().toISOString(),
      kind: 'onchain_pump',
      priceUsd: Number(pool.attributes.base_token_price_usd),
      mcUsd: pool.attributes.market_cap_usd ? Number(pool.attributes.market_cap_usd) : undefined,
      lpUsd: pool.attributes.reserve_in_usd ? Number(pool.attributes.reserve_in_usd) : undefined,
      ageMinutes: (now - createdAt) / 60000,
      raw: pool,
    };
    return signal;
  });
}

/** Dùng cho paper trader: lấy nến 1 phút để giả lập khớp lệnh sát thực tế hơn. */
export async function fetchOhlcv1m(poolAddress: string, limit = 60): Promise<OhlcvCandle[]> {
  const res = await fetch(
    `${BASE_URL}/networks/solana/pools/${poolAddress}/ohlcv/minute?aggregate=1&limit=${limit}`
  );
  if (!res.ok) throw new Error(`GeckoTerminal ohlcv ${res.status}`);
  const json = (await res.json()) as {
    data?: { attributes?: { ohlcv_list?: [number, number, number, number, number, number][] } };
  };
  const list = json.data?.attributes?.ohlcv_list ?? [];
  return list.map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, volumeUsd: v }));
}

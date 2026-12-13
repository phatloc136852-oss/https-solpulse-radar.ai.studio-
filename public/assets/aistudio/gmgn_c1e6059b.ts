import type { NormalizedSignal } from '../types';

// GMGN không công bố API public chính thức ổn định — các endpoint hay dùng
// trong cộng đồng bot Solana là reverse-engineered và đổi thường xuyên theo
// phiên bản web. Để tránh scaffold này chứa 1 endpoint có thể đã lỗi thời
// hoặc vi phạm ToS, phần dưới để dạng pluggable: anh tự điền `fetchImpl`
// (endpoint + headers anh đang dùng/được phép dùng) khi lắp ráp thật.
//
// Interface đầu ra PHẢI giữ nguyên NormalizedSignal để không vỡ pipeline.

export interface GmgnRawRow {
  mint: string;
  priceUsd?: number;
  marketCapUsd?: number;
  liquidityUsd?: number;
  ageMinutes?: number;
  buySellRatio1h?: number;
}

export type GmgnFetchFn = () => Promise<GmgnRawRow[]>;

export function makeGmgnPoller(fetchImpl: GmgnFetchFn) {
  return async function pollGmgn(): Promise<NormalizedSignal[]> {
    const rows = await fetchImpl();
    return rows.map((row) => ({
      source: 'gmgn' as const,
      sourceEventId: `gmgn:${row.mint}:${Math.floor(Date.now() / 60000)}`, // làm tròn theo phút để tránh spam trùng
      mint: row.mint,
      chain: 'solana' as const,
      detectedAt: new Date().toISOString(),
      kind: 'onchain_pump' as const,
      priceUsd: row.priceUsd,
      mcUsd: row.marketCapUsd,
      lpUsd: row.liquidityUsd,
      buySellRatio: row.buySellRatio1h,
      ageMinutes: row.ageMinutes,
      raw: row,
    }));
  };
}

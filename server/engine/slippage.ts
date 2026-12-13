/**
 * SV2 Execution Realism — ước lượng trượt giá (slippage) & phí swap Solana theo độ sâu thanh khoản LP.
 * Giúp Paper Trading (đặc biệt chiến lược Standard cho CAI học) phản ánh sát chi phí thực tế on-chain.
 */

const ASSUMED_SOL_USD = 150;

export function estimateEntrySlippagePct(params: {
  buyAmountSol: number;
  lpUsd: number | null | undefined;
  configuredFeePct: number;
}): number {
  const baseFee = Math.max(0, Number.isFinite(params.configuredFeePct) ? params.configuredFeePct : 0);
  const lpUsd = params.lpUsd;

  if (lpUsd === null || lpUsd === undefined || !Number.isFinite(lpUsd) || lpUsd <= 0) {
    return Number(baseFee.toFixed(2));
  }

  const orderUsd = Math.max(10, params.buyAmountSol * ASSUMED_SOL_USD);
  // Constant-product AMM price impact ~ 2 * (orderSize / poolReserveQuote) ~ 2 * orderUsd / (lpUsd / 2)
  // For round-trip entry + exit, thin pools suffer significantly higher slippage.
  const rawImpactPct = (orderUsd / Math.max(1_000, lpUsd)) * 100 * 1.6;
  const boundedImpactPct = Math.min(8, Math.max(0.2, rawImpactPct));

  // If user already configured explicit slippage/fee >= boundedImpactPct, respect user's setting;
  // otherwise add LP impact realism cleanly capped to avoid extreme distortions.
  const effective = Math.max(baseFee, Number((baseFee * 0.65 + boundedImpactPct).toFixed(2)));
  return Number(Math.min(20, effective).toFixed(2));
}

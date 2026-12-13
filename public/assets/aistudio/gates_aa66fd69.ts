import type { GateInput, GateReport, GateResult } from '../types';

/**
 * 5 Gate theo "Radar 5 Cổng" đã chốt ở Master Blueprint/Revision Summary.
 * Ngưỡng dưới đây là mặc định — nên đưa vào `hunter_sources.config` hoặc
 * 1 bảng config riêng nếu anh muốn chỉnh không cần deploy lại.
 */
const THRESHOLDS = {
  minAgeMinutes: 2,
  maxAgeMinutes: 180,
  minLpUsd: 3_000,
  minMcUsd: 10_000,
  maxMcUsd: 5_000_000,
  maxBundlerPct: 25,
  minIndependentCallsForLowLp: 2, // nếu LP thấp, cần nhiều nguồn độc lập xác nhận hơn
};

function gateAgeAndLiquidity(input: GateInput): GateResult {
  const age = input.signal.ageMinutes;
  const lp = input.token.lpLocked === false ? 0 : input.signal.lpUsd;
  if (age === undefined || lp === undefined) {
    return { gate: 'age_liquidity', passed: false, reason: 'Thiếu dữ liệu tuổi token hoặc LP' };
  }
  if (age < THRESHOLDS.minAgeMinutes) {
    return { gate: 'age_liquidity', passed: false, reason: `Token quá mới (${age.toFixed(1)}' < ${THRESHOLDS.minAgeMinutes}')` };
  }
  if (age > THRESHOLDS.maxAgeMinutes) {
    return { gate: 'age_liquidity', passed: false, reason: `Token quá cũ so với cửa sổ săn (${age.toFixed(0)}')` };
  }
  if (lp < THRESHOLDS.minLpUsd) {
    return { gate: 'age_liquidity', passed: false, reason: `LP quá thấp ($${lp.toFixed(0)})` };
  }
  return { gate: 'age_liquidity', passed: true, reason: 'OK' };
}

function gateMarketCapBand(input: GateInput): GateResult {
  const mc = input.signal.mcUsd;
  if (mc === undefined) {
    return { gate: 'mc_band', passed: false, reason: 'Thiếu dữ liệu market cap' };
  }
  if (mc < THRESHOLDS.minMcUsd || mc > THRESHOLDS.maxMcUsd) {
    return { gate: 'mc_band', passed: false, reason: `MC ngoài dải cho phép ($${mc.toFixed(0)})` };
  }
  return { gate: 'mc_band', passed: true, reason: 'OK' };
}

function gateAntiRugAuthority(input: GateInput): GateResult {
  const t = input.token;
  if (t.mintAuthorityRenounced === false) {
    return { gate: 'anti_rug_authority', passed: false, reason: 'Mint authority chưa renounce' };
  }
  if (t.freezeAuthorityRenounced === false) {
    return { gate: 'anti_rug_authority', passed: false, reason: 'Freeze authority chưa renounce' };
  }
  if (t.isToken2022 === true) {
    return { gate: 'anti_rug_authority', passed: false, reason: 'Token-2022 (có thể có extension rủi ro) — cần review thủ công' };
  }
  return { gate: 'anti_rug_authority', passed: true, reason: 'OK' };
}

function gateBundlerAndLpOwnership(input: GateInput): GateResult {
  const t = input.token;
  if (t.bundlerPct !== undefined && t.bundlerPct > THRESHOLDS.maxBundlerPct) {
    return { gate: 'bundler_lp_ownership', passed: false, reason: `Bundler chiếm ${t.bundlerPct.toFixed(1)}% > ngưỡng` };
  }
  if (t.lpLocked === false) {
    return { gate: 'bundler_lp_ownership', passed: false, reason: 'LP chưa lock/burn' };
  }
  return { gate: 'bundler_lp_ownership', passed: true, reason: 'OK' };
}

function gateSignalConfirmation(input: GateInput): GateResult {
  const lp = input.signal.lpUsd ?? 0;
  const needsMoreConfirmation = lp < THRESHOLDS.minLpUsd * 3; // LP càng thấp càng cần nhiều nguồn xác nhận
  if (needsMoreConfirmation && input.priorCallsInWindow < THRESHOLDS.minIndependentCallsForLowLp) {
    return {
      gate: 'signal_confirmation',
      passed: false,
      reason: `LP thấp nhưng chỉ ${input.priorCallsInWindow} nguồn gọi — cần ≥${THRESHOLDS.minIndependentCallsForLowLp}`,
    };
  }
  return { gate: 'signal_confirmation', passed: true, reason: 'OK' };
}

export function runGates(input: GateInput): GateReport {
  const details = [
    gateAgeAndLiquidity(input),
    gateMarketCapBand(input),
    gateAntiRugAuthority(input),
    gateBundlerAndLpOwnership(input),
    gateSignalConfirmation(input),
  ];

  const gatesPassed = details.filter((d) => d.passed).map((d) => d.gate);
  const gatesFailed = details.filter((d) => !d.passed).map((d) => d.gate);
  const score = Math.round((gatesPassed.length / details.length) * 100);

  return {
    passed: gatesFailed.length === 0,
    gatesPassed,
    gatesFailed,
    details,
    score,
  };
}

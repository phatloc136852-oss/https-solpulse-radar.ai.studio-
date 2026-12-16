import type {
  DeepQuantForensics,
  MultiFactorCombo,
  PaperTradePosition,
  TpSensitivityRow,
} from '../src/shared/types.ts';

export interface ComboFactorTag {
  dim: 'mc' | 'sm' | 'bundler' | 'kol' | 'holders' | 'age' | 'x';
  key: string;
  label: string;
}

export interface LearnedComboStat {
  key: string;
  label: string;
  tp: number;
  sl: number;
  pnlSol: number;
  lift: number;
  reliability: number;
  winRatePct: number;
}

export function extractComboTags(input: {
  mc: number | null;
  holders: number | null;
  ageMinutes: number | null;
  interactions: number;
  gmgnSmartMoneyCount: number | null | undefined;
  gmgnKolCount: number | null | undefined;
  gmgnBundlerRate: number | null | undefined;
}): ComboFactorTag[] {
  const tags: ComboFactorTag[] = [];

  if (input.mc !== null && Number.isFinite(input.mc) && input.mc > 0) {
    if (input.mc < 60_000) {
      tags.push({ dim: 'mc', key: 'mc_lt_60', label: 'MC < $60K' });
    } else if (input.mc < 100_000) {
      tags.push({ dim: 'mc', key: 'mc_60_100', label: 'MC $60K–$100K' });
    } else {
      tags.push({ dim: 'mc', key: 'mc_ge_100', label: 'MC ≥ $100K' });
    }
  }

  if (typeof input.gmgnSmartMoneyCount === 'number' && Number.isFinite(input.gmgnSmartMoneyCount)) {
    tags.push(
      input.gmgnSmartMoneyCount >= 50
        ? { dim: 'sm', key: 'sm_ge_50', label: 'Smart Money ≥ 50' }
        : { dim: 'sm', key: 'sm_lt_50', label: 'Smart Money < 50' }
    );
  }

  if (typeof input.gmgnBundlerRate === 'number' && Number.isFinite(input.gmgnBundlerRate)) {
    const bundlerPct =
      input.gmgnBundlerRate <= 1 ? input.gmgnBundlerRate * 100 : input.gmgnBundlerRate;
    if (bundlerPct < 12) {
      tags.push({ dim: 'bundler', key: 'bnd_lt_12', label: 'Bundler < 12%' });
    } else if (bundlerPct <= 20) {
      tags.push({ dim: 'bundler', key: 'bnd_12_20', label: 'Bundler 12%–20%' });
    } else {
      tags.push({ dim: 'bundler', key: 'bnd_gt_20', label: 'Bundler > 20%' });
    }
  }

  if (typeof input.gmgnKolCount === 'number' && Number.isFinite(input.gmgnKolCount)) {
    tags.push(
      input.gmgnKolCount >= 8
        ? { dim: 'kol', key: 'gkol_ge_8', label: 'KOL GMGN ≥ 8' }
        : { dim: 'kol', key: 'gkol_lt_8', label: 'KOL GMGN < 8' }
    );
  }

  if (input.holders !== null && Number.isFinite(input.holders) && input.holders > 0) {
    if (input.holders < 2000) {
      tags.push({ dim: 'holders', key: 'h_lt_2k', label: 'Holders < 2K' });
    } else if (input.holders <= 5000) {
      tags.push({ dim: 'holders', key: 'h_2k_5k', label: 'Holders 2K–5K' });
    } else {
      tags.push({ dim: 'holders', key: 'h_gt_5k', label: 'Holders > 5K' });
    }
  }

  if (input.ageMinutes !== null && Number.isFinite(input.ageMinutes) && input.ageMinutes >= 0) {
    if (input.ageMinutes < 1440) {
      tags.push({ dim: 'age', key: 'age_lt_24h', label: 'Tuổi < 24h' });
    } else if (input.ageMinutes <= 4320) {
      tags.push({ dim: 'age', key: 'age_1_3d', label: 'Tuổi 1–3 ngày' });
    } else {
      tags.push({ dim: 'age', key: 'age_gt_3d', label: 'Tuổi > 3 ngày' });
    }
  }

  const inter = input.interactions ?? 0;
  if (inter <= 250) {
    tags.push({ dim: 'x', key: 'x_le_250', label: 'X ≤ 250' });
  } else if (inter <= 1000) {
    tags.push({ dim: 'x', key: 'x_250_1k', label: 'X 250–1K' });
  } else {
    tags.push({ dim: 'x', key: 'x_gt_1k', label: 'X > 1K' });
  }

  return tags;
}

export function buildPairComboKeys(tags: ComboFactorTag[]): Array<{ key: string; label: string }> {
  const ordered = [...tags].sort((a, b) => a.key.localeCompare(b.key));
  const pairs: Array<{ key: string; label: string }> = [];
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = i + 1; j < ordered.length; j += 1) {
      if (ordered[i].dim === ordered[j].dim) continue;
      pairs.push({
        key: `${ordered[i].key}__${ordered[j].key}`,
        label: `${ordered[i].label} + ${ordered[j].label}`,
      });
    }
  }
  return pairs;
}

export function computeLearnedComboStats(
  positions: PaperTradePosition[],
  baselineWinRate: number,
  smoothingAlpha = 8,
  reliabilityK = 8
): Map<string, LearnedComboStat> {
  const decided = positions.filter((p) => p.status === 'tp_hit' || p.status === 'sl_hit');
  const minSample = decided.length >= 40 ? 6 : Math.max(3, Math.floor(decided.length * 0.15));

  const accum = new Map<string, { label: string; tp: number; sl: number; pnlSol: number }>();
  for (const pos of decided) {
    const tags = extractComboTags({
      mc: pos.entryMc,
      holders: pos.entryHolders,
      ageMinutes: pos.entryAgeMinutes,
      interactions: pos.interactions,
      gmgnSmartMoneyCount: pos.gmgnSmartMoneyCount,
      gmgnKolCount: pos.gmgnKolCount,
      gmgnBundlerRate: pos.gmgnBundlerRate,
    });
    const pairs = buildPairComboKeys(tags);
    const isWin = pos.status === 'tp_hit';
    for (const pair of pairs) {
      const curr = accum.get(pair.key) ?? { label: pair.label, tp: 0, sl: 0, pnlSol: 0 };
      if (isWin) curr.tp += 1;
      else curr.sl += 1;
      curr.pnlSol += pos.netPnlSol;
      accum.set(pair.key, curr);
    }
  }

  const out = new Map<string, LearnedComboStat>();
  for (const [key, acc] of accum.entries()) {
    const total = acc.tp + acc.sl;
    if (total < minSample) continue;
    const rawWr = acc.tp / total;
    const smoothedWr =
      (acc.tp + smoothingAlpha * baselineWinRate) / (total + smoothingAlpha);
    const lift = smoothedWr - baselineWinRate;
    const reliability = total / (total + reliabilityK);
    out.set(key, {
      key,
      label: acc.label,
      tp: acc.tp,
      sl: acc.sl,
      pnlSol: Number(acc.pnlSol.toFixed(3)),
      lift,
      reliability,
      winRatePct: Math.round(rawWr * 100),
    });
  }
  return out;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Number(val.toFixed(1));
}

export function buildDeepForensics(
  positions: PaperTradePosition[],
  stopLossPct = 10,
  takeProfitPct = 20
): DeepQuantForensics {
  const decided = positions.filter((p) => p.status === 'tp_hit' || p.status === 'sl_hit');
  const slTrades = decided.filter((p) => p.status === 'sl_hit');
  const tpTrades = decided.filter((p) => p.status === 'tp_hit');

  // 1. SL Failure Breakdown
  const totalSl = slTrades.length;
  const instantDumpCount = slTrades.filter((p) => p.maxPeakPct < 3).length;
  const mildBounceCount = slTrades.filter((p) => p.maxPeakPct >= 3 && p.maxPeakPct < 10).length;
  const nearMissCount = slTrades.filter((p) => p.maxPeakPct >= 10).length;

  // 2. Hold Duration Forensics
  const tpHoldMins: number[] = [];
  const slHoldMins: number[] = [];
  let fastTp = 0;
  let fastTotal = 0;
  let midTp = 0;
  let midTotal = 0;
  let slowTp = 0;
  let slowTotal = 0;

  for (const p of decided) {
    if (!p.closedAt) continue;
    const mins = (Date.parse(p.closedAt) - Date.parse(p.openedAt)) / 60_000;
    if (!Number.isFinite(mins) || mins < 0) continue;
    const isWin = p.status === 'tp_hit';
    if (isWin) tpHoldMins.push(mins);
    else slHoldMins.push(mins);

    if (mins < 15) {
      fastTotal += 1;
      if (isWin) fastTp += 1;
    } else if (mins <= 60) {
      midTotal += 1;
      if (isWin) midTp += 1;
    } else {
      slowTotal += 1;
      if (isWin) slowTp += 1;
    }
  }

  // 3. Fresh vs Repeat Mint Performance
  const chronological = [...decided].sort(
    (a, b) => Date.parse(a.openedAt) - Date.parse(b.openedAt)
  );
  const seenMints = new Set<string>();
  let freshTotal = 0;
  let freshTp = 0;
  let freshSl = 0;
  let freshPnlSol = 0;
  let repeatTotal = 0;
  let repeatTp = 0;
  let repeatSl = 0;
  let repeatPnlSol = 0;

  for (const p of chronological) {
    const isFresh = !seenMints.has(p.mint);
    seenMints.add(p.mint);
    const isWin = p.status === 'tp_hit';
    if (isFresh) {
      freshTotal += 1;
      if (isWin) freshTp += 1;
      else freshSl += 1;
      freshPnlSol += p.netPnlSol;
    } else {
      repeatTotal += 1;
      if (isWin) repeatTp += 1;
      else repeatSl += 1;
      repeatPnlSol += p.netPnlSol;
    }
  }

  // 4. TP Sensitivity Simulation (only exact up to configured takeProfitPct, plus configured value if higher)
  const tpCandidatesSet = new Set<number>([10, 12, 15, 20].filter((v) => v <= Math.max(20, takeProfitPct)));
  if (takeProfitPct >= 8 && takeProfitPct <= 40) {
    tpCandidatesSet.add(Math.round(takeProfitPct));
  }
  const tpCandidates = Array.from(tpCandidatesSet).sort((a, b) => a - b);

  const tpSensitivity: TpSensitivityRow[] = tpCandidates.map((tp) => {
    let estWins = 0;
    let estLosses = 0;
    let estPnl = 0;

    for (const p of decided) {
      const slipPct =
        p.status === 'sl_hit'
          ? Math.max(0, -p.netPnlPct - stopLossPct)
          : Math.max(0, takeProfitPct - p.netPnlPct);
      const isWin = p.maxPeakPct >= tp || (p.status === 'tp_hit' && tp <= takeProfitPct);

      if (isWin) {
        estWins += 1;
        if (p.status === 'tp_hit' && Math.round(tp) === Math.round(takeProfitPct)) {
          estPnl += p.netPnlSol;
        } else {
          estPnl += p.amountSol * ((tp - slipPct) / 100);
        }
      } else {
        estLosses += 1;
        if (p.status === 'sl_hit') {
          estPnl += p.netPnlSol;
        } else {
          estPnl -= p.amountSol * ((stopLossPct + slipPct) / 100);
        }
      }
    }

    return {
      tpPct: tp,
      slPct: stopLossPct,
      estWins,
      estLosses,
      estWinRatePct: decided.length > 0 ? Math.round((estWins / decided.length) * 100) : 0,
      estPnlSol: Number(estPnl.toFixed(3)),
    };
  });

  // 5. 2D Multi-Factor Winning & Losing Combos
  const baselineWr = decided.length > 0 ? tpTrades.length / decided.length : 0.35;
  const comboMap = computeLearnedComboStats(positions, baselineWr);
  const allCombos = Array.from(comboMap.values());

  const winningCombos: MultiFactorCombo[] = allCombos
    .filter((c) => c.pnlSol > 0 || c.winRatePct >= Math.round(baselineWr * 100) + 12)
    .sort((a, b) => b.pnlSol - a.pnlSol || b.winRatePct - a.winRatePct || b.tp - a.tp)
    .slice(0, 5)
    .map((c) => ({
      key: c.key,
      label: c.label,
      kind: 'win_combo',
      total: c.tp + c.sl,
      tpCount: c.tp,
      slCount: c.sl,
      winRatePct: c.winRatePct,
      pnlSol: c.pnlSol,
    }));

  const losingCombos: MultiFactorCombo[] = allCombos
    .filter((c) => c.pnlSol < 0 && c.winRatePct <= Math.round(baselineWr * 100) - 6)
    .sort((a, b) => a.pnlSol - b.pnlSol || a.winRatePct - b.winRatePct || b.sl - a.sl)
    .slice(0, 5)
    .map((c) => ({
      key: c.key,
      label: c.label,
      kind: 'loss_combo',
      total: c.tp + c.sl,
      tpCount: c.tp,
      slCount: c.sl,
      winRatePct: c.winRatePct,
      pnlSol: c.pnlSol,
    }));

  // 6. Diagnostic Summary
  let diagnosticSummary = 'Đang thu thập thêm lệnh đóng để chẩn đoán hành vi MFE/MAE.';
  if (decided.length >= 6) {
    const instantDumpPct = totalSl > 0 ? Math.round((instantDumpCount / totalSl) * 100) : 0;
    const nearMissPct = totalSl > 0 ? Math.round((nearMissCount / totalSl) * 100) : 0;
    const bestTpRow = [...tpSensitivity].sort((a, b) => b.estPnlSol - a.estPnlSol)[0];
    const parts: string[] = [];

    if (totalSl > 0) {
      parts.push(
        `${instantDumpCount}/${totalSl} lệnh SL (${instantDumpPct}%) rơi ngay từ lúc vào (đỉnh MFE < +3%), còn ${nearMissCount} lệnh (${nearMissPct}%) từng kéo lên ≥ +10% rồi mới quay đầu.`
      );
    }
    if (bestTpRow && bestTpRow.tpPct !== Math.round(takeProfitPct)) {
      parts.push(
        `Mô phỏng MFE cho thấy mức TP +${bestTpRow.tpPct}% đạt hiệu quả cao nhất (${bestTpRow.estWinRatePct}% WR · ${bestTpRow.estPnlSol > 0 ? '+' : ''}${bestTpRow.estPnlSol.toFixed(2)} SOL).`
      );
    }
    if (winningCombos[0]) {
      const w = winningCombos[0];
      parts.push(
        `Tổ hợp 2D mạnh nhất: ${w.label} (${w.winRatePct}% WR · ${w.tpCount} TP/${w.slCount} SL).`
      );
    }
    if (losingCombos[0]) {
      const l = losingCombos[0];
      parts.push(
        `Bẫy nặng nhất: ${l.label} (${l.winRatePct}% WR · ${l.tpCount} TP/${l.slCount} SL).`
      );
    }
    diagnosticSummary = parts.join(' ');
  }

  return {
    slBreakdown: {
      totalSl,
      instantDumpCount,
      mildBounceCount,
      nearMissCount,
      instantDumpPct: totalSl > 0 ? Math.round((instantDumpCount / totalSl) * 100) : 0,
      nearMissPct: totalSl > 0 ? Math.round((nearMissCount / totalSl) * 100) : 0,
    },
    holdDuration: {
      medianTpMinutes: median(tpHoldMins),
      medianSlMinutes: median(slHoldMins),
      fastWrPct: fastTotal > 0 ? Math.round((fastTp / fastTotal) * 100) : null,
      midWrPct: midTotal > 0 ? Math.round((midTp / midTotal) * 100) : null,
      slowWrPct: slowTotal > 0 ? Math.round((slowTp / slowTotal) * 100) : null,
    },
    freshVsRepeat: {
      freshTotal,
      freshTp,
      freshSl,
      freshWinRatePct: freshTotal > 0 ? Math.round((freshTp / freshTotal) * 100) : null,
      freshPnlSol: Number(freshPnlSol.toFixed(3)),
      repeatTotal,
      repeatTp,
      repeatSl,
      repeatWinRatePct: repeatTotal > 0 ? Math.round((repeatTp / repeatTotal) * 100) : null,
      repeatPnlSol: Number(repeatPnlSol.toFixed(3)),
    },
    tpSensitivity,
    winningCombos,
    losingCombos,
    diagnosticSummary,
  };
}

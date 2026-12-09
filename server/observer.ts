import { GoogleGenAI } from '@google/genai';
import type {
  CaiSnapshot,
  FilterCriteria,
  KolHunterSource,
  MonitoredToken,
  ObserverAiAnalysis,
  ObserverAuditCheck,
  ObserverCohortDimension,
  ObserverCohortRow,
  ObserverRecommendation,
  ObserverReport,
  PaperTradePosition,
  PaperTradeSnapshot,
} from '../src/shared/types.ts';
import { buildDeepForensics } from './forensics.ts';

export interface ObserverRuntimeInput {
  uptimeSec: number;
  lastScanAt: string | null;
  lastHuntAt: string | null;
  tokens: MonitoredToken[];
  hunterSources: KolHunterSource[];
  criteria: FilterCriteria;
  paper: PaperTradeSnapshot;
}

function summarizeCohort(label: string, items: PaperTradePosition[]): ObserverCohortRow {
  let openCount = 0;
  let closedCount = 0;
  let tpCount = 0;
  let slCount = 0;
  let timeoutCount = 0;
  let realizedPnlSol = 0;
  let peakSum = 0;
  let ddSum = 0;

  for (const p of items) {
    peakSum += p.maxPeakPct;
    ddSum += p.maxDrawdownPct;
    if (p.status === 'open') {
      openCount += 1;
    } else {
      closedCount += 1;
      realizedPnlSol += p.netPnlSol;
      if (p.status === 'tp_hit') tpCount += 1;
      else if (p.status === 'sl_hit') slCount += 1;
      else if (p.status === 'timeout') timeoutCount += 1;
    }
  }

  const decided = tpCount + slCount;
  const total = items.length;

  return {
    label,
    total,
    openCount,
    closedCount,
    tpCount,
    slCount,
    timeoutCount,
    winRatePct: decided > 0 ? Math.round((tpCount / decided) * 100) : null,
    realizedPnlSol: Number(realizedPnlSol.toFixed(4)),
    avgPeakPct: total > 0 ? Number((peakSum / total).toFixed(1)) : null,
    avgDrawdownPct: total > 0 ? Number((ddSum / total).toFixed(1)) : null,
  };
}

function buildCohortDimension(
  key: ObserverCohortDimension['key'],
  title: string,
  positions: PaperTradePosition[],
  buckets: Array<{ label: string; match: (p: PaperTradePosition) => boolean }>
): ObserverCohortDimension {
  const rows = buckets
    .map((b) => summarizeCohort(b.label, positions.filter(b.match)))
    .filter((r) => r.total > 0);
  return { key, title, rows };
}

export function buildObserverReport(input: ObserverRuntimeInput): ObserverReport {
  const nowMs = Date.now();
  const { uptimeSec, lastScanAt, lastHuntAt, tokens, hunterSources, criteria, paper } = input;
  const positions = paper.positions;
  const auditChecks: ObserverAuditCheck[] = [];

  // 1. Scan loop cadence check (15s)
  const lastScanAgeSec = lastScanAt ? Math.round((nowMs - Date.parse(lastScanAt)) / 1000) : null;
  if (uptimeSec < 45 && lastScanAgeSec === null) {
    auditChecks.push({
      id: 'scan_cadence',
      label: 'Nhịp quét Radar (15 giây)',
      status: 'pass',
      detail: 'Server vừa khởi động, đang hoàn tất vòng quét đầu tiên.',
    });
  } else if (lastScanAgeSec !== null && lastScanAgeSec <= 60) {
    auditChecks.push({
      id: 'scan_cadence',
      label: 'Nhịp quét Radar (15 giây)',
      status: 'pass',
      detail: `Vòng quét gần nhất cách đây ${lastScanAgeSec}s (${tokens.length} token đang theo dõi).`,
    });
  } else if (lastScanAgeSec !== null && lastScanAgeSec <= 180) {
    auditChecks.push({
      id: 'scan_cadence',
      label: 'Nhịp quét Radar (15 giây)',
      status: 'warn',
      detail: `Vòng quét chậm hơn bình thường (${lastScanAgeSec}s trước).`,
    });
  } else {
    auditChecks.push({
      id: 'scan_cadence',
      label: 'Nhịp quét Radar (15 giây)',
      status: 'fail',
      detail: lastScanAgeSec === null ? 'Chưa ghi nhận vòng quét nào.' : `Ngừng quét ${lastScanAgeSec}s.`,
    });
  }

  // 2. Hunter sources health
  const enabledSources = hunterSources.filter((s) => s.enabled);
  const errorSources = enabledSources.filter((s) => s.status === 'error');
  const lastHuntAgeSec = lastHuntAt ? Math.round((nowMs - Date.parse(lastHuntAt)) / 1000) : null;
  if (errorSources.length === 0) {
    auditChecks.push({
      id: 'hunter_health',
      label: 'Nguồn săn KOL & CA (30 giây)',
      status: 'pass',
      detail: `${enabledSources.length} nguồn đang bật hoạt động bình thường${lastHuntAgeSec !== null ? ` (${lastHuntAgeSec}s trước)` : ''}.`,
    });
  } else {
    auditChecks.push({
      id: 'hunter_health',
      label: 'Nguồn săn KOL & CA (30 giây)',
      status: errorSources.length < enabledSources.length ? 'warn' : 'fail',
      detail: `${errorSources.length}/${enabledSources.length} nguồn đang báo lỗi: ${errorSources.map((s) => s.label).join(', ')}.`,
    });
  }

  // 3. Paper Trading TP/SL rule compliance
  const expectedTpNet = paper.config.takeProfitPct - paper.config.slippageFeePct;
  const expectedSlNet = -paper.config.stopLossPct - paper.config.slippageFeePct;
  const deviatedTrades = positions.filter((p) => {
    if (p.status === 'tp_hit') return Math.abs(p.netPnlPct - expectedTpNet) > 0.25;
    if (p.status === 'sl_hit') return Math.abs(p.netPnlPct - expectedSlNet) > 0.25;
    return false;
  });
  auditChecks.push({
    id: 'tp_sl_compliance',
    label: 'Tuân thủ chốt lời / cắt lỗ (+TP / -SL)',
    status: deviatedTrades.length === 0 ? 'pass' : 'fail',
    detail:
      deviatedTrades.length === 0
        ? `100% lệnh đã đóng chốt đúng ngưỡng (+${paper.config.takeProfitPct}% / -${paper.config.stopLossPct}%).`
        : `${deviatedTrades.length} lệnh lệch ngưỡng chốt: ${deviatedTrades.map((t) => `$${t.symbol}`).join(', ')}.`,
  });

  // 4. Duplicate open mint guard
  const openMintCounts = new Map<string, number>();
  for (const p of positions) {
    if (p.status === 'open') {
      openMintCounts.set(p.mint, (openMintCounts.get(p.mint) ?? 0) + 1);
    }
  }
  const dupMints = Array.from(openMintCounts.entries()).filter(([, c]) => c > 1);
  auditChecks.push({
    id: 'duplicate_guard',
    label: 'Chống vào trùng lệnh cùng 1 CA',
    status: dupMints.length === 0 ? 'pass' : 'warn',
    detail:
      dupMints.length === 0
        ? 'Không có token nào bị mở trùng nhiều lệnh đồng thời.'
        : `Phát hiện ${dupMints.length} CA đang có hơn 1 lệnh mở song song.`,
  });

  // 5. 5-Gate Radar filter integrity
  const matchedTokens = tokens.filter((t) => t.gates.overallStatus === 'matched');
  const invalidMatched = matchedTokens.filter((t) => {
    const mc = t.liveMc ?? 0;
    const age = t.liveAgeMinutes ?? 0;
    const holders = t.holders ?? 0;
    const g = t.gates;
    return (
      mc < criteria.mcMin ||
      mc > criteria.mcMax ||
      age < criteria.ageMinMinutes ||
      age > criteria.ageMaxMinutes ||
      holders < criteria.minHolders ||
      g.mcPass !== true ||
      g.agePass !== true ||
      g.holdersPass !== true ||
      g.nonBotPass !== true ||
      g.engagementPass !== true
    );
  });
  auditChecks.push({
    id: 'radar_gates',
    label: 'Kiểm soát 5 cổng lọc Radar',
    status: invalidMatched.length === 0 ? 'pass' : 'fail',
    detail:
      invalidMatched.length === 0
        ? `Toàn bộ ${matchedTokens.length} kèo đạt 5/5 trên Radar đều khớp chặt bộ lọc hiện hành.`
        : `${invalidMatched.length} kèo gắn nhãn 5/5 nhưng lệch tiêu chí hiện tại.`,
  });

  // 6. Paper price poll freshness (5s)
  const openPositions = positions.filter((p) => p.status === 'open');
  const staleOpen = openPositions.filter((p) => {
    const ageSec = (nowMs - Date.parse(p.lastCheckedAt)) / 1000;
    return Number.isFinite(ageSec) && ageSec > 60;
  });
  auditChecks.push({
    id: 'paper_poll',
    label: 'Cập nhật giá kiểm thử (5 giây)',
    status: openPositions.length === 0 || staleOpen.length === 0 ? 'pass' : 'warn',
    detail:
      openPositions.length === 0
        ? 'Hiện chưa có lệnh mở cần theo dõi.'
        : staleOpen.length === 0
          ? `Tất cả ${openPositions.length} lệnh đang mở đều được cập nhật giá dưới 60s.`
          : `${staleOpen.length}/${openPositions.length} lệnh mở bị trễ cập nhật giá > 60s.`,
  });

  const failCount = auditChecks.filter((c) => c.status === 'fail').length;
  const warnCount = auditChecks.filter((c) => c.status === 'warn').length;
  const passCount = auditChecks.filter((c) => c.status === 'pass').length;
  const complianceScore = Math.round(((passCount + warnCount * 0.5) / auditChecks.length) * 100);
  const overallHealth: ObserverReport['overallHealth'] =
    failCount > 0 ? 'degraded' : warnCount > 0 ? 'attention' : 'healthy';

  // Cohort breakdowns
  const cohorts: ObserverCohortDimension[] = [
    buildCohortDimension('mc', 'Hiệu suất theo Vốn hóa (MC lúc vào)', positions, [
      { label: '< $70K', match: (p) => p.entryMc < 70_000 },
      { label: '$70K – $130K', match: (p) => p.entryMc >= 70_000 && p.entryMc <= 130_000 },
      { label: '$130K – $250K', match: (p) => p.entryMc > 130_000 && p.entryMc <= 250_000 },
      { label: '> $250K', match: (p) => p.entryMc > 250_000 },
    ]),
    buildCohortDimension('age', 'Hiệu suất theo Tuổi coin lúc vào', positions, [
      { label: '6h – 24h', match: (p) => p.entryAgeMinutes < 1440 },
      { label: '1 – 3 ngày', match: (p) => p.entryAgeMinutes >= 1440 && p.entryAgeMinutes <= 4320 },
      { label: '> 3 ngày', match: (p) => p.entryAgeMinutes > 4320 },
    ]),
    buildCohortDimension('holders', 'Hiệu suất theo Số Holders', positions, [
      { label: '< 1.500', match: (p) => p.entryHolders < 1500 },
      { label: '1.500 – 5.000', match: (p) => p.entryHolders >= 1500 && p.entryHolders <= 5000 },
      { label: '> 5.000', match: (p) => p.entryHolders > 5000 },
    ]),
    buildCohortDimension('interactions', 'Hiệu suất theo Tương tác X', positions, [
      { label: '3 – 200', match: (p) => p.interactions < 200 },
      { label: '200 – 1.000', match: (p) => p.interactions >= 200 && p.interactions <= 1000 },
      { label: '> 1.000', match: (p) => p.interactions > 1000 },
    ]),
    buildCohortDimension('gmgn', 'Hiệu suất theo On-chain GMGN & Bundler', positions, [
      { label: 'Smart Money ≥ 50', match: (p) => (p.gmgnSmartMoneyCount ?? -1) >= 50 },
      {
        label: 'Smart Money < 50',
        match: (p) => p.gmgnSmartMoneyCount !== null && p.gmgnSmartMoneyCount < 50,
      },
      {
        label: 'Bundler < 12%',
        match: (p) => p.gmgnBundlerRate !== null && p.gmgnBundlerRate < 0.12,
      },
      {
        label: 'Bundler 12%–20%',
        match: (p) =>
          p.gmgnBundlerRate !== null &&
          p.gmgnBundlerRate >= 0.12 &&
          p.gmgnBundlerRate <= 0.2,
      },
      {
        label: 'Bundler > 20%',
        match: (p) => p.gmgnBundlerRate !== null && p.gmgnBundlerRate > 0.2,
      },
      { label: 'KOL GMGN ≥ 8', match: (p) => (p.gmgnKolCount ?? -1) >= 8 },
      {
        label: 'KOL GMGN < 8',
        match: (p) => p.gmgnKolCount !== null && p.gmgnKolCount < 8,
      },
    ]),
  ];

  // Top KOL cohorts
  const byKol = new Map<string, PaperTradePosition[]>();
  for (const p of positions) {
    const key = p.caller || 'unknown';
    const arr = byKol.get(key) ?? [];
    arr.push(p);
    byKol.set(key, arr);
  }
  const kolRows = Array.from(byKol.entries())
    .map(([handle, list]) => summarizeCohort(`@${handle}`, list))
    .sort((a, b) => b.closedCount - a.closedCount || b.realizedPnlSol - a.realizedPnlSol || b.total - a.total)
    .slice(0, 8);
  if (kolRows.length > 0) {
    cohorts.push({ key: 'kol', title: 'Hiệu suất theo KOL gọi kèo', rows: kolRows });
  }

  const forensics = buildDeepForensics(
    positions,
    paper.config.stopLossPct,
    paper.config.takeProfitPct
  );

  // Quantitative Rule-Based Strategy Recommendations
  const closedTrades = paper.stats.closedTrades;
  const targetMin = 30;
  const ready = closedTrades >= targetMin;
  const recommendations: ObserverRecommendation[] = [];

  if (!ready) {
    recommendations.push({
      id: 'sample_size',
      priority: 'info',
      title: `Cần thêm ${targetMin - closedTrades} lệnh đã đóng để đủ mẫu thống kê tin cậy`,
      evidence: `Hiện mới có ${closedTrades}/${targetMin} lệnh đã chốt. Các phân tích phân khúc bên dưới mang tính tham khảo sớm và sẽ tự sắc nét hơn khi đạt 30–50 lệnh.`,
    });
  }

  // Check MC bucket gap
  const mcDim = cohorts.find((c) => c.key === 'mc');
  if (mcDim) {
    const qualified = mcDim.rows.filter((r) => r.tpCount + r.slCount >= 2 && r.winRatePct !== null);
    if (qualified.length >= 2) {
      const sorted = [...qualified].sort((a, b) => (b.winRatePct ?? 0) - (a.winRatePct ?? 0));
      const best = sorted[0];
      const worst = sorted[sorted.length - 1];
      if ((best.winRatePct ?? 0) - (worst.winRatePct ?? 0) >= 25) {
        if (worst.label === '$130K – $250K' && criteria.mcMax > 130_000) {
          recommendations.push({
            id: 'tighten_mc_max',
            priority: ready ? 'high' : 'medium',
            title: 'Thu hẹp trần vốn hóa (MC Max) xuống $130K',
            evidence: `Nhóm ${best.label} đang đạt Win-Rate ${best.winRatePct}% (${best.tpCount} TP / ${best.slCount} SL), trong khi nhóm ${worst.label} chỉ đạt ${worst.winRatePct}% (${worst.tpCount} TP / ${worst.slCount} SL).`,
            actionLabel: 'Áp dụng MC Max = $130K',
            criteriaPatch: { mcMax: 130_000 },
          });
        } else if (worst.label === '< $70K' && criteria.mcMin < 70_000) {
          recommendations.push({
            id: 'raise_mc_min',
            priority: ready ? 'high' : 'medium',
            title: 'Nâng sàn vốn hóa (MC Min) lên $70K để tránh nhiễu sớm',
            evidence: `Nhóm < $70K có Win-Rate ${worst.winRatePct}% (${worst.tpCount} TP / ${worst.slCount} SL), thấp hơn đáng kể so với nhóm ${best.label} (${best.winRatePct}%).`,
            actionLabel: 'Áp dụng MC Min = $70K',
            criteriaPatch: { mcMin: 70_000 },
          });
        }
      }
    }
  }

  // Check TP Sensitivity edge & MFE peak-before-SL leak
  const slTrades = positions.filter((p) => p.status === 'sl_hit');
  const nearMissSl = slTrades.filter((p) => p.maxPeakPct >= paper.config.takeProfitPct * 0.5);
  const currentTpRow = forensics.tpSensitivity.find(
    (r) => Math.round(r.tpPct) === Math.round(paper.config.takeProfitPct)
  );
  const bestTpRow = [...forensics.tpSensitivity].sort((a, b) => b.estPnlSol - a.estPnlSol)[0];

  if (
    closedTrades >= 20 &&
    bestTpRow &&
    currentTpRow &&
    bestTpRow.tpPct < paper.config.takeProfitPct &&
    bestTpRow.estPnlSol - currentTpRow.estPnlSol >= 0.15
  ) {
    recommendations.push({
      id: 'optimize_tp_sensitivity',
      priority: ready ? 'high' : 'medium',
      title: `Hạ mục tiêu chốt lời (TP) từ +${paper.config.takeProfitPct}% xuống +${bestTpRow.tpPct}%`,
      evidence: `Mô phỏng MFE trên ${closedTrades} lệnh cho thấy TP +${bestTpRow.tpPct}% đạt ${bestTpRow.estWinRatePct}% WR (${bestTpRow.estPnlSol > 0 ? '+' : ''}${bestTpRow.estPnlSol.toFixed(2)} SOL), tốt hơn mức hiện tại +${paper.config.takeProfitPct}% (${currentTpRow.estWinRatePct}% WR · ${currentTpRow.estPnlSol > 0 ? '+' : ''}${currentTpRow.estPnlSol.toFixed(2)} SOL).`,
      actionLabel: `Đặt TP = +${bestTpRow.tpPct}%`,
      paperConfigPatch: { takeProfitPct: bestTpRow.tpPct },
    });
  } else if (slTrades.length >= 2 && nearMissSl.length >= Math.ceil(slTrades.length * 0.5)) {
    const suggestedTp = Math.max(10, Math.round(paper.config.takeProfitPct * 0.75));
    recommendations.push({
      id: 'lower_tp_near_miss',
      priority: ready ? 'high' : 'medium',
      title: `Cân nhắc hạ chốt lời (TP) từ +${paper.config.takeProfitPct}% xuống +${suggestedTp}%`,
      evidence: `Có ${nearMissSl.length}/${slTrades.length} lệnh cắt lỗ từng kéo đỉnh lên từ +${(paper.config.takeProfitPct * 0.5).toFixed(0)}% trở lên trước khi quay đầu chạm SL.`,
      actionLabel: `Thử TP = +${suggestedTp}%`,
      paperConfigPatch: { takeProfitPct: suggestedTp },
    });
  }

  // Check Holders edge
  const holdersDim = cohorts.find((c) => c.key === 'holders');
  if (holdersDim) {
    const lowH = holdersDim.rows.find((r) => r.label === '< 1.500');
    const midHighH = holdersDim.rows.filter((r) => r.label !== '< 1.500' && r.tpCount + r.slCount >= 2);
    if (lowH && lowH.tpCount + lowH.slCount >= 2 && midHighH.length > 0) {
      const bestHigher = [...midHighH].sort((a, b) => (b.winRatePct ?? 0) - (a.winRatePct ?? 0))[0];
      if ((bestHigher.winRatePct ?? 0) - (lowH.winRatePct ?? 0) >= 20 && criteria.minHolders < 1000) {
        recommendations.push({
          id: 'raise_min_holders',
          priority: 'medium',
          title: 'Nâng ngưỡng Holders tối thiểu lên 1.000',
          evidence: `Nhóm Holders ${bestHigher.label} đạt Win-Rate ${bestHigher.winRatePct}%, vượt trội nhóm < 1.500 holders (${lowH.winRatePct ?? 0}%).`,
          actionLabel: 'Áp dụng Holders ≥ 1.000',
          criteriaPatch: { minHolders: 1000 },
        });
      }
    }
  }

  // Check slippage realism
  if (paper.config.slippageFeePct === 0 && closedTrades >= 3) {
    recommendations.push({
      id: 'slippage_realism',
      priority: 'info',
      title: 'Bật giả lập phí & trượt giá 3% để sát thực tế on-chain',
      evidence:
        'Hiện phí trượt giá đang để 0%. Khi đánh memecoin Solana thật, chi phí mua/bán + Priority Fee thường tiêu tốn khoảng 2%–4%/vòng.',
      actionLabel: 'Đặt phí giả lập = 3%',
      paperConfigPatch: { slippageFeePct: 3 },
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    uptimeSec: Math.round(uptimeSec),
    aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    overallHealth,
    complianceScore,
    sampleReadiness: {
      closedTrades,
      targetMin,
      ready,
      message: ready
        ? `Đã đạt ${closedTrades} lệnh đã đóng — đủ độ tin cậy để tối ưu bộ lọc.`
        : `Đang thu thập ${closedTrades}/${targetMin} lệnh đã đóng.`,
    },
    auditChecks,
    cohorts,
    recommendations,
    forensics,
  };
}

export async function analyzeObserverWithGemini(
  report: ObserverReport,
  input: ObserverRuntimeInput,
  question?: string
): Promise<ObserverAiAnalysis> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const nowIso = new Date().toISOString();
  if (!apiKey) {
    return {
      ok: false,
      aiConfigured: false,
      model: null,
      generatedAt: nowIso,
      summaryText: '',
      error:
        'Chưa gắn GEMINI_API_KEY trên máy chủ. Anh vẫn xem được toàn bộ bảng kiểm toán & đề xuất định lượng ở trên, hoặc thêm GEMINI_API_KEY vào Environment Variables của Render để bật phân tích AI.',
    };
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const contextPayload = {
      systemArchitecture: {
        scanIntervalSec: 15,
        hunterIntervalSec: 30,
        paperPollSec: 5,
        reentryCooldownHours: 2,
        dataSources: 'DexScreener + GeckoTerminal + GMGN + FxTwitter (không dùng X real-time firehose)',
      },
      health: {
        overallHealth: report.overallHealth,
        complianceScore: report.complianceScore,
        uptimeSec: report.uptimeSec,
        auditChecks: report.auditChecks,
      },
      criteria: input.criteria,
      paperConfig: input.paper.config,
      paperStats: input.paper.stats,
      sampleReadiness: report.sampleReadiness,
      forensics: report.forensics,
      cohorts: report.cohorts,
      recentClosedTrades: input.paper.positions
        .filter((p) => p.status !== 'open')
        .slice(0, 30)
        .map((p) => ({
          symbol: p.symbol,
          caller: p.caller,
          entryMc: p.entryMc,
          entryHolders: p.entryHolders,
          entryAgeHours: Number((p.entryAgeMinutes / 60).toFixed(1)),
          interactions: p.interactions,
          gmgnSmartMoney: p.gmgnSmartMoneyCount,
          gmgnKol: p.gmgnKolCount,
          gmgnBundler: p.gmgnBundlerRate,
          status: p.status,
          netPnlPct: p.netPnlPct,
          mfePct: p.maxPeakPct,
          maePct: p.maxDrawdownPct,
        })),
    };

    const promptText = question?.trim()
      ? `Câu hỏi của người vận hành: "${question.trim()}"\n\nDữ liệu phân tích sâu của SolPulse Radar:\n${JSON.stringify(contextPayload)}`
      : `Hãy phân tích sâu hệ thống SolPulse Radar dựa trên số liệu thực tế: (1) Chẩn đoán nguyên nhân gốc rễ gây cắt lỗ từ slBreakdown (vào ngay đỉnh <3% hay lỡ TP >=10%), (2) Đánh giá độ nhạy TP/SL và thời gian giữ lệnh (holdDuration), (3) So sánh kèo vào mới vs kèo lặp lại, (4) Chỉ ra các tổ hợp đa biến 2D thắng mạnh nhất (winningCombos) và bẫy chết người (losingCombos) bao gồm cả GMGN Smart Money/Bundler/KOL, và (5) Đưa ra 2–3 hành động tinh chỉnh bộ lọc cụ thể (tránh đề xuất tính năng ngoài giới hạn kiến trúc như X firehose).\n\nDữ liệu thực tế:\n${JSON.stringify(contextPayload)}`;

    const systemInstruction =
      'Bạn là kiến trúc sư định lượng (Quant Analyst) của hệ thống SolPulse Radar trên Solana. Trả lời hoàn toàn bằng tiếng Việt, sắc bén, đi thẳng vào nguyên nhân gốc rễ và số liệu MFE/MAE, phân tích tổ hợp đa biến 2D và độ nhạy TP/SL. Tuyệt đối không bịa số liệu, mọi con số nêu ra phải khớp với JSON được cung cấp.';

    const candidateModels = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] as const;
    let lastErrMessage = '';

    for (let i = 0; i < candidateModels.length; i += 1) {
      const modelName = candidateModels[i];
      try {
        const response = await ai.models.generateContent({
          model: modelName,
          contents: promptText,
          config: { systemInstruction },
        });
        return {
          ok: true,
          aiConfigured: true,
          model: modelName,
          generatedAt: new Date().toISOString(),
          summaryText: response.text?.trim() || 'Không có nội dung phản hồi từ mô hình.',
        };
      } catch (modelErr) {
        lastErrMessage = modelErr instanceof Error ? modelErr.message : String(modelErr);
        const isTransient =
          lastErrMessage.includes('503') ||
          lastErrMessage.includes('429') ||
          lastErrMessage.includes('UNAVAILABLE') ||
          lastErrMessage.toLowerCase().includes('high demand') ||
          lastErrMessage.toLowerCase().includes('overloaded');
        if (isTransient && i < candidateModels.length - 1) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        break;
      }
    }

    const isBusy =
      lastErrMessage.includes('503') ||
      lastErrMessage.includes('UNAVAILABLE') ||
      lastErrMessage.toLowerCase().includes('high demand');
    const isRateLimit =
      lastErrMessage.includes('429') ||
      lastErrMessage.includes('RESOURCE_EXHAUSTED') ||
      lastErrMessage.toLowerCase().includes('quota');

    const friendlyError = isBusy
      ? 'Máy chủ Google Gemini đang quá tải lượt truy cập tạm thời (503). Anh đợi khoảng 10–30 giây rồi bấm "Phân tích chiến lược" lại nhé.'
      : isRateLimit
        ? 'Đã chạm giới hạn lượt gọi miễn phí trong phút của Gemini (429). Anh đợi khoảng 1 phút rồi thử lại nhé.'
        : lastErrMessage || 'Lỗi gọi Gemini API từ máy chủ.';

    return {
      ok: false,
      aiConfigured: true,
      model: 'gemini-4-hydrogen',
      generatedAt: new Date().toISOString(),
      summaryText: '',
      error: friendlyError,
    };
  } catch (err) {
    return {
      ok: false,
      aiConfigured: true,
      model: 'gemini-4-hydrogen',
      generatedAt: new Date().toISOString(),
      summaryText: '',
      error: err instanceof Error ? err.message : 'Lỗi gọi Gemini API từ máy chủ.',
    };
  }
}

export async function analyzeCaiWithGemini(
  cai: CaiSnapshot,
  positions: PaperTradePosition[],
  question?: string
): Promise<ObserverAiAnalysis> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  const nowIso = new Date().toISOString();
  if (!apiKey) {
    return {
      ok: false,
      aiConfigured: false,
      model: null,
      generatedAt: nowIso,
      summaryText: '',
      error:
        'Chưa gắn GEMINI_API_KEY trên máy chủ. Toàn bộ bộ não định lượng & bộ lọc tự học CAI vẫn chạy 100% tự động; nếu muốn bật thêm phần giải thích bằng Gemini AI thì gắn GEMINI_API_KEY vào Environment Variables trên Render.',
    };
  }

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const winners = positions
      .filter((p) => p.status === 'tp_hit')
      .slice(0, 25)
      .map((p) => ({
        symbol: p.symbol,
        caller: p.caller,
        entryMc: p.entryMc,
        entryHolders: p.entryHolders,
        ageH: Number((p.entryAgeMinutes / 60).toFixed(1)),
        interactions: p.interactions,
        gmgnSmartMoney: p.gmgnSmartMoneyCount,
        gmgnKol: p.gmgnKolCount,
        gmgnBundler: p.gmgnBundlerRate,
        mfePct: p.maxPeakPct,
      }));

    const losersSample = positions
      .filter((p) => p.status === 'sl_hit')
      .slice(0, 25)
      .map((p) => ({
        symbol: p.symbol,
        caller: p.caller,
        entryMc: p.entryMc,
        entryHolders: p.entryHolders,
        ageH: Number((p.entryAgeMinutes / 60).toFixed(1)),
        interactions: p.interactions,
        gmgnSmartMoney: p.gmgnSmartMoneyCount,
        gmgnKol: p.gmgnKolCount,
        gmgnBundler: p.gmgnBundlerRate,
        mfePct: p.maxPeakPct,
        maePct: p.maxDrawdownPct,
      }));

    const payload = {
      modelVersion: cai.modelVersion,
      trainedTradesCount: cai.trainedTradesCount,
      baselineWinRatePct: cai.baselineWinRatePct,
      minScoreThreshold: cai.config.minScore,
      backtest: cai.backtest,
      forensics: cai.forensics,
      learnedPatterns: cai.learnedPatterns,
      liveCandidates: cai.liveCandidates.slice(0, 12).map((c) => ({
        symbol: c.symbol,
        mc: c.liveMc,
        holders: c.holders,
        score: c.evaluation.score,
        winProbPct: c.evaluation.winProbPct,
        verdict: c.evaluation.verdict,
        reasons: c.evaluation.matchedReasons,
        risks: c.evaluation.riskFlags,
      })),
      winners,
      losersSample,
    };

    const promptText = question?.trim()
      ? `Câu hỏi về Module CAI: "${question.trim()}"\n\nDữ liệu CAI & phân tích sâu:\n${JSON.stringify(payload)}`
      : `Dựa trên dữ liệu CAI (bao gồm forensics đa biến 2D, phân rã lệnh cắt lỗ MFE, độ nhạy TP/SL, tập thắng winners và tập thua losersSample), hãy đúc kết sâu sắc: (1) Công thức đa biến 2D thực sự tạo ra nhóm kèo chốt lời là gì, (2) Vì sao đa số lệnh cắt lỗ lại thất bại (rơi ngay lúc vào hay thiếu nhịp TP) và các bẫy tổ hợp nào cần né tuyệt đối, (3) Đánh giá hiệu quả thực chiến giữa tập gốc 5/5 vs sau khi CAI lọc ở ngưỡng ${cai.config.minScore}/100 và đề xuất cải thiện độ chính xác cho CAI.\n\nDữ liệu CAI:\n${JSON.stringify(payload)}`;

    const systemInstruction =
      'Bạn là kiến trúc sư định lượng của Module CAI trong SolPulse Radar. Phân tích đa chiều, đi sâu vào nguyên nhân MFE/MAE, tổ hợp 2D thắng/thua, Smart Money, Bundler và độ tin cậy mẫu. Trả lời bằng tiếng Việt sắc nét và bám chặt số liệu JSON.';

    const candidateModels = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] as const;
    let lastErrMessage = '';

    for (let i = 0; i < candidateModels.length; i += 1) {
      const modelName = candidateModels[i];
      try {
        const response = await ai.models.generateContent({
          model: modelName,
          contents: promptText,
          config: { systemInstruction },
        });
        return {
          ok: true,
          aiConfigured: true,
          model: modelName,
          generatedAt: new Date().toISOString(),
          summaryText: response.text?.trim() || 'Không có nội dung phản hồi từ mô hình.',
        };
      } catch (modelErr) {
        lastErrMessage = modelErr instanceof Error ? modelErr.message : String(modelErr);
        const isTransient =
          lastErrMessage.includes('503') ||
          lastErrMessage.includes('429') ||
          lastErrMessage.includes('UNAVAILABLE') ||
          lastErrMessage.toLowerCase().includes('high demand') ||
          lastErrMessage.toLowerCase().includes('overloaded');
        if (isTransient && i < candidateModels.length - 1) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        break;
      }
    }

    return {
      ok: false,
      aiConfigured: true,
      model: 'gemini-4-hydrogen',
      generatedAt: new Date().toISOString(),
      summaryText: '',
      error:
        lastErrMessage.includes('503') || lastErrMessage.toLowerCase().includes('high demand')
          ? 'Máy chủ Google Gemini đang quá tải tạm thời (503). Anh thử bấm lại sau 10–30 giây nhé.'
          : lastErrMessage || 'Lỗi gọi Gemini API từ máy chủ.',
    };
  } catch (err) {
    return {
      ok: false,
      aiConfigured: true,
      model: 'gemini-4-hydrogen',
      generatedAt: new Date().toISOString(),
      summaryText: '',
      error: err instanceof Error ? err.message : 'Lỗi gọi Gemini API từ máy chủ.',
    };
  }
}

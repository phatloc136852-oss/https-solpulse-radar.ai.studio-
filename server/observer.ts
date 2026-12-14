import { GoogleGenAI } from '@google/genai';
import path from 'node:path';
import type {
  CaiSnapshot,
  CoordinatedClusterPair,
  FilterCriteria,
  KolHunterSource,
  KolProfile,
  MonitoredToken,
  ObserverAiAnalysis,
  ObserverAuditCheck,
  ObserverCohortDimension,
  ObserverCohortRow,
  ObserverRecommendation,
  ObserverReport,
  PaperTradePosition,
  PaperTradeSnapshot,
  StrategySummarySnapshot,
  SupabaseRuntimeStatus,
  SystemArchitectureSnapshot,
} from '../src/shared/types.ts';
import { buildSystemArchitectureSnapshot } from './architectureInspector.ts';
import { buildDeepForensics } from './forensics.ts';
import { hasGmgnApiKey } from './gmgn.ts';

export interface ObserverRuntimeInput {
  uptimeSec: number;
  lastScanAt: string | null;
  lastHuntAt: string | null;
  tokens: MonitoredToken[];
  kols?: KolProfile[];
  clusters?: CoordinatedClusterPair[];
  hunterSources: KolHunterSource[];
  criteria: FilterCriteria;
  paper: PaperTradeSnapshot;
  standardSummary?: StrategySummarySnapshot;
  standardPositions?: PaperTradePosition[];
  analysisScope?: 'standard' | 'sandbox';
  cai?: CaiSnapshot;
  supabaseStatus?: SupabaseRuntimeStatus;
  webhookConfigured?: boolean;
  dataDir?: string;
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
  const scope: 'standard' | 'sandbox' = input.analysisScope === 'sandbox' ? 'sandbox' : 'standard';
  const isStandard = scope === 'standard';
  const analyzedPaperConfig = isStandard
    ? (input.standardSummary?.config ?? paper.config)
    : paper.config;
  const analyzedPaperStats = isStandard
    ? (input.standardSummary?.stats ?? paper.stats)
    : paper.stats;
  const positions = isStandard
    ? (input.standardPositions ?? input.standardSummary?.recentPositions ?? [])
    : paper.positions;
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

  // 3. Paper Trading TP/SL rule compliance (accounting for SV2 dynamic LP entrySlippagePct, current config fee, or legacy 0%-fee closes)
  const deviatedTrades = positions.filter((p) => {
    const dynFeePct =
      typeof p.entrySlippagePct === 'number' && Number.isFinite(p.entrySlippagePct)
        ? p.entrySlippagePct
        : analyzedPaperConfig.slippageFeePct;
    const cfgFeePct = analyzedPaperConfig.slippageFeePct;
    if (p.status === 'tp_hit') {
      const okDyn = Math.abs(p.netPnlPct - (analyzedPaperConfig.takeProfitPct - dynFeePct)) <= 0.35;
      const okCfg = Math.abs(p.netPnlPct - (analyzedPaperConfig.takeProfitPct - cfgFeePct)) <= 0.35;
      const okLegacyZero = Math.abs(p.netPnlPct - analyzedPaperConfig.takeProfitPct) <= 0.35;
      return !okDyn && !okCfg && !okLegacyZero;
    }
    if (p.status === 'sl_hit') {
      const okDyn = Math.abs(p.netPnlPct - (-analyzedPaperConfig.stopLossPct - dynFeePct)) <= 0.35;
      const okCfg = Math.abs(p.netPnlPct - (-analyzedPaperConfig.stopLossPct - cfgFeePct)) <= 0.35;
      const okLegacyZero = Math.abs(p.netPnlPct - -analyzedPaperConfig.stopLossPct) <= 0.35;
      return !okDyn && !okCfg && !okLegacyZero;
    }
    return false;
  });
  auditChecks.push({
    id: 'tp_sl_compliance',
    label: `Tuân thủ chốt lời / cắt lỗ (${isStandard ? 'Standard' : 'Sandbox'})`,
    status: deviatedTrades.length === 0 ? 'pass' : 'fail',
    detail:
      deviatedTrades.length === 0
        ? `100% lệnh đã đóng chốt đúng ngưỡng (+${analyzedPaperConfig.takeProfitPct}% / -${analyzedPaperConfig.stopLossPct}%).`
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
  const gmgnRequired = hasGmgnApiKey();
  const minSm = Math.max(0, criteria.minSmartMoney ?? 0);
  const minGKol = Math.max(0, criteria.minGmgnKol ?? 0);
  const invalidMatched = matchedTokens.filter((t) => {
    const mc = t.liveMc ?? 0;
    const age = t.liveAgeMinutes ?? 0;
    const holders = t.holders ?? 0;
    const sm = t.gmgnSmartDegenCount ?? null;
    const gKol = t.gmgnRenownedCount ?? null;
    const g = t.gates;
    const smInvalid =
      minSm > 0 && ((gmgnRequired && sm === null) || (sm !== null && sm < minSm));
    const gKolInvalid =
      minGKol > 0 && ((gmgnRequired && gKol === null) || (gKol !== null && gKol < minGKol));
    return (
      mc < criteria.mcMin ||
      mc > criteria.mcMax ||
      age < criteria.ageMinMinutes ||
      age > criteria.ageMaxMinutes ||
      holders < criteria.minHolders ||
      smInvalid ||
      gKolInvalid ||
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

  // 7. SV2 Persistence backend check (Supabase Postgres vs local_fallback / isolatedPreview)
  if (input.supabaseStatus) {
    const sb = input.supabaseStatus;
    auditChecks.push({
      id: 'storage_backend',
      label: 'Cơ sở dữ liệu bền vững SV2 (Supabase)',
      status: sb.schemaReady || sb.isolatedPreview ? 'pass' : sb.configured ? 'fail' : 'warn',
      detail: sb.isolatedPreview
        ? 'Preview AI Studio đang chạy độc lập cục bộ (.data/*.json), tách hoàn toàn khỏi Supabase Production trên Render.'
        : sb.schemaReady
          ? `Đã kết nối Supabase (${sb.urlHost ?? 'Postgres'}), đủ 11 bảng, Dual-Strategy & CAI học tách biệt.`
          : sb.configured
            ? `Đã gắn SUPABASE_URL nhưng gặp lỗi schema/kết nối: ${sb.lastError ?? 'Chưa chạy sql/schema.sql'}`
            : 'Đang chạy chế độ tạm cục bộ (.data/*.json). Gắn SUPABASE_URL & SUPABASE_SERVICE_ROLE_KEY để lưu vĩnh viễn.',
    });
  }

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
      { label: '$70K – $100K', match: (p) => p.entryMc >= 70_000 && p.entryMc < 100_000 },
      { label: '$100K – $170K', match: (p) => p.entryMc >= 100_000 && p.entryMc <= 170_000 },
      { label: '> $170K', match: (p) => p.entryMc > 170_000 },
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
    analyzedPaperConfig.stopLossPct,
    analyzedPaperConfig.takeProfitPct
  );

  // Quantitative Rule-Based Strategy Recommendations
  const closedTrades = analyzedPaperStats.closedTrades;
  const targetMin = 30;
  const ready = closedTrades >= targetMin;
  const recommendations: ObserverRecommendation[] = [];

  if (!ready) {
    recommendations.push({
      id: 'sample_size',
      priority: 'info',
      title: `Cần thêm ${targetMin - closedTrades} lệnh đã đóng (${isStandard ? 'Standard' : 'Sandbox'}) để đủ mẫu thống kê tin cậy`,
      evidence: `Hiện nguồn ${isStandard ? 'Standard Benchmark' : 'Sandbox'} có ${closedTrades}/${targetMin} lệnh đã chốt. Các phân tích phân khúc bên dưới sẽ tự sắc nét hơn khi đạt 30–50 lệnh.`,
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
        if (worst.label === '> $170K' && criteria.mcMax > 170_000) {
          recommendations.push({
            id: 'tighten_mc_max',
            priority: ready ? 'high' : 'medium',
            title: 'Thu hẹp trần vốn hóa (MC Max) xuống $170K',
            evidence: `Nhóm ${best.label} đang đạt Win-Rate ${best.winRatePct}% (${best.tpCount} TP / ${best.slCount} SL), trong khi nhóm ${worst.label} chỉ đạt ${worst.winRatePct}% (${worst.tpCount} TP / ${worst.slCount} SL).`,
            actionLabel: 'Áp dụng MC Max = $170K',
            criteriaPatch: { mcMax: 170_000 },
          });
        } else if (
          (worst.label === '< $70K' || worst.label === '$70K – $100K') &&
          criteria.mcMin < 100_000
        ) {
          recommendations.push({
            id: 'raise_mc_min',
            priority: ready ? 'high' : 'medium',
            title: 'Nâng sàn vốn hóa (MC Min) lên $100K để tránh bẫy MC nhỏ',
            evidence: `Nhóm ${worst.label} có Win-Rate ${worst.winRatePct}% (${worst.tpCount} TP / ${worst.slCount} SL), thấp hơn đáng kể so với nhóm ${best.label} (${best.winRatePct}%).`,
            actionLabel: 'Áp dụng MC Min = $100K',
            criteriaPatch: { mcMin: 100_000 },
          });
        }
      }
    }
  }

  // Check GMGN KOL & Smart Money edge
  const gmgnDim = cohorts.find((c) => c.key === 'gmgn');
  if (gmgnDim) {
    const highKol = gmgnDim.rows.find((r) => r.label === 'KOL GMGN ≥ 8');
    const lowKol = gmgnDim.rows.find((r) => r.label === 'KOL GMGN < 8');
    if (
      highKol &&
      lowKol &&
      highKol.tpCount + highKol.slCount >= 3 &&
      lowKol.tpCount + lowKol.slCount >= 3 &&
      (highKol.winRatePct ?? 0) - (lowKol.winRatePct ?? 0) >= 15 &&
      (criteria.minGmgnKol ?? 0) < 8
    ) {
      recommendations.push({
        id: 'raise_min_gmgn_kol',
        priority: 'high',
        title: 'Nâng chốt chặn KOL GMGN tối thiểu lên 8',
        evidence: `Nhóm KOL GMGN ≥ 8 đạt Win-Rate ${highKol.winRatePct}% (${highKol.tpCount} TP / ${highKol.slCount} SL · ${highKol.realizedPnlSol >= 0 ? '+' : ''}${highKol.realizedPnlSol.toFixed(3)} SOL), vượt xa nhóm < 8 (${lowKol.winRatePct ?? 0}% · ${lowKol.tpCount} TP / ${lowKol.slCount} SL).`,
        actionLabel: 'Áp dụng KOL GMGN ≥ 8',
        criteriaPatch: { minGmgnKol: 8 },
      });
    }

    const highSm = gmgnDim.rows.find((r) => r.label === 'Smart Money ≥ 50');
    const lowSm = gmgnDim.rows.find((r) => r.label === 'Smart Money < 50');
    if (
      highSm &&
      lowSm &&
      highSm.tpCount + highSm.slCount >= 3 &&
      lowSm.tpCount + lowSm.slCount >= 3 &&
      (highSm.winRatePct ?? 0) - (lowSm.winRatePct ?? 0) >= 12 &&
      (criteria.minSmartMoney ?? 0) < 50
    ) {
      recommendations.push({
        id: 'raise_min_smart_money',
        priority: ready ? 'high' : 'medium',
        title: 'Nâng chốt chặn Smart Money GMGN lên 50',
        evidence: `Nhóm Smart Money ≥ 50 đạt Win-Rate ${highSm.winRatePct}% (${highSm.tpCount} TP / ${highSm.slCount} SL), tốt hơn nhóm < 50 (${lowSm.winRatePct ?? 0}% · ${lowSm.tpCount} TP / ${lowSm.slCount} SL).`,
        actionLabel: 'Áp dụng Smart Money ≥ 50',
        criteriaPatch: { minSmartMoney: 50 },
      });
    }
  }

  // Check TP Sensitivity edge & MFE peak-before-SL leak
  const slTrades = positions.filter((p) => p.status === 'sl_hit');
  const nearMissSl = slTrades.filter((p) => p.maxPeakPct >= analyzedPaperConfig.takeProfitPct * 0.5);
  const currentTpRow = forensics.tpSensitivity.find(
    (r) => Math.round(r.tpPct) === Math.round(analyzedPaperConfig.takeProfitPct)
  );
  const bestTpRow = [...forensics.tpSensitivity].sort((a, b) => b.estPnlSol - a.estPnlSol)[0];

  if (
    closedTrades >= 20 &&
    bestTpRow &&
    currentTpRow &&
    bestTpRow.tpPct < analyzedPaperConfig.takeProfitPct &&
    bestTpRow.estPnlSol - currentTpRow.estPnlSol >= 0.15
  ) {
    recommendations.push({
      id: 'optimize_tp_sensitivity',
      priority: ready ? 'high' : 'medium',
      title: `Hạ mục tiêu chốt lời (TP) từ +${analyzedPaperConfig.takeProfitPct}% xuống +${bestTpRow.tpPct}%`,
      evidence: `Mô phỏng MFE trên ${closedTrades} lệnh cho thấy TP +${bestTpRow.tpPct}% đạt ${bestTpRow.estWinRatePct}% WR (${bestTpRow.estPnlSol > 0 ? '+' : ''}${bestTpRow.estPnlSol.toFixed(2)} SOL), tốt hơn mức hiện tại +${analyzedPaperConfig.takeProfitPct}% (${currentTpRow.estWinRatePct}% WR · ${currentTpRow.estPnlSol > 0 ? '+' : ''}${currentTpRow.estPnlSol.toFixed(2)} SOL).${isStandard ? ' (Standard Benchmark giữ cố định TP20/SL10 để CAI học chuẩn; nếu muốn thử TP này, chỉnh ở Sandbox)' : ''}`,
      ...(isStandard
        ? {}
        : {
            actionLabel: `Đặt Sandbox TP = +${bestTpRow.tpPct}%`,
            paperConfigPatch: { takeProfitPct: bestTpRow.tpPct },
          }),
    });
  } else if (slTrades.length >= 2 && nearMissSl.length >= Math.ceil(slTrades.length * 0.5)) {
    const suggestedTp = Math.max(10, Math.round(analyzedPaperConfig.takeProfitPct * 0.75));
    recommendations.push({
      id: 'lower_tp_near_miss',
      priority: ready ? 'high' : 'medium',
      title: `Cân nhắc hạ chốt lời (TP) từ +${analyzedPaperConfig.takeProfitPct}% xuống +${suggestedTp}%`,
      evidence: `Có ${nearMissSl.length}/${slTrades.length} lệnh cắt lỗ từng kéo đỉnh lên từ +${(analyzedPaperConfig.takeProfitPct * 0.5).toFixed(0)}% trở lên trước khi quay đầu chạm SL.${isStandard ? ' (Standard Benchmark cố định TP20/SL10; thử nghiệm trên Sandbox)' : ''}`,
      ...(isStandard
        ? {}
        : {
            actionLabel: `Thử Sandbox TP = +${suggestedTp}%`,
            paperConfigPatch: { takeProfitPct: suggestedTp },
          }),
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
  if (!isStandard && analyzedPaperConfig.slippageFeePct === 0 && closedTrades >= 3) {
    recommendations.push({
      id: 'slippage_realism',
      priority: 'info',
      title: 'Bật giả lập phí & trượt giá 3% để sát thực tế on-chain',
      evidence:
        'Hiện phí trượt giá Sandbox đang để 0%. Khi đánh memecoin Solana thật, chi phí mua/bán + Priority Fee thường tiêu tốn khoảng 2%–4%/vòng.',
      actionLabel: 'Đặt phí giả lập = 3%',
      paperConfigPatch: { slippageFeePct: 3 },
    });
  }

  const architecture = buildSystemArchitectureSnapshot({
    tokens,
    kols: input.kols ?? [],
    clusters: input.clusters ?? [],
    hunterSources,
    criteria,
    paper,
    cai: input.cai,
    supabaseStatus: input.supabaseStatus,
    webhookConfigured: Boolean(input.webhookConfigured),
    dataDir: input.dataDir ?? path.resolve(process.cwd(), '.data'),
  });

  // Structural bottleneck recommendations from live pipeline architecture inspection
  if (architecture.tokenFunnel.totalMonitored >= 5) {
    const worstGate = [...architecture.tokenFunnel.gates]
      .filter((g) => g.passCount + g.failCount >= 3 && g.passRatePct !== null)
      .sort((a, b) => (a.passRatePct ?? 100) - (b.passRatePct ?? 100))[0];

    if (worstGate && (worstGate.passRatePct ?? 100) <= 45) {
      recommendations.push({
        id: `bottleneck_${worstGate.gateKey}`,
        priority: 'medium',
        title: `Điểm nghẽn phễu lớn nhất đang nằm ở ${worstGate.label} (tỷ lệ đạt ${worstGate.passRatePct}%)`,
        evidence: `Trong ${architecture.tokenFunnel.totalMonitored} CA đang quét, cổng "${worstGate.label}" (${worstGate.ruleText}) đang loại ${worstGate.failCount} CA và chờ ${worstGate.pendingCount} CA. Top lý do: ${architecture.tokenFunnel.topFailReasons[0]?.reason ?? 'chưa đạt ngưỡng'}.`,
      });
    }
  }

  const standardClosedCount =
    input.standardSummary?.stats.closedTrades ??
    (input.standardPositions?.filter((p) => p.status !== 'open').length ?? 0);
  const sandboxClosedCount = paper.stats.closedTrades;

  return {
    generatedAt: new Date().toISOString(),
    uptimeSec: Math.round(uptimeSec),
    aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    analysisSource: scope,
    analysisSourceLabel: isStandard
      ? 'Standard Benchmark (TP20/SL10 · Dữ liệu chuẩn)'
      : 'Sandbox (Kiểm thử tùy biến)',
    analyzedPaperConfig,
    standardClosedCount,
    sandboxClosedCount,
    overallHealth,
    complianceScore,
    sampleReadiness: {
      closedTrades,
      targetMin,
      ready,
      message: ready
        ? `Đã đạt ${closedTrades} lệnh đã đóng (${isStandard ? 'Standard' : 'Sandbox'}) — đủ độ tin cậy để tối ưu bộ lọc.`
        : `Đang thu thập ${closedTrades}/${targetMin} lệnh đã đóng (${isStandard ? 'Standard' : 'Sandbox'}).`,
    },
    auditChecks,
    cohorts,
    recommendations,
    forensics,
    architecture,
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

    const scope: 'standard' | 'sandbox' =
      report.analysisSource ?? (input.analysisScope === 'sandbox' ? 'sandbox' : 'standard');
    const isStandard = scope === 'standard';
    const analyzedConfig = isStandard
      ? (input.standardSummary?.config ?? input.paper.config)
      : input.paper.config;
    const analyzedStats = isStandard
      ? (input.standardSummary?.stats ?? input.paper.stats)
      : input.paper.stats;
    const analyzedPositions = isStandard
      ? (input.standardPositions ?? input.standardSummary?.recentPositions ?? [])
      : input.paper.positions;

    const contextPayload = {
      activeAnalysisSource: scope,
      analysisSourceRule: isStandard
        ? 'Các bảng cohorts, forensics và recentClosedTrades dưới đây lấy 100% từ Standard Benchmark (TP20/SL10 cố định), tách rời hoàn toàn khỏi Sandbox.'
        : 'Các bảng cohorts, forensics và recentClosedTrades dưới đây lấy 100% từ Sandbox, tách rời hoàn toàn khỏi Standard Benchmark.',
      systemArchitectureBlueprint: {
        stack: 'SV2 Modular Express + WebSocket (/ws?since=) + React/Vite + Supabase Postgres (Dual-Strategy) + AI Studio Free (@google/genai)',
        storageMode: input.supabaseStatus?.storageMode ?? 'local_fallback',
        layers: report.architecture?.stages,
        constraints: 'Quota-first pipeline: quét On-chain/Dex/TG trước (30s), chỉ bắn tỉa X /status/ cho ca qua phễu, Paper poll 5s + OHLCV backfill, Dual-Strategy tách Standard Benchmark TP20/SL10 làm nguồn học sạch cho CAI.',
      },
      standardBenchmark: input.standardSummary
        ? {
            config: input.standardSummary.config,
            stats: input.standardSummary.stats,
          }
        : undefined,
      sandboxBenchmark: {
        config: input.paper.config,
        stats: input.paper.stats,
      },
      livePipelineTelemetry: {
        tokenFunnel: report.architecture?.tokenFunnel,
        kolAndClusterGraph: report.architecture?.kolAndClusterGraph,
        hunterSources: report.architecture?.sources,
        persistenceAndEnv: report.architecture?.persistenceAndEnv,
      },
      health: {
        overallHealth: report.overallHealth,
        complianceScore: report.complianceScore,
        uptimeSec: report.uptimeSec,
        auditChecks: report.auditChecks,
      },
      criteria: input.criteria,
      paperConfig: analyzedConfig,
      paperStats: analyzedStats,
      sampleReadiness: report.sampleReadiness,
      forensics: report.forensics,
      cohorts: report.cohorts,
      caiSummary: input.cai
        ? {
            modelVersion: input.cai.modelVersion,
            minScore: input.cai.config.minScore,
            backtest: input.cai.backtest,
            livePickedCount: input.cai.calls.length,
          }
        : undefined,
      recentClosedTrades: analyzedPositions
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
      ? `Câu hỏi của người vận hành (nguồn đang phân tích: ${scope}): "${question.trim()}"\n\nDữ liệu toàn bộ cấu trúc 6 tầng & định lượng SolPulse Radar:\n${JSON.stringify(contextPayload)}`
      : `Hãy đọc sâu toàn bộ cấu trúc 6 tầng của SolPulse Radar trên nguồn dữ liệu sạch "${scope}" và phân tích toàn diện: (1) Đánh giá đường ống dữ liệu từ Nguồn săn -> Anti-Bot/Union-Find -> Phễu 5 cổng Radar (chỉ rõ điểm nghẽn cổng nào rớt/pending nhiều nhất & độ phủ GMGN/FxTwitter), (2) Chẩn đoán gốc rễ lệnh cắt lỗ (slBreakdown) & độ nhạy TP/SL, (3) Đọc tổ hợp 2D thắng mạnh / bẫy thua, (4) Chỉ ra rủi ro kiến trúc/hạ tầng trong persistenceAndEnv, và (5) Đề xuất 2–3 nâng cấp hoặc chỉnh thông số cụ thể ngay trong giới hạn hệ thống.\n\nDữ liệu thực tế:\n${JSON.stringify(contextPayload)}`;

    const systemInstruction =
      'Bạn là Kiến trúc sư trưởng & Quant Lead của SolPulse Radar V2 (SV2) trên Solana. Bạn nắm toàn bộ cấu trúc 6 tầng (server/ingest/pipeline.ts, server/hunter.ts, rollingIndex.ts, evaluator.ts, liveFetcher.ts, gmgn.ts, engine/strategyManager.ts, paperTrader.ts, caiEngine.ts, forensics.ts, db/repository.ts, observer.ts). Trả lời hoàn toàn bằng tiếng Việt, sắc bén, đối chiếu cả điểm nghẽn kiến trúc lẫn số liệu MFE/MAE & tổ hợp 2D. Phân biệt rạch ròi Standard Benchmark và Sandbox theo activeAnalysisSource. Tuyệt đối không bịa số liệu.';

    const candidateModels = ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const;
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
  question?: string,
  architecture?: SystemArchitectureSnapshot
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
      upstreamArchitecture: architecture
        ? {
            tokenFunnel: architecture.tokenFunnel,
            kolAndClusterGraph: architecture.kolAndClusterGraph,
            structuralRisks: architecture.persistenceAndEnv.structuralRisks,
          }
        : undefined,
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
      ? `Câu hỏi về Module CAI: "${question.trim()}"\n\nDữ liệu CAI, forensics & cấu trúc thượng nguồn SolPulse:\n${JSON.stringify(payload)}`
      : `Dựa trên dữ liệu CAI (bao gồm forensics đa biến 2D, cấu trúc phễu thượng nguồn upstreamArchitecture, độ phủ GMGN/X, tập thắng winners và tập thua losersSample), hãy đúc kết sâu sắc: (1) Công thức đa biến 2D tạo ra nhóm kèo chốt lời, (2) Nguyên nhân lệnh cắt lỗ thất bại & bẫy 2D cần né, (3) Điểm nghẽn thượng nguồn nào ảnh hưởng đến chất lượng kèo vào CAI (ví dụ thiếu GMGN/X engagement hay co-blast), và (4) Đánh giá ngưỡng ${cai.config.minScore}/100.\n\nDữ liệu CAI:\n${JSON.stringify(payload)}`;

    const systemInstruction =
      'Bạn là kiến trúc sư định lượng của Module CAI trong SolPulse Radar. Phân tích cả mô hình CAI (7 chiều 1D + 2D combos), MFE/MAE và ảnh hưởng từ phễu 5 cổng thượng nguồn. Trả lời bằng tiếng Việt sắc nét và bám chặt số liệu JSON.';

    const candidateModels = ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const;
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

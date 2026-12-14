import {
  Activity,
  AlertTriangle,
  BrainCircuit,
  Check,
  CheckCircle2,
  Copy,
  Layers,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  FilterCriteria,
  ObserverAiAnalysis,
  ObserverCohortDimension,
  ObserverRecommendation,
  ObserverReport,
  PaperTradeConfig,
} from '../shared/types';
import { formatTimeAgo, formatUsd } from '../utils/format';

interface ObserverViewProps {
  criteria: FilterCriteria;
  paperConfig: PaperTradeConfig;
  onApplyCriteriaPatch: (patch: Partial<FilterCriteria>) => Promise<void>;
  onApplyPaperConfigPatch: (patch: Partial<PaperTradeConfig>) => Promise<void>;
}

const QUICK_QUESTIONS = [
  'Đọc sâu toàn bộ cấu trúc 6 tầng của SolPulse để tìm điểm nghẽn và lỗi thiết kế',
  'Tổng hợp toàn bộ vận hành hiện tại và đề xuất tối ưu bộ lọc',
  'Hệ thống kiểm thử có đang tuân thủ đúng quy tắc TP/SL và 5 cổng lọc không?',
  'Phân khúc MC, Tuổi và Holders nào đang có Win-Rate tốt nhất?',
];

function formatDuration(sec: number): string {
  if (sec < 60) return `${sec} giây`;
  if (sec < 3600) return `${Math.floor(sec / 60)} phút`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return m > 0 ? `${h}h ${m}p` : `${h} giờ`;
}

function formatSolSigned(val: number): string {
  const prefix = val > 0 ? '+' : '';
  return `${prefix}${val.toFixed(3)} SOL`;
}

function isPatchAlreadyApplied(
  rec: ObserverRecommendation,
  criteria: FilterCriteria,
  paperConfig: PaperTradeConfig
): boolean {
  const cPatch = rec.criteriaPatch;
  const pPatch = rec.paperConfigPatch;
  if (!cPatch && !pPatch) return false;

  if (cPatch) {
    for (const [k, v] of Object.entries(cPatch)) {
      const key = k as keyof FilterCriteria;
      if (criteria[key] !== v) return false;
    }
  }
  if (pPatch) {
    for (const [k, v] of Object.entries(pPatch)) {
      const key = k as keyof PaperTradeConfig;
      if (paperConfig[key] !== v) return false;
    }
  }
  return true;
}

export function ObserverView({
  criteria,
  paperConfig,
  onApplyCriteriaPatch,
  onApplyPaperConfigPatch,
}: ObserverViewProps) {
  const [analysisSource, setAnalysisSource] = useState<'standard' | 'sandbox'>('standard');
  const [report, setReport] = useState<ObserverReport | null>(null);
  const [loadingReport, setLoadingReport] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeDimension, setActiveDimension] =
    useState<ObserverCohortDimension['key']>('mc');
  const [applyingId, setApplyingId] = useState<string | null>(null);
  const [appliedNotice, setAppliedNotice] = useState<string | null>(null);
  const [copiedSummary, setCopiedSummary] = useState(false);

  const [question, setQuestion] = useState('');
  const [analyzingAi, setAnalyzingAi] = useState(false);
  const [aiAnalysis, setAiAnalysis] = useState<ObserverAiAnalysis | null>(null);

  const fetchReport = useCallback(
    async (scopeOverride?: 'standard' | 'sandbox') => {
      const targetScope = scopeOverride ?? analysisSource;
      setLoadingReport(true);
      setLoadError(null);
      try {
        const res = await fetch(`/api/observer?scope=${targetScope}`);
        if (!res.ok) {
          setLoadError('Không tải được báo cáo kiểm toán từ máy chủ.');
          return;
        }
        const data = (await res.json()) as ObserverReport;
        setReport(data);
      } catch {
        setLoadError('Lỗi kết nối tới API kiểm toán /api/observer.');
      } finally {
        setLoadingReport(false);
      }
    },
    [analysisSource]
  );

  useEffect(() => {
    void fetchReport();
  }, [fetchReport]);

  const activePaperConfig = report?.analyzedPaperConfig ?? paperConfig;

  const activeCohort = useMemo(() => {
    if (!report || report.cohorts.length === 0) return null;
    return report.cohorts.find((c) => c.key === activeDimension) ?? report.cohorts[0];
  }, [report, activeDimension]);

  const handleApplyRecommendation = async (rec: ObserverRecommendation) => {
    setApplyingId(rec.id);
    setAppliedNotice(null);
    try {
      if (rec.criteriaPatch) {
        await onApplyCriteriaPatch(rec.criteriaPatch);
      }
      if (rec.paperConfigPatch) {
        await onApplyPaperConfigPatch(rec.paperConfigPatch);
      }
      setAppliedNotice(`Đã áp dụng: ${rec.actionLabel || rec.title}`);
      await fetchReport();
    } finally {
      setApplyingId(null);
    }
  };

  const handleAnalyzeWithAi = async (customQuestion?: string) => {
    const q = (customQuestion ?? question).trim();
    setAnalyzingAi(true);
    try {
      const res = await fetch('/api/observer/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: q || undefined, scope: analysisSource }),
      });
      const data = (await res.json()) as {
        report?: ObserverReport;
        analysis?: ObserverAiAnalysis;
      };
      if (data.report) setReport(data.report);
      if (data.analysis) setAiAnalysis(data.analysis);
    } catch {
      setAiAnalysis({
        ok: false,
        aiConfigured: Boolean(report?.aiConfigured),
        model: null,
        generatedAt: new Date().toISOString(),
        summaryText: '',
        error: 'Không kết nối được tới /api/observer/analyze.',
      });
    } finally {
      setAnalyzingAi(false);
    }
  };

  const handleCopySummary = async () => {
    if (!report) return;
    const lines: string[] = [
      `=== BÁO CÁO QUAN SÁT SOLPULSE RADAR (${new Date(report.generatedAt).toLocaleString('vi-VN')}) ===`,
      `Nguồn phân tích: ${report.analysisSourceLabel ?? (analysisSource === 'standard' ? 'Standard Benchmark' : 'Sandbox')}`,
      `Trạng thái: ${report.overallHealth.toUpperCase()} | Điểm tuân thủ: ${report.complianceScore}% | Uptime: ${formatDuration(report.uptimeSec)}`,
      `Mẫu kiểm thử: ${report.sampleReadiness.closedTrades}/${report.sampleReadiness.targetMin} lệnh đã đóng`,
      `Bộ lọc: MC ${formatUsd(criteria.mcMin)}-${formatUsd(criteria.mcMax)} | H >= ${criteria.minHolders} | SM >= ${criteria.minSmartMoney} | gKOL >= ${criteria.minGmgnKol} | X >= ${criteria.minInteractions}`,
      `TP/SL (${analysisSource}): +${activePaperConfig.takeProfitPct}% / -${activePaperConfig.stopLossPct}% | Trượt giá: ${activePaperConfig.slippageFeePct}%`,
      '',
      '--- KIỂM TOÁN HỆ THỐNG ---',
      ...report.auditChecks.map((c) => `[${c.status.toUpperCase()}] ${c.label}: ${c.detail}`),
      '',
      '--- ĐỀ XUẤT CHIẾN LƯỢC ---',
      ...report.recommendations.map((r) => `- ${r.title}: ${r.evidence}`),
    ];

    if (report.cohorts.length > 0) {
      lines.push('', '--- PHÂN KHÚC DỮ LIỆU ---');
      for (const dim of report.cohorts) {
        lines.push(`* ${dim.title}:`);
        for (const r of dim.rows) {
          lines.push(
            `  - ${r.label}: ${r.total} lệnh (${r.tpCount} TP / ${r.slCount} SL), WR ${r.winRatePct ?? '—'}%, PnL ${formatSolSigned(r.realizedPnlSol)}, Đỉnh TB ${r.avgPeakPct ?? '—'}%`
          );
        }
      }
    }

    if (report.forensics) {
      const f = report.forensics;
      lines.push(
        '',
        '--- CHẨN ĐOÁN SÂU MFE/MAE & ĐA BIẾN 2D ---',
        f.diagnosticSummary,
        `SL Breakdown (${f.slBreakdown.totalSl} SL): Rơi ngay <3%: ${f.slBreakdown.instantDumpCount} (${f.slBreakdown.instantDumpPct}%) | Hồi 3-10%: ${f.slBreakdown.mildBounceCount} | Gần chạm TP >=10%: ${f.slBreakdown.nearMissCount} (${f.slBreakdown.nearMissPct}%)`,
        ...f.tpSensitivity.map(
          (t) =>
            `TP +${t.tpPct}% / SL -${t.slPct}%: ${t.estWins}W/${t.estLosses}L (${t.estWinRatePct}% WR) -> ${formatSolSigned(t.estPnlSol)}`
        ),
        ...f.winningCombos.map(
          (c) => `[TỔ HỢP THẮNG] ${c.label}: ${c.tpCount}TP/${c.slCount}SL (${c.winRatePct}% WR, ${formatSolSigned(c.pnlSol)})`
        ),
        ...f.losingCombos.map(
          (c) => `[BẪY 2D] ${c.label}: ${c.tpCount}TP/${c.slCount}SL (${c.winRatePct}% WR, ${formatSolSigned(c.pnlSol)})`
        )
      );
    }

    if (report.architecture) {
      const arch = report.architecture;
      lines.push(
        '',
        '--- KIẾN TRÚC ĐƯỜNG ỐNG 6 TẦNG & PHỄU 5 CỔNG ---',
        ...arch.stages.map(
          (s) => `[Tầng ${s.order}] ${s.name} (${s.modulePath}): ${s.note} [${s.health.toUpperCase()}]`
        ),
        `Phễu token: ${arch.tokenFunnel.totalMonitored} đang quét -> ${arch.tokenFunnel.matched} đạt 5/5 | ${arch.tokenFunnel.partial} partial | ${arch.tokenFunnel.pending} pending | ${arch.tokenFunnel.rejected} rejected`,
        `Độ phủ dữ liệu: GMGN ${arch.tokenFunnel.gmgnCoveragePct}% | FxTwitter ${arch.tokenFunnel.engagementCoveragePct}%`,
        ...arch.tokenFunnel.gates.map(
          (g) => `  * ${g.label} (${g.ruleText}): Pass ${g.passCount} / Fail ${g.failCount} / Pending ${g.pendingCount} (${g.passRatePct ?? '—'}%)`
        ),
        `KOL Graph: ${arch.kolAndClusterGraph.totalKols} KOL (${arch.kolAndClusterGraph.humanKols} thật, ${arch.kolAndClusterGraph.botKols} bot) · ${arch.kolAndClusterGraph.collapsedClusterPairs} cụm co-blast Union-Find`,
        ...arch.persistenceAndEnv.structuralRisks.map((r) => `[RỦI RO CẤU TRÚC] ${r}`)
      );
    }

    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopiedSummary(true);
      window.setTimeout(() => setCopiedSummary(false), 2500);
    } catch {
      // Ignore clipboard failure in restricted contexts
    }
  };

  const healthMeta = useMemo(() => {
    if (!report) {
      return { label: 'Đang kiểm tra', className: 'text-slate-300' };
    }
    if (report.overallHealth === 'healthy') {
      return { label: 'Ổn định chuẩn', className: 'text-emerald-400' };
    }
    if (report.overallHealth === 'attention') {
      return { label: 'Cần lưu ý', className: 'text-amber-300' };
    }
    return { label: 'Có sai lệch', className: 'text-rose-400' };
  }, [report]);

  const progressPct = report
    ? Math.min(100, Math.round((report.sampleReadiness.closedTrades / report.sampleReadiness.targetMin) * 100))
    : 0;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex items-center gap-2.5">
            <BrainCircuit className="h-5 w-5 text-emerald-400 shrink-0" />
            <h1 className="font-display text-xl font-bold text-slate-50">
              Bộ não Quan sát &amp; Cố vấn Chiến lược
            </h1>
          </div>
          <p className="mt-1 text-sm text-slate-400 max-w-3xl">
            Kiểm chứng độ ổn định máy chủ, đối chiếu tính tuân thủ 5 cổng lọc &amp; TP/SL của kiểm thử, đồng thời tổng hợp hiệu suất từng phân khúc CA để đề xuất tinh chỉnh bộ lọc.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <div className="inline-flex rounded-lg border border-white/10 bg-[#111723] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setAnalysisSource('standard')}
              className={`rounded-md px-2.5 py-1.5 font-medium transition-colors ${
                analysisSource === 'standard'
                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Standard Benchmark ({report?.standardClosedCount ?? '—'})
            </button>
            <button
              type="button"
              onClick={() => setAnalysisSource('sandbox')}
              className={`rounded-md px-2.5 py-1.5 font-medium transition-colors ${
                analysisSource === 'sandbox'
                  ? 'bg-sky-500/20 text-sky-300 border border-sky-500/30'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Sandbox ({report?.sandboxClosedCount ?? '—'})
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handleCopySummary()}
            disabled={!report}
            className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-[#111723] px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-white/5 disabled:opacity-50 transition-colors"
          >
            {copiedSummary ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Copy className="h-3.5 w-3.5 text-slate-400" />
            )}
            <span>{copiedSummary ? 'Đã sao chép báo cáo' : 'Copy tóm tắt báo cáo'}</span>
          </button>

          <button
            type="button"
            onClick={() => void fetchReport()}
            disabled={loadingReport}
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-60 transition-colors"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingReport ? 'animate-spin' : ''}`} />
            <span>Làm mới kiểm toán</span>
          </button>
        </div>
      </div>

      {loadError && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-4 py-3 text-xs text-rose-200">
          {loadError}
        </div>
      )}

      {/* Top KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
          <div className="text-xs font-medium text-slate-400">Trạng thái vận hành</div>
          <div className={`mt-1.5 font-display text-xl font-bold ${healthMeta.className}`}>
            {healthMeta.label}
          </div>
          <div className="mt-1 text-xs font-mono-tabular text-slate-400">
            Uptime: {report ? formatDuration(report.uptimeSec) : '—'} ·{' '}
            {report ? formatTimeAgo(report.generatedAt) : '—'}
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
          <div className="text-xs font-medium text-slate-400">Điểm tuân thủ quy tắc</div>
          <div className="mt-1.5 font-mono-tabular text-xl font-bold text-slate-50">
            {report ? `${report.complianceScore}%` : '—'}
          </div>
          <div className="mt-1 text-xs text-slate-400">
            {report
              ? `${report.auditChecks.filter((c) => c.status === 'pass').length}/${report.auditChecks.length} hạng mục đạt chuẩn`
              : 'Đang kiểm tra 6 quy tắc'}
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-400">
            <span>Mẫu thống kê (mốc 30 lệnh)</span>
            <span className="font-mono-tabular text-slate-300">{progressPct}%</span>
          </div>
          <div className="mt-1.5 font-mono-tabular text-xl font-bold text-slate-50">
            {report
              ? `${report.sampleReadiness.closedTrades} / ${report.sampleReadiness.targetMin}`
              : '—'}
          </div>
          <div className="mt-2 h-1.5 w-full rounded-sm bg-slate-800 overflow-hidden">
            <div
              className="h-full bg-emerald-500 transition-all"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
          <div className="text-xs font-medium text-slate-400">
            Cấu hình đang kiểm soát ({analysisSource === 'standard' ? 'Standard' : 'Sandbox'})
          </div>
          <div className="mt-1.5 font-mono-tabular text-base font-bold text-slate-50">
            MC {formatUsd(criteria.mcMin)}–{formatUsd(criteria.mcMax)}
          </div>
          <div className="mt-1 text-xs font-mono-tabular text-slate-400">
            TP +{activePaperConfig.takeProfitPct}% · SL -{activePaperConfig.stopLossPct}% · SM≥{criteria.minSmartMoney} · gKOL≥{criteria.minGmgnKol}
          </div>
        </div>
      </div>

      {/* Audit Checks */}
      <section className="rounded-lg border border-white/10 bg-[#111723] p-5">
        <div className="flex items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-400" />
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Kiểm toán vận hành &amp; tuân thủ quy tắc
            </h2>
          </div>
          <span className="text-xs text-slate-400">
            Đối chiếu trực tiếp dữ liệu live trên server
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {(report?.auditChecks ?? []).map((check) => {
            const Icon =
              check.status === 'pass'
                ? CheckCircle2
                : check.status === 'warn'
                  ? AlertTriangle
                  : XCircle;
            const statusText =
              check.status === 'pass' ? 'Đạt' : check.status === 'warn' ? 'Lưu ý' : 'Lỗi';
            const badgeStyle =
              check.status === 'pass'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : check.status === 'warn'
                  ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                  : 'border-rose-500/30 bg-rose-500/10 text-rose-300';
            const iconColor =
              check.status === 'pass'
                ? 'text-emerald-400'
                : check.status === 'warn'
                  ? 'text-amber-300'
                  : 'text-rose-400';

            return (
              <div
                key={check.id}
                className="rounded-lg border border-white/10 bg-[#0B0F17]/70 p-3.5 flex items-start gap-3"
              >
                <Icon className={`h-4 w-4 mt-0.5 shrink-0 ${iconColor}`} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-100">{check.label}</span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[11px] font-medium border shrink-0 ${badgeStyle}`}
                    >
                      {statusText}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-400 leading-relaxed">{check.detail}</p>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Auto Quantitative Recommendations */}
      <section className="rounded-lg border border-white/10 bg-[#111723] p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-4">
          <div className="flex items-center gap-2">
            <TrendingUp className="h-4 w-4 text-emerald-400" />
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Đề xuất tinh chỉnh bộ lọc &amp; TP/SL tự động
            </h2>
          </div>
          {appliedNotice && (
            <span className="text-xs font-medium text-emerald-400">{appliedNotice}</span>
          )}
        </div>

        <div className="space-y-3">
          {(report?.recommendations ?? []).map((rec) => {
            const hasPatch = Boolean(rec.criteriaPatch || rec.paperConfigPatch);
            const applied = isPatchAlreadyApplied(rec, criteria, activePaperConfig);
            const priorityStyle =
              rec.priority === 'high'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : rec.priority === 'medium'
                  ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                  : 'border-white/10 bg-white/5 text-slate-300';
            const priorityLabel =
              rec.priority === 'high'
                ? 'Ưu tiên cao'
                : rec.priority === 'medium'
                  ? 'Đáng cân nhắc'
                  : 'Theo dõi thêm';

            return (
              <div
                key={rec.id}
                className="rounded-lg border border-white/10 bg-[#0B0F17]/70 p-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-between"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded px-1.5 py-0.5 text-[11px] font-medium border ${priorityStyle}`}
                    >
                      {priorityLabel}
                    </span>
                    <h3 className="text-sm font-semibold text-slate-100">{rec.title}</h3>
                  </div>
                  <p className="text-xs text-slate-400 leading-relaxed">{rec.evidence}</p>
                </div>

                {hasPatch && (
                  <button
                    type="button"
                    disabled={applied || applyingId === rec.id}
                    onClick={() => void handleApplyRecommendation(rec)}
                    className={`shrink-0 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors ${
                      applied
                        ? 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-300 cursor-default'
                        : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400 disabled:opacity-60'
                    }`}
                  >
                    {applied
                      ? 'Đã áp dụng'
                      : applyingId === rec.id
                        ? 'Đang lưu...'
                        : rec.actionLabel || 'Áp dụng đề xuất'}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Cohort Breakdown Matrix */}
      <section className="rounded-lg border border-white/10 bg-[#111723] p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between mb-4">
          <div>
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Phân tích hiệu suất theo phân khúc CA
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              So sánh tỷ lệ thắng và biên độ đỉnh/đáy (MFE/MAE) theo từng nhóm dữ liệu đầu vào
            </p>
          </div>

          {report && report.cohorts.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {report.cohorts.map((dim) => {
                const active = activeCohort?.key === dim.key;
                const shortTitle: Record<ObserverCohortDimension['key'], string> = {
                  mc: 'MC lúc vào',
                  age: 'Tuổi coin',
                  holders: 'Holders',
                  interactions: 'Tương tác X',
                  kol: 'Theo KOL',
                  gmgn: 'GMGN & Bundler',
                };
                return (
                  <button
                    key={dim.key}
                    type="button"
                    onClick={() => setActiveDimension(dim.key)}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                      active
                        ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                        : 'border border-white/10 bg-[#0B0F17] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {shortTitle[dim.key]}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {!activeCohort || activeCohort.rows.length === 0 ? (
          <div className="rounded-lg border border-white/10 bg-[#0B0F17]/60 px-4 py-8 text-center text-xs text-slate-400">
            Chưa có lệnh kiểm thử nào để phân tích phân khúc. Hãy để hệ thống mở lệnh tự động khi có kèo đạt 5/5 hoặc sang tab Kiểm thử bấm mở lệnh.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-white/10 text-slate-400">
                  <th className="py-2.5 pr-4 font-medium">Nhóm ({activeCohort.title})</th>
                  <th className="py-2.5 px-3 font-medium text-right">Tổng lệnh</th>
                  <th className="py-2.5 px-3 font-medium text-right">Đã đóng (TP / SL)</th>
                  <th className="py-2.5 px-3 font-medium text-right">Win-Rate</th>
                  <th className="py-2.5 px-3 font-medium text-right">Lãi ròng</th>
                  <th className="py-2.5 px-3 font-medium text-right">Đỉnh TB (MFE)</th>
                  <th className="py-2.5 pl-3 font-medium text-right">Đáy TB (MAE)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 font-mono-tabular">
                {activeCohort.rows.map((row) => {
                  const pnlColor =
                    row.realizedPnlSol > 0
                      ? 'text-emerald-400'
                      : row.realizedPnlSol < 0
                        ? 'text-rose-400'
                        : 'text-slate-300';
                  const wrColor =
                    row.winRatePct === null
                      ? 'text-slate-400'
                      : row.winRatePct >= 50
                        ? 'text-emerald-400'
                        : 'text-amber-300';

                  return (
                    <tr key={row.label} className="hover:bg-white/[0.02]">
                      <td className="py-2.5 pr-4 font-sans font-medium text-slate-100">
                        {row.label}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-300">
                        {row.total}
                        {row.openCount > 0 && (
                          <span className="ml-1 text-slate-500">({row.openCount} mở)</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-300">
                        {row.closedCount}{' '}
                        <span className="text-slate-500">
                          ({row.tpCount}/{row.slCount})
                        </span>
                      </td>
                      <td className={`py-2.5 px-3 text-right font-semibold ${wrColor}`}>
                        {row.winRatePct !== null ? `${row.winRatePct}%` : '—'}
                      </td>
                      <td className={`py-2.5 px-3 text-right font-semibold ${pnlColor}`}>
                        {formatSolSigned(row.realizedPnlSol)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-emerald-400">
                        {row.avgPeakPct !== null ? `+${row.avgPeakPct.toFixed(1)}%` : '—'}
                      </td>
                      <td className="py-2.5 pl-3 text-right text-rose-400">
                        {row.avgDrawdownPct !== null ? `${row.avgDrawdownPct.toFixed(1)}%` : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Deep Quantitative Forensics Section */}
      {report?.forensics && report.sampleReadiness.closedTrades > 0 && (
        <section className="rounded-lg border border-white/10 bg-[#111723] p-5 space-y-5">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-emerald-400" />
              <h2 className="font-display text-sm font-semibold text-slate-100">
                Chẩn đoán Sâu Hành vi Lệnh (MFE/MAE), Độ nhạy TP/SL &amp; Tổ hợp Đa biến 2D
              </h2>
            </div>
            <p className="text-xs text-slate-400 leading-relaxed">
              {report.forensics.diagnosticSummary}
            </p>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {/* SL Failure Forensics */}
            <div className="rounded-lg border border-white/10 bg-[#0B0F17]/70 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-slate-200">
                  Phân rã nguyên nhân Cắt lỗ ({report.forensics.slBreakdown.totalSl} SL)
                </h3>
              </div>
              {report.forensics.slBreakdown.totalSl === 0 ? (
                <p className="text-xs text-slate-400">Chưa có lệnh cắt lỗ nào.</p>
              ) : (
                <div className="space-y-2.5 text-xs">
                  <div className="flex h-2 w-full overflow-hidden rounded-sm bg-slate-800">
                    <div
                      className="bg-rose-500"
                      style={{
                        width: `${report.forensics.slBreakdown.instantDumpPct}%`,
                      }}
                      title="Rơi ngay lúc vào (<+3%)"
                    />
                    <div
                      className="bg-amber-400"
                      style={{
                        width: `${Math.max(
                          0,
                          100 -
                            report.forensics.slBreakdown.instantDumpPct -
                            report.forensics.slBreakdown.nearMissPct
                        )}%`,
                      }}
                      title="Hồi nhẹ (+3% đến +10%)"
                    />
                    <div
                      className="bg-sky-400"
                      style={{
                        width: `${report.forensics.slBreakdown.nearMissPct}%`,
                      }}
                      title="Gần chạm TP (≥ +10%)"
                    />
                  </div>
                  <div className="space-y-1.5 font-mono-tabular">
                    <div className="flex items-center justify-between">
                      <span className="font-sans text-slate-300">Rơi ngay lúc vào (&lt;+3% MFE)</span>
                      <span className="text-rose-400 font-semibold">
                        {report.forensics.slBreakdown.instantDumpCount} ({report.forensics.slBreakdown.instantDumpPct}%)
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="font-sans text-slate-300">Hồi nhẹ (+3% đến +10%)</span>
                      <span className="text-amber-300 font-semibold">
                        {report.forensics.slBreakdown.mildBounceCount}
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="font-sans text-slate-300">Gần chạm TP (≥ +10% MFE)</span>
                      <span className="text-sky-300 font-semibold">
                        {report.forensics.slBreakdown.nearMissCount} ({report.forensics.slBreakdown.nearMissPct}%)
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Hold Duration + Fresh vs Repeat */}
            <div className="rounded-lg border border-white/10 bg-[#0B0F17]/70 p-4 space-y-3">
              <h3 className="text-xs font-semibold text-slate-200">
                Thời gian giữ lệnh &amp; Kèo Mới vs Lặp lại
              </h3>
              <div className="grid grid-cols-2 gap-2 text-xs font-mono-tabular">
                <div className="rounded border border-white/10 bg-[#111723] p-2.5">
                  <div className="font-sans text-[11px] text-slate-400">Trung vị giữ TP / SL</div>
                  <div className="mt-1 font-semibold text-slate-100">
                    {report.forensics.holdDuration.medianTpMinutes !== null
                      ? `${report.forensics.holdDuration.medianTpMinutes}p`
                      : '—'}{' '}
                    /{' '}
                    {report.forensics.holdDuration.medianSlMinutes !== null
                      ? `${report.forensics.holdDuration.medianSlMinutes}p`
                      : '—'}
                  </div>
                </div>
                <div className="rounded border border-white/10 bg-[#111723] p-2.5">
                  <div className="font-sans text-[11px] text-slate-400">WR theo tốc độ đóng</div>
                  <div className="mt-1 text-[11px] text-slate-200">
                    &lt;15p: {report.forensics.holdDuration.fastWrPct ?? '—'}% · &gt;60p:{' '}
                    {report.forensics.holdDuration.slowWrPct ?? '—'}%
                  </div>
                </div>
              </div>
              <div className="space-y-1.5 text-xs font-mono-tabular">
                <div className="flex items-center justify-between">
                  <span className="font-sans text-slate-300">Vào CA lần đầu (Fresh)</span>
                  <span className="text-slate-200">
                    {report.forensics.freshVsRepeat.freshTp}TP/{report.forensics.freshVsRepeat.freshSl}SL (
                    {report.forensics.freshVsRepeat.freshWinRatePct ?? '—'}% ·{' '}
                    {formatSolSigned(report.forensics.freshVsRepeat.freshPnlSol)})
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="font-sans text-slate-300">Vào lặp lại CA (Repeat)</span>
                  <span className="text-slate-200">
                    {report.forensics.freshVsRepeat.repeatTp}TP/{report.forensics.freshVsRepeat.repeatSl}SL (
                    {report.forensics.freshVsRepeat.repeatWinRatePct ?? '—'}% ·{' '}
                    {formatSolSigned(report.forensics.freshVsRepeat.repeatPnlSol)})
                  </span>
                </div>
              </div>
            </div>

            {/* TP Sensitivity Matrix */}
            <div className="rounded-lg border border-white/10 bg-[#0B0F17]/70 p-4 space-y-2.5">
              <h3 className="text-xs font-semibold text-slate-200">
                Mô phỏng độ nhạy Chốt lời (TP vs SL -{activePaperConfig.stopLossPct}%)
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs font-mono-tabular">
                  <thead>
                    <tr className="border-b border-white/10 text-slate-400 font-sans">
                      <th className="py-1.5 pr-2 font-medium">Mức TP</th>
                      <th className="py-1.5 px-2 font-medium text-right">Thắng/Thua</th>
                      <th className="py-1.5 px-2 font-medium text-right">WR</th>
                      <th className="py-1.5 pl-2 font-medium text-right">Ước tính PnL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/5">
                    {report.forensics.tpSensitivity.map((row) => {
                      const isCurrent = Math.round(row.tpPct) === Math.round(activePaperConfig.takeProfitPct);
                      const pnlCls =
                        row.estPnlSol > 0
                          ? 'text-emerald-400'
                          : row.estPnlSol < 0
                            ? 'text-rose-400'
                            : 'text-slate-200';
                      return (
                        <tr key={row.tpPct} className={isCurrent ? 'bg-white/[0.03]' : ''}>
                          <td className="py-1.5 pr-2 text-slate-100 font-semibold">
                            +{row.tpPct}% {isCurrent ? '(Hiện tại)' : ''}
                          </td>
                          <td className="py-1.5 px-2 text-right text-slate-300">
                            {row.estWins}/{row.estLosses}
                          </td>
                          <td className="py-1.5 px-2 text-right text-slate-200">
                            {row.estWinRatePct}%
                          </td>
                          <td className={`py-1.5 pl-2 text-right font-semibold ${pnlCls}`}>
                            {formatSolSigned(row.estPnlSol)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* 2D Multi-Factor Combos */}
          {(report.forensics.winningCombos.length > 0 ||
            report.forensics.losingCombos.length > 0) && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="rounded-lg border border-emerald-500/20 bg-[#0B0F17]/70 p-4 space-y-2.5">
                <h3 className="text-xs font-semibold text-emerald-300">
                  Tổ hợp 2 biến Thắng mạnh nhất (Edge đa chiều)
                </h3>
                {report.forensics.winningCombos.length === 0 ? (
                  <p className="text-xs text-slate-400">Chưa có tổ hợp thắng vượt trội.</p>
                ) : (
                  <div className="space-y-2">
                    {report.forensics.winningCombos.map((c) => (
                      <div
                        key={c.key}
                        className="flex items-center justify-between gap-3 rounded border border-white/10 bg-[#111723] px-3 py-2 text-xs"
                      >
                        <span className="font-medium text-slate-100">{c.label}</span>
                        <span className="font-mono-tabular text-emerald-400 font-semibold shrink-0">
                          {c.winRatePct}% WR · {c.tpCount}TP/{c.slCount}SL · {formatSolSigned(c.pnlSol)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="rounded-lg border border-rose-500/20 bg-[#0B0F17]/70 p-4 space-y-2.5">
                <h3 className="text-xs font-semibold text-rose-300">
                  Tổ hợp 2 biến Bẫy cắt lỗ nặng nhất
                </h3>
                {report.forensics.losingCombos.length === 0 ? (
                  <p className="text-xs text-slate-400">Chưa phát hiện bẫy 2 biến rõ rệt.</p>
                ) : (
                  <div className="space-y-2">
                    {report.forensics.losingCombos.map((c) => (
                      <div
                        key={c.key}
                        className="flex items-center justify-between gap-3 rounded border border-white/10 bg-[#111723] px-3 py-2 text-xs"
                      >
                        <span className="font-medium text-slate-100">{c.label}</span>
                        <span className="font-mono-tabular text-rose-400 font-semibold shrink-0">
                          {c.winRatePct}% WR · {c.tpCount}TP/{c.slCount}SL · {formatSolSigned(c.pnlSol)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* 6-Layer System Architecture & Pipeline Bottleneck Inspector */}
      {report?.architecture && (
        <section className="rounded-lg border border-white/10 bg-[#111723] p-5 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <Layers className="h-4 w-4 text-emerald-400" />
                <h2 className="font-display text-sm font-semibold text-slate-100">
                  Cấu trúc Hệ thống SolPulse (6 Tầng) &amp; Phễu 5 Cổng Thời gian thực
                </h2>
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                Bộ não đọc trực tiếp kiến trúc từng module máy chủ, phễu loại kèo ở 5 cổng, mạng lưới KOL/Cluster và độ phủ dữ liệu API.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono-tabular">
              <span
                className={`rounded border px-2 py-0.5 ${
                  report.architecture.persistenceAndEnv.gmgnApiKeyConfigured
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                    : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                }`}
              >
                GMGN {report.architecture.persistenceAndEnv.gmgnApiKeyConfigured ? 'OK' : 'Thiếu key'}
              </span>
              <span
                className={`rounded border px-2 py-0.5 ${
                  report.architecture.persistenceAndEnv.geminiApiKeyConfigured
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                    : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                }`}
              >
                Gemini {report.architecture.persistenceAndEnv.geminiApiKeyConfigured ? 'OK' : 'Chưa gắn'}
              </span>
            </div>
          </div>

          {/* 6 Pipeline Stages */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {report.architecture.stages.map((st) => {
              const badgeCls =
                st.health === 'active'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : st.health === 'bottleneck'
                    ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                    : 'border-rose-500/30 bg-rose-500/10 text-rose-300';
              const badgeText =
                st.health === 'active'
                  ? 'Thông suốt'
                  : st.health === 'bottleneck'
                    ? 'Điểm nghẽn'
                    : 'Suy giảm';

              return (
                <div
                  key={st.id}
                  className="rounded-lg border border-white/10 bg-[#0B0F17]/70 p-3.5 space-y-1.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[11px] font-mono-tabular text-slate-400">
                        Tầng {st.order} · {st.modulePath}
                      </div>
                      <div className="text-xs font-semibold text-slate-100">{st.name}</div>
                    </div>
                    <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium shrink-0 ${badgeCls}`}>
                      {badgeText}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 leading-relaxed">{st.summary}</p>
                  <div className="pt-1 flex items-center justify-between gap-2 text-[11px] font-mono-tabular text-slate-300 border-t border-white/5">
                    <span className="truncate">{st.note}</span>
                    <span className="text-slate-500 shrink-0">{st.cadence}</span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* 5-Gate Funnel + KOL & Source Graph */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-lg border border-white/10 bg-[#0B0F17]/70 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-slate-200">
                  Phễu 5 Cổng Radar ({report.architecture.tokenFunnel.totalMonitored} CA đang theo dõi)
                </h3>
                <span className="text-[11px] font-mono-tabular text-slate-400">
                  GMGN {report.architecture.tokenFunnel.gmgnCoveragePct}% · X{' '}
                  {report.architecture.tokenFunnel.engagementCoveragePct}%
                </span>
              </div>

              <div className="space-y-2 text-xs font-mono-tabular">
                {report.architecture.tokenFunnel.gates.map((g) => {
                  const pct = g.passRatePct ?? 0;
                  const barColor =
                    g.passRatePct === null
                      ? 'bg-slate-600'
                      : pct >= 60
                        ? 'bg-emerald-500'
                        : pct >= 35
                          ? 'bg-amber-400'
                          : 'bg-rose-500';

                  return (
                    <div key={g.gateKey} className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-sans text-slate-200">
                          {g.label}{' '}
                          <span className="text-[11px] text-slate-500">({g.ruleText})</span>
                        </span>
                        <span className="text-slate-300 shrink-0">
                          {g.passCount} đạt · {g.failCount} rớt · {g.pendingCount} chờ (
                          {g.passRatePct !== null ? `${g.passRatePct}%` : '—'})
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-sm bg-slate-800 overflow-hidden">
                        <div className={`h-full ${barColor}`} style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>

              {report.architecture.tokenFunnel.topFailReasons.length > 0 && (
                <div className="pt-2 border-t border-white/10 text-[11px] text-slate-400 space-y-1">
                  <div className="font-semibold text-slate-300">Lý do rớt cổng nhiều nhất:</div>
                  <div className="flex flex-wrap gap-1.5">
                    {report.architecture.tokenFunnel.topFailReasons.slice(0, 4).map((r) => (
                      <span
                        key={r.reason}
                        className="rounded border border-white/10 bg-[#111723] px-2 py-0.5 font-mono-tabular text-slate-300"
                      >
                        {r.reason} ({r.count})
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="rounded-lg border border-white/10 bg-[#0B0F17]/70 p-4 space-y-3">
              <h3 className="text-xs font-semibold text-slate-200">
                Đồ thị KOL Anti-Bot, Cụm Co-blast &amp; Cảnh báo Cấu trúc
              </h3>

              <div className="grid grid-cols-3 gap-2 text-xs font-mono-tabular">
                <div className="rounded border border-white/10 bg-[#111723] p-2.5">
                  <div className="font-sans text-[11px] text-slate-400">KOL thật / Tổng</div>
                  <div className="mt-1 font-bold text-emerald-400">
                    {report.architecture.kolAndClusterGraph.humanKols} /{' '}
                    {report.architecture.kolAndClusterGraph.totalKols}
                  </div>
                </div>
                <div className="rounded border border-white/10 bg-[#111723] p-2.5">
                  <div className="font-sans text-[11px] text-slate-400">Bot / Nghi ngờ</div>
                  <div className="mt-1 font-bold text-rose-400">
                    {report.architecture.kolAndClusterGraph.botKols} /{' '}
                    {report.architecture.kolAndClusterGraph.suspectKols}
                  </div>
                </div>
                <div className="rounded border border-white/10 bg-[#111723] p-2.5">
                  <div className="font-sans text-[11px] text-slate-400">Cụm Union-Find</div>
                  <div className="mt-1 font-bold text-amber-300">
                    {report.architecture.kolAndClusterGraph.collapsedClusterPairs} cụm gộp
                  </div>
                </div>
              </div>

              {report.architecture.persistenceAndEnv.structuralRisks.length === 0 ? (
                <div className="rounded border border-emerald-500/20 bg-emerald-500/5 px-3 py-2.5 text-xs text-emerald-300">
                  Đường ống cấu trúc, biến môi trường và độ phủ dữ liệu đang vận hành cân bằng.
                </div>
              ) : (
                <div className="space-y-2">
                  {report.architecture.persistenceAndEnv.structuralRisks.map((risk, idx) => (
                    <div
                      key={idx}
                      className="rounded border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs text-amber-200 leading-relaxed"
                    >
                      {risk}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {/* AI Strategy Synthesis */}
      <section className="rounded-lg border border-white/10 bg-[#111723] p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-3">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-emerald-400" />
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Tổng hợp &amp; Hỏi đáp Chiến lược bằng AI
            </h2>
          </div>
          <span className="text-xs text-slate-400">
            {report?.aiConfigured
              ? 'AI tổng hợp (AI Studio Free) đã sẵn sàng trên máy chủ'
              : 'Chế độ định lượng cục bộ (gắn GEMINI_API_KEY miễn phí từ AI Studio để bật AI)'}
          </span>
        </div>

        <div className="flex flex-wrap gap-2 mb-3">
          {QUICK_QUESTIONS.map((q) => (
            <button
              key={q}
              type="button"
              disabled={analyzingAi}
              onClick={() => {
                setQuestion(q);
                void handleAnalyzeWithAi(q);
              }}
              className="rounded-md border border-white/10 bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-300 hover:border-emerald-500/40 hover:text-emerald-300 disabled:opacity-50 transition-colors text-left"
            >
              {q}
            </button>
          ))}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleAnalyzeWithAi();
          }}
          className="flex flex-col sm:flex-row gap-2.5"
        >
          <input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Đặt câu hỏi cụ thể cho bộ não AI (để trống nếu muốn tổng hợp toàn diện)..."
            className="flex-1 rounded-lg border border-white/10 bg-[#0B0F17] px-3.5 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={analyzingAi}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-60 shrink-0 transition-colors"
          >
            <Sparkles className={`h-3.5 w-3.5 ${analyzingAi ? 'animate-spin' : ''}`} />
            <span>{analyzingAi ? 'Đang phân tích...' : 'Phân tích chiến lược'}</span>
          </button>
        </form>

        {aiAnalysis && (
          <div className="mt-4 rounded-lg border border-white/10 bg-[#0B0F17]/80 p-4">
            {aiAnalysis.ok ? (
              <div>
                <div className="flex items-center justify-between gap-2 mb-2 text-[11px] text-slate-400">
                  <span>Phân tích dựa trên số liệu thực tế lúc {formatTimeAgo(aiAnalysis.generatedAt)}</span>
                  {aiAnalysis.model && <span className="font-mono-tabular">{aiAnalysis.model}</span>}
                </div>
                <div className="whitespace-pre-wrap text-xs text-slate-200 leading-relaxed">
                  {aiAnalysis.summaryText}
                </div>
              </div>
            ) : (
              <div className="text-xs text-amber-200 leading-relaxed">
                {aiAnalysis.error || 'Chưa thực hiện được phân tích AI.'}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

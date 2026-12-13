import {
  Activity,
  AlertTriangle,
  Bot,
  Brain,
  CheckCircle2,
  ExternalLink,
  Flame,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  TrendingUp,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  CaiConfig,
  CaiSnapshot,
  ObserverAiAnalysis,
  PaperTradeStatus,
} from '../shared/types';
import { formatAge, formatPriceUsd, formatTimeAgo, formatUsd, getDebotAppUrl, getDebotLinkProps } from '../utils/format';

interface CaiModuleViewProps {
  snapshot: CaiSnapshot;
  onRetrain: () => Promise<void>;
  onUpdateConfig: (patch: Partial<CaiConfig>) => Promise<{ ok: boolean; error?: string } | void>;
  onCloseCall: (id: string) => Promise<{ ok: boolean; error?: string } | void>;
  onResetCalls: () => Promise<void>;
  onSelectToken: (mint: string) => void;
}

const CAI_QUICK_PROMPTS = [
  'Đúc kết công thức tạo ra các kèo chốt lời và những bẫy cắt lỗ lớn nhất hiện tại',
  'Đọc cấu trúc phễu 5 cổng thượng nguồn đang ảnh hưởng thế nào đến chất lượng kèo vào CAI?',
  'Ngưỡng điểm CAI bao nhiêu là tối ưu nhất giữa tỷ lệ thắng và số lượng kèo?',
  'Nhận xét các kèo đang đạt 5/5 trên Radar theo góc nhìn của bộ não CAI',
];

const DIMENSION_LABELS: Record<string, string> = {
  mcBucket: 'Vốn hóa (MC)',
  smartMoneyBucket: 'Smart Money',
  bundlerBucket: 'Ví gom (Bundler)',
  momentum5mBucket: 'Động lượng 5m',
  gmgnKolBucket: 'KOL GMGN',
  lpRatioBucket: 'Độ dày LP/MC',
  holdersBucket: 'Holders',
  buyPressureBucket: 'Áp lực Mua/Bán',
  interactionsBucket: 'Tương tác X',
  ageBucket: 'Tuổi coin',
};

function formatSolSigned(val: number): string {
  const prefix = val > 0 ? '+' : '';
  return `${prefix}${val.toFixed(3)} SOL`;
}

function outcomeBadge(status: PaperTradeStatus): { label: string; className: string } {
  switch (status) {
    case 'tp_hit':
      return {
        label: 'Chốt lời',
        className: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
      };
    case 'sl_hit':
      return {
        label: 'Cắt lỗ',
        className: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
      };
    case 'timeout':
      return {
        label: 'Hết giờ',
        className: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
      };
    case 'manual_closed':
      return {
        label: 'Đóng tay',
        className: 'border-white/15 bg-white/5 text-slate-300',
      };
    default:
      return {
        label: 'Đang mở',
        className: 'border-sky-500/30 bg-sky-500/10 text-sky-300',
      };
  }
}

export function CaiModuleView({
  snapshot,
  onRetrain,
  onUpdateConfig,
  onCloseCall,
  onResetCalls,
  onSelectToken,
}: CaiModuleViewProps) {
  const {
    config,
    backtest,
    learnedPatterns,
    calls,
    liveCandidates,
    forensics,
    memory,
    breakEvenWinRatePct,
  } = snapshot;

  const [minScoreInput, setMinScoreInput] = useState(config.minScore);
  const lastServerMinScoreRef = useRef(config.minScore);
  const [retraining, setRetraining] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [configFeedback, setConfigFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [closingCallId, setClosingCallId] = useState<string | null>(null);
  const [closeCallError, setCloseCallError] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const [question, setQuestion] = useState('');
  const [analyzingAi, setAnalyzingAi] = useState(false);
  const [aiAnalysis, setAiAnalysis] = useState<ObserverAiAnalysis | null>(null);

  useEffect(() => {
    if (config.minScore !== lastServerMinScoreRef.current) {
      lastServerMinScoreRef.current = config.minScore;
      setMinScoreInput(config.minScore);
    }
  }, [config.minScore]);

  useEffect(() => {
    if (!configFeedback) return;
    const t = window.setTimeout(() => setConfigFeedback(null), 3500);
    return () => window.clearTimeout(t);
  }, [configFeedback]);

  const winDrivers = useMemo(
    () => learnedPatterns.filter((p) => p.kind === 'win_driver'),
    [learnedPatterns]
  );
  const lossTraps = useMemo(
    () => learnedPatterns.filter((p) => p.kind === 'loss_trap'),
    [learnedPatterns]
  );

  const caiLiveStats = useMemo(() => {
    const decided = calls.filter((c) => c.outcomeStatus === 'tp_hit' || c.outcomeStatus === 'sl_hit');
    const tp = decided.filter((c) => c.outcomeStatus === 'tp_hit').length;
    const sl = decided.filter((c) => c.outcomeStatus === 'sl_hit').length;
    const timeouts = calls.filter((c) => c.outcomeStatus === 'timeout').length;
    const manualClosed = calls.filter((c) => c.outcomeStatus === 'manual_closed').length;
    const openCalls = calls.filter((c) => c.outcomeStatus === 'open');
    const closedCalls = calls.filter((c) => c.outcomeStatus !== 'open');
    const realizedPnlSol = closedCalls.reduce((acc, c) => acc + c.netPnlSol, 0);
    const floatingPnlSol = openCalls.reduce((acc, c) => acc + c.netPnlSol, 0);
    const totalPnlSol = realizedPnlSol + floatingPnlSol;
    return {
      total: calls.length,
      open: openCalls.length,
      tp,
      sl,
      timeouts,
      manualClosed,
      winRate: decided.length > 0 ? Math.round((tp / decided.length) * 100) : null,
      realizedPnlSol: Number(realizedPnlSol.toFixed(3)),
      floatingPnlSol: Number(floatingPnlSol.toFixed(3)),
      pnlSol: Number(totalPnlSol.toFixed(3)),
    };
  }, [calls]);

  const handleCloseCallClick = async (id: string) => {
    setClosingCallId(id);
    setCloseCallError(null);
    try {
      const result = await onCloseCall(id);
      if (result && !result.ok) {
        setCloseCallError(result.error || 'Không đóng được lệnh CAI.');
      }
    } catch {
      setCloseCallError('Lỗi kết nối khi đóng lệnh CAI.');
    } finally {
      setClosingCallId(null);
    }
  };

  const handleRetrainClick = async () => {
    setRetraining(true);
    setConfigFeedback(null);
    try {
      await onRetrain();
      setConfigFeedback({
        kind: 'ok',
        text: 'Đã học lại bộ nhớ dài hạn và tự nạp trọng số mới cho CAI.',
      });
    } catch {
      setConfigFeedback({
        kind: 'err',
        text: 'Lỗi khi chạy chu kỳ tự học lại CAI.',
      });
    } finally {
      setRetraining(false);
    }
  };

  const clampScore = (val: number) => Math.max(40, Math.min(85, Math.round(val)));

  const handleApplyScore = async (rawScore: number) => {
    const nextScore = clampScore(rawScore);
    setMinScoreInput(nextScore);
    setSavingConfig(true);
    setConfigFeedback(null);
    try {
      const result = await onUpdateConfig({ minScore: nextScore });
      if (result && !result.ok) {
        setConfigFeedback({
          kind: 'err',
          text: result.error || 'Không lưu được ngưỡng gọi kèo.',
        });
      } else {
        lastServerMinScoreRef.current = nextScore;
        setConfigFeedback({
          kind: 'ok',
          text: `Đã lưu ngưỡng ${nextScore} điểm`,
        });
      }
    } catch {
      setConfigFeedback({ kind: 'err', text: 'Lỗi kết nối khi lưu ngưỡng.' });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleAnalyzeCai = async (customQuestion?: string) => {
    const q = (customQuestion ?? question).trim();
    setAnalyzingAi(true);
    try {
      const res = await fetch('/api/cai/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: q || undefined }),
      });
      const data = (await res.json()) as { analysis?: ObserverAiAnalysis };
      if (data.analysis) setAiAnalysis(data.analysis);
    } catch {
      setAiAnalysis({
        ok: false,
        aiConfigured: false,
        model: null,
        generatedAt: new Date().toISOString(),
        summaryText: '',
        error: 'Không kết nối được tới máy chủ /api/cai/analyze.',
      });
    } finally {
      setAnalyzingAi(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <Bot className="h-5 w-5 text-emerald-400 shrink-0" />
            <h1 className="font-display text-xl font-bold text-slate-50">
              Module CAI — Kèo AI Tinh Chọn &amp; Tự Học
            </h1>
            <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-mono-tabular text-emerald-300">
              v{snapshot.modelVersion} · {snapshot.trainedTradesCount} lệnh đã học
            </span>
            {snapshot.trainingSource === 'standard_benchmark' && (
              <span className="rounded border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[11px] font-mono-tabular text-sky-300">
                Học từ Standard TP20/SL10
                {snapshot.standardTradesCount !== undefined
                  ? ` (${snapshot.standardTradesCount} lệnh chuẩn)`
                  : ''}
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-slate-400 max-w-3xl">
            Bộ não CAI tự động học từ lịch sử chốt lời / cắt lỗ của SolPulse để đúc kết trọng số đặc trưng. Mỗi CA vượt qua 5 cổng Radar đều được CAI chấm điểm và chỉ những kèo đạt ngưỡng tinh chọn mới được gọi vào Module CAI.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={() => void onUpdateConfig({ enabled: !config.enabled })}
            className={`rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors ${
              config.enabled
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                : 'border-white/10 bg-[#111723] text-slate-400 hover:text-slate-200'
            }`}
          >
            {config.enabled ? 'Đang bật gọi kèo CAI' : 'Đang tạm dừng gọi CAI'}
          </button>

          <button
            type="button"
            onClick={() => void handleRetrainClick()}
            disabled={retraining}
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-60 transition-colors"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${retraining ? 'animate-spin' : ''}`} />
            <span>{retraining ? 'Đang học lại...' : 'Tự học lại ngay'}</span>
          </button>
        </div>
      </div>

      {/* Backtest Proof KPI Cards vs Live Calls Stats */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
          <div className="text-xs font-medium text-slate-400">Tập gốc SolPulse 5/5</div>
          <div className="mt-1.5 font-mono-tabular text-xl font-bold text-slate-200">
            {backtest.sampleSize} lệnh
          </div>
          <div className="mt-1 text-xs font-mono-tabular text-slate-400">
            {backtest.baselineTp} TP · {backtest.baselineSl} SL · WR{' '}
            {backtest.baselineWinRatePct ?? '—'}% · {formatSolSigned(backtest.baselinePnlSol)}
          </div>
        </div>

        <div className="rounded-lg border border-emerald-500/25 bg-[#111723] p-4">
          <div className="text-xs font-medium text-emerald-300">
            Sau CAI lọc (Điểm ≥ {config.minScore})
          </div>
          <div className="mt-1.5 font-mono-tabular text-xl font-bold text-slate-50">
            {backtest.caiPickedCount} lệnh{' '}
            <span className="text-sm font-normal text-emerald-400">
              ({backtest.caiTp} TP / {backtest.caiSl} SL)
            </span>
          </div>
          <div className="mt-1 text-xs text-slate-400">
            {snapshot.trainedTradesCount < 3 ? (
              <span>Cần tối thiểu 3 lệnh TP/SL để kích hoạt mô phỏng lọc</span>
            ) : snapshot.trainedTradesCount < 20 ? (
              <span>
                Shadow học nền ({snapshot.trainedTradesCount}/20 lệnh) · né{' '}
                <span className="font-mono-tabular text-emerald-300">{backtest.avoidedSlCount}</span> SL
              </span>
            ) : (
              <>
                Đã né được <span className="font-mono-tabular text-emerald-300">{backtest.avoidedSlCount}</span>{' '}
                lệnh cắt lỗ
              </>
            )}
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
          <div className="text-xs font-medium text-slate-400">Win-Rate mô phỏng CAI</div>
          <div
            className={`mt-1.5 font-mono-tabular text-xl font-bold ${
              (backtest.caiWinRatePct ?? 0) >= 45
                ? 'text-emerald-400'
                : (backtest.caiWinRatePct ?? 0) >= 35
                  ? 'text-amber-300'
                  : 'text-slate-300'
            }`}
          >
            {backtest.caiWinRatePct !== null ? `${backtest.caiWinRatePct}%` : '—'}
          </div>
          <div className="mt-1 text-xs font-mono-tabular text-slate-400">
            Gốc: {backtest.baselineWinRatePct ?? '—'}% · Hòa vốn thực ~
            {breakEvenWinRatePct ?? memory?.lastBreakEvenWinPct ?? 52}% · PF{' '}
            {backtest.caiProfitFactor ?? '—'}
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
          <div className="text-xs font-medium text-slate-400">PnL mô phỏng lịch sử</div>
          <div
            className={`mt-1.5 font-mono-tabular text-xl font-bold ${
              backtest.caiPnlSol > 0
                ? 'text-emerald-400'
                : backtest.caiPnlSol < 0
                  ? 'text-rose-400'
                  : 'text-slate-300'
            }`}
          >
            {formatSolSigned(backtest.caiPnlSol)}
          </div>
          <div className="mt-1 text-xs font-mono-tabular text-slate-400">
            Mô phỏng tối ưu hóa trên dữ liệu lịch sử
          </div>
        </div>

        <div className="rounded-lg border border-sky-500/30 bg-[#111723] p-4">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-sky-300">
            <span>Gọi thực chiến (Live)</span>
            {caiLiveStats.winRate !== null && (
              <span className="font-mono-tabular text-[11px] text-emerald-300">
                WR {caiLiveStats.winRate}%
              </span>
            )}
          </div>
          <div
            className={`mt-1.5 font-mono-tabular text-xl font-bold ${
              caiLiveStats.pnlSol > 0
                ? 'text-emerald-400'
                : caiLiveStats.pnlSol < 0
                  ? 'text-rose-400'
                  : 'text-slate-200'
            }`}
          >
            {formatSolSigned(caiLiveStats.pnlSol)}
          </div>
          <div className="mt-1 text-[11px] font-mono-tabular text-slate-400">
            {caiLiveStats.total} kèo: {caiLiveStats.tp} TP / {caiLiveStats.sl} SL
            {caiLiveStats.manualClosed > 0 ? ` · ${caiLiveStats.manualClosed} đóng tay` : ''}
            {caiLiveStats.timeouts > 0 ? ` · ${caiLiveStats.timeouts} hết giờ` : ''} · {caiLiveStats.open} mở
          </div>
          <div className="mt-0.5 text-[11px] font-mono-tabular text-slate-500">
            Đã chốt {formatSolSigned(caiLiveStats.realizedPnlSol)} · Đang chạy {formatSolSigned(caiLiveStats.floatingPnlSol)}
          </div>
        </div>
      </div>

      {/* Threshold Tuner Bar */}
      <section className="rounded-lg border border-white/10 bg-[#111723] p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex items-center gap-2.5">
            <SlidersHorizontal className="h-4 w-4 text-emerald-400 shrink-0" />
            <div>
              <div className="text-xs font-semibold text-slate-100">
                Ngưỡng gọi kèo CAI:{' '}
                <span className="font-mono-tabular text-emerald-400">{minScoreInput} / 100 điểm</span>
                {minScoreInput !== config.minScore && (
                  <span className="ml-2 text-[11px] font-normal text-amber-300">
                    (Đang chạy: {config.minScore} — bấm Áp dụng để lưu)
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-400">
                Phạm vi 40–85 điểm. Điểm càng cao lọc càng gắt; chỉnh 46–56 để cân bằng số kèo và Win-Rate.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setMinScoreInput((v) => clampScore(v - 1))}
                disabled={savingConfig || minScoreInput <= 40}
                aria-label="Giảm ngưỡng điểm CAI"
                className="h-7 w-7 rounded border border-white/15 bg-[#0B0F17] text-xs font-bold text-slate-200 hover:bg-white/10 disabled:opacity-40"
              >
                -
              </button>
              <input
                type="range"
                min={40}
                max={85}
                step={1}
                value={minScoreInput}
                onChange={(e) => setMinScoreInput(clampScore(Number(e.target.value)))}
                className="w-40 sm:w-44 accent-emerald-500 cursor-pointer"
                aria-label="Ngưỡng điểm CAI"
              />
              <button
                type="button"
                onClick={() => setMinScoreInput((v) => clampScore(v + 1))}
                disabled={savingConfig || minScoreInput >= 85}
                aria-label="Tăng ngưỡng điểm CAI"
                className="h-7 w-7 rounded border border-white/15 bg-[#0B0F17] text-xs font-bold text-slate-200 hover:bg-white/10 disabled:opacity-40"
              >
                +
              </button>
            </div>

            <button
              type="button"
              disabled={savingConfig || minScoreInput === config.minScore}
              onClick={() => void handleApplyScore(minScoreInput)}
              className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50 transition-colors"
            >
              {savingConfig ? 'Đang lưu...' : 'Áp dụng ngưỡng'}
            </button>

            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={config.autoRetrainOnClose}
                onChange={(e) => void onUpdateConfig({ autoRetrainOnClose: e.target.checked })}
                className="rounded border-white/20 bg-[#0B0F17] accent-emerald-500"
              />
              <span>Tự học lại khi đóng lệnh</span>
            </label>

            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={config.autoCalibrateOnRetrain !== false}
                onChange={(e) =>
                  void onUpdateConfig({ autoCalibrateOnRetrain: e.target.checked })
                }
                className="rounded border-white/20 bg-[#0B0F17] accent-emerald-500"
              />
              <span>Tự nạp ngưỡng &amp; trọng số</span>
            </label>

            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={config.preTradeAiGate !== false}
                onChange={(e) => void onUpdateConfig({ preTradeAiGate: e.target.checked })}
                className="rounded border-white/20 bg-[#0B0F17] accent-emerald-500"
              />
              <span>Cổng duyệt cuối Gemini (Bài X)</span>
            </label>
          </div>
        </div>
        {configFeedback && (
          <div
            className={`mt-2 text-xs ${
              configFeedback.kind === 'ok' ? 'text-emerald-400' : 'text-rose-400'
            }`}
          >
            {configFeedback.text}
          </div>
        )}
      </section>

      {/* Long-Term Brain Memory & Pre-Trade AI Gate */}
      {memory && (
        <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-lg border border-white/10 bg-[#111723] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Brain className="h-4 w-4 text-emerald-400 shrink-0" />
                <h2 className="font-display text-sm font-semibold text-slate-100">
                  Bộ nhớ dài hạn CAI &amp; Gemini Tự Học
                </h2>
              </div>
              <span className="rounded border border-white/10 bg-[#0B0F17] px-2 py-0.5 text-[11px] font-mono-tabular text-slate-300">
                Mốc giảm trọng số cũ: {formatTimeAgo(memory.regimeCutoffIso)} (35%)
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono-tabular text-slate-300">
              <span className="rounded border border-emerald-500/20 bg-emerald-500/5 px-2 py-0.5 text-emerald-300">
                Auto-Calibrate: {memory.lastAutoCalibratedMinScore ?? config.minScore}đ
              </span>
              <span className="rounded border border-white/10 bg-[#0B0F17] px-2 py-0.5">
                Hòa vốn thực: {breakEvenWinRatePct ?? memory.lastBreakEvenWinPct}%
              </span>
              <span className="rounded border border-white/10 bg-[#0B0F17] px-2 py-0.5">
                Chặn bẫy 2D: {memory.aiBlockedCombos.length}
              </span>
              {memory.lastAiLearnAt && (
                <span className="text-slate-400">
                  Gemini học lần cuối: {formatTimeAgo(memory.lastAiLearnAt)}
                </span>
              )}
            </div>

            {Object.keys(memory.dimensionMultipliers).length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {Object.entries(memory.dimensionMultipliers).map(([dimId, mult]) => (
                  <span
                    key={dimId}
                    className={`rounded border px-2 py-0.5 text-[11px] font-mono-tabular ${
                      mult > 1
                        ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
                        : mult < 1
                          ? 'border-amber-500/25 bg-amber-500/10 text-amber-300'
                          : 'border-white/10 bg-[#0B0F17] text-slate-300'
                    }`}
                  >
                    {DIMENSION_LABELS[dimId] || dimId}: x{mult.toFixed(2)}
                  </span>
                ))}
              </div>
            )}

            {memory.lastAiLearnError && (
              <div className="rounded border border-amber-500/30 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200">
                Lưu ý Gemini tự học: {memory.lastAiLearnError}
              </div>
            )}

            {memory.aiLessons.length === 0 ? (
              <div className="rounded border border-white/10 bg-[#0B0F17]/60 px-3 py-3 text-xs text-slate-400">
                Chưa có bài học Gemini nào được nạp. Bấm <strong className="text-slate-200">Tự học lại ngay</strong> để Gemini tự rà soát dữ liệu thật và lưu quy luật vào bộ nhớ dài hạn.
              </div>
            ) : (
              <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                {memory.aiLessons.slice(0, 5).map((lesson) => (
                  <div
                    key={lesson.id}
                    className="rounded border border-white/10 bg-[#0B0F17]/80 px-3 py-2 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono-tabular text-slate-400">
                      <span>v{lesson.modelVersion} · {formatTimeAgo(lesson.createdAt)}</span>
                      {lesson.adjustmentNote && (
                        <span className="text-emerald-400 truncate max-w-[65%]">
                          {lesson.adjustmentNote}
                        </span>
                      )}
                    </div>
                    <p className="text-slate-200 leading-relaxed">{lesson.summary}</p>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-lg border border-white/10 bg-[#111723] p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-sky-400 shrink-0" />
                <h2 className="font-display text-sm font-semibold text-slate-100">
                  Cổng Duyệt Cuối Gemini (Đọc Bài X)
                </h2>
              </div>
              <span
                className={`rounded border px-2 py-0.5 text-[11px] font-medium ${
                  config.preTradeAiGate !== false
                    ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                    : 'border-white/10 bg-[#0B0F17] text-slate-400'
                }`}
              >
                {config.preTradeAiGate !== false ? 'Đang bật trước khi vào lệnh' : 'Đang tắt'}
              </span>
            </div>

            <div className="grid grid-cols-4 gap-2 text-center font-mono-tabular">
              <div className="rounded border border-white/10 bg-[#0B0F17]/70 p-2">
                <div className="text-[10px] text-slate-400 font-sans">Đã kiểm</div>
                <div className="text-sm font-bold text-slate-100">
                  {memory.preTradeGateStats.checked}
                </div>
              </div>
              <div className="rounded border border-emerald-500/20 bg-[#0B0F17]/70 p-2">
                <div className="text-[10px] text-slate-400 font-sans">Cho vào</div>
                <div className="text-sm font-bold text-emerald-400">
                  {memory.preTradeGateStats.approved}
                </div>
              </div>
              <div className="rounded border border-rose-500/20 bg-[#0B0F17]/70 p-2">
                <div className="text-[10px] text-slate-400 font-sans">Chặn bẫy</div>
                <div className="text-sm font-bold text-rose-400">
                  {memory.preTradeGateStats.rejected}
                </div>
              </div>
              <div className="rounded border border-white/10 bg-[#0B0F17]/70 p-2">
                <div className="text-[10px] text-slate-400 font-sans">Dự phòng</div>
                <div className="text-sm font-bold text-slate-300">
                  {memory.preTradeGateStats.fallback}
                </div>
              </div>
            </div>

            {memory.preTradeRejectLogs.length === 0 ? (
              <div className="rounded border border-white/10 bg-[#0B0F17]/60 px-3 py-3 text-xs text-slate-400">
                Chưa có kèo nào bị Cổng Duyệt Cuối chặn. Khi có CA đạt điểm CAI ≥ {config.minScore}, Gemini sẽ kiểm tra nội dung tweet X, momentum 5m và LP/MC trước khi gọi lệnh.
              </div>
            ) : (
              <div className="space-y-2 max-h-44 overflow-y-auto pr-1">
                {memory.preTradeRejectLogs.slice(0, 6).map((rej) => (
                  <div
                    key={rej.id}
                    className="rounded border border-rose-500/20 bg-[#0B0F17]/80 px-3 py-2 text-xs space-y-0.5"
                  >
                    <div className="flex items-center justify-between gap-2 font-mono-tabular">
                      <button
                        type="button"
                        onClick={() => onSelectToken(rej.mint)}
                        className="font-semibold text-rose-300 hover:text-rose-200"
                      >
                        Chặn ${rej.symbol} ({rej.score}đ CAI)
                      </button>
                      <span className="text-[11px] text-slate-400">
                        {formatTimeAgo(rej.decidedAt)}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-300 leading-relaxed">{rej.reason}</p>
                  </div>
                ))}
              </div>
            )}

            {snapshot.recentDecisions && snapshot.recentDecisions.length > 0 && (
              <div className="pt-2 border-t border-white/10 space-y-2">
                <div className="flex items-center justify-between text-[11px] font-medium text-slate-400">
                  <span>Nhật ký kiểm duyệt Pre-Trade (cai_decisions)</span>
                  <span className="font-mono-tabular">{snapshot.recentDecisions.length} gần nhất</span>
                </div>
                <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
                  {snapshot.recentDecisions.slice(0, 12).map((dec) => {
                    const isEnter = dec.decision === 'enter';
                    const sourceLabel =
                      dec.gateSource === 'gemini_free'
                        ? 'AI Studio Free'
                        : dec.gateSource === 'quant_math'
                          ? 'Định lượng'
                          : 'Dự phòng';
                    return (
                      <div
                        key={dec.id}
                        className="rounded border border-white/10 bg-[#0B0F17]/70 px-2.5 py-1.5 text-[11px] space-y-0.5"
                      >
                        <div className="flex items-center justify-between gap-2 font-mono-tabular">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className={`font-semibold ${
                                isEnter ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {isEnter ? 'CHO VÀO' : 'TỪ CHỐI'}
                            </span>
                            <button
                              type="button"
                              onClick={() => onSelectToken(dec.mint)}
                              className="font-semibold text-slate-100 hover:text-emerald-300 truncate"
                            >
                              ${dec.symbol}
                            </button>
                            <span className="text-slate-500">·</span>
                            <span className="text-slate-300">{Math.round(dec.confidence * 100)}%</span>
                            <span className="text-slate-500">·</span>
                            <span className="text-sky-300">{sourceLabel}</span>
                          </div>
                          <span className="text-slate-500 shrink-0">
                            {formatTimeAgo(dec.decidedAt)}
                          </span>
                        </div>
                        {dec.reasons[0] && (
                          <p className="text-slate-400 truncate">{dec.reasons[0]}</p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* CAI Calls Feed */}
      <section className="rounded-lg border border-white/10 bg-[#111723] p-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4">
          <div className="flex items-center gap-2">
            <Flame className="h-4 w-4 text-emerald-400" />
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Sổ Kèo CAI Đã Gọi ({calls.length})
            </h2>
          </div>

          <div className="flex items-center gap-2">
            {calls.length > 0 &&
              (confirmReset ? (
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-amber-300">Xóa sổ gọi CAI?</span>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmReset(false);
                      void onResetCalls();
                    }}
                    className="rounded px-2.5 py-1 bg-rose-500 text-white font-medium hover:bg-rose-400"
                  >
                    Xác nhận
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmReset(false)}
                    className="rounded px-2.5 py-1 border border-white/10 text-slate-300 hover:bg-white/5"
                  >
                    Hủy
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmReset(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#0B0F17] px-3 py-1.5 text-xs text-slate-300 hover:bg-white/5"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Xóa lịch sử gọi</span>
                </button>
              ))}
          </div>
        </div>

        {closeCallError && (
          <div className="mb-3 rounded-lg border border-rose-500/30 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
            {closeCallError}
          </div>
        )}

        {calls.length === 0 ? (
          <div className="rounded-lg border border-white/10 bg-[#0B0F17]/60 px-4 py-8 text-center text-xs text-slate-400 leading-relaxed">
            Chưa có CA mới nào vừa qua 5 cổng Radar mà đạt ngưỡng <span className="font-mono-tabular text-slate-200">≥ {config.minScore} điểm CAI</span> kể từ lúc bật Module CAI. Khi có CA đạt chuẩn, CAI sẽ tự động bắn kèo vào đây và theo dõi lời/lỗ theo thời gian thực.
          </div>
        ) : (
          <div className="space-y-3">
            {calls.map((c) => {
              const badge = outcomeBadge(c.outcomeStatus);
              const pctColor =
                c.currentChangePct > 0
                  ? 'text-emerald-400'
                  : c.currentChangePct < 0
                    ? 'text-rose-400'
                    : 'text-slate-300';

              return (
                <div
                  key={c.id}
                  className="rounded-lg border border-white/10 bg-[#0B0F17]/70 p-4 space-y-2.5"
                >
                  <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-center shrink-0">
                        <div className="font-mono-tabular text-sm font-bold text-emerald-300">
                          {c.score}
                        </div>
                        <div className="text-[10px] text-emerald-400/80">CAI</div>
                      </div>

                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => onSelectToken(c.mint)}
                            className="font-display text-sm font-bold text-slate-50 hover:text-emerald-300"
                          >
                            ${c.symbol}
                          </button>
                          <span className={`rounded border px-1.5 py-0.5 text-[11px] font-medium ${badge.className}`}>
                            {badge.label}
                          </span>
                          <span className="text-[11px] font-mono-tabular text-slate-400">
                            Ước tính TP: {c.winProbPct}% · {formatTimeAgo(c.calledAt)}
                          </span>
                        </div>

                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs font-mono-tabular text-slate-400">
                          <a
                            href={getDebotAppUrl(c.mint)}
                            {...getDebotLinkProps()}
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-400 hover:text-emerald-300 underline decoration-dotted"
                            title="Mở CA trong app Debot.ai trên iPhone"
                          >
                            <span>CA: {c.mint.slice(0, 4)}...{c.mint.slice(-4)}</span>
                            <ExternalLink className="h-2.5 w-2.5" />
                          </a>
                          <span>·</span>
                          <span>Vào: MC {formatUsd(c.entryMc)} ({formatPriceUsd(c.entryPriceUsd)})</span>
                          <span>·</span>
                          <span>{c.entryHolders.toLocaleString('en-US')} holders</span>
                          <span>·</span>
                          <span>Tuổi {formatAge(c.entryAgeMinutes)}</span>
                          <span>·</span>
                          <span>@{c.caller}</span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between md:justify-end gap-3 shrink-0">
                      <div className="text-right font-mono-tabular">
                        <div className={`text-sm font-bold ${pctColor}`}>
                          {c.currentChangePct > 0 ? '+' : ''}
                          {c.currentChangePct.toFixed(2)}%
                        </div>
                        <div className="text-[11px] text-slate-400">
                          {formatSolSigned(c.netPnlSol)} · MC {formatUsd(c.currentMc)}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        {c.outcomeStatus === 'open' && (
                          <button
                            type="button"
                            disabled={closingCallId === c.id}
                            onClick={() => void handleCloseCallClick(c.id)}
                            className="rounded border border-white/15 bg-[#111723] px-2.5 py-1 text-xs font-medium text-slate-200 hover:border-rose-400/50 hover:text-rose-300 disabled:opacity-50 transition-colors"
                          >
                            {closingCallId === c.id ? 'Đang đóng...' : 'Đóng lệnh'}
                          </button>
                        )}
                        <a
                          href={getDebotAppUrl(c.mint)}
                          {...getDebotLinkProps()}
                          className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 font-medium text-emerald-300 hover:bg-emerald-500/20 shadow-sm"
                          title="Mở token trong app Debot.ai (iPhone)"
                        >
                          <span>Debot App</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                        <a
                          href={c.dexUrl || `https://dexscreener.com/solana/${c.mint}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded border border-white/10 px-2 py-1 text-slate-400 hover:text-slate-200 hover:bg-white/5"
                        >
                          <span>Dex</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      </div>
                    </div>
                  </div>

                  {(c.matchedReasons.length > 0 || c.riskFlags.length > 0) && (
                    <div className="flex flex-wrap gap-2 pt-1 text-[11px]">
                      {c.matchedReasons.map((r) => (
                        <span
                          key={r}
                          className="rounded border border-emerald-500/20 bg-emerald-500/5 px-2 py-0.5 text-emerald-300"
                        >
                          + {r}
                        </span>
                      ))}
                      {c.riskFlags.map((r) => (
                        <span
                          key={r}
                          className="rounded border border-amber-500/20 bg-amber-500/5 px-2 py-0.5 text-amber-300"
                        >
                          ! {r}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Live Radar 5/5 Candidates Scored by CAI */}
      <section className="rounded-lg border border-white/10 bg-[#111723] p-5">
        <div className="flex items-center justify-between gap-2 mb-3">
          <div>
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Chấm điểm CAI trực tiếp cho các kèo đang đạt 5/5 trên Radar ({liveCandidates.length})
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Cho thấy ngay thời điểm hiện tại CA nào qua 5 cổng đang được CAI chọn gọi và CA nào bị CAI lọc bỏ.
            </p>
          </div>
        </div>

        {liveCandidates.length === 0 ? (
          <div className="rounded-lg border border-white/10 bg-[#0B0F17]/60 px-4 py-6 text-center text-xs text-slate-400">
            Hiện tại trên Radar chưa có token nào đang ở trạng thái 5/5.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-white/10 text-slate-400">
                  <th className="py-2 pr-4 font-medium">Token</th>
                  <th className="py-2 px-3 font-medium text-right">Điểm CAI</th>
                  <th className="py-2 px-3 font-medium">Phán quyết</th>
                  <th className="py-2 px-3 font-medium text-right">MC · Holders</th>
                  <th className="py-2 px-3 font-medium text-right">Smart Money · Bundler</th>
                  <th className="py-2 pl-3 font-medium">Yếu tố nổi bật CAI đọc được</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {liveCandidates.map((cand) => {
                  const ev = cand.evaluation;
                  const verdictBadge =
                    ev.verdict === 'cai_call'
                      ? {
                          label: 'CAI Gọi Kèo',
                          cls: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
                        }
                      : ev.verdict === 'watchlist'
                        ? {
                            label: 'Theo dõi',
                            cls: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
                          }
                        : {
                            label: 'CAI Loại',
                            cls: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
                          };

                  return (
                    <tr key={cand.mint} className="hover:bg-white/[0.02]">
                      <td className="py-2.5 pr-4">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => onSelectToken(cand.mint)}
                            className="font-display font-semibold text-slate-100 hover:text-emerald-300"
                          >
                            ${cand.symbol}
                          </button>
                          <a
                            href={getDebotAppUrl(cand.mint)}
                            {...getDebotLinkProps()}
                            onClick={(e) => e.stopPropagation()}
                            className="inline-flex items-center gap-0.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300 hover:bg-emerald-500/20"
                            title="Mở trong app Debot.ai trên iPhone"
                          >
                            <span>Debot</span>
                            <ExternalLink className="h-2.5 w-2.5" />
                          </a>
                        </div>
                        <div className="flex items-center gap-1.5 mt-0.5 text-[11px] text-slate-400">
                          <a
                            href={getDebotAppUrl(cand.mint)}
                            {...getDebotLinkProps()}
                            onClick={(e) => e.stopPropagation()}
                            className="font-mono text-slate-400 hover:text-emerald-300 underline decoration-dotted"
                            title="Mở CA trong app Debot.ai"
                          >
                            {cand.mint.slice(0, 4)}...{cand.mint.slice(-4)}
                          </a>
                          <span>· @{cand.caller}</span>
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono-tabular font-bold text-slate-100">
                        {ev.score}/100
                      </td>
                      <td className="py-2.5 px-3">
                        <span className={`rounded border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${verdictBadge.cls}`}>
                          {verdictBadge.label}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono-tabular text-slate-300">
                        {formatUsd(cand.liveMc)} · {cand.holders?.toLocaleString('en-US') ?? '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono-tabular text-slate-300">
                        SM {cand.gmgnSmartMoneyCount ?? '—'} ·{' '}
                        {cand.gmgnBundlerRate !== null && cand.gmgnBundlerRate !== undefined
                          ? `${(cand.gmgnBundlerRate * 100).toFixed(0)}%`
                          : '—'}
                      </td>
                      <td className="py-2.5 pl-3 text-[11px] text-slate-300">
                        {ev.matchedReasons[0] || ev.riskFlags[0] || 'Trung tính'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Distilled Winning Formula vs Loss Traps */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="rounded-lg border border-white/10 bg-[#111723] p-5">
          <div className="flex items-center gap-2 mb-3">
            <TrendingUp className="h-4 w-4 text-emerald-400" />
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Dấu hiệu đúc kết ra Kèo Chốt Lời ({winDrivers.length})
            </h2>
          </div>
          {winDrivers.length === 0 ? (
            <p className="text-xs text-slate-400">
              Chưa đủ dữ liệu mẫu thắng (cần thêm lệnh đã chốt để CAI tách dấu hiệu).
            </p>
          ) : (
            <div className="space-y-2.5">
              {winDrivers.map((p) => (
                <div
                  key={p.key}
                  className="rounded-lg border border-emerald-500/20 bg-[#0B0F17]/70 px-3.5 py-2.5 flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-100 truncate">{p.label}</div>
                      <div className="text-[11px] text-slate-400">{p.dimension}</div>
                    </div>
                  </div>
                  <div className="text-right font-mono-tabular shrink-0">
                    <div className="text-xs font-bold text-emerald-400">
                      {p.winRatePct}% WR (+{p.liftPct}%)
                    </div>
                    <div className="text-[11px] text-slate-400">
                      {p.tpCount} TP / {p.slCount} SL · {formatSolSigned(p.pnlSol)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="rounded-lg border border-white/10 bg-[#111723] p-5">
          <div className="flex items-center gap-2 mb-3">
            <ShieldAlert className="h-4 w-4 text-rose-400" />
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Bẫy gây Kèo Cắt Lỗ CAI đang né ({lossTraps.length})
            </h2>
          </div>
          {lossTraps.length === 0 ? (
            <p className="text-xs text-slate-400">
              Chưa phát hiện dấu hiệu bẫy rõ rệt ở cỡ mẫu hiện tại.
            </p>
          ) : (
            <div className="space-y-2.5">
              {lossTraps.map((p) => (
                <div
                  key={p.key}
                  className="rounded-lg border border-rose-500/20 bg-[#0B0F17]/70 px-3.5 py-2.5 flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <AlertTriangle className="h-4 w-4 text-rose-400 shrink-0" />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-slate-100 truncate">{p.label}</div>
                      <div className="text-[11px] text-slate-400">{p.dimension}</div>
                    </div>
                  </div>
                  <div className="text-right font-mono-tabular shrink-0">
                    <div className="text-xs font-bold text-rose-400">
                      {p.winRatePct}% WR ({p.liftPct}%)
                    </div>
                    <div className="text-[11px] text-slate-400">
                      {p.tpCount} TP / {p.slCount} SL · {formatSolSigned(p.pnlSol)}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Deep 2D Combo & Forensics Discovery learned by CAI */}
      {forensics && backtest.sampleSize > 0 && (
        <section className="rounded-lg border border-white/10 bg-[#111723] p-5 space-y-4">
          <div>
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-emerald-400" />
              <h2 className="font-display text-sm font-semibold text-slate-100">
                Phân tích Đa biến 2D &amp; Chẩn đoán MFE/MAE mà CAI đang dùng để chấm điểm
              </h2>
            </div>
            <p className="mt-1 text-xs text-slate-400 leading-relaxed">
              {forensics.diagnosticSummary}
            </p>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-lg border border-emerald-500/20 bg-[#0B0F17]/70 p-4 space-y-2">
              <div className="text-xs font-semibold text-emerald-300">
                Tổ hợp 2 yếu tố cộng điểm cho CAI ({forensics.winningCombos.length})
              </div>
              {forensics.winningCombos.length === 0 ? (
                <p className="text-xs text-slate-400">Chưa đủ mẫu để tách tổ hợp thắng.</p>
              ) : (
                <div className="space-y-2">
                  {forensics.winningCombos.map((c) => (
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

            <div className="rounded-lg border border-rose-500/20 bg-[#0B0F17]/70 p-4 space-y-2">
              <div className="text-xs font-semibold text-rose-300">
                Tổ hợp 2 yếu tố CAI trừ điểm né bẫy ({forensics.losingCombos.length})
              </div>
              {forensics.losingCombos.length === 0 ? (
                <p className="text-xs text-slate-400">Chưa phát hiện tổ hợp bẫy rõ rệt.</p>
              ) : (
                <div className="space-y-2">
                  {forensics.losingCombos.map((c) => (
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

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs font-mono-tabular">
            <div className="rounded border border-white/10 bg-[#0B0F17]/70 p-3">
              <div className="font-sans text-[11px] text-slate-400">SL rơi ngay lúc vào (&lt;+3% MFE)</div>
              <div className="mt-1 font-bold text-rose-400">
                {forensics.slBreakdown.instantDumpCount}/{forensics.slBreakdown.totalSl} (
                {forensics.slBreakdown.instantDumpPct}%)
              </div>
            </div>
            <div className="rounded border border-white/10 bg-[#0B0F17]/70 p-3">
              <div className="font-sans text-[11px] text-slate-400">SL từng kéo ≥ +10% MFE</div>
              <div className="mt-1 font-bold text-sky-300">
                {forensics.slBreakdown.nearMissCount}/{forensics.slBreakdown.totalSl} (
                {forensics.slBreakdown.nearMissPct}%)
              </div>
            </div>
            <div className="rounded border border-white/10 bg-[#0B0F17]/70 p-3">
              <div className="font-sans text-[11px] text-slate-400">CA Vào mới vs Lặp lại</div>
              <div className="mt-1 font-semibold text-slate-200">
                Mới {forensics.freshVsRepeat.freshWinRatePct ?? '—'}% · Lặp{' '}
                {forensics.freshVsRepeat.repeatWinRatePct ?? '—'}%
              </div>
            </div>
            <div className="rounded border border-white/10 bg-[#0B0F17]/70 p-3">
              <div className="font-sans text-[11px] text-slate-400">Mô phỏng TP tối ưu nhất</div>
              {(() => {
                const best = [...forensics.tpSensitivity].sort(
                  (a, b) => b.estPnlSol - a.estPnlSol
                )[0];
                return best ? (
                  <div className="mt-1 font-semibold text-emerald-400">
                    TP +{best.tpPct}% ({best.estWinRatePct}% WR · {formatSolSigned(best.estPnlSol)})
                  </div>
                ) : (
                  <div className="mt-1 text-slate-400">—</div>
                );
              })()}
            </div>
          </div>
        </section>
      )}

      {/* Optional Gemini Narrative Synthesis of CAI Laws */}
      <section className="rounded-lg border border-white/10 bg-[#111723] p-5">
        <div className="flex items-center gap-2 mb-3">
          <Sparkles className="h-4 w-4 text-emerald-400" />
          <h2 className="font-display text-sm font-semibold text-slate-100">
            Đúc kết công thức CAI bằng Gemini AI
          </h2>
        </div>

        <div className="flex flex-wrap gap-2 mb-3">
          {CAI_QUICK_PROMPTS.map((q) => (
            <button
              key={q}
              type="button"
              disabled={analyzingAi}
              onClick={() => {
                setQuestion(q);
                void handleAnalyzeCai(q);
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
            void handleAnalyzeCai();
          }}
          className="flex flex-col sm:flex-row gap-2.5"
        >
          <input
            type="text"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Hỏi AI cách đúc kết hoặc tinh chỉnh bộ lọc CAI..."
            className="flex-1 rounded-lg border border-white/10 bg-[#0B0F17] px-3.5 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={analyzingAi}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-60 shrink-0 transition-colors"
          >
            <Sparkles className={`h-3.5 w-3.5 ${analyzingAi ? 'animate-spin' : ''}`} />
            <span>{analyzingAi ? 'Đang đúc kết...' : 'Đúc kết công thức CAI'}</span>
          </button>
        </form>

        {aiAnalysis && (
          <div className="mt-4 rounded-lg border border-white/10 bg-[#0B0F17]/80 p-4">
            {aiAnalysis.ok ? (
              <div>
                <div className="flex items-center justify-between gap-2 mb-2 text-[11px] text-slate-400">
                  <span>Đúc kết từ {snapshot.trainedTradesCount} lệnh thật lúc {formatTimeAgo(aiAnalysis.generatedAt)}</span>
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

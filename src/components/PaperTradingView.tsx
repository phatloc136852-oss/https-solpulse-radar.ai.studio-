import {
  CheckCircle2,
  Clock,
  ExternalLink,
  FlaskConical,
  Play,
  RotateCcw,
  SlidersHorizontal,
  XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  MonitoredToken,
  PaperTradeConfig,
  PaperTradePosition,
  PaperTradeSnapshot,
  PaperTradeStatus,
} from '../shared/types';
import { formatAge, formatPriceUsd, formatTimeAgo, formatUsd, getDebotAppUrl, getDebotLinkProps, shortenMint } from '../utils/format';

interface PaperTradingViewProps {
  snapshot: PaperTradeSnapshot;
  tokens: MonitoredToken[];
  onUpdateConfig: (patch: Partial<PaperTradeConfig>) => Promise<void>;
  onSeedMatched: () => Promise<{ opened: number }>;
  onClosePosition: (id: string) => Promise<void>;
  onReset: () => Promise<void>;
  onSelectToken: (mint: string) => void;
}

type StatusFilter = 'all' | PaperTradeStatus;

function statusText(status: PaperTradeStatus): { label: string; className: string } {
  switch (status) {
    case 'open':
      return { label: 'Đang mở', className: 'text-sky-300' };
    case 'tp_hit':
      return { label: 'Chốt lời', className: 'text-emerald-400' };
    case 'sl_hit':
      return { label: 'Cắt lỗ', className: 'text-rose-400' };
    case 'timeout':
      return { label: 'Hết giờ', className: 'text-amber-300' };
    case 'manual_closed':
      return { label: 'Đóng tay', className: 'text-slate-300' };
  }
}

function formatSolSigned(val: number): string {
  const prefix = val > 0 ? '+' : '';
  return `${prefix}${val.toFixed(3)} SOL`;
}

function formatPctSigned(val: number): string {
  const prefix = val > 0 ? '+' : '';
  return `${prefix}${val.toFixed(2)}%`;
}

export function PaperTradingView({
  snapshot,
  tokens,
  onUpdateConfig,
  onSeedMatched,
  onClosePosition,
  onReset,
  onSelectToken,
}: PaperTradingViewProps) {
  const { config, positions, stats } = snapshot;

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [buyAmountInput, setBuyAmountInput] = useState(String(config.buyAmountSol));
  const [tpInput, setTpInput] = useState(String(config.takeProfitPct));
  const [slInput, setSlInput] = useState(String(config.stopLossPct));
  const [feeInput, setFeeInput] = useState(String(config.slippageFeePct));
  const [holdHoursInput, setHoldHoursInput] = useState(String(config.maxHoldHours));
  const [savingConfig, setSavingConfig] = useState(false);
  const [configNotice, setConfigNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [seeding, setSeeding] = useState(false);
  const [seedNotice, setSeedNotice] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [closingId, setClosingId] = useState<string | null>(null);

  const prevConfigRef = useRef(config);
  useEffect(() => {
    if (
      prevConfigRef.current.buyAmountSol !== config.buyAmountSol ||
      prevConfigRef.current.takeProfitPct !== config.takeProfitPct ||
      prevConfigRef.current.stopLossPct !== config.stopLossPct ||
      prevConfigRef.current.slippageFeePct !== config.slippageFeePct ||
      prevConfigRef.current.maxHoldHours !== config.maxHoldHours
    ) {
      setBuyAmountInput(String(config.buyAmountSol));
      setTpInput(String(config.takeProfitPct));
      setSlInput(String(config.stopLossPct));
      setFeeInput(String(config.slippageFeePct));
      setHoldHoursInput(String(config.maxHoldHours));
      prevConfigRef.current = config;
    }
  }, [config]);

  const activeMatchedCount = useMemo(
    () => tokens.filter((t) => t.gates.overallStatus === 'matched').length,
    [tokens]
  );

  const filteredPositions = useMemo(() => {
    if (statusFilter === 'all') return positions;
    return positions.filter((p) => p.status === statusFilter);
  }, [positions, statusFilter]);

  // Cohort insights to help user optimize SolPulse gates & TP/SL
  const cohortInsights = useMemo(() => {
    if (positions.length === 0) return null;

    const withGmgnSmart = positions.filter((p) => (p.gmgnSmartMoneyCount ?? 0) > 0);
    const withoutGmgnSmart = positions.filter((p) => (p.gmgnSmartMoneyCount ?? 0) === 0);

    const calcRate = (items: PaperTradePosition[]) => {
      const decided = items.filter((p) => p.status === 'tp_hit' || p.status === 'sl_hit');
      const wins = items.filter((p) => p.status === 'tp_hit').length;
      const avgPeak =
        items.length > 0
          ? items.reduce((acc, p) => acc + p.maxPeakPct, 0) / items.length
          : null;
      return {
        total: items.length,
        decided: decided.length,
        wins,
        winRate: decided.length > 0 ? Math.round((wins / decided.length) * 100) : null,
        avgPeak: avgPeak !== null ? Number(avgPeak.toFixed(1)) : null,
      };
    };

    const lowMc = positions.filter((p) => p.entryMc > 0 && p.entryMc < 100_000);
    const midMc = positions.filter((p) => p.entryMc >= 100_000);

    return {
      withGmgnSmart: calcRate(withGmgnSmart),
      withoutGmgnSmart: calcRate(withoutGmgnSmart),
      lowMc: calcRate(lowMc),
      midMc: calcRate(midMc),
    };
  }, [positions]);

  const parseNum = (raw: string): number => Number(raw.trim().replace(',', '.'));

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setConfigNotice(null);

    const buyAmount = parseNum(buyAmountInput);
    const tp = parseNum(tpInput);
    const sl = parseNum(slInput);
    const fee = parseNum(feeInput);
    const holdHours = parseNum(holdHoursInput);

    if (!Number.isFinite(buyAmount) || buyAmount < 0.05 || buyAmount > 100) {
      setConfigNotice({ ok: false, text: 'Vốn mỗi lệnh phải từ 0.05 đến 100 SOL.' });
      return;
    }
    if (!Number.isFinite(tp) || tp < 1 || tp > 1000) {
      setConfigNotice({ ok: false, text: 'Chốt lời (+% TP) phải từ 1% đến 1000%.' });
      return;
    }
    if (!Number.isFinite(sl) || sl < 1 || sl > 95) {
      setConfigNotice({ ok: false, text: 'Cắt lỗ (-% SL) phải từ 1% đến 95%.' });
      return;
    }
    if (!Number.isFinite(fee) || fee < 0 || fee > 20) {
      setConfigNotice({ ok: false, text: 'Trượt giá + phí phải từ 0% đến 20%.' });
      return;
    }
    if (!Number.isFinite(holdHours) || holdHours < 1 || holdHours > 168) {
      setConfigNotice({ ok: false, text: 'Thời gian giữ tối đa phải từ 1 đến 168 giờ.' });
      return;
    }

    setSavingConfig(true);
    try {
      await onUpdateConfig({
        buyAmountSol: Number(buyAmount.toFixed(2)),
        takeProfitPct: Number(tp.toFixed(1)),
        stopLossPct: Number(sl.toFixed(1)),
        slippageFeePct: Number(fee.toFixed(2)),
        maxHoldHours: Math.round(holdHours),
      });
      setConfigNotice({ ok: true, text: 'Đã lưu cấu hình mới và đồng bộ lên Supabase.' });
    } catch {
      setConfigNotice({ ok: false, text: 'Lưu cấu hình thất bại, vui lòng thử lại.' });
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSeed = async () => {
    setSeeding(true);
    setSeedNotice(null);
    try {
      const res = await onSeedMatched();
      if (res.opened > 0) {
        setSeedNotice(`Đã mở ${res.opened} lệnh giả lập từ các ca đạt 5/5 trên Radar.`);
      } else {
        setSeedNotice('Các ca đạt 5/5 hiện tại đều đã có lệnh mở hoặc chưa có ca mới.');
      }
    } finally {
      setSeeding(false);
    }
  };

  const handleClose = async (id: string) => {
    setClosingId(id);
    try {
      await onClosePosition(id);
    } finally {
      setClosingId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header strip */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h1 className="font-display text-xl font-bold tracking-tight text-slate-50">
            Kiểm thử hiệu quả thông báo đẩy (Paper Trading)
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Tự động vào lệnh giả lập <span className="font-mono-tabular text-slate-200">{config.buyAmountSol} SOL</span> mỗi khi có thông báo đẩy, kiểm giá độc lập mỗi 5s để đo tỷ lệ{' '}
            <span className="font-mono-tabular text-emerald-400">+{config.takeProfitPct}% TP</span> /{' '}
            <span className="font-mono-tabular text-rose-400">-{config.stopLossPct}% SL</span>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={seeding || activeMatchedCount === 0}
            onClick={() => void handleSeed()}
            className="inline-flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-300 transition-colors hover:bg-emerald-500/25 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Play className="h-3.5 w-3.5" />
            <span>
              {seeding
                ? 'Đang mở lệnh...'
                : `Mở từ kèo 5/5 hiện có (${activeMatchedCount})`}
            </span>
          </button>

          {!confirmReset ? (
            <button
              type="button"
              disabled={positions.length === 0}
              onClick={() => setConfirmReset(true)}
              className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-[#111723] px-3.5 py-2 text-xs font-medium text-slate-300 transition-colors hover:border-white/20 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Xóa lịch sử test</span>
            </button>
          ) : (
            <div className="inline-flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs">
              <span className="text-rose-200">Xác nhận xóa toàn bộ?</span>
              <button
                type="button"
                onClick={() => {
                  void onReset();
                  setConfirmReset(false);
                }}
                className="font-semibold text-rose-400 hover:text-rose-300"
              >
                Xóa hết
              </button>
              <button
                type="button"
                onClick={() => setConfirmReset(false)}
                className="text-slate-400 hover:text-slate-200"
              >
                Hủy
              </button>
            </div>
          )}
        </div>
      </div>

      {seedNotice && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
          {seedNotice}
        </div>
      )}

      {snapshot.standard && (
        <div className="flex flex-col gap-3 rounded-lg border border-emerald-500/25 bg-[#111723] px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
              <span>Chiến lược Đối chứng Chuẩn ({snapshot.standard.name})</span>
              <span className="font-mono-tabular text-[11px] text-slate-400">
                TP +{snapshot.standard.config.takeProfitPct}% · SL -{snapshot.standard.config.stopLossPct}% · Phí {snapshot.standard.config.slippageFeePct}%
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-slate-400">
              Chạy độc lập làm mốc chuẩn TP20/SL10 cố định để đối chiếu và thống kê MFE/MAE. Anh có thể thoải mái chỉnh thông số Sandbox bên dưới mà không làm lệch dữ liệu chuẩn.
            </p>
          </div>
          <div className="flex items-center gap-4 text-xs font-mono-tabular shrink-0">
            <div>
              <span className="text-slate-400">Winrate chuẩn: </span>
              <span className="font-bold text-emerald-400">
                {snapshot.standard.stats.winRatePct !== null
                  ? `${snapshot.standard.stats.winRatePct}%`
                  : '—'}
              </span>
            </div>
            <div>
              <span className="text-slate-400">PnL: </span>
              <span
                className={`font-bold ${
                  snapshot.standard.stats.totalPnlSol > 0
                    ? 'text-emerald-400'
                    : snapshot.standard.stats.totalPnlSol < 0
                      ? 'text-rose-400'
                      : 'text-slate-200'
                }`}
              >
                {formatSolSigned(snapshot.standard.stats.totalPnlSol)}
              </span>
            </div>
            <span className="text-slate-400">
              {snapshot.standard.stats.openTrades} mở · {snapshot.standard.stats.closedTrades} đóng
            </span>
          </div>
        </div>
      )}

      {/* 4-column KPI strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
          <div className="text-xs font-medium text-slate-400">Win-Rate (TP / SL)</div>
          <div className="mt-1.5 flex items-baseline gap-2.5">
            <span className="font-display text-2xl font-bold font-mono-tabular text-slate-50">
              {stats.winRatePct !== null ? `${stats.winRatePct}%` : '—'}
            </span>
            <span className="text-xs font-mono-tabular text-slate-400">
              {stats.tpHits} TP · {stats.slHits} SL · {stats.timeouts} hết giờ
            </span>
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
          <div className="text-xs font-medium text-slate-400">Tổng PnL ròng (SOL)</div>
          <div className="mt-1.5 flex items-baseline gap-2.5">
            <span
              className={`font-display text-2xl font-bold font-mono-tabular ${
                stats.totalPnlSol > 0
                  ? 'text-emerald-400'
                  : stats.totalPnlSol < 0
                    ? 'text-rose-400'
                    : 'text-slate-100'
              }`}
            >
              {formatSolSigned(stats.totalPnlSol)}
            </span>
            <span className="text-xs font-mono-tabular text-slate-400">
              Đã chốt {formatSolSigned(stats.realizedPnlSol)}
            </span>
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
          <div className="text-xs font-medium text-slate-400">Số lệnh kiểm thử</div>
          <div className="mt-1.5 flex items-baseline gap-2.5">
            <span className="font-display text-2xl font-bold font-mono-tabular text-slate-50">
              {stats.totalTrades}
            </span>
            <span className="text-xs font-mono-tabular text-slate-400">
              {stats.openTrades} đang mở · {stats.closedTrades} đã đóng
            </span>
          </div>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
          <div className="text-xs font-medium text-slate-400">Biên độ đỉnh / đáy TB (MFE · MAE)</div>
          <div className="mt-1.5 flex items-baseline gap-2.5">
            <span className="font-display text-2xl font-bold font-mono-tabular text-emerald-400">
              {stats.avgPeakPct !== null ? `+${stats.avgPeakPct}%` : '—'}
            </span>
            <span className="text-xs font-mono-tabular text-rose-400">
              {stats.avgDrawdownPct !== null ? `${stats.avgDrawdownPct}%` : '—'}
            </span>
            <span className="text-xs font-mono-tabular text-slate-400">
              {stats.profitFactor !== null ? `PF ${stats.profitFactor}` : 'PF —'}
            </span>
          </div>
        </div>
      </div>

      {/* Config panel */}
      <form
        noValidate
        onSubmit={(e) => void handleSaveConfig(e)}
        className="rounded-lg border border-white/10 bg-[#111723] p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <SlidersHorizontal className="h-4 w-4 text-emerald-400" />
            <span>Cấu hình giả lập tự động</span>
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={config.enabled}
                onChange={(e) => void onUpdateConfig({ enabled: e.target.checked })}
                className="h-4 w-4 rounded border-white/20 bg-[#0B0F17] accent-emerald-500"
              />
              <span>Tự động mua giả lập khi có thông báo đẩy</span>
            </label>

            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-slate-400">Nguồn kích hoạt:</span>
              <select
                value={config.triggerMode}
                onChange={(e) =>
                  void onUpdateConfig({
                    triggerMode: e.target.value as 'five_gates' | 'all_alerts',
                  })
                }
                className="rounded border border-white/10 bg-[#0B0F17] px-2.5 py-1 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
              >
                <option value="five_gates">Chỉ ca đạt 5/5 tiêu chuẩn</option>
                <option value="all_alerts">Mọi thông báo đẩy (5/5 + Multi-call)</option>
              </select>
            </div>
          </div>
        </div>

        <div className="mt-3.5 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <label className="block">
            <span className="text-[11px] font-medium text-slate-400">Vốn mỗi lệnh (SOL)</span>
            <input
              type="number"
              inputMode="decimal"
              step="any"
              min="0.05"
              max="100"
              value={buyAmountInput}
              onChange={(e) => setBuyAmountInput(e.target.value)}
              className="mt-1 w-full rounded border border-white/10 bg-[#0B0F17] px-2.5 py-1.5 text-sm font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
            />
          </label>

          <label className="block">
            <span className="text-[11px] font-medium text-slate-400">Chốt lời (+% TP)</span>
            <input
              type="number"
              inputMode="decimal"
              step="any"
              min="1"
              max="1000"
              value={tpInput}
              onChange={(e) => setTpInput(e.target.value)}
              className="mt-1 w-full rounded border border-white/10 bg-[#0B0F17] px-2.5 py-1.5 text-sm font-mono-tabular text-emerald-300 focus:border-emerald-500 focus:outline-none"
            />
          </label>

          <label className="block">
            <span className="text-[11px] font-medium text-slate-400">Cắt lỗ (-% SL)</span>
            <input
              type="number"
              inputMode="decimal"
              step="any"
              min="1"
              max="95"
              value={slInput}
              onChange={(e) => setSlInput(e.target.value)}
              className="mt-1 w-full rounded border border-white/10 bg-[#0B0F17] px-2.5 py-1.5 text-sm font-mono-tabular text-rose-300 focus:border-emerald-500 focus:outline-none"
            />
          </label>

          <label className="block">
            <span className="text-[11px] font-medium text-slate-400">Trượt giá + phí (%)</span>
            <input
              type="number"
              inputMode="decimal"
              step="any"
              min="0"
              max="20"
              value={feeInput}
              onChange={(e) => setFeeInput(e.target.value)}
              className="mt-1 w-full rounded border border-white/10 bg-[#0B0F17] px-2.5 py-1.5 text-sm font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
            />
          </label>

          <label className="block">
            <span className="text-[11px] font-medium text-slate-400">Giữ tối đa (giờ)</span>
            <input
              type="number"
              inputMode="numeric"
              step="1"
              min="1"
              max="168"
              value={holdHoursInput}
              onChange={(e) => setHoldHoursInput(e.target.value)}
              className="mt-1 w-full rounded border border-white/10 bg-[#0B0F17] px-2.5 py-1.5 text-sm font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
            />
          </label>

          <div className="flex items-end">
            <button
              type="submit"
              disabled={savingConfig}
              className="w-full rounded-lg bg-slate-100 px-3 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-white disabled:opacity-50"
            >
              {savingConfig ? 'Đang lưu...' : 'Áp dụng cấu hình'}
            </button>
          </div>
        </div>
        {configNotice && (
          <div
            className={`mt-2.5 rounded border px-3 py-1.5 text-xs ${
              configNotice.ok
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
            }`}
          >
            {configNotice.text}
          </div>
        )}
      </form>

      {/* Optimization insight strip (only when positions exist) */}
      {cohortInsights && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
            <div className="text-xs font-semibold text-slate-200">
              So sánh tín hiệu GMGN Smart Money khi vào lệnh
            </div>
            <div className="mt-2.5 grid grid-cols-2 gap-4 text-xs">
              <div>
                <div className="text-slate-400">Có Smart Money (&gt;0)</div>
                <div className="mt-0.5 font-mono-tabular text-slate-100">
                  {cohortInsights.withGmgnSmart.total} lệnh · Win{' '}
                  <span className="text-emerald-400 font-semibold">
                    {cohortInsights.withGmgnSmart.winRate !== null
                      ? `${cohortInsights.withGmgnSmart.winRate}%`
                      : '—'}
                  </span>{' '}
                  · Đỉnh TB{' '}
                  {cohortInsights.withGmgnSmart.avgPeak !== null
                    ? `+${cohortInsights.withGmgnSmart.avgPeak}%`
                    : '—'}
                </div>
              </div>
              <div>
                <div className="text-slate-400">Chưa có Smart Money</div>
                <div className="mt-0.5 font-mono-tabular text-slate-100">
                  {cohortInsights.withoutGmgnSmart.total} lệnh · Win{' '}
                  <span className="text-slate-200 font-semibold">
                    {cohortInsights.withoutGmgnSmart.winRate !== null
                      ? `${cohortInsights.withoutGmgnSmart.winRate}%`
                      : '—'}
                  </span>{' '}
                  · Đỉnh TB{' '}
                  {cohortInsights.withoutGmgnSmart.avgPeak !== null
                    ? `+${cohortInsights.withoutGmgnSmart.avgPeak}%`
                    : '—'}
                </div>
              </div>
            </div>
          </div>

          <div className="rounded-lg border border-white/10 bg-[#111723] p-4">
            <div className="text-xs font-semibold text-slate-200">
              Phân nhóm theo Vốn hóa (MC) lúc báo đẩy
            </div>
            <div className="mt-2.5 grid grid-cols-2 gap-4 text-xs">
              <div>
                <div className="text-slate-400">MC $35K – $100K</div>
                <div className="mt-0.5 font-mono-tabular text-slate-100">
                  {cohortInsights.lowMc.total} lệnh · Win{' '}
                  <span className="text-emerald-400 font-semibold">
                    {cohortInsights.lowMc.winRate !== null
                      ? `${cohortInsights.lowMc.winRate}%`
                      : '—'}
                  </span>{' '}
                  · Đỉnh TB{' '}
                  {cohortInsights.lowMc.avgPeak !== null
                    ? `+${cohortInsights.lowMc.avgPeak}%`
                    : '—'}
                </div>
              </div>
              <div>
                <div className="text-slate-400">MC $100K – $250K</div>
                <div className="mt-0.5 font-mono-tabular text-slate-100">
                  {cohortInsights.midMc.total} lệnh · Win{' '}
                  <span className="text-slate-200 font-semibold">
                    {cohortInsights.midMc.winRate !== null
                      ? `${cohortInsights.midMc.winRate}%`
                      : '—'}
                  </span>{' '}
                  · Đỉnh TB{' '}
                  {cohortInsights.midMc.avgPeak !== null
                    ? `+${cohortInsights.midMc.avgPeak}%`
                    : '—'}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Positions Ledger */}
      <div className="rounded-lg border border-white/10 bg-[#111723]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
          <div className="flex flex-wrap items-center gap-4 text-xs font-medium">
            {(
              [
                { id: 'all', label: `Tất cả (${positions.length})` },
                { id: 'open', label: `Đang mở (${stats.openTrades})` },
                { id: 'tp_hit', label: `Chốt lời (${stats.tpHits})` },
                { id: 'sl_hit', label: `Cắt lỗ (${stats.slHits})` },
                { id: 'timeout', label: `Hết giờ (${stats.timeouts})` },
                ...(stats.manualClosed > 0
                  ? [{ id: 'manual_closed' as StatusFilter, label: `Đóng tay (${stats.manualClosed})` }]
                  : []),
              ] as Array<{ id: StatusFilter; label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                className={`py-1 transition-colors ${
                  statusFilter === tab.id
                    ? 'text-emerald-400 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <span className="text-xs text-slate-400">
            Cập nhật giá độc lập mỗi 5s · Tách biệt khỏi bộ lọc Radar
          </span>
        </div>

        {filteredPositions.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
            <FlaskConical className="h-9 w-9 text-slate-500" />
            <h2 className="mt-3 font-display text-base font-semibold text-slate-200">
              {positions.length === 0
                ? 'Chưa có lệnh kiểm thử giả lập nào'
                : 'Không có lệnh nào ở trạng thái này'}
            </h2>
            <p className="mt-1 max-w-md text-xs text-slate-400">
              Khi hệ thống phát hiện một kèo đạt đủ 5/5 tiêu chuẩn và bắn thông báo đẩy, bộ kiểm thử sẽ tự động ghi nhận lệnh mua {config.buyAmountSol} SOL và theo dõi tới +{config.takeProfitPct}% / -{config.stopLossPct}%.
            </p>
            {positions.length === 0 && activeMatchedCount > 0 && (
              <button
                type="button"
                onClick={() => void handleSeed()}
                className="mt-4 inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
              >
                <Play className="h-3.5 w-3.5" />
                <span>Chạy test ngay với {activeMatchedCount} kèo 5/5 trên Radar</span>
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 bg-[#0B0F17]/60 text-[11px] uppercase tracking-wide text-slate-400">
                <tr>
                  <th className="px-4 py-3 font-medium">Token &amp; CA</th>
                  <th className="px-4 py-3 font-medium">Trạng thái</th>
                  <th className="px-4 py-3 font-medium text-right">MC vào → Hiện tại</th>
                  <th className="px-4 py-3 font-medium text-right">Giá vào → Hiện tại</th>
                  <th className="px-4 py-3 font-medium text-right">Lãi / Lỗ ròng</th>
                  <th className="px-4 py-3 font-medium text-right">Đỉnh / Đáy (MFE · MAE)</th>
                  <th className="px-4 py-3 font-medium">KOL &amp; GMGN lúc vào</th>
                  <th className="px-4 py-3 font-medium text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {filteredPositions.map((pos) => {
                  const st = statusText(pos.status);
                  const displayPrice = pos.exitPriceUsd ?? pos.currentPriceUsd;
                  const displayMc = pos.exitMc ?? pos.currentMc;
                  const isProfit = pos.netPnlSol > 0;
                  const isLoss = pos.netPnlSol < 0;

                  return (
                    <tr key={pos.id} className="hover:bg-white/[0.02] transition-colors">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2.5">
                          {pos.imageUrl ? (
                            <img
                              src={pos.imageUrl}
                              alt={pos.symbol}
                              className="h-7 w-7 rounded object-cover bg-slate-800 shrink-0"
                            />
                          ) : (
                            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-slate-800 text-[11px] font-bold text-slate-300">
                              {pos.symbol.slice(0, 2)}
                            </div>
                          )}
                          <div>
                            <button
                              type="button"
                              onClick={() => onSelectToken(pos.mint)}
                              className="font-display text-sm font-semibold text-slate-100 hover:text-emerald-400"
                            >
                              ${pos.symbol}
                            </button>
                            <div className="mt-0.5 font-mono-tabular text-[11px] text-slate-500 flex items-center gap-1">
                              <a
                                href={getDebotAppUrl(pos.mint)}
                                {...getDebotLinkProps()}
                                className="text-slate-400 hover:text-emerald-400 hover:underline inline-flex items-center gap-0.5"
                                title="Mở CA trong app Debot.ai"
                              >
                                <span>{shortenMint(pos.mint)}</span>
                                <ExternalLink className="h-2.5 w-2.5 text-emerald-400" />
                              </a>
                              <span>·</span>
                              <span>{formatAge(pos.entryAgeMinutes)}</span>
                            </div>
                          </div>
                        </div>
                      </td>

                      <td className="px-4 py-3">
                        <div className={`inline-flex items-center gap-1.5 font-semibold ${st.className}`}>
                          {pos.status === 'tp_hit' && <CheckCircle2 className="h-3.5 w-3.5" />}
                          {pos.status === 'sl_hit' && <XCircle className="h-3.5 w-3.5" />}
                          {(pos.status === 'open' || pos.status === 'timeout' || pos.status === 'manual_closed') && (
                            <Clock className="h-3.5 w-3.5" />
                          )}
                          <span>{st.label}</span>
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-500">
                          {formatTimeAgo(pos.closedAt ?? pos.openedAt)} · {pos.amountSol} SOL
                        </div>
                      </td>

                      <td className="px-4 py-3 text-right font-mono-tabular">
                        <div className="text-slate-200">
                          {formatUsd(pos.entryMc)} →{' '}
                          <span className="font-semibold text-slate-50">{formatUsd(displayMc)}</span>
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-500">
                          LP {formatUsd(pos.entryLp)} · {pos.entryHolders} holders
                          {pos.entrySlippagePct && pos.entrySlippagePct > 0
                            ? ` · Trượt ~${pos.entrySlippagePct.toFixed(1)}%`
                            : ''}
                        </div>
                      </td>

                      <td className="px-4 py-3 text-right font-mono-tabular text-slate-300">
                        <div>{formatPriceUsd(pos.entryPriceUsd)}</div>
                        <div className="mt-0.5 text-[11px] text-slate-400">
                          → {formatPriceUsd(displayPrice)}
                        </div>
                      </td>

                      <td className="px-4 py-3 text-right font-mono-tabular">
                        <div
                          className={`text-sm font-bold ${
                            isProfit
                              ? 'text-emerald-400'
                              : isLoss
                                ? 'text-rose-400'
                                : 'text-slate-200'
                          }`}
                        >
                          {formatPctSigned(pos.netPnlPct)}
                        </div>
                        <div
                          className={`mt-0.5 text-[11px] ${
                            isProfit
                              ? 'text-emerald-300/80'
                              : isLoss
                                ? 'text-rose-300/80'
                                : 'text-slate-400'
                          }`}
                        >
                          {formatSolSigned(pos.netPnlSol)}
                        </div>
                      </td>

                      <td className="px-4 py-3 text-right font-mono-tabular">
                        <div className="text-emerald-400 font-medium">
                          +{pos.maxPeakPct.toFixed(1)}%
                        </div>
                        <div className="mt-0.5 text-[11px] text-rose-400">
                          {pos.maxDrawdownPct.toFixed(1)}%
                        </div>
                      </td>

                      <td className="px-4 py-3">
                        <div className="text-slate-200">
                          @{pos.caller} · {pos.interactions} tt
                        </div>
                        <div className="mt-0.5 font-mono-tabular text-[11px] text-slate-400">
                          SM {pos.gmgnSmartMoneyCount ?? '—'} · KOL {pos.gmgnKolCount ?? '—'} · Bundler{' '}
                          {pos.gmgnBundlerRate !== null
                            ? `${(pos.gmgnBundlerRate <= 1 ? pos.gmgnBundlerRate * 100 : pos.gmgnBundlerRate).toFixed(0)}%`
                            : '—'}
                        </div>
                      </td>

                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-2">
                          {pos.status === 'open' && (
                            <button
                              type="button"
                              disabled={closingId === pos.id}
                              onClick={() => void handleClose(pos.id)}
                              className="rounded border border-white/15 bg-[#0B0F17] px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:border-rose-400/50 hover:text-rose-300 disabled:opacity-50"
                            >
                              {closingId === pos.id ? 'Đang đóng' : 'Đóng lệnh'}
                            </button>
                          )}
                          <a
                            href={getDebotAppUrl(pos.mint)}
                            {...getDebotLinkProps()}
                            className="inline-flex items-center gap-0.5 text-[11px] font-semibold text-emerald-400 hover:text-emerald-300 transition-colors"
                            title="Mở CA trong app Debot.ai"
                          >
                            <span>Debot</span>
                            <ExternalLink className="h-3 w-3" />
                          </a>
                          <a
                            href={pos.dexUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-100"
                            title="Xem biểu đồ trên DexScreener"
                          >
                            <span>Dex</span>
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

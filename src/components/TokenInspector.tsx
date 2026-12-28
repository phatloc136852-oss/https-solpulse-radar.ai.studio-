import {
  Activity,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Heart,
  MessageCircle,
  RefreshCw,
  Repeat2,
  ShieldAlert,
  ShieldCheck,
  Users,
  X,
  XCircle,
} from 'lucide-react';
import { useState } from 'react';
import type { FilterCriteria, KolProfile, MonitoredToken } from '../shared/types';
import { formatAge, formatPriceUsd, formatTimeAgo, formatUsd, getDebotAppUrl, getDebotLinkProps } from '../utils/format';

interface TokenInspectorProps {
  token: MonitoredToken | null;
  kols: KolProfile[];
  criteria: FilterCriteria;
  onClose: () => void;
  onOverrideKol: (handle: string, override: 'trusted' | 'bot' | null) => Promise<void>;
}

function GateRow({
  title,
  target,
  actual,
  pass,
}: {
  title: string;
  target: string;
  actual: string;
  pass: boolean | null;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5 border-b border-white/[0.06] last:border-b-0">
      <div>
        <p className="text-xs font-medium text-slate-200">{title}</p>
        <p className="text-[11px] text-slate-500">Ngưỡng: {target}</p>
      </div>
      <div className="flex items-center gap-2 text-right">
        <span className="text-xs font-mono-tabular text-slate-200">{actual}</span>
        {pass === true ? (
          <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
        ) : pass === false ? (
          <XCircle className="h-4 w-4 text-rose-400 shrink-0" />
        ) : (
          <Clock className="h-4 w-4 text-slate-500 shrink-0" />
        )}
      </div>
    </div>
  );
}

export function TokenInspector({
  token,
  kols,
  criteria,
  onClose,
  onOverrideKol,
}: TokenInspectorProps) {
  const [copied, setCopied] = useState(false);
  const [larpRefreshing, setLarpRefreshing] = useState(false);
  const [larpRefreshError, setLarpRefreshError] = useState<string | null>(null);
  const [ssRefreshing, setSsRefreshing] = useState(false);
  const [ssRefreshError, setSsRefreshError] = useState<string | null>(null);

  if (!token) return null;

  const kolMap = new Map(kols.map((k) => [k.handle, k]));

  const refreshLarpcheck = async () => {
    setLarpRefreshing(true);
    setLarpRefreshError(null);
    try {
      const res = await fetch(`/api/tokens/${encodeURIComponent(token.mint)}/larpcheck`, {
        method: 'POST',
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setLarpRefreshError(data.error || 'Không thể đọc dữ liệu Larpcheck.');
      }
    } catch {
      setLarpRefreshError('Lỗi kết nối tới server.');
    } finally {
      setLarpRefreshing(false);
    }
  };

  const refreshSocialScan = async () => {
    setSsRefreshing(true);
    setSsRefreshError(null);
    try {
      const res = await fetch(`/api/tokens/${encodeURIComponent(token.mint)}/socialscan`, {
        method: 'POST',
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setSsRefreshError(data.error || 'Không thể tải dữ liệu SocialScan.');
      }
    } catch {
      setSsRefreshError('Lỗi kết nối tới server.');
    } finally {
      setSsRefreshing(false);
    }
  };

  const copyMint = () => {
    void navigator.clipboard?.writeText(token.mint);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/60 backdrop-blur-[2px]">
      <div
        className="fixed inset-0"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside className="relative z-10 flex h-full w-full max-w-xl flex-col border-l border-white/10 bg-[#0E131E] text-slate-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-white/10 px-6 py-4">
          <div className="flex items-center gap-3 min-w-0">
            {token.imageUrl ? (
              <img
                src={token.imageUrl}
                alt={token.symbol}
                referrerPolicy="no-referrer"
                className="h-10 w-10 rounded-lg object-cover bg-slate-800 shrink-0"
              />
            ) : (
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-slate-800 text-sm font-bold text-slate-200 shrink-0">
                {token.symbol.slice(0, 2).toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="font-display text-lg font-bold text-slate-50 truncate">
                  ${token.symbol}
                </h2>
                <span className="text-xs text-slate-400 truncate">{token.name}</span>
                {token.socialscan?.trendingRank && (
                  <span className="shrink-0 rounded bg-sky-500/15 px-1.5 py-0.5 font-mono-tabular text-[10px] font-semibold text-sky-300">
                    Trending #{token.socialscan.trendingRank}
                    {token.socialscan.trendingWindow ? ` · ${token.socialscan.trendingWindow}` : ''}
                  </span>
                )}
              </div>
              <div className="mt-0.5 flex items-center gap-2 text-xs font-mono-tabular text-slate-400">
                <a
                  href={getDebotAppUrl(token.mint)}
                  {...getDebotLinkProps()}
                  className="truncate max-w-[260px] text-slate-300 hover:text-emerald-400 hover:underline transition-colors inline-flex items-center gap-1 font-medium"
                  title="Mở CA trong app Debot.ai"
                >
                  <span className="truncate">{token.mint}</span>
                  <ExternalLink className="h-3 w-3 shrink-0 text-emerald-400" />
                </a>
                <button
                  type="button"
                  onClick={copyMint}
                  className="text-slate-400 hover:text-emerald-400 transition-colors"
                  title="Sao chép CA"
                >
                  {copied ? 'Đã chép' : <Copy className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-slate-400 hover:bg-white/5 hover:text-slate-100 transition-colors"
            aria-label="Đóng chi tiết"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
          {/* Quick Action Links */}
          <div className="flex flex-wrap items-center gap-2.5">
            <a
              href={getDebotAppUrl(token.mint)}
              {...getDebotLinkProps()}
              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 transition-colors shadow-sm"
              title="Mở CA trong app Debot.ai trên iPhone"
            >
              <span>Mở Debot App</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
            <a
              href={token.dexUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-white/10 transition-colors"
            >
              <span>Mở DexScreener</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
            <a
              href={`https://gmgn.ai/sol/token/${token.mint}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs font-medium text-amber-300 hover:bg-amber-500/20 transition-colors"
            >
              <span>Mở GMGN</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
            <a
              href={`https://solscan.io/token/${token.mint}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-white/10 transition-colors"
            >
              <span>Solscan</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>

          {/* 5-Gate Evaluation Breakdown */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="font-display text-sm font-semibold text-slate-100">
                Thẩm định 5 cổng điều kiện
              </h3>
              <span
                className={`text-xs font-semibold ${
                  token.gates.overallStatus === 'matched'
                    ? 'text-emerald-400'
                    : token.gates.overallStatus === 'partial'
                      ? 'text-amber-400'
                      : 'text-slate-400'
                }`}
              >
                {token.gates.passCount}/{token.gates.totalGates} cổng đạt
              </span>
            </div>

            <div className="rounded-lg border border-white/10 bg-[#111723] px-4">
              <GateRow
                title="1. Vốn hóa (Market Cap)"
                target={`${formatUsd(criteria.mcMin)} – ${formatUsd(criteria.mcMax)}`}
                actual={formatUsd(token.liveMc)}
                pass={token.gates.mcPass}
              />
              <GateRow
                title="2. Tuổi token"
                target={`${formatAge(criteria.ageMinMinutes)} – ${formatAge(criteria.ageMaxMinutes)}`}
                actual={formatAge(token.liveAgeMinutes)}
                pass={token.gates.agePass}
              />
              <GateRow
                title="3. Holders, Top 10 & Smart Money / KOL GMGN"
                target={`≥ ${criteria.minHolders} H · Top10 ≤ ${criteria.maxTop10Pct ?? 25}% · SM ≥ ${criteria.minSmartMoney} · gKOL ≥ ${criteria.minGmgnKol}`}
                actual={
                  token.holders !== null
                    ? `${token.holders.toLocaleString('en-US')} H · Top10 ${token.top10Pct !== null ? `${token.top10Pct}%` : '—'} · SM ${token.gmgnSmartDegenCount ?? '—'} · gKOL ${token.gmgnRenownedCount ?? '—'}`
                    : 'Chưa có dữ liệu'
                }
                pass={token.gates.holdersPass}
              />
              <GateRow
                title="4. Người gọi X không phải Bot"
                target={`Không phải bot · ≥ ${criteria.minFollowers} followers`}
                actual={
                  token.bestCaller
                    ? `@${token.bestCaller} (${kolMap.get(token.bestCaller)?.verdict === 'bot' ? 'Bot' : 'KOL'})`
                    : 'Chưa có người gọi'
                }
                pass={token.gates.nonBotPass}
              />
              <GateRow
                title="5. Tương tác bài gọi trên X"
                target={`≥ ${criteria.minInteractions} tương tác · ≥ ${criteria.minViews} lượt xem`}
                actual={
                  token.calls.some((c) => c.engagementLoaded)
                    ? `${Math.max(0, ...token.calls.map((c) => c.totalInteractions ?? 0))} tương tác`
                    : 'Đang kiểm tra...'
                }
                pass={token.gates.engagementPass}
              />
            </div>

            {token.fomoVerification && (
              <div className="mt-3 rounded-lg border border-white/10 bg-[#111723] px-4 py-3 text-xs space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-200">
                    Kiểm chứng Ví KOL X qua FOMO
                  </span>
                  <span
                    className={`font-semibold ${
                      token.fomoVerification.verdict === 'self_bought'
                        ? 'text-emerald-400'
                        : token.fomoVerification.verdict === 'no_buy_found'
                          ? 'text-amber-400'
                          : 'text-slate-400'
                    }`}
                  >
                    {token.fomoVerification.verdict === 'self_bought'
                      ? 'Đã tự mua bằng ví thật'
                      : token.fomoVerification.verdict === 'no_buy_found'
                        ? 'Chưa thấy lệnh mua (nghi shill)'
                        : 'Chưa dùng FOMO'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400">{token.fomoVerification.detail}</p>
                {token.fomoVerification.solWallet && (
                  <a
                    href={`https://solscan.io/account/${token.fomoVerification.solWallet}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[11px] font-mono-tabular text-sky-400 hover:underline"
                  >
                    <span>Ví Solana: {token.fomoVerification.solWallet}</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            )}

            {/* Larpcheck Free API Anti-LARP Verification */}
            <div className="mt-3 rounded-lg border border-white/10 bg-[#111723] px-4 py-3 text-xs space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-200">
                  Thẩm định Anti-LARP (Larpcheck Free)
                </span>
                <div className="flex items-center gap-2">
                  {token.larpcheck ? (
                    <span
                      className={`font-semibold ${
                        !token.larpcheck.checked
                          ? 'text-slate-400'
                          : token.larpcheck.verdict === 'REAL' || token.larpcheck.verdict === 'LIKELY REAL'
                            ? 'text-emerald-400'
                            : token.larpcheck.verdict === 'PARTLY REAL' || token.larpcheck.verdict === 'UNCLEAR'
                              ? 'text-amber-400'
                              : 'text-rose-400'
                      }`}
                    >
                      {token.larpcheck.checked
                        ? `${token.larpcheck.verdict}${token.larpcheck.score !== null ? ` · ${token.larpcheck.score}/100` : ''}`
                        : 'Chưa có lượt quét trên Larpcheck'}
                    </span>
                  ) : (
                    <span className="text-slate-500">Chưa kiểm tra</span>
                  )}
                  <button
                    type="button"
                    onClick={() => void refreshLarpcheck()}
                    disabled={larpRefreshing}
                    className="inline-flex items-center gap-1 rounded border border-white/10 bg-white/5 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-white/10 disabled:opacity-50 transition-colors"
                    title="Đọc lại dữ liệu Larpcheck (miễn phí, không tốn tín dụng)"
                  >
                    <RefreshCw className={`h-3 w-3 ${larpRefreshing ? 'animate-spin' : ''}`} />
                    <span>Đọc lại</span>
                  </button>
                </div>
              </div>

              {larpRefreshError && (
                <p className="text-[11px] text-rose-400">{larpRefreshError}</p>
              )}

              {token.larpcheck?.checked ? (
                <>
                  <div className="grid grid-cols-3 gap-2 rounded-md border border-white/[0.06] bg-[#0B0F17] p-2.5">
                    <div>
                      <span className="block text-[10px] uppercase tracking-wide text-slate-500">
                        Narrative
                      </span>
                      <span
                        className={`mt-0.5 block font-semibold ${
                          token.larpcheck.verdict === 'REAL' || token.larpcheck.verdict === 'LIKELY REAL'
                            ? 'text-emerald-400'
                            : token.larpcheck.verdict === 'PARTLY REAL' || token.larpcheck.verdict === 'UNCLEAR'
                              ? 'text-amber-400'
                              : 'text-rose-400'
                        }`}
                      >
                        {token.larpcheck.verdict}
                      </span>
                      <span className="font-mono-tabular text-[11px] text-slate-300">
                        {token.larpcheck.score !== null ? `${token.larpcheck.score}/100` : '—'}
                      </span>
                    </div>

                    <div>
                      <span className="block text-[10px] uppercase tracking-wide text-slate-500">
                        Holder
                      </span>
                      <span
                        className={`mt-0.5 block font-semibold ${
                          token.larpcheck.coinWord === 'OK'
                            ? 'text-emerald-400'
                            : token.larpcheck.coinWord === 'RIGGED'
                              ? 'text-rose-400'
                              : token.larpcheck.coinWord
                                ? 'text-amber-400'
                                : 'text-slate-400'
                        }`}
                      >
                        {token.larpcheck.coinWord || '—'}
                      </span>
                      <span className="font-mono-tabular text-[11px] text-slate-300">
                        {token.larpcheck.coinScore !== null && token.larpcheck.coinScore !== undefined
                          ? `${token.larpcheck.coinScore}/100`
                          : '—'}
                        {typeof token.larpcheck.insiderPct === 'number'
                          ? ` · Ins ${token.larpcheck.insiderPct}%`
                          : ''}
                      </span>
                    </div>

                    <div>
                      <span className="block text-[10px] uppercase tracking-wide text-slate-500">
                        Điểm tổng
                      </span>
                      <span
                        className={`mt-0.5 block font-semibold ${
                          token.larpcheck.tier === 'clean'
                            ? 'text-emerald-400'
                            : token.larpcheck.tier === 'danger'
                              ? 'text-rose-400'
                              : 'text-amber-400'
                        }`}
                      >
                        {token.larpcheck.tier === 'clean'
                          ? 'Sạch'
                          : token.larpcheck.tier === 'danger'
                            ? 'Cờ đỏ'
                            : 'Soi thêm'}
                      </span>
                      <span className="font-mono-tabular text-[11px] text-slate-300">
                        {token.larpcheck.total !== null ? `${token.larpcheck.total}/100` : '—'}
                      </span>
                    </div>
                  </div>
                  {token.larpcheck.headline && (
                    <p className="text-[11px] text-slate-200 font-medium">{token.larpcheck.headline}</p>
                  )}
                  {token.larpcheck.call && (
                    <p className="text-[11px] text-slate-400 italic">{token.larpcheck.call}</p>
                  )}
                  {token.larpcheck.stamps.length > 0 && (
                    <div className="space-y-1 pt-1 border-t border-white/[0.06]">
                      {token.larpcheck.stamps.slice(0, 4).map((st, idx) => (
                        <div key={`${st.word}-${idx}`} className="flex items-start justify-between gap-2 text-[11px]">
                          <span className="text-slate-300">
                            <span className="font-semibold text-slate-200">{st.word}</span>
                            {st.line ? `: ${st.line}` : ''}
                          </span>
                          {st.score !== null && (
                            <span className="font-mono-tabular text-slate-400 shrink-0">{st.score}đ</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="flex items-center justify-between pt-1 text-[11px] text-slate-500">
                    <span>Cập nhật {formatTimeAgo(token.larpcheck.checkedAt)}</span>
                    <a
                      href={token.larpcheck.url || `https://larpcheck.app/coin/${token.mint}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-sky-400 hover:underline"
                    >
                      <span>Xem trên Larpcheck</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                </>
              ) : (
                <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400">
                  <span>Bản API Free chỉ đọc CA đã có người check sẵn trên Larpcheck.</span>
                  <a
                    href={`https://larpcheck.app/coin/${token.mint}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-sky-400 hover:underline shrink-0"
                  >
                    <span>Mở Larpcheck</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
              )}
            </div>
          </div>

          {/* SocialScan On-Chain Enrichment (OHLCV 5m · Trades · Wallet PnL) */}
          <div>
            <div className="flex items-center justify-between gap-2 mb-2">
              <div className="flex items-center gap-1.5">
                <Activity className="h-4 w-4 text-sky-400" />
                <h3 className="font-display text-sm font-semibold text-slate-100">
                  SocialScan On-Chain (Nến 5m · Trades · Ví PnL)
                </h3>
              </div>
              <button
                type="button"
                onClick={() => void refreshSocialScan()}
                disabled={ssRefreshing}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-white/[0.08] disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${ssRefreshing ? 'animate-spin' : ''}`} />
                <span>{token.socialscan ? 'Làm mới' : 'Phân tích SocialScan'}</span>
              </button>
            </div>
            <div className="rounded-lg border border-white/10 bg-[#111723] p-4 space-y-3 text-xs">
              {ssRefreshError && (
                <p className="text-[11px] text-rose-400">{ssRefreshError}</p>
              )}
              {token.socialscan ? (
                <>
                  {/* Candle structure */}
                  {token.socialscan.ohlcv && (() => {
                    const ohlcv = token.socialscan.ohlcv;
                    const labelMap: Record<typeof ohlcv.structure, { text: string; cls: string }> = {
                      sideway_tight: { text: 'Sideway chặt', cls: 'text-emerald-400' },
                      sideway_wide: { text: 'Sideway rộng', cls: 'text-amber-300' },
                      breakout_up: { text: 'Breakout tăng', cls: 'text-sky-400' },
                      dumping: { text: 'Đang xả', cls: 'text-rose-400' },
                      insufficient: { text: 'Thiếu nến', cls: 'text-slate-400' },
                    };
                    const meta = labelMap[ohlcv.structure];
                    return (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pb-2 border-b border-white/[0.06]">
                        <div>
                          <span className="block text-[10px] uppercase tracking-wide text-slate-500">
                            Cấu trúc ({ohlcv.candlesCount} nến)
                          </span>
                          <span className={`mt-0.5 block font-semibold ${meta.cls}`}>
                            {meta.text}
                          </span>
                        </div>
                        <div>
                          <span className="block text-[10px] uppercase tracking-wide text-slate-500">
                            Biên độ / Vị trí hộp
                          </span>
                          <span className="mt-0.5 block font-mono-tabular text-slate-200">
                            {ohlcv.rangePct !== null ? `${ohlcv.rangePct}%` : '—'} /{' '}
                            {ohlcv.boxPositionPct !== null ? `${ohlcv.boxPositionPct}%` : '—'}
                          </span>
                        </div>
                        <div>
                          <span className="block text-[10px] uppercase tracking-wide text-slate-500">
                            ER / Δ giá
                          </span>
                          <span className="mt-0.5 block font-mono-tabular text-slate-200">
                            {ohlcv.efficiencyRatio !== null ? ohlcv.efficiencyRatio : '—'} /{' '}
                            {ohlcv.priceChangePct !== null
                              ? `${ohlcv.priceChangePct > 0 ? '+' : ''}${ohlcv.priceChangePct}%`
                              : '—'}
                          </span>
                        </div>
                        <div>
                          <span className="block text-[10px] uppercase tracking-wide text-slate-500">
                            Vol ratio (gần/cũ)
                          </span>
                          <span className="mt-0.5 block font-mono-tabular text-slate-200">
                            {ohlcv.volumeRatio !== null ? `${ohlcv.volumeRatio}x` : '—'}
                          </span>
                        </div>
                      </div>
                    );
                  })()}

                  {/* Trades summary */}
                  {token.socialscan.trades && (
                    <div className="grid grid-cols-3 gap-2 pb-2 border-b border-white/[0.06]">
                      <div>
                        <span className="block text-[10px] uppercase tracking-wide text-slate-500">
                          Lệnh Mua / Bán ({token.socialscan.trades.sampleSize})
                        </span>
                        <span className="mt-0.5 block font-mono-tabular text-slate-200">
                          <span className="text-emerald-400">{token.socialscan.trades.buyCount}</span>
                          {' / '}
                          <span className="text-rose-400">{token.socialscan.trades.sellCount}</span>
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] uppercase tracking-wide text-slate-500">
                          Vol Mua / Bán
                        </span>
                        <span className="mt-0.5 block font-mono-tabular text-slate-200">
                          {formatUsd(token.socialscan.trades.buyVolumeUsd)} /{' '}
                          {formatUsd(token.socialscan.trades.sellVolumeUsd)}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] uppercase tracking-wide text-slate-500">
                          Lệnh Smart (Mua/Bán)
                        </span>
                        <span className="mt-0.5 block font-mono-tabular text-sky-300">
                          {token.socialscan.trades.smartBuyCount} / {token.socialscan.trades.smartSellCount}
                        </span>
                      </div>
                    </div>
                  )}

                  {/* Holder breakdown */}
                  {token.socialscan.holders && (
                    <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 pb-2 border-b border-white/[0.06] text-[11px]">
                      <div>
                        <span className="block text-[10px] text-slate-500">Bundler</span>
                        <span
                          className={`font-mono-tabular ${
                            token.socialscan.holders.bundlerPct !== null &&
                            token.socialscan.holders.bundlerPct > 25
                              ? 'text-rose-400 font-semibold'
                              : 'text-slate-200'
                          }`}
                        >
                          {token.socialscan.holders.bundlerPct !== null
                            ? `${token.socialscan.holders.bundlerPct.toFixed(1)}%`
                            : '—'}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] text-slate-500">Insider</span>
                        <span className="font-mono-tabular text-slate-200">
                          {token.socialscan.holders.insiderPct !== null
                            ? `${token.socialscan.holders.insiderPct.toFixed(1)}%`
                            : '—'}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] text-slate-500">Sniper</span>
                        <span className="font-mono-tabular text-slate-200">
                          {token.socialscan.holders.sniperPct != null
                            ? `${token.socialscan.holders.sniperPct.toFixed(1)}%`
                            : '—'}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] text-slate-500">Phishing</span>
                        <span className="font-mono-tabular text-slate-200">
                          {token.socialscan.holders.phishingPct != null
                            ? `${token.socialscan.holders.phishingPct.toFixed(1)}%`
                            : '—'}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] text-slate-500">Dev</span>
                        <span className="font-mono-tabular text-slate-200">
                          {token.socialscan.holders.devPct !== null
                            ? `${token.socialscan.holders.devPct.toFixed(1)}%`
                            : '—'}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] text-slate-500">Fresh</span>
                        <span className="font-mono-tabular text-slate-200">
                          {token.socialscan.holders.freshWalletPct !== null
                            ? `${token.socialscan.holders.freshWalletPct.toFixed(1)}%`
                            : '—'}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] text-slate-500">Pro Trader</span>
                        <span className="font-mono-tabular text-sky-300">
                          {token.socialscan.holders.proTraderCount != null
                            ? token.socialscan.holders.proTraderCount
                            : token.socialscan.holders.proTraderPct !== null
                              ? `${token.socialscan.holders.proTraderPct.toFixed(1)}%`
                              : '—'}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] text-slate-500">FOMO</span>
                        <span className="font-mono-tabular text-amber-300">
                          {token.socialscan.holders.fomoCount != null
                            ? token.socialscan.holders.fomoCount
                            : token.socialscan.holders.fomoPct !== null
                              ? `${token.socialscan.holders.fomoPct.toFixed(1)}%`
                              : '—'}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] text-slate-500">LP burnt</span>
                        <span className="font-mono-tabular text-slate-200">
                          {token.socialscan.holders.lpBurntPct !== null
                            ? `${token.socialscan.holders.lpBurntPct.toFixed(1)}%`
                            : '—'}
                        </span>
                      </div>
                      <div>
                        <span className="block text-[10px] text-slate-500">Rug %</span>
                        <span className="font-mono-tabular text-slate-200">
                          {token.socialscan.holders.rugPct !== null
                            ? `${token.socialscan.holders.rugPct.toFixed(1)}%`
                            : '—'}
                        </span>
                      </div>
                    </div>
                  )}

                  {/* Top notable wallets */}
                  {token.socialscan.trades && token.socialscan.trades.notableWallets.length > 0 && (
                    <div className="space-y-1.5">
                      <span className="block text-[10px] uppercase tracking-wide text-slate-500">
                        Ví đáng chú ý (Net Vol gần đây)
                      </span>
                      {token.socialscan.trades.notableWallets.slice(0, 5).map((w) => {
                        const shortAddr = `${w.wallet.slice(0, 4)}…${w.wallet.slice(-4)}`;
                        const totalPnl =
                          typeof w.realizedPnlUsd === 'number' || typeof w.unrealizedPnlUsd === 'number'
                            ? (w.realizedPnlUsd ?? 0) + (w.unrealizedPnlUsd ?? 0)
                            : null;
                        return (
                          <div
                            key={w.wallet}
                            className="flex items-center justify-between gap-2 text-[11px] rounded bg-white/[0.02] px-2 py-1"
                          >
                            <div className="min-w-0 truncate">
                              <span className="font-mono-tabular text-slate-200">
                                {w.label || shortAddr}
                              </span>
                              {w.flags.length > 0 && (
                                <span className="ml-1.5 text-[10px] text-amber-300">
                                  {w.flags.join(', ')}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-3 shrink-0 font-mono-tabular">
                              <span
                                className={
                                  w.netVolumeUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                }
                              >
                                {w.netVolumeUsd >= 0 ? '+' : ''}
                                {formatUsd(w.netVolumeUsd)}
                              </span>
                              {totalPnl !== null && (
                                <span
                                  className={`text-[10px] ${
                                    totalPnl >= 0 ? 'text-emerald-300' : 'text-rose-300'
                                  }`}
                                >
                                  PnL {totalPnl >= 0 ? '+' : ''}
                                  {formatUsd(totalPnl)}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <div className="text-[11px] text-slate-500">
                    Cập nhật {formatTimeAgo(token.socialscan.fetchedAt)}
                  </div>
                </>
              ) : (
                <p className="text-[11px] text-slate-400">
                  Tự động quét tối đa 1 CA ưu tiên mỗi chu kỳ (≥ 4/5 cổng) khi server có{' '}
                  <span className="font-mono-tabular text-slate-300">SOCIALSCAN_API_KEY</span>, hoặc
                  bấm &ldquo;Phân tích SocialScan&rdquo; để xem ngay.
                </p>
              )}
            </div>
          </div>

          {/* Multi-Call RollingCAIndex Breakdown */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="font-display text-sm font-semibold text-slate-100">
                Phân tích đa tài khoản (Cửa sổ 90 phút)
              </h3>
              <span
                className={`text-xs font-semibold ${
                  token.signal.tier === 'independent_confirmation'
                    ? 'text-sky-400'
                    : token.signal.tier === 'borderline'
                      ? 'text-amber-400'
                      : token.signal.tier === 'co_blast'
                        ? 'text-rose-400'
                        : 'text-slate-400'
                }`}
              >
                {token.signal.tier === 'independent_confirmation'
                  ? 'Xác nhận độc lập'
                  : token.signal.tier === 'borderline'
                    ? 'Chưa rõ ràng (Borderline)'
                    : token.signal.tier === 'co_blast'
                      ? 'Co-blast (Bị chặn)'
                      : 'Đơn nguồn'}
              </span>
            </div>

            <div className="grid grid-cols-3 gap-3 rounded-lg border border-white/10 bg-[#111723] p-4 text-xs">
              <div>
                <span className="block text-slate-500">Tài khoản gốc</span>
                <span className="mt-0.5 block font-mono-tabular text-slate-100">
                  {token.signal.rawDistinctAccounts.length}
                </span>
              </div>
              <div>
                <span className="block text-slate-500">Nguồn sau gộp cụm</span>
                <span className="mt-0.5 block font-mono-tabular text-slate-100">
                  {token.signal.effectiveIndependentSources.length}
                </span>
              </div>
              <div>
                <span className="block text-slate-500">Độ giãn (Spread)</span>
                <span className="mt-0.5 block font-mono-tabular text-slate-100">
                  {token.signal.spreadMinutes} phút
                </span>
              </div>
            </div>
          </div>

          {/* On-chain & Liquidity Snapshot */}
          <div>
            <h3 className="font-display text-sm font-semibold text-slate-100 mb-2">
              Chỉ số thị trường &amp; On-chain
            </h3>
            <div className="grid grid-cols-3 gap-3 rounded-lg border border-white/10 bg-[#111723] p-4 text-xs">
              <div>
                <span className="block text-slate-500">Giá USD</span>
                <span className="mt-0.5 block font-mono-tabular text-slate-100">
                  {formatPriceUsd(token.priceUsd)}
                </span>
              </div>
              <div>
                <span className="block text-slate-500">Thanh khoản (LP)</span>
                <span className="mt-0.5 block font-mono-tabular text-slate-100">
                  {formatUsd(token.liveLp)}
                </span>
              </div>
              <div>
                <span className="block text-slate-500">Volume 24h</span>
                <span className="mt-0.5 block font-mono-tabular text-slate-100">
                  {formatUsd(token.volume24h)}
                </span>
              </div>
              <div>
                <span className="block text-slate-500">
                  Top 10 Holders
                  {token.holdersSource === 'socialscan' ? ' (SocialScan)' : ''}
                </span>
                <span className="mt-0.5 block font-mono-tabular text-slate-100">
                  {token.top10Pct !== null ? `${token.top10Pct}%` : '—'}
                </span>
              </div>
              <div>
                <span className="block text-slate-500">Khóa LP</span>
                <span className="mt-0.5 block font-mono-tabular text-slate-100">
                  {token.lpLockedPct !== null ? `${token.lpLockedPct.toFixed(1)}%` : '—'}
                </span>
              </div>
              <div>
                <span className="block text-slate-500">Mua / Bán 24h</span>
                <span className="mt-0.5 block font-mono-tabular text-slate-100">
                  {token.buys24h !== null ? `${token.buys24h} / ${token.sells24h ?? 0}` : '—'}
                </span>
              </div>
              <div>
                <span className="block text-slate-500">Ví KOL (GMGN)</span>
                <span className="mt-0.5 block font-mono-tabular text-amber-300">
                  {token.gmgnRenownedCount != null ? token.gmgnRenownedCount : '—'}
                </span>
              </div>
              <div>
                <span className="block text-slate-500">Smart Money (GMGN)</span>
                <span className="mt-0.5 block font-mono-tabular text-sky-300">
                  {token.gmgnSmartDegenCount != null ? token.gmgnSmartDegenCount : '—'}
                </span>
              </div>
              <div>
                <span className="block text-slate-500">
                  {(() => {
                    const ssRug =
                      token.gmgnRugRatio == null && token.socialscan?.holders?.rugPct != null;
                    const ssBundler =
                      token.gmgnBundlerRate == null && token.socialscan?.holders?.bundlerPct != null;
                    if (ssRug && ssBundler) return 'Rug / Bundler (SocialScan)';
                    if (ssBundler) return 'Rug (GMGN) / Bundler (SS)';
                    if (ssRug) return 'Rug (SS) / Bundler (GMGN)';
                    return 'Rug / Bundler (GMGN)';
                  })()}
                </span>
                <span className="mt-0.5 block font-mono-tabular text-slate-100">
                  {(() => {
                    const rugTxt =
                      token.gmgnRugRatio != null
                        ? `${(token.gmgnRugRatio * 100).toFixed(0)}%`
                        : token.socialscan?.holders?.rugPct != null
                          ? `${token.socialscan.holders.rugPct.toFixed(0)}%`
                          : '—';
                    const bundlerPct =
                      token.gmgnBundlerRate != null
                        ? token.gmgnBundlerRate <= 1
                          ? token.gmgnBundlerRate * 100
                          : token.gmgnBundlerRate
                        : token.socialscan?.holders?.bundlerPct ?? null;
                    const bundlerTxt = bundlerPct != null ? `${bundlerPct.toFixed(1)}%` : '—';
                    if (rugTxt === '—' && bundlerTxt === '—') return '—';
                    return (
                      <>
                        {rugTxt} /{' '}
                        <span
                          className={
                            bundlerPct != null && bundlerPct > 25 ? 'text-rose-400 font-semibold' : ''
                          }
                        >
                          {bundlerTxt}
                        </span>
                      </>
                    );
                  })()}
                </span>
              </div>
            </div>
          </div>

          {/* X Call Posts */}
          <div>
            <h3 className="font-display text-sm font-semibold text-slate-100 mb-2">
              Các bài đăng gọi ca trên X ({token.calls.length})
            </h3>
            <div className="space-y-3">
              {token.calls.length === 0 ? (
                <div className="rounded-lg border border-white/10 bg-[#111723] p-4 text-xs text-slate-400">
                  Token được phát hiện trực tiếp trên DexScreener và chưa có bài gọi trên X.
                </div>
              ) : (
                token.calls.map((call) => {
                  const kol = kolMap.get(call.handle);
                  const isBot = kol?.verdict === 'bot';

                  return (
                    <div
                      key={call.tweetId}
                      className="rounded-lg border border-white/10 bg-[#111723] p-4 space-y-2.5"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-semibold text-slate-100">
                              @{call.handle}
                            </span>
                            {isBot ? (
                              <span className="inline-flex items-center gap-1 text-xs text-rose-400">
                                <ShieldAlert className="h-3.5 w-3.5" />
                                Bot ({kol?.botScore ?? 80}/100)
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-xs text-emerald-400">
                                <ShieldCheck className="h-3.5 w-3.5" />
                                KOL ({kol?.followers?.toLocaleString('en-US') ?? '—'} flw)
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 text-[11px] text-slate-500 font-mono-tabular">
                            Đăng lúc {formatTimeAgo(call.calledAt)}
                            {call.delayMinutes !== null ? ` · Delay ${call.delayMinutes.toFixed(1)}p` : ''}
                          </p>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              void onOverrideKol(
                                call.handle,
                                kol?.manualOverride === 'trusted' ? null : 'trusted'
                              )
                            }
                            className={`rounded px-2 py-1 text-[11px] font-medium border transition-colors ${
                              kol?.manualOverride === 'trusted'
                                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                : 'border-white/10 text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            Tin cậy
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void onOverrideKol(
                                call.handle,
                                kol?.manualOverride === 'bot' ? null : 'bot'
                              )
                            }
                            className={`rounded px-2 py-1 text-[11px] font-medium border transition-colors ${
                              kol?.manualOverride === 'bot'
                                ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                                : 'border-white/10 text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            Chặn Bot
                          </button>
                        </div>
                      </div>

                      {call.text && (
                        <p className="text-xs text-slate-300 leading-relaxed whitespace-pre-wrap break-words">
                          {call.text}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-white/[0.06] text-xs font-mono-tabular text-slate-400">
                        {call.engagementLoaded ? (
                          <div className="flex items-center gap-4">
                            <span className="inline-flex items-center gap-1">
                              <Heart className="h-3.5 w-3.5 text-rose-400" />
                              {call.likes ?? 0}
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <Repeat2 className="h-3.5 w-3.5 text-emerald-400" />
                              {call.retweets ?? 0}
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <MessageCircle className="h-3.5 w-3.5 text-sky-400" />
                              {call.replies ?? 0}
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <Users className="h-3.5 w-3.5 text-slate-400" />
                              {(call.views ?? 0).toLocaleString('en-US')} xem
                            </span>
                          </div>
                        ) : (
                          <span className="text-slate-500">Chưa nạp tương tác bài X</span>
                        )}

                        <a
                          href={call.tweetUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-emerald-400 hover:text-emerald-300"
                        >
                          <span>Xem bài gốc</span>
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </aside>
    </div>
  );
}

import {
  AlertTriangle,
  ArrowUpDown,
  Check,
  Clock,
  Copy,
  ExternalLink,
  GitMerge,
  Search,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { FilterCriteria, KolProfile, MonitoredToken, OverallStatus } from '../shared/types';
import { formatAge, formatTimeAgo, formatUsd, getDebotAppUrl, getDebotLinkProps, shortenMint } from '../utils/format';
import { useLanguage } from '../utils/i18n';

interface RadarTableProps {
  tokens: MonitoredToken[];
  kols: KolProfile[];
  criteria: FilterCriteria;
  selectedMint: string | null;
  onSelectToken: (mint: string) => void;
}

type StatusFilter = 'all' | OverallStatus;
type LarpFilter = 'hide_danger' | 'clean_only' | 'all';
type SortKey = 'priority' | 'mc_desc' | 'holders_desc' | 'engagement_desc' | 'age_asc';

function getTokenLarpTier(token: MonitoredToken): 'clean' | 'caution' | 'danger' | 'unchecked' {
  const l = token.larpcheck;
  if (!l || !l.checked) return 'unchecked';
  if (l.tier) return l.tier;
  if (l.verdict === 'LARP' || l.verdict === 'LIKELY LARP' || l.verdict === 'SCAM' || l.coinWord === 'RIGGED') {
    return 'danger';
  }
  if ((l.verdict === 'REAL' || l.verdict === 'LIKELY REAL') && (l.coinWord === 'OK' || !l.coinWord)) {
    return 'clean';
  }
  return 'caution';
}

function GateCell({
  pass,
  label,
}: {
  pass: boolean | null;
  label: string;
}) {
  if (pass === true) {
    return (
      <span
        className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-400"
        title={`${label}: Đạt`}
      >
        <Check className="h-3 w-3" />
        <span>{label}</span>
      </span>
    );
  }
  if (pass === false) {
    return (
      <span
        className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-400/85"
        title={`${label}: Không đạt`}
      >
        <X className="h-3 w-3" />
        <span>{label}</span>
      </span>
    );
  }
  return (
    <span
      className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500"
      title={`${label}: Đang chờ dữ liệu`}
    >
      <Clock className="h-3 w-3" />
      <span>{label}</span>
    </span>
  );
}

export function RadarTable({
  tokens,
  kols,
  criteria,
  selectedMint,
  onSelectToken,
}: RadarTableProps) {
  const { t } = useLanguage();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [larpFilter, setLarpFilter] = useState<LarpFilter>('hide_danger');
  const [onlyMultiCall, setOnlyMultiCall] = useState(false);
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<SortKey>('priority');
  const [copiedMint, setCopiedMint] = useState<string | null>(null);

  const kolMap = useMemo(() => {
    const m = new Map<string, KolProfile>();
    for (const k of kols) m.set(k.handle, k);
    return m;
  }, [kols]);

  // Strictly remove any CAs on the Realtime module whose MC does not qualify [mcMin, mcMax]
  const mcQualifiedTokens = useMemo(
    () =>
      tokens.filter(
        (t) =>
          t.liveMc !== null &&
          t.liveMc >= criteria.mcMin &&
          t.liveMc <= criteria.mcMax
      ),
    [tokens, criteria.mcMin, criteria.mcMax]
  );

  const counts = useMemo(() => {
    let matched = 0;
    let partial = 0;
    let pending = 0;
    let rejected = 0;
    let multiCall = 0;
    let larpClean = 0;
    let larpDanger = 0;
    for (const t of mcQualifiedTokens) {
      if (t.gates.overallStatus === 'matched') matched += 1;
      else if (t.gates.overallStatus === 'partial') partial += 1;
      else if (t.gates.overallStatus === 'pending') pending += 1;
      else rejected += 1;
      if (t.signal?.isMultiCallAlert) multiCall += 1;
      const tier = getTokenLarpTier(t);
      if (tier === 'clean') larpClean += 1;
      else if (tier === 'danger') larpDanger += 1;
    }
    return {
      total: mcQualifiedTokens.length,
      matched,
      partial,
      pending,
      rejected,
      multiCall,
      larpClean,
      larpDanger,
    };
  }, [mcQualifiedTokens]);

  const filteredTokens = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = mcQualifiedTokens.filter((t) => {
      if (statusFilter !== 'all' && t.gates.overallStatus !== statusFilter) return false;
      if (onlyMultiCall && !t.signal?.isMultiCallAlert) return false;
      const larpTier = getTokenLarpTier(t);
      if (larpFilter === 'hide_danger' && larpTier === 'danger') return false;
      if (larpFilter === 'clean_only' && larpTier !== 'clean') return false;
      if (!q) return true;
      return (
        t.symbol.toLowerCase().includes(q) ||
        t.name.toLowerCase().includes(q) ||
        t.mint.toLowerCase().includes(q) ||
        t.calls.some((c) => c.handle.toLowerCase().includes(q))
      );
    });

    if (sortBy === 'priority') return list;

    return [...list].sort((a, b) => {
      if (sortBy === 'mc_desc') return (b.liveMc ?? -1) - (a.liveMc ?? -1);
      if (sortBy === 'holders_desc') return (b.holders ?? -1) - (a.holders ?? -1);
      if (sortBy === 'age_asc') return (a.liveAgeMinutes ?? 999999) - (b.liveAgeMinutes ?? 999999);
      if (sortBy === 'engagement_desc') {
        const aInt = Math.max(0, ...a.calls.map((c) => c.totalInteractions ?? 0));
        const bInt = Math.max(0, ...b.calls.map((c) => c.totalInteractions ?? 0));
        return bInt - aInt;
      }
      return 0;
    });
  }, [mcQualifiedTokens, statusFilter, larpFilter, onlyMultiCall, search, sortBy]);

  const handleCopy = (e: React.MouseEvent, mint: string) => {
    e.stopPropagation();
    void navigator.clipboard?.writeText(mint);
    setCopiedMint(mint);
    setTimeout(() => setCopiedMint((cur) => (cur === mint ? null : cur)), 1400);
  };

  const tabs: Array<{ id: StatusFilter; label: string; count: number }> = [
    { id: 'all', label: t('radar.tab_all'), count: counts.total },
    { id: 'matched', label: t('radar.tab_matched'), count: counts.matched },
    { id: 'partial', label: t('radar.tab_partial'), count: counts.partial },
    { id: 'pending', label: t('radar.tab_pending'), count: counts.pending },
    { id: 'rejected', label: t('radar.tab_rejected'), count: counts.rejected },
  ];

  return (
    <div className="space-y-5">
      {/* 4-column Summary KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-lg border border-white/10 bg-[#111723] px-4 py-3.5">
          <p className="text-xs text-slate-400">{t('radar.summary_matched')}</p>
          <p className="mt-1 font-display text-2xl font-bold text-emerald-400 font-mono-tabular">
            {counts.matched}
          </p>
          <p className="mt-0.5 text-xs text-slate-500">
            MC ${(criteria.mcMin / 1000).toFixed(0)}K–${(criteria.mcMax / 1000).toFixed(0)}K · H ≥ {criteria.minHolders} · Top10 ≤ {criteria.maxTop10Pct ?? 25}% · SM ≥ {criteria.minSmartMoney} · gKOL ≥ {criteria.minGmgnKol}
          </p>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#111723] px-4 py-3.5">
          <p className="text-xs text-slate-400">{t('radar.summary_partial')}</p>
          <p className="mt-1 font-display text-2xl font-bold text-amber-400 font-mono-tabular">
            {counts.partial}
          </p>
          <p className="mt-0.5 text-xs text-slate-500">
            Đạt 3–4/5 cổng, chỉ thiếu 1 ngưỡng
          </p>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#111723] px-4 py-3.5">
          <p className="text-xs text-slate-400">{t('radar.summary_multicall')}</p>
          <p className="mt-1 font-display text-2xl font-bold text-sky-400 font-mono-tabular">
            {counts.multiCall}
            <span className="text-base font-normal text-slate-500"> / {counts.total}</span>
          </p>
          <p className="mt-0.5 text-xs text-slate-500">
            ≥ 2 nguồn độc lập (đã chặn co-blast ≤ 5p)
          </p>
        </div>

        <div className="rounded-lg border border-white/10 bg-[#111723] px-4 py-3.5">
          <p className="text-xs text-slate-400">{t('radar.summary_kols')}</p>
          <p className="mt-1 font-display text-2xl font-bold text-slate-100 font-mono-tabular">
            {kols.filter((k) => k.verdict !== 'bot').length}
            <span className="text-base font-normal text-slate-500"> / {kols.length}</span>
          </p>
          <p className="mt-0.5 text-xs text-slate-500">
            {kols.filter((k) => k.verdict === 'bot').length} tài khoản bot đã lọc bỏ
          </p>
        </div>
      </div>

      {/* Filter Segmented Control + Search & Sort Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-1 rounded-lg border border-white/10 bg-[#111723] p-1">
          {tabs.map((tab) => {
            const active = statusFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                  active
                    ? 'bg-slate-800 text-slate-50'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <span>{tab.label}</span>
                <span className="font-mono-tabular text-slate-500">({tab.count})</span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => setOnlyMultiCall((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              onlyMultiCall
                ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                : 'border-white/10 bg-[#111723] text-slate-300 hover:bg-white/5'
            }`}
          >
            <GitMerge className="h-3.5 w-3.5" />
            <span>{t('radar.multicall_btn')} ({counts.multiCall})</span>
          </button>

          <div
            className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-[#111723] p-1"
            title="Bộ lọc Anti-LARP (chạy trên trình duyệt, 0 tốn băng thông)"
          >
            <button
              type="button"
              onClick={() => setLarpFilter('hide_danger')}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                larpFilter === 'hide_danger'
                  ? 'bg-emerald-500/15 text-emerald-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              <span>Ẩn Cờ Đỏ{counts.larpDanger > 0 ? ` (-${counts.larpDanger})` : ''}</span>
            </button>
            <button
              type="button"
              onClick={() => setLarpFilter('clean_only')}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                larpFilter === 'clean_only'
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <span>Sạch ({counts.larpClean})</span>
            </button>
            <button
              type="button"
              onClick={() => setLarpFilter('all')}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                larpFilter === 'all'
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <span>Tất cả</span>
            </button>
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('radar.search_placeholder')}
              className="w-60 rounded-lg border border-white/10 bg-[#111723] pl-8 pr-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-emerald-500 focus:outline-none"
            />
          </div>

          <div className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#111723] px-2.5 py-1.5">
            <ArrowUpDown className="h-3.5 w-3.5 text-slate-400" />
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortKey)}
              className="bg-transparent text-xs text-slate-200 focus:outline-none"
            >
              <option value="priority" className="bg-[#111723]">{t('radar.sort_priority')}</option>
              <option value="mc_desc" className="bg-[#111723]">{t('radar.sort_mc')}</option>
              <option value="holders_desc" className="bg-[#111723]">{t('radar.sort_holders')}</option>
              <option value="engagement_desc" className="bg-[#111723]">{t('radar.sort_engagement')}</option>
              <option value="age_asc" className="bg-[#111723]">{t('radar.sort_age')}</option>
            </select>
          </div>
        </div>
      </div>

      {/* Main High-Density Data Grid */}
      <div className="overflow-hidden rounded-lg border border-white/10 bg-[#111723]">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/10 bg-[#0E131E] text-slate-400 font-medium">
                <th className="py-3 pl-4 pr-3">{t('radar.th_token')}</th>
                <th className="px-3 py-3 text-right">{t('radar.th_mcat')}</th>
                <th className="px-3 py-3 text-right">{t('radar.th_mc')}</th>
                <th className="px-3 py-3 text-right">{t('radar.th_lp')}</th>
                <th className="px-3 py-3 text-right">{t('radar.th_age')}</th>
                <th className="px-3 py-3 text-right">{t('radar.th_holders')}</th>
                <th className="px-3 py-3">{t('radar.th_caller')}</th>
                <th className="px-3 py-3">{t('radar.th_signal')}</th>
                <th className="px-3 py-3">{t('radar.th_gates')}</th>
                <th className="py-3 pl-3 pr-4 text-right">{t('radar.th_links')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {filteredTokens.length === 0 ? (
                <tr>
                  <td colSpan={10} className="py-14 text-center text-slate-400">
                    <p className="text-sm font-medium text-slate-300">
                      {mcQualifiedTokens.length === 0
                        ? 'Đang chủ động săn CA & KOL mới đạt ngưỡng Market Cap...'
                        : 'Không có token nào khớp bộ lọc hiện tại'}
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      {mcQualifiedTokens.length === 0
                        ? `Radar tự động loại bỏ các CA ngoài dải MC $${(criteria.mcMin / 1000).toFixed(0)}K–$${(criteria.mcMax / 1000).toFixed(0)}K và liên tục cập nhật mỗi 15–30 giây.`
                        : 'Thử chuyển sang tab "Tất cả" hoặc điều chỉnh dải MC / Tuổi / Holders.'}
                    </p>
                  </td>
                </tr>
              ) : (
                filteredTokens.map((token) => {
                  const isSelected = selectedMint === token.mint;
                  const bestCall =
                    token.calls.find((c) => c.handle === token.bestCaller) || token.calls[0];
                  const kol = bestCall ? kolMap.get(bestCall.handle) : undefined;
                  const status = token.gates.overallStatus;

                  return (
                    <tr
                      key={token.mint}
                      onClick={() => onSelectToken(token.mint)}
                      className={`cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-emerald-500/10'
                          : status === 'matched'
                            ? 'bg-emerald-500/[0.04] hover:bg-emerald-500/[0.08]'
                            : 'hover:bg-white/[0.03]'
                      }`}
                    >
                      {/* Token & Mint */}
                      <td className="py-2.5 pl-4 pr-3">
                        <div className="flex items-center gap-3">
                          {token.imageUrl ? (
                            <img
                              src={token.imageUrl}
                              alt={token.symbol}
                              referrerPolicy="no-referrer"
                              className="h-8 w-8 rounded-md object-cover bg-slate-800 shrink-0"
                            />
                          ) : (
                            <div className="flex h-8 w-8 items-center justify-center rounded-md bg-slate-800 text-[11px] font-bold text-slate-300 shrink-0">
                              {token.symbol.slice(0, 2).toUpperCase()}
                            </div>
                          )}

                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-slate-100 truncate max-w-[140px]">
                                ${token.symbol}
                              </span>
                              {status === 'matched' && (
                                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-400 whitespace-nowrap">
                                  <ShieldCheck className="h-3.5 w-3.5" />
                                  Đạt 5/5
                                </span>
                              )}
                              {status === 'partial' && (
                                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-amber-400 whitespace-nowrap">
                                  <AlertTriangle className="h-3 w-3" />
                                  {token.gates.passCount}/5
                                </span>
                              )}
                            </div>

                            <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-500 font-mono-tabular">
                              <a
                                href={getDebotAppUrl(token.mint)}
                                {...getDebotLinkProps()}
                                onClick={(e) => e.stopPropagation()}
                                className="text-slate-400 hover:text-emerald-400 hover:underline transition-colors inline-flex items-center gap-0.5 font-medium"
                                title="Mở CA trong app Debot.ai"
                              >
                                <span>{shortenMint(token.mint)}</span>
                                <ExternalLink className="h-2.5 w-2.5 text-emerald-400" />
                              </a>
                              <button
                                type="button"
                                onClick={(e) => handleCopy(e, token.mint)}
                                className="text-slate-500 hover:text-slate-200 transition-colors"
                                title="Sao chép CA"
                              >
                                {copiedMint === token.mint ? (
                                  <Check className="h-3 w-3 text-emerald-400" />
                                ) : (
                                  <Copy className="h-3 w-3" />
                                )}
                              </button>
                              {token.totalCallCount > 1 && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>{token.totalCallCount} lượt gọi</span>
                                </>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>

                      {/* MC lúc bắt & TG phát hiện (MC/AT) */}
                      <td className="px-3 py-2.5 text-right font-mono-tabular">
                        <div className="font-semibold text-slate-200">
                          {formatUsd(token.logMc ?? token.calls[0]?.mcAtCall ?? null)}
                        </div>
                        <div className="text-[11px] text-slate-400">
                          {token.calls[0]?.calledAt
                            ? formatTimeAgo(token.calls[0].calledAt)
                            : token.logAgeMinutes !== null
                              ? `${Math.round(token.logAgeMinutes)}p trước`
                              : '—'}
                        </div>
                      </td>

                      {/* Live MC */}
                      <td className="px-3 py-2.5 text-right font-mono-tabular">
                        <div
                          className={
                            token.gates.mcPass === true
                              ? 'font-semibold text-emerald-400'
                              : token.gates.mcPass === false
                                ? 'text-slate-300'
                                : 'text-slate-500'
                          }
                        >
                          {formatUsd(token.liveMc)}
                        </div>
                        {token.priceChange1h !== null && (
                          <div
                            className={`text-[11px] ${
                              token.priceChange1h >= 0 ? 'text-emerald-400/80' : 'text-rose-400/80'
                            }`}
                          >
                            {token.priceChange1h >= 0 ? '+' : ''}
                            {token.priceChange1h.toFixed(1)}% 1h
                          </div>
                        )}
                      </td>

                      {/* LP */}
                      <td className="px-3 py-2.5 text-right font-mono-tabular text-slate-300">
                        {formatUsd(token.liveLp)}
                      </td>

                      {/* Age */}
                      <td className="px-3 py-2.5 text-right font-mono-tabular">
                        <span
                          className={
                            token.gates.agePass === true
                              ? 'font-semibold text-emerald-400'
                              : token.gates.agePass === false
                                ? 'text-rose-400/85'
                                : 'text-slate-500'
                          }
                        >
                          {formatAge(token.liveAgeMinutes)}
                        </span>
                      </td>

                      {/* Holders */}
                      <td className="px-3 py-2.5 text-right font-mono-tabular">
                        {token.holders !== null ? (
                          <div>
                            <span
                              className={
                                token.gates.holdersPass === true
                                  ? 'font-semibold text-emerald-400'
                                  : 'text-slate-300'
                              }
                            >
                              {token.holders.toLocaleString('en-US')}
                            </span>
                            {token.top10Pct !== null && (
                              <div
                                className={`text-[11px] whitespace-nowrap ${
                                  token.top10Pct > (criteria.maxTop10Pct ?? 25)
                                    ? 'text-rose-400/90'
                                    : 'text-slate-400'
                                }`}
                              >
                                Top10 {token.top10Pct}%
                              </div>
                            )}
                            {((token.gmgnRenownedCount ?? 0) > 0 ||
                              (token.gmgnSmartDegenCount ?? 0) > 0) && (
                              <div className="text-[11px] text-amber-400/90 whitespace-nowrap">
                                {(token.gmgnRenownedCount ?? 0) > 0
                                  ? `${token.gmgnRenownedCount} KOL`
                                  : ''}
                                {(token.gmgnRenownedCount ?? 0) > 0 &&
                                (token.gmgnSmartDegenCount ?? 0) > 0
                                  ? ' · '
                                  : ''}
                                {(token.gmgnSmartDegenCount ?? 0) > 0
                                  ? `${token.gmgnSmartDegenCount} SM`
                                  : ''}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-500">Đang nạp...</span>
                        )}
                      </td>

                      {/* X Caller & Engagement */}
                      <td className="px-3 py-2.5">
                        {bestCall ? (
                          <div className="min-w-[190px]">
                            <div className="flex items-center gap-1.5">
                              <span className="font-medium text-slate-200">
                                @{bestCall.handle}
                              </span>
                              {kol?.verdict === 'bot' ? (
                                <span className="inline-flex items-center gap-0.5 text-[11px] text-rose-400">
                                  <ShieldAlert className="h-3 w-3" />
                                  Bot
                                </span>
                              ) : kol?.followers !== null && kol?.followers !== undefined ? (
                                <span className="text-[11px] text-slate-400 font-mono-tabular">
                                  · {kol.followers.toLocaleString('en-US')} flw
                                </span>
                              ) : null}
                            </div>
                            <div className="mt-0.5 text-[11px] text-slate-400 font-mono-tabular">
                              {bestCall.logVerdict === 'reddit_post' ? (
                                <span className="text-orange-300/90">Phát hiện qua Reddit</span>
                              ) : bestCall.logVerdict === 'fomo_trending' ? (
                                <span className="text-sky-300/90">Trending trên FOMO</span>
                              ) : bestCall.logVerdict === 'larpcheck_feed' ? (
                                <span className="text-violet-300/90">Feed Larpcheck</span>
                              ) : bestCall.logVerdict === 'socialscan_trending' ? (
                                <span className="text-sky-300/90">
                                  SocialScan Trending
                                  {token.socialscan?.trendingRank
                                    ? ` #${token.socialscan.trendingRank}`
                                    : ''}
                                </span>
                              ) : bestCall.engagementLoaded ? (
                                <span
                                  className={
                                    token.gates.engagementPass ? 'text-emerald-400' : 'text-slate-400'
                                  }
                                >
                                  {bestCall.likes ?? 0} thích · {bestCall.retweets ?? 0} RT ·{' '}
                                  {bestCall.replies ?? 0} bl · {(bestCall.views ?? 0).toLocaleString('en-US')} xem
                                </span>
                              ) : (
                                <span className="text-slate-500">Chờ đọc tương tác X...</span>
                              )}
                            </div>
                            {token.fomoVerification && (
                              <div className="mt-0.5 text-[11px] font-medium">
                                {token.fomoVerification.verdict === 'self_bought' ? (
                                  <span className="text-emerald-400">
                                    ✓ Ví FOMO đã tự mua
                                  </span>
                                ) : token.fomoVerification.verdict === 'no_buy_found' ? (
                                  <span className="text-amber-400">
                                    ⚠ Có ví FOMO · Chưa thấy lệnh mua
                                  </span>
                                ) : (
                                  <span className="text-slate-500">
                                    FOMO: Chưa có ví liên kết
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-500">Chưa có bài X</span>
                        )}
                        {token.larpcheck && (
                          <div className="mt-0.5 text-[11px] font-medium">
                            {token.larpcheck.checked ? (
                              <a
                                href={token.larpcheck.url || `https://larpcheck.app/coin/${token.mint}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className={`inline-flex items-center gap-1 hover:underline ${
                                  getTokenLarpTier(token) === 'clean'
                                    ? 'text-emerald-400'
                                    : getTokenLarpTier(token) === 'caution'
                                      ? 'text-amber-400'
                                      : 'text-rose-400'
                                }`}
                                title={token.larpcheck.headline || token.larpcheck.call || 'Xem chi tiết trên Larpcheck'}
                              >
                                <span>
                                  {getTokenLarpTier(token) === 'clean'
                                    ? '✓'
                                    : getTokenLarpTier(token) === 'caution'
                                      ? '⚠'
                                      : '⛔'}{' '}
                                  {token.larpcheck.verdict}
                                  {token.larpcheck.score !== null ? ` ${token.larpcheck.score}` : ''}
                                  {token.larpcheck.coinWord
                                    ? ` · H:${token.larpcheck.coinWord}${token.larpcheck.coinScore !== null ? ` ${token.larpcheck.coinScore}` : ''}`
                                    : ''}
                                  {token.larpcheck.total !== null ? ` · Σ${token.larpcheck.total}` : ''}
                                  {typeof token.larpcheck.insiderPct === 'number'
                                    ? ` · Ins ${token.larpcheck.insiderPct}%`
                                    : ''}
                                </span>
                                <ExternalLink className="h-2.5 w-2.5" />
                              </a>
                            ) : (
                              <span className="text-slate-500">
                                Larpcheck: Chưa có lượt quét
                              </span>
                            )}
                          </div>
                        )}
                      </td>

                      {/* Multi-call Signal */}
                      <td className="px-3 py-2.5">
                        {token.signal?.tier === 'independent_confirmation' ? (
                          <div className="whitespace-nowrap">
                            <span className="inline-flex items-center gap-1 text-xs font-semibold text-sky-400">
                              <GitMerge className="h-3.5 w-3.5" />
                              Độc lập ({token.signal.effectiveIndependentSources.length} nguồn)
                            </span>
                            <div className="text-[11px] font-mono-tabular text-slate-400">
                              Spread {token.signal.spreadMinutes}p
                            </div>
                          </div>
                        ) : token.signal?.tier === 'borderline' ? (
                          <div className="whitespace-nowrap">
                            <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-400">
                              <GitMerge className="h-3.5 w-3.5" />
                              Borderline ({token.signal.effectiveIndependentSources.length} nguồn)
                            </span>
                            <div className="text-[11px] font-mono-tabular text-slate-400">
                              Spread {token.signal.spreadMinutes}p
                            </div>
                          </div>
                        ) : token.signal?.tier === 'co_blast' ? (
                          <div className="whitespace-nowrap">
                            <span className="inline-flex items-center gap-1 text-xs font-medium text-rose-400/90">
                              <ShieldAlert className="h-3.5 w-3.5" />
                              Co-blast (bị chặn)
                            </span>
                            <div className="text-[11px] font-mono-tabular text-slate-500">
                              {token.signal.rawDistinctAccounts.length} TK · {token.signal.spreadMinutes}p
                            </div>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-500">1 tài khoản</span>
                        )}
                      </td>

                      {/* 5 Gates Check */}
                      <td className="px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 max-w-[260px]">
                          <GateCell pass={token.gates.mcPass} label="MC" />
                          <GateCell pass={token.gates.agePass} label="Tuổi" />
                          <GateCell pass={token.gates.holdersPass} label="Holders" />
                          <GateCell pass={token.gates.nonBotPass} label="KOL" />
                          <GateCell pass={token.gates.engagementPass} label="Tương tác" />
                        </div>
                      </td>

                      {/* External Links */}
                      <td className="py-2.5 pl-3 pr-4 text-right">
                        <div
                          className="inline-flex items-center justify-end gap-2"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <a
                            href={getDebotAppUrl(token.mint)}
                            {...getDebotLinkProps()}
                            className="inline-flex items-center gap-0.5 font-semibold text-emerald-400 hover:text-emerald-300 transition-colors"
                            title="Mở CA trong app Debot.ai"
                          >
                            <span>Debot</span>
                            <ExternalLink className="h-3 w-3" />
                          </a>
                          {bestCall?.tweetUrl && (
                            <a
                              href={bestCall.tweetUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-0.5 text-slate-400 hover:text-slate-100 transition-colors"
                              title="Mở bài X"
                            >
                              <span>X</span>
                              <ExternalLink className="h-3 w-3" />
                            </a>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

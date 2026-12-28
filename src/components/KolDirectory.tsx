import {
  ArrowUpDown,
  BadgeCheck,
  ExternalLink,
  GitMerge,
  ShieldAlert,
  ShieldCheck,
  ShieldQuestion,
  TrendingUp,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import type { CoordinatedClusterPair, DiscoverySourceKind, KolProfile } from '../shared/types';

interface KolDirectoryProps {
  kols: KolProfile[];
  clusters: CoordinatedClusterPair[];
  onOverrideKol: (handle: string, override: 'trusted' | 'bot' | null) => Promise<void>;
}

type KolFilter = 'all' | 'discovered' | 'human_kol' | 'suspect' | 'bot';
type KolSort = 'default' | 'winrate' | 'roi' | 'followers';

function formatSourceLabel(via: DiscoverySourceKind): string {
  switch (via) {
    case 'gmgn_smart_rank':
      return 'GMGN KOL Rank';
    case 'gmgn_kol_feed':
      return 'GMGN Callout';
    case 'dex_x_feed':
      return 'Dex X-Feed';
    case 'gecko_solana_feed':
      return 'GeckoTerminal';
    case 'telegram_channel':
      return 'Telegram Alpha';
    case 'x_search_api':
      return 'X Search';
    case 'reddit_feed':
      return 'Reddit';
    case 'fomo_feed':
      return 'FOMO';
    case 'larpcheck_feed':
      return 'Larpcheck';
    case 'socialscan_trending':
      return 'SocialScan Trending';
    case 'manual':
      return 'Theo dõi tay';
    default:
      return 'Log gốc';
  }
}

export function KolDirectory({ kols, clusters, onOverrideKol }: KolDirectoryProps) {
  const [filter, setFilter] = useState<KolFilter>('all');
  const [sortBy, setSortBy] = useState<KolSort>('default');
  const [busyHandle, setBusyHandle] = useState<string | null>(null);

  const newlyDiscoveredCount = useMemo(
    () => kols.filter((k) => k.discoveredVia !== 'log_file').length,
    [kols]
  );

  const filtered = useMemo(() => {
    const base = kols.filter((k) => {
      if (filter === 'all') return true;
      if (filter === 'discovered') return k.discoveredVia !== 'log_file';
      return k.verdict === filter;
    });

    if (sortBy === 'default') return base;
    return [...base].sort((a, b) => {
      if (sortBy === 'winrate') {
        const aw = a.winRatePct ?? -1;
        const bw = b.winRatePct ?? -1;
        if (bw !== aw) return bw - aw;
        return (b.winningCalls ?? 0) - (a.winningCalls ?? 0);
      }
      if (sortBy === 'roi') {
        const ar = a.bestMultiplier ?? -1;
        const br = b.bestMultiplier ?? -1;
        if (br !== ar) return br - ar;
        return (b.avgMultiplier ?? -1) - (a.avgMultiplier ?? -1);
      }
      return (b.followers ?? -1) - (a.followers ?? -1);
    });
  }, [kols, filter, sortBy]);

  const handleOverride = async (handle: string, override: 'trusted' | 'bot' | null) => {
    setBusyHandle(handle);
    try {
      await onOverrideKol(handle, override);
    } finally {
      setBusyHandle(null);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-xl font-bold text-slate-50">
            Bộ lọc KOL X, Nguồn săn mới &amp; Hiệu suất gọi ca
          </h1>
          <p className="mt-1 text-xs text-slate-400">
            Chấm điểm chống bot (hồ sơ X + nhịp gọi + Union-Find co-blast ≤ 5p) và đo tỷ lệ thắng khi MC tăng ≥ 25% sau lúc gọi.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex flex-wrap items-center gap-1 rounded-lg border border-white/10 bg-[#111723] p-1">
            {[
              { id: 'all', label: `Tất cả (${kols.length})` },
              { id: 'discovered', label: `Mới săn (${newlyDiscoveredCount})` },
              {
                id: 'human_kol',
                label: `KOL thật (${kols.filter((k) => k.verdict === 'human_kol').length})`,
              },
              {
                id: 'suspect',
                label: `Nghi vấn (${kols.filter((k) => k.verdict === 'suspect').length})`,
              },
              {
                id: 'bot',
                label: `Bot (${kols.filter((k) => k.verdict === 'bot').length})`,
              },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setFilter(t.id as KolFilter)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                  filter === t.id ? 'bg-slate-800 text-slate-50' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#111723] px-2.5 py-1.5">
            <ArrowUpDown className="h-3.5 w-3.5 text-slate-400" />
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as KolSort)}
              className="bg-transparent text-xs text-slate-200 focus:outline-none"
            >
              <option value="default" className="bg-[#111723]">Xếp hạng mặc định</option>
              <option value="winrate" className="bg-[#111723]">Tỷ lệ thắng cao nhất</option>
              <option value="roi" className="bg-[#111723]">Hệ số tăng giá cao nhất</option>
              <option value="followers" className="bg-[#111723]">Followers cao nhất</option>
            </select>
          </div>
        </div>
      </div>

      {clusters.length > 0 && (
        <div className="rounded-lg border border-white/10 bg-[#111723] p-4 space-y-2.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
            <GitMerge className="h-4 w-4 text-amber-400" />
            <span>Các cặp tài khoản đi cùng nhau trong khung ≤ 5 phút ({clusters.length})</span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 text-xs">
            {clusters.map((c) => (
              <div
                key={c.accounts.join('|')}
                className="flex items-center justify-between gap-2 rounded-md border border-white/[0.07] bg-[#0B0F17] px-3 py-2"
              >
                <span className="font-mono-tabular text-slate-200 truncate">
                  @{c.accounts[0]} ↔ @{c.accounts[1]}
                </span>
                <span
                  className={`font-mono-tabular whitespace-nowrap shrink-0 ${
                    c.collapsed ? 'text-rose-400 font-semibold' : 'text-amber-400'
                  }`}
                >
                  {c.coOccurCaCount} CA {c.collapsed ? '(đã gộp cụm)' : ''}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="overflow-hidden rounded-lg border border-white/10 bg-[#111723]">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/10 bg-[#0E131E] text-slate-400 font-medium">
                <th className="py-3 pl-4 pr-3">Tài khoản X &amp; Nguồn</th>
                <th className="px-3 py-3 text-right">Followers</th>
                <th className="px-3 py-3 text-right">Số bài gọi</th>
                <th className="px-3 py-3 text-right">Nhịp gọi TB</th>
                <th className="px-3 py-3">Hiệu suất sau gọi (MC Live / Gọi)</th>
                <th className="px-3 py-3">Phân loại &amp; Lý do</th>
                <th className="py-3 pl-3 pr-4 text-right">Ghi đè thủ công</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-12 text-center text-slate-400">
                    Chưa có tài khoản X nào trong nhóm lọc này. Hãy bật hoặc thêm nguồn săn ở tab Nguồn dữ liệu.
                  </td>
                </tr>
              ) : (
                filtered.map((kol) => {
                  const isBusy = busyHandle === kol.handle;
                  return (
                    <tr key={kol.handle} className="hover:bg-white/[0.03] transition-colors">
                      <td className="py-3 pl-4 pr-3">
                        <div className="flex items-center gap-3">
                          {kol.avatarUrl ? (
                            <img
                              src={kol.avatarUrl}
                              alt={kol.handle}
                              referrerPolicy="no-referrer"
                              className="h-9 w-9 rounded-full object-cover bg-slate-800 shrink-0"
                            />
                          ) : (
                            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-slate-800 text-xs font-semibold text-slate-300 shrink-0">
                              {kol.handle.slice(0, 2).toUpperCase()}
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <a
                                href={`https://x.com/${kol.handle}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="font-semibold text-slate-100 hover:text-emerald-400 inline-flex items-center gap-1"
                              >
                                <span>@{kol.handle}</span>
                                <ExternalLink className="h-3 w-3 text-slate-500" />
                              </a>
                              {kol.verified && (
                                <BadgeCheck className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                              )}
                              {kol.discoveredVia !== 'log_file' && (
                                <span className="text-[11px] font-medium text-sky-400">
                                  · {formatSourceLabel(kol.discoveredVia)}
                                </span>
                              )}
                            </div>
                            <p className="text-[11px] text-slate-400 truncate max-w-[260px]">
                              {kol.description || kol.name}
                            </p>
                            {kol.fomo?.status === 'verified' && kol.fomo.solWallet && (
                              <div className="mt-0.5 flex items-center gap-1.5 text-[11px] font-mono-tabular text-emerald-400/90">
                                <a
                                  href={`https://solscan.io/account/${kol.fomo.solWallet}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="hover:underline inline-flex items-center gap-1"
                                  title="Ví Solana thật xác thực từ FOMO"
                                >
                                  <span>
                                    Ví FOMO: {kol.fomo.solWallet.slice(0, 4)}...{kol.fomo.solWallet.slice(-4)}
                                  </span>
                                  <ExternalLink className="h-2.5 w-2.5" />
                                </a>
                                {typeof kol.fomo.pnlUsd === 'number' && (
                                  <span className="text-slate-400">
                                    · PnL ${Math.round(kol.fomo.pnlUsd).toLocaleString('en-US')}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>

                      <td className="px-3 py-3 text-right font-mono-tabular text-slate-200">
                        <div>{kol.followers !== null ? kol.followers.toLocaleString('en-US') : '—'}</div>
                        <div className="text-[11px] text-slate-500">
                          {kol.following !== null ? `${kol.following.toLocaleString('en-US')} flwing` : ''}
                        </div>
                      </td>

                      <td className="px-3 py-3 text-right font-mono-tabular text-slate-200">
                        {kol.callsInLog} bài · {kol.uniqueTokensCalled} token
                      </td>

                      <td className="px-3 py-3 text-right font-mono-tabular text-slate-300">
                        {kol.avgCallIntervalMinutes !== null
                          ? `${kol.avgCallIntervalMinutes.toFixed(1)}p/bài`
                          : '—'}
                      </td>

                      <td className="px-3 py-3 font-mono-tabular">
                        {kol.trackedCallsWithMc > 0 ? (
                          <div>
                            <div className="flex items-center gap-1.5">
                              <TrendingUp
                                className={`h-3.5 w-3.5 ${
                                  (kol.winRatePct ?? 0) >= 40
                                    ? 'text-emerald-400'
                                    : (kol.winRatePct ?? 0) > 0
                                      ? 'text-amber-400'
                                      : 'text-slate-500'
                                }`}
                              />
                              <span
                                className={
                                  (kol.winRatePct ?? 0) >= 40
                                    ? 'font-semibold text-emerald-400'
                                    : 'text-slate-200'
                                }
                              >
                                {kol.winRatePct ?? 0}% thắng ({kol.winningCalls}/{kol.trackedCallsWithMc})
                              </span>
                            </div>
                            <div className="mt-0.5 text-[11px] text-slate-400">
                              {kol.bestMultiplier !== null
                                ? `Đỉnh ${kol.bestMultiplier}x (${kol.bestSymbol ?? ''}) · TB ${kol.avgMultiplier ?? 0}x`
                                : 'Đang đối chiếu MC'}
                            </div>
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-500">Đang ghi nhận mốc MC...</span>
                        )}
                      </td>

                      <td className="px-3 py-3">
                        <div className="flex items-center gap-1.5">
                          {kol.verdict === 'human_kol' && (
                            <span className="inline-flex items-center gap-1 font-semibold text-emerald-400">
                              <ShieldCheck className="h-3.5 w-3.5" />
                              KOL thật (Bot {kol.botScore}/100)
                            </span>
                          )}
                          {kol.verdict === 'suspect' && (
                            <span className="inline-flex items-center gap-1 font-semibold text-amber-400">
                              <ShieldQuestion className="h-3.5 w-3.5" />
                              Nghi vấn ({kol.botScore}/100)
                            </span>
                          )}
                          {kol.verdict === 'bot' && (
                            <span className="inline-flex items-center gap-1 font-semibold text-rose-400">
                              <ShieldAlert className="h-3.5 w-3.5" />
                              Tài khoản Bot ({kol.botScore}/100)
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[11px] text-slate-400 max-w-[300px]">
                          {kol.botReasons.join(' · ')}
                        </p>
                      </td>

                      <td className="py-3 pl-3 pr-4 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void handleOverride(
                                kol.handle,
                                kol.manualOverride === 'trusted' ? null : 'trusted'
                              )
                            }
                            className={`rounded px-2.5 py-1.5 text-[11px] font-medium border transition-colors ${
                              kol.manualOverride === 'trusted'
                                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                : 'border-white/10 text-slate-300 hover:bg-white/5'
                            }`}
                          >
                            KOL thật
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              void handleOverride(
                                kol.handle,
                                kol.manualOverride === 'bot' ? null : 'bot'
                              )
                            }
                            className={`rounded px-2.5 py-1.5 text-[11px] font-medium border transition-colors ${
                              kol.manualOverride === 'bot'
                                ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                                : 'border-white/10 text-slate-300 hover:bg-white/5'
                            }`}
                          >
                            Chặn Bot
                          </button>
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

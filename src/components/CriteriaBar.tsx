import { RefreshCw, RotateCcw, SlidersHorizontal, Sparkles } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { FilterCriteria } from '../shared/types';
import { DEFAULT_FILTER_CRITERIA } from '../shared/types';
import { useLanguage } from '../utils/i18n';

interface CriteriaBarProps {
  criteria: FilterCriteria;
  isScanning: boolean;
  isHunting: boolean;
  wsConnected: boolean;
  lastScanAt: string | null;
  secondsToNext: number;
  onUpdateCriteria: (next: FilterCriteria) => Promise<void>;
  onTriggerScan: () => Promise<void>;
  onDiscoverTrending: () => Promise<void>;
}

export function CriteriaBar({
  criteria,
  isScanning,
  isHunting,
  wsConnected,
  secondsToNext,
  onUpdateCriteria,
  onTriggerScan,
  onDiscoverTrending,
}: CriteriaBarProps) {
  const { t } = useLanguage();
  const [draft, setDraft] = useState<FilterCriteria>({ ...DEFAULT_FILTER_CRITERIA, ...criteria });
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState(false);

  useEffect(() => {
    setDraft({ ...DEFAULT_FILTER_CRITERIA, ...criteria });
  }, [criteria]);

  const isDirty = JSON.stringify(draft) !== JSON.stringify(criteria);

  const handleApply = async () => {
    setSaving(true);
    try {
      await onUpdateCriteria(draft);
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setDraft(DEFAULT_FILTER_CRITERIA);
    setSaving(true);
    try {
      await onUpdateCriteria(DEFAULT_FILTER_CRITERIA);
    } finally {
      setSaving(false);
    }
  };

  const handleDiscover = async () => {
    setDiscovering(true);
    try {
      await onDiscoverTrending();
    } finally {
      setDiscovering(false);
    }
  };

  return (
    <section className="border-b border-white/10 bg-[#111723]">
      <div className="w-full px-4 sm:px-6 py-3">
        <div className="flex flex-wrap items-center justify-between gap-4">
          {/* Active gate summary line */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-slate-300">
            <div className="flex items-center gap-2 font-medium text-slate-200">
              <span
                className={`h-2 w-2 rounded-full ${
                  wsConnected ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
                aria-hidden="true"
              />
              <span>{wsConnected ? t('criteria.realtime_active') : t('criteria.reconnecting')}</span>
            </div>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className="font-mono-tabular">
              Chỉ giữ MC ${(criteria.mcMin / 1000).toFixed(0)}K–${(criteria.mcMax / 1000).toFixed(0)}K
            </span>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className="font-mono-tabular">
              Tuổi {(criteria.ageMinMinutes / 60).toFixed(0)}h–{(criteria.ageMaxMinutes / 1440).toFixed(0)}d
            </span>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className="font-mono-tabular">
              Holders ≥ {criteria.minHolders} · Top10 ≤ {criteria.maxTop10Pct ?? 25}% · SM ≥ {criteria.minSmartMoney} · gKOL ≥ {criteria.minGmgnKol}
            </span>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className="font-mono-tabular">Tương tác X ≥ {criteria.minInteractions}</span>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span>{criteria.excludeBots ? 'Chặn Bot X' : 'Cho phép mọi nguồn'}</span>
          </div>

          {/* Action controls */}
          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/10 transition-colors whitespace-nowrap shrink-0"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 text-slate-400" />
              <span>{t('criteria.adjust_filters')}</span>
            </button>

            <button
              type="button"
              onClick={handleDiscover}
              disabled={discovering || isHunting}
              className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/10 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
            >
              <Sparkles className={`h-3.5 w-3.5 text-amber-400 ${discovering || isHunting ? 'animate-pulse' : ''}`} />
              <span>{discovering || isHunting ? t('criteria.hunting_kols') : t('criteria.hunt_kols')}</span>
            </button>

            <button
              type="button"
              onClick={() => void onTriggerScan()}
              disabled={isScanning}
              className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isScanning ? 'animate-spin' : ''}`} />
              <span className="font-mono-tabular">
                {isScanning ? t('criteria.syncing') : `${t('criteria.scan_now')} (${secondsToNext}s)`}
              </span>
            </button>
          </div>
        </div>

        {/* Expandable Filter Criteria Editor */}
        {expanded && (
          <div className="mt-4 pt-4 border-t border-white/10 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 items-end">
            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.mc_min')}</span>
              <input
                type="number"
                value={draft.mcMin}
                onChange={(e) => setDraft({ ...draft, mcMin: Number(e.target.value) || 0 })}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.mc_max')}</span>
              <input
                type="number"
                value={draft.mcMax}
                onChange={(e) => setDraft({ ...draft, mcMax: Number(e.target.value) || 0 })}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.age_min')}</span>
              <input
                type="number"
                value={Number((draft.ageMinMinutes / 60).toFixed(1))}
                onChange={(e) =>
                  setDraft({ ...draft, ageMinMinutes: Math.max(0, Number(e.target.value) * 60) })
                }
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.age_max')}</span>
              <input
                type="number"
                value={Number((draft.ageMaxMinutes / 1440).toFixed(1))}
                onChange={(e) =>
                  setDraft({ ...draft, ageMaxMinutes: Math.max(60, Number(e.target.value) * 1440) })
                }
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.min_holders')}</span>
              <input
                type="number"
                value={draft.minHolders}
                onChange={(e) => setDraft({ ...draft, minHolders: Math.max(0, Number(e.target.value)) })}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.max_top10')}</span>
              <input
                type="number"
                min={1}
                max={100}
                value={draft.maxTop10Pct ?? 25}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    maxTop10Pct: Math.min(100, Math.max(1, Number(e.target.value) || 25)),
                  })
                }
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.min_smart_money')}</span>
              <input
                type="number"
                value={draft.minSmartMoney}
                onChange={(e) => setDraft({ ...draft, minSmartMoney: Math.max(0, Number(e.target.value)) })}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.min_gmgn_kol')}</span>
              <input
                type="number"
                value={draft.minGmgnKol}
                onChange={(e) => setDraft({ ...draft, minGmgnKol: Math.max(0, Number(e.target.value)) })}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.min_interactions')}</span>
              <input
                type="number"
                value={draft.minInteractions}
                onChange={(e) =>
                  setDraft({ ...draft, minInteractions: Math.max(0, Number(e.target.value)) })
                }
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.min_followers')}</span>
              <input
                type="number"
                value={draft.minFollowers}
                onChange={(e) =>
                  setDraft({ ...draft, minFollowers: Math.max(0, Number(e.target.value)) })
                }
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.min_views')}</span>
              <input
                type="number"
                value={draft.minViews}
                onChange={(e) =>
                  setDraft({ ...draft, minViews: Math.max(0, Number(e.target.value)) })
                }
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="flex items-center gap-2.5 py-2 cursor-pointer">
              <input
                type="checkbox"
                checked={draft.excludeBots}
                onChange={(e) => setDraft({ ...draft, excludeBots: e.target.checked })}
                className="h-4 w-4 rounded border-white/20 bg-[#0B0F17] text-emerald-500 focus:ring-emerald-500"
              />
              <span className="text-xs text-slate-200">{t('criteria.exclude_bots')}</span>
            </label>

            <div className="col-span-2 sm:col-span-3 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={handleReset}
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-md border border-white/10 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-white/5 transition-colors"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{t('criteria.reset_default')}</span>
              </button>
              <button
                type="button"
                onClick={handleApply}
                disabled={saving || !isDirty}
                className="rounded-md bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40 transition-colors"
              >
                {saving ? t('criteria.applying') : t('criteria.apply_filters')}
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

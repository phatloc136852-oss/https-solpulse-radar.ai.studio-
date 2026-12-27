import { RefreshCw, RotateCcw, SlidersHorizontal, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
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

interface CriteriaFormDraft {
  mcMin: string;
  mcMax: string;
  ageMinHours: string;
  ageMaxDays: string;
  minHolders: string;
  maxTop10Pct: string;
  minSmartMoney: string;
  minGmgnKol: string;
  minInteractions: string;
  minFollowers: string;
  minViews: string;
  excludeBots: boolean;
}

function mergeCriteria(c: FilterCriteria): FilterCriteria {
  return {
    mcMin: Number.isFinite(c.mcMin) ? c.mcMin : DEFAULT_FILTER_CRITERIA.mcMin,
    mcMax: Number.isFinite(c.mcMax) ? c.mcMax : DEFAULT_FILTER_CRITERIA.mcMax,
    ageMinMinutes: Number.isFinite(c.ageMinMinutes)
      ? c.ageMinMinutes
      : DEFAULT_FILTER_CRITERIA.ageMinMinutes,
    ageMaxMinutes: Number.isFinite(c.ageMaxMinutes)
      ? c.ageMaxMinutes
      : DEFAULT_FILTER_CRITERIA.ageMaxMinutes,
    minHolders: Number.isFinite(c.minHolders)
      ? c.minHolders
      : DEFAULT_FILTER_CRITERIA.minHolders,
    maxTop10Pct: Number.isFinite(c.maxTop10Pct)
      ? c.maxTop10Pct
      : DEFAULT_FILTER_CRITERIA.maxTop10Pct,
    minSmartMoney: Number.isFinite(c.minSmartMoney)
      ? c.minSmartMoney
      : DEFAULT_FILTER_CRITERIA.minSmartMoney,
    minGmgnKol: Number.isFinite(c.minGmgnKol)
      ? c.minGmgnKol
      : DEFAULT_FILTER_CRITERIA.minGmgnKol,
    minInteractions: Number.isFinite(c.minInteractions)
      ? c.minInteractions
      : DEFAULT_FILTER_CRITERIA.minInteractions,
    minViews: Number.isFinite(c.minViews) ? c.minViews : DEFAULT_FILTER_CRITERIA.minViews,
    minFollowers: Number.isFinite(c.minFollowers)
      ? c.minFollowers
      : DEFAULT_FILTER_CRITERIA.minFollowers,
    excludeBots:
      typeof c.excludeBots === 'boolean' ? c.excludeBots : DEFAULT_FILTER_CRITERIA.excludeBots,
  };
}

function criteriaToDraft(c: FilterCriteria): CriteriaFormDraft {
  const merged = mergeCriteria(c);
  return {
    mcMin: String(merged.mcMin),
    mcMax: String(merged.mcMax),
    ageMinHours: String(Number((merged.ageMinMinutes / 60).toFixed(1))),
    ageMaxDays: String(Number((merged.ageMaxMinutes / 1440).toFixed(1))),
    minHolders: String(merged.minHolders),
    maxTop10Pct: String(merged.maxTop10Pct ?? 25),
    minSmartMoney: String(merged.minSmartMoney),
    minGmgnKol: String(merged.minGmgnKol),
    minInteractions: String(merged.minInteractions),
    minFollowers: String(merged.minFollowers),
    minViews: String(merged.minViews),
    excludeBots: merged.excludeBots,
  };
}

function sanitizeNumericInput(raw: string, allowDecimal: boolean): string {
  const normalized = raw.replace(/,/g, '.').replace(/\s+/g, '');
  if (allowDecimal) {
    let seenDot = false;
    let out = '';
    for (const ch of normalized) {
      if (ch >= '0' && ch <= '9') {
        out += ch;
      } else if (ch === '.' && !seenDot) {
        seenDot = true;
        out += '.';
      }
    }
    return out;
  }
  return normalized.replace(/\D/g, '');
}

function parseNumberOrFallback(raw: string, fallback: number): number {
  const trimmed = raw.replace(/,/g, '.').trim();
  if (!trimmed || trimmed === '.') return fallback;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function draftToCriteria(draft: CriteriaFormDraft, fallback: FilterCriteria): FilterCriteria {
  const base = mergeCriteria(fallback);
  const mcMin = Math.max(0, Math.round(parseNumberOrFallback(draft.mcMin, base.mcMin)));
  const mcMax = Math.max(mcMin, Math.round(parseNumberOrFallback(draft.mcMax, base.mcMax)));
  const ageMinHours = Math.max(0, parseNumberOrFallback(draft.ageMinHours, base.ageMinMinutes / 60));
  const ageMinMinutes = Math.max(0, Math.round(ageMinHours * 60));
  const ageMaxDays = Math.max(
    ageMinMinutes / 1440,
    parseNumberOrFallback(draft.ageMaxDays, base.ageMaxMinutes / 1440)
  );
  const ageMaxMinutes = Math.max(60, ageMinMinutes, Math.round(ageMaxDays * 1440));
  const minHolders = Math.max(0, Math.floor(parseNumberOrFallback(draft.minHolders, base.minHolders)));
  const rawTop10 = parseNumberOrFallback(draft.maxTop10Pct, base.maxTop10Pct);
  const maxTop10Pct = Math.min(100, Math.max(1, Number(rawTop10.toFixed(1))));
  const minSmartMoney = Math.max(
    0,
    Math.floor(parseNumberOrFallback(draft.minSmartMoney, base.minSmartMoney))
  );
  const minGmgnKol = Math.max(0, Math.floor(parseNumberOrFallback(draft.minGmgnKol, base.minGmgnKol)));
  const minInteractions = Math.max(
    0,
    Math.floor(parseNumberOrFallback(draft.minInteractions, base.minInteractions))
  );
  const minFollowers = Math.max(
    0,
    Math.floor(parseNumberOrFallback(draft.minFollowers, base.minFollowers))
  );
  const minViews = Math.max(0, Math.floor(parseNumberOrFallback(draft.minViews, base.minViews)));

  return {
    mcMin,
    mcMax,
    ageMinMinutes,
    ageMaxMinutes,
    minHolders,
    maxTop10Pct,
    minSmartMoney,
    minGmgnKol,
    minInteractions,
    minViews,
    minFollowers,
    excludeBots: draft.excludeBots,
  };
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
  const [draft, setDraft] = useState<CriteriaFormDraft>(() => criteriaToDraft(criteria));
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState(false);

  const mergedCriteria = mergeCriteria(criteria);
  const criteriaKey = JSON.stringify(mergedCriteria);
  const lastSyncedKeyRef = useRef(criteriaKey);

  useEffect(() => {
    if (criteriaKey !== lastSyncedKeyRef.current) {
      lastSyncedKeyRef.current = criteriaKey;
      setDraft(criteriaToDraft(mergedCriteria));
    }
  }, [criteriaKey, mergedCriteria]);

  const baseDraft = criteriaToDraft(mergedCriteria);
  const isDirty = JSON.stringify(draft) !== JSON.stringify(baseDraft);

  const handleFieldChange = (
    field: Exclude<keyof CriteriaFormDraft, 'excludeBots'>,
    raw: string,
    allowDecimal = false
  ) => {
    const cleaned = sanitizeNumericInput(raw, allowDecimal);
    setDraft((prev) => ({ ...prev, [field]: cleaned }));
  };

  const handleApply = async () => {
    const normalized = draftToCriteria(draft, mergedCriteria);
    setDraft(criteriaToDraft(normalized));
    setSaving(true);
    try {
      await onUpdateCriteria(normalized);
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setDraft(criteriaToDraft(DEFAULT_FILTER_CRITERIA));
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
                type="text"
                inputMode="numeric"
                value={draft.mcMin}
                onChange={(e) => handleFieldChange('mcMin', e.target.value)}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.mc_max')}</span>
              <input
                type="text"
                inputMode="numeric"
                value={draft.mcMax}
                onChange={(e) => handleFieldChange('mcMax', e.target.value)}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.age_min')}</span>
              <input
                type="text"
                inputMode="decimal"
                value={draft.ageMinHours}
                onChange={(e) => handleFieldChange('ageMinHours', e.target.value, true)}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.age_max')}</span>
              <input
                type="text"
                inputMode="decimal"
                value={draft.ageMaxDays}
                onChange={(e) => handleFieldChange('ageMaxDays', e.target.value, true)}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.min_holders')}</span>
              <input
                type="text"
                inputMode="numeric"
                value={draft.minHolders}
                onChange={(e) => handleFieldChange('minHolders', e.target.value)}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.max_top10')}</span>
              <input
                type="text"
                inputMode="decimal"
                value={draft.maxTop10Pct}
                onChange={(e) => handleFieldChange('maxTop10Pct', e.target.value, true)}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.min_smart_money')}</span>
              <input
                type="text"
                inputMode="numeric"
                value={draft.minSmartMoney}
                onChange={(e) => handleFieldChange('minSmartMoney', e.target.value)}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.min_gmgn_kol')}</span>
              <input
                type="text"
                inputMode="numeric"
                value={draft.minGmgnKol}
                onChange={(e) => handleFieldChange('minGmgnKol', e.target.value)}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.min_interactions')}</span>
              <input
                type="text"
                inputMode="numeric"
                value={draft.minInteractions}
                onChange={(e) => handleFieldChange('minInteractions', e.target.value)}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.min_followers')}</span>
              <input
                type="text"
                inputMode="numeric"
                value={draft.minFollowers}
                onChange={(e) => handleFieldChange('minFollowers', e.target.value)}
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </label>

            <label className="block">
              <span className="block text-xs text-slate-400 mb-1">{t('criteria.min_views')}</span>
              <input
                type="text"
                inputMode="numeric"
                value={draft.minViews}
                onChange={(e) => handleFieldChange('minViews', e.target.value)}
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

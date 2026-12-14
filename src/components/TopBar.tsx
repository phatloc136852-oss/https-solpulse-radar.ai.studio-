import { Bell, BellOff, Database, Globe } from 'lucide-react';
import type { SupabaseRuntimeStatus } from '../shared/types';
import { useLanguage } from '../utils/i18n';

export type NavTab = 'radar' | 'cai' | 'kols' | 'paper' | 'alerts' | 'sources' | 'observer';

interface TopBarProps {
  activeTab: NavTab;
  onChangeTab: (tab: NavTab) => void;
  pushPermission: NotificationPermission | 'unsupported';
  soundEnabled: boolean;
  alertCount: number;
  caiCallCount: number;
  paperOpenCount: number;
  supabaseStatus: SupabaseRuntimeStatus | null;
  onTogglePush: () => void;
  onOpenSupabaseModal: () => void;
}

export function TopBar({
  activeTab,
  onChangeTab,
  pushPermission,
  alertCount,
  caiCallCount,
  paperOpenCount,
  supabaseStatus,
  onTogglePush,
  onOpenSupabaseModal,
}: TopBarProps) {
  const { lang, setLang, t } = useLanguage();
  const pushActive = pushPermission === 'granted';
  const dbReady = Boolean(supabaseStatus?.schemaReady && supabaseStatus?.storageMode === 'supabase');
  const dbIsolatedPreview = Boolean(supabaseStatus?.isolatedPreview);
  const dbConnectedNeedsSchema = Boolean(
    supabaseStatus?.configured && supabaseStatus?.connected && !supabaseStatus?.schemaReady
  );

  const navItems: Array<{ id: NavTab; label: string }> = [
    { id: 'radar', label: t('topbar.radar') },
    { id: 'cai', label: caiCallCount > 0 ? `${t('topbar.cai')} (${caiCallCount})` : t('topbar.cai') },
    { id: 'kols', label: t('topbar.kols') },
    { id: 'paper', label: paperOpenCount > 0 ? `Kiểm thử (${paperOpenCount})` : t('topbar.paper') },
    { id: 'alerts', label: alertCount > 0 ? `${t('topbar.alerts')} (${alertCount})` : t('topbar.alerts') },
    { id: 'sources', label: t('topbar.sources') },
    { id: 'observer', label: t('topbar.observer') },
  ];

  return (
    <header className="sticky top-0 z-30 border-b border-white/10 bg-[#0B0F17]/95 backdrop-blur-sm">
      <div className="w-full flex items-center justify-between gap-4 px-4 sm:px-6 py-3.5">
        {/* Zone 1: Single-line wordmark */}
        <button
          type="button"
          onClick={() => onChangeTab('radar')}
          className="font-display text-lg font-bold tracking-tight text-slate-50 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded"
        >
          SolPulse Radar
        </button>

        {/* Zone 2: Clean single-line navigation links */}
        <nav className="hidden md:flex items-center gap-4 text-xs lg:text-sm font-medium">
          {navItems.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onChangeTab(item.id)}
                className={`relative py-1 whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded ${
                  active
                    ? 'text-slate-50'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {item.label}
                {active && (
                  <span className="absolute inset-x-0 -bottom-[15px] h-0.5 bg-emerald-500" />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Language switcher, Supabase storage status & push CTA */}
        <div className="flex items-center gap-2.5 shrink-0">
          {/* Language Switcher Button */}
          <button
            type="button"
            onClick={() => setLang(lang === 'vi' ? 'en' : 'vi')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#111723] px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-white/5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
            title={lang === 'vi' ? 'Switch to English' : 'Chuyển sang Tiếng Việt'}
          >
            <Globe className="h-3.5 w-3.5 text-emerald-400" />
            <span className="uppercase">{lang}</span>
          </button>

          <button
            type="button"
            onClick={onOpenSupabaseModal}
            title={
              dbIsolatedPreview
                ? 'Preview AI Studio đang chạy độc lập cục bộ, tách khỏi dữ liệu thật trên Render'
                : dbReady
                  ? `Supabase Postgres đang hoạt động (${supabaseStatus?.urlHost ?? 'connected'})`
                  : 'Xem trạng thái kết nối Supabase Postgres SV2'
            }
            className={`inline-flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
              dbReady
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                : dbIsolatedPreview
                  ? 'border-sky-500/30 bg-sky-500/10 text-sky-300 hover:bg-sky-500/20'
                  : dbConnectedNeedsSchema
                    ? 'border-amber-500/35 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
                    : 'border-white/10 bg-[#111723] text-slate-300 hover:bg-white/5'
            }`}
          >
            <Database
              className={`h-3.5 w-3.5 ${
                dbReady
                  ? 'text-emerald-400'
                  : dbIsolatedPreview
                    ? 'text-sky-400'
                    : dbConnectedNeedsSchema
                      ? 'text-amber-400'
                      : 'text-slate-400'
              }`}
            />
            <span>
              {dbReady
                ? t('topbar.supabase_db')
                : dbIsolatedPreview
                  ? t('topbar.supabase_preview')
                  : dbConnectedNeedsSchema
                    ? t('topbar.supabase_missing')
                    : t('topbar.supabase_setup')}
            </span>
          </button>

          <button
            type="button"
            onClick={onTogglePush}
            className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 ${
              pushActive
                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 hover:bg-emerald-500/25'
                : 'bg-emerald-500 text-slate-950 hover:bg-emerald-400'
            }`}
          >
            {pushActive ? <Bell className="h-3.5 w-3.5" /> : <BellOff className="h-3.5 w-3.5" />}
            <span>{pushActive ? t('topbar.notifications_on') : t('topbar.notifications_off')}</span>
          </button>
        </div>
      </div>

      {/* Mobile tab switcher */}
      <div className="flex md:hidden items-center gap-4 overflow-x-auto border-t border-white/5 px-6 py-2 text-xs font-medium">
        {navItems.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => onChangeTab(item.id)}
            className={`whitespace-nowrap shrink-0 py-1 ${
              activeTab === item.id ? 'text-emerald-400' : 'text-slate-400'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>
    </header>
  );
}

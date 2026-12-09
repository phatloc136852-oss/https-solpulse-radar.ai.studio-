import type { User } from 'firebase/auth';
import { Bell, BellOff, Cloud, LogOut } from 'lucide-react';

export type NavTab = 'radar' | 'cai' | 'kols' | 'paper' | 'alerts' | 'sources' | 'observer';

interface TopBarProps {
  activeTab: NavTab;
  onChangeTab: (tab: NavTab) => void;
  pushPermission: NotificationPermission | 'unsupported';
  soundEnabled: boolean;
  alertCount: number;
  caiCallCount: number;
  paperOpenCount: number;
  cloudUser: User | null;
  cloudSyncing: boolean;
  onTogglePush: () => void;
  onSignInGoogle: () => void;
  onSignOutGoogle: () => void;
}

export function TopBar({
  activeTab,
  onChangeTab,
  pushPermission,
  alertCount,
  caiCallCount,
  paperOpenCount,
  cloudUser,
  cloudSyncing,
  onTogglePush,
  onSignInGoogle,
  onSignOutGoogle,
}: TopBarProps) {
  const pushActive = pushPermission === 'granted';
  const shortUser =
    cloudUser?.displayName?.split(' ')[0] ||
    cloudUser?.email?.split('@')[0] ||
    'Cloud';

  const navItems: Array<{ id: NavTab; label: string }> = [
    { id: 'radar', label: 'Radar' },
    { id: 'cai', label: caiCallCount > 0 ? `Module CAI (${caiCallCount})` : 'Module CAI' },
    { id: 'kols', label: 'KOL & Anti-Bot' },
    { id: 'paper', label: paperOpenCount > 0 ? `Kiểm thử (${paperOpenCount})` : 'Kiểm thử 1 SOL' },
    { id: 'alerts', label: alertCount > 0 ? `Thông báo (${alertCount})` : 'Thông báo' },
    { id: 'sources', label: 'Nguồn dữ liệu' },
    { id: 'observer', label: 'Cố vấn AI' },
  ];

  return (
    <header className="sticky top-0 z-30 border-b border-white/10 bg-[#0B0F17]/95 backdrop-blur-sm">
      <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-4 px-6 py-3.5">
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

        {/* Zone 3: Cloud sync & push CTA */}
        <div className="flex items-center gap-2.5 shrink-0">
          {cloudUser ? (
            <button
              type="button"
              onClick={onSignOutGoogle}
              title={`Đang đồng bộ Cloud: ${cloudUser.email ?? shortUser} (bấm để đăng xuất)`}
              className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-[#111723] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-white/5 whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
            >
              <Cloud className="h-3.5 w-3.5 text-emerald-400" />
              <span>{cloudSyncing ? 'Đang đồng bộ...' : shortUser}</span>
              <LogOut className="h-3 w-3 text-slate-400" />
            </button>
          ) : (
            <button
              type="button"
              onClick={onSignInGoogle}
              title="Đăng nhập Google để sao lưu sổ lệnh & cấu hình lên Firestore Cloud"
              className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-[#111723] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-white/5 whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
            >
              <Cloud className="h-3.5 w-3.5 text-slate-400" />
              <span>Lưu Cloud</span>
            </button>
          )}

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
            <span>{pushActive ? 'Đã bật thông báo' : 'Bật thông báo đẩy'}</span>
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

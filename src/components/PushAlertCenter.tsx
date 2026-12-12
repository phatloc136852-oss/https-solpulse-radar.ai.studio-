import {
  BarChart3,
  Bell,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Send,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { PushAlertEvent } from '../shared/types';
import { formatAge, formatTimeAgo, formatUsd, getDebotAppUrl, getDebotLinkProps } from '../utils/format';

interface PushAlertCenterProps {
  alerts: PushAlertEvent[];
  pushPermission: NotificationPermission | 'unsupported';
  soundEnabled: boolean;
  onRequestPush: () => void;
  onToggleSound: () => void;
  onTestPush: () => void;
  onSelectToken: (mint: string) => void;
}

type StatsWindowKey = '5m' | '1h' | '6h' | '24h' | 'all';

interface CaAlertStat {
  mint: string;
  symbol: string;
  name: string;
  latestTriggeredAt: string;
  latestTriggeredMs: number;
  latestMc: number;
  latestAgeMinutes: number;
  latestHolders: number;
  tweetUrl: string;
  dexUrl: string;
  count5m: number;
  count1h: number;
  count6h: number;
  count24h: number;
  totalCount: number;
  fiveGatesCount: number;
  multiCallCount: number;
}

const STORAGE_KEY_DEVICE_COLLAPSED = 'solpulse_alerts_device_collapsed';
const STORAGE_KEY_WEBHOOK_COLLAPSED = 'solpulse_alerts_webhook_collapsed';
const STORAGE_KEY_STATS_COLLAPSED = 'solpulse_alerts_stats_collapsed';

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const val = window.localStorage.getItem(key);
    if (val === 'true') return true;
    if (val === 'false') return false;
  } catch {
    // Ignore storage errors
  }
  return fallback;
}

function writeStoredBool(key: string, val: boolean): void {
  try {
    window.localStorage.setItem(key, String(val));
  } catch {
    // Ignore storage errors
  }
}

export function PushAlertCenter({
  alerts,
  pushPermission,
  soundEnabled,
  onRequestPush,
  onToggleSound,
  onTestPush,
  onSelectToken,
}: PushAlertCenterProps) {
  const [webhookInput, setWebhookInput] = useState('');
  const [webhookStatus, setWebhookStatus] = useState<string | null>(null);
  const [savingWebhook, setSavingWebhook] = useState(false);

  const [deviceCollapsed, setDeviceCollapsed] = useState(() =>
    readStoredBool(STORAGE_KEY_DEVICE_COLLAPSED, false)
  );
  const [webhookCollapsed, setWebhookCollapsed] = useState(() =>
    readStoredBool(STORAGE_KEY_WEBHOOK_COLLAPSED, false)
  );
  const [statsCollapsed, setStatsCollapsed] = useState(() =>
    readStoredBool(STORAGE_KEY_STATS_COLLAPSED, false)
  );
  const [statsWindow, setStatsWindow] = useState<StatsWindowKey>('1h');
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, []);

  const toggleDeviceCollapsed = () => {
    setDeviceCollapsed((prev) => {
      const next = !prev;
      writeStoredBool(STORAGE_KEY_DEVICE_COLLAPSED, next);
      return next;
    });
  };

  const toggleWebhookCollapsed = () => {
    setWebhookCollapsed((prev) => {
      const next = !prev;
      writeStoredBool(STORAGE_KEY_WEBHOOK_COLLAPSED, next);
      return next;
    });
  };

  const toggleStatsCollapsed = () => {
    setStatsCollapsed((prev) => {
      const next = !prev;
      writeStoredBool(STORAGE_KEY_STATS_COLLAPSED, next);
      return next;
    });
  };

  const handleSaveWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingWebhook(true);
    setWebhookStatus(null);
    try {
      const res = await fetch('/api/webhook', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: webhookInput.trim() }),
      });
      const data = (await res.json()) as { ok?: boolean; configured?: boolean; error?: string };
      if (!res.ok) {
        setWebhookStatus(data.error || 'Không thể lưu webhook');
      } else {
        setWebhookStatus(
          data.configured
            ? 'Đã kết nối webhook đẩy thông báo ngoài trình duyệt.'
            : 'Đã xóa webhook.'
        );
      }
    } catch {
      setWebhookStatus('Lỗi kết nối tới server.');
    } finally {
      setSavingWebhook(false);
    }
  };

  const { windowTotals, caStats } = useMemo(() => {
    const t5m = nowMs - 5 * 60_000;
    const t1h = nowMs - 60 * 60_000;
    const t6h = nowMs - 6 * 60 * 60_000;
    const t24h = nowMs - 24 * 60 * 60_000;

    const totals = {
      m5Alerts: 0,
      m5Cas: new Set<string>(),
      h1Alerts: 0,
      h1Cas: new Set<string>(),
      h6Alerts: 0,
      h6Cas: new Set<string>(),
      h24Alerts: 0,
      h24Cas: new Set<string>(),
      allCas: new Set<string>(),
    };

    const byMint = new Map<string, CaAlertStat>();

    for (const a of alerts) {
      const ts = Date.parse(a.triggeredAt);
      const validTs = Number.isFinite(ts) ? ts : 0;

      totals.allCas.add(a.mint);
      if (validTs >= t5m) {
        totals.m5Alerts += 1;
        totals.m5Cas.add(a.mint);
      }
      if (validTs >= t1h) {
        totals.h1Alerts += 1;
        totals.h1Cas.add(a.mint);
      }
      if (validTs >= t6h) {
        totals.h6Alerts += 1;
        totals.h6Cas.add(a.mint);
      }
      if (validTs >= t24h) {
        totals.h24Alerts += 1;
        totals.h24Cas.add(a.mint);
      }

      let stat = byMint.get(a.mint);
      if (!stat) {
        stat = {
          mint: a.mint,
          symbol: a.symbol,
          name: a.name,
          latestTriggeredAt: a.triggeredAt,
          latestTriggeredMs: validTs,
          latestMc: a.mc,
          latestAgeMinutes: a.ageMinutes,
          latestHolders: a.holders,
          tweetUrl: a.tweetUrl,
          dexUrl: a.dexUrl,
          count5m: 0,
          count1h: 0,
          count6h: 0,
          count24h: 0,
          totalCount: 0,
          fiveGatesCount: 0,
          multiCallCount: 0,
        };
        byMint.set(a.mint, stat);
      }

      if (validTs > stat.latestTriggeredMs) {
        stat.latestTriggeredMs = validTs;
        stat.latestTriggeredAt = a.triggeredAt;
        stat.latestMc = a.mc;
        stat.latestAgeMinutes = a.ageMinutes;
        stat.latestHolders = a.holders;
        if (a.tweetUrl) stat.tweetUrl = a.tweetUrl;
        if (a.dexUrl) stat.dexUrl = a.dexUrl;
      }

      stat.totalCount += 1;
      if (a.alertKind === 'multi_call') {
        stat.multiCallCount += 1;
      } else {
        stat.fiveGatesCount += 1;
      }

      if (validTs >= t5m) stat.count5m += 1;
      if (validTs >= t1h) stat.count1h += 1;
      if (validTs >= t6h) stat.count6h += 1;
      if (validTs >= t24h) stat.count24h += 1;
    }

    return {
      windowTotals: {
        m5Alerts: totals.m5Alerts,
        m5Cas: totals.m5Cas.size,
        h1Alerts: totals.h1Alerts,
        h1Cas: totals.h1Cas.size,
        h6Alerts: totals.h6Alerts,
        h6Cas: totals.h6Cas.size,
        h24Alerts: totals.h24Alerts,
        h24Cas: totals.h24Cas.size,
        allAlerts: alerts.length,
        allCas: totals.allCas.size,
      },
      caStats: Array.from(byMint.values()),
    };
  }, [alerts, nowMs]);

  const filteredCaStats = useMemo(() => {
    const getWindowCount = (item: CaAlertStat): number => {
      if (statsWindow === '5m') return item.count5m;
      if (statsWindow === '1h') return item.count1h;
      if (statsWindow === '6h') return item.count6h;
      if (statsWindow === '24h') return item.count24h;
      return item.totalCount;
    };

    return caStats
      .filter((item) => getWindowCount(item) > 0)
      .sort((a, b) => {
        const diff = getWindowCount(b) - getWindowCount(a);
        if (diff !== 0) return diff;
        return b.latestTriggeredMs - a.latestTriggeredMs;
      });
  }, [caStats, statsWindow]);

  const permissionSummary =
    pushPermission === 'granted'
      ? 'Đã cấp phép'
      : pushPermission === 'denied'
        ? 'Đang bị chặn'
        : pushPermission === 'unsupported'
          ? 'Không hỗ trợ'
          : 'Chưa cấp phép';

  return (
    <div className="space-y-5">
      <div>
        <h1 className="font-display text-xl font-bold text-slate-50">
          Trung tâm Thông báo đẩy (Push Alerts)
        </h1>
        <p className="mt-1 text-xs text-slate-400">
          Tự động bắn thông báo đẩy trên trình duyệt, âm thanh cảnh báo và webhook ngay khi một token đạt đủ 5/5 điều kiện.
        </p>
      </div>

      {/* Controls Grid with Collapsible Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
        {/* Card 1: Thông báo đẩy trên thiết bị */}
        <div className="rounded-lg border border-white/10 bg-[#111723] p-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="font-display text-sm font-semibold text-slate-100">
                Thông báo đẩy trên thiết bị
              </h2>
              {deviceCollapsed && (
                <p className="mt-1 text-[11px] text-slate-400 truncate">
                  Quyền: {permissionSummary} · Âm thanh: {soundEnabled ? 'Bật' : 'Tắt'}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={toggleDeviceCollapsed}
              aria-expanded={!deviceCollapsed}
              aria-label={
                deviceCollapsed
                  ? 'Mở rộng cấu hình thông báo đẩy trên thiết bị'
                  : 'Thu gọn cấu hình thông báo đẩy trên thiết bị'
              }
              className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-slate-300 hover:bg-white/10 hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              <span>{deviceCollapsed ? 'Mở rộng' : 'Thu gọn'}</span>
              {deviceCollapsed ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronUp className="h-3.5 w-3.5" />
              )}
            </button>
          </div>

          {!deviceCollapsed && (
            <div className="mt-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 py-2 border-b border-white/[0.06]">
                <div>
                  <p className="text-xs font-medium text-slate-200">Quyền thông báo trình duyệt</p>
                  <p className="text-[11px] text-slate-500">
                    Trạng thái:{' '}
                    {pushPermission === 'granted'
                      ? 'Đã cấp phép (Sẵn sàng đẩy)'
                      : pushPermission === 'denied'
                        ? 'Đang bị chặn trong cài đặt trình duyệt'
                        : pushPermission === 'unsupported'
                          ? 'Trình duyệt không hỗ trợ Web Notification'
                          : 'Chưa cấp phép'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onRequestPush}
                  className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 transition-colors whitespace-nowrap shrink-0"
                >
                  <Bell className="h-3.5 w-3.5" />
                  <span>{pushPermission === 'granted' ? 'Đã bật' : 'Cấp quyền ngay'}</span>
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 py-2 border-b border-white/[0.06]">
                <div>
                  <p className="text-xs font-medium text-slate-200">Âm thanh báo kèo đạt chuẩn</p>
                  <p className="text-[11px] text-slate-500">
                    Phát tiếng chuông nhẹ khi có ca mới vượt qua 5 cổng lọc
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onToggleSound}
                  className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-white/10 transition-colors whitespace-nowrap shrink-0"
                >
                  {soundEnabled ? (
                    <>
                      <Volume2 className="h-3.5 w-3.5 text-emerald-400" />
                      <span>Đang bật âm thanh</span>
                    </>
                  ) : (
                    <>
                      <VolumeX className="h-3.5 w-3.5 text-slate-400" />
                      <span>Đang tắt âm thanh</span>
                    </>
                  )}
                </button>
              </div>

              <div className="flex items-center justify-between gap-3 pt-1">
                <span className="text-xs text-slate-400">
                  Kiểm tra thử thông báo đẩy &amp; âm thanh trên trình duyệt
                </span>
                <button
                  type="button"
                  onClick={onTestPush}
                  className="rounded-md border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-white/10 transition-colors whitespace-nowrap shrink-0"
                >
                  Gửi thông báo thử
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Card 2: Đẩy kèo qua Discord / Telegram Webhook */}
        <form
          onSubmit={handleSaveWebhook}
          className="rounded-lg border border-white/10 bg-[#111723] p-5"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="font-display text-sm font-semibold text-slate-100">
                Đẩy kèo qua Discord / Telegram Webhook (Tùy chọn)
              </h2>
              {webhookCollapsed && (
                <p className="mt-1 text-[11px] text-slate-400 truncate">
                  {webhookStatus ? webhookStatus : 'Hỗ trợ Discord & Telegram Bot Webhook'}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={toggleWebhookCollapsed}
              aria-expanded={!webhookCollapsed}
              aria-label={
                webhookCollapsed
                  ? 'Mở rộng cấu hình Discord / Telegram Webhook'
                  : 'Thu gọn cấu hình Discord / Telegram Webhook'
              }
              className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-slate-300 hover:bg-white/10 hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              <span>{webhookCollapsed ? 'Mở rộng' : 'Thu gọn'}</span>
              {webhookCollapsed ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronUp className="h-3.5 w-3.5" />
              )}
            </button>
          </div>

          {!webhookCollapsed && (
            <div className="mt-4 space-y-4">
              <p className="text-[11px] text-slate-400">
                Hỗ trợ URL HTTPS từ <span className="font-mono-tabular text-slate-300">discord.com</span> hoặc{' '}
                <span className="font-mono-tabular text-slate-300">api.telegram.org</span>. Để trống và lưu để tắt.
              </p>

              <input
                type="url"
                value={webhookInput}
                onChange={(e) => setWebhookInput(e.target.value)}
                placeholder="https://discord.com/api/webhooks/..."
                className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2.5 text-xs font-mono-tabular text-slate-100 placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
              />

              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-slate-400">{webhookStatus ?? ''}</span>
                <button
                  type="submit"
                  disabled={savingWebhook}
                  className="inline-flex items-center gap-1.5 rounded-md bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-white disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>{savingWebhook ? 'Đang lưu...' : 'Lưu cấu hình Webhook'}</span>
                </button>
              </div>
            </div>
          )}
        </form>
      </div>

      {/* CA Alert Frequency Statistics Section */}
      <div className="rounded-lg border border-white/10 bg-[#111723]">
        <div className="px-5 py-3.5 border-b border-white/10 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <BarChart3 className="h-4 w-4 text-emerald-400 shrink-0" />
            <div className="min-w-0">
              <h2 className="font-display text-sm font-semibold text-slate-100 truncate">
                Thống kê CA được thông báo đẩy theo thời gian
              </h2>
              {statsCollapsed && (
                <p className="mt-0.5 text-[11px] font-mono-tabular text-slate-400 truncate">
                  5p: {windowTotals.m5Cas} CA ({windowTotals.m5Alerts} lần) · 1h: {windowTotals.h1Cas} CA ({windowTotals.h1Alerts} lần) · 24h: {windowTotals.h24Cas} CA ({windowTotals.h24Alerts} lần)
                </p>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={toggleStatsCollapsed}
            aria-expanded={!statsCollapsed}
            className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-slate-300 hover:bg-white/10 hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
          >
            <span>{statsCollapsed ? 'Mở rộng' : 'Thu gọn'}</span>
            {statsCollapsed ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronUp className="h-3.5 w-3.5" />
            )}
          </button>
        </div>

        {!statsCollapsed && (
          <div className="p-5 space-y-4">
            {/* Timeframe KPI Strip */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                { key: '5m' as const, label: '5 phút qua', cas: windowTotals.m5Cas, alertsCount: windowTotals.m5Alerts },
                { key: '1h' as const, label: '1 giờ qua', cas: windowTotals.h1Cas, alertsCount: windowTotals.h1Alerts },
                { key: '6h' as const, label: '6 giờ qua', cas: windowTotals.h6Cas, alertsCount: windowTotals.h6Alerts },
                { key: '24h' as const, label: '24 giờ qua', cas: windowTotals.h24Cas, alertsCount: windowTotals.h24Alerts },
              ].map((stat) => {
                const active = statsWindow === stat.key;
                return (
                  <button
                    key={stat.key}
                    type="button"
                    onClick={() => setStatsWindow(stat.key)}
                    className={`text-left rounded-md border px-3.5 py-2.5 transition-colors ${
                      active
                        ? 'border-emerald-500/40 bg-emerald-500/10'
                        : 'border-white/[0.07] bg-[#0B0F17]/70 hover:border-white/15'
                    }`}
                  >
                    <div className="text-[11px] text-slate-400">{stat.label}</div>
                    <div className="mt-1 flex items-baseline gap-1.5 font-mono-tabular">
                      <span className={`text-base font-bold ${active ? 'text-emerald-300' : 'text-slate-100'}`}>
                        {stat.cas} CA
                      </span>
                      <span className="text-[11px] text-slate-500">
                        · {stat.alertsCount} lần đẩy
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Filter Window Tabs + Summary */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex items-center gap-1 p-1 rounded-md bg-[#0B0F17] border border-white/[0.06] overflow-x-auto">
                {(
                  [
                    { key: '5m', label: '5 phút' },
                    { key: '1h', label: '1 giờ' },
                    { key: '6h', label: '6 giờ' },
                    { key: '24h', label: '24 giờ' },
                    { key: 'all', label: `Tất cả (${windowTotals.allCas})` },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    onClick={() => setStatsWindow(tab.key)}
                    className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                      statsWindow === tab.key
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <span className="text-[11px] font-mono-tabular text-slate-400">
                Hiển thị {filteredCaStats.length} CA có thông báo
              </span>
            </div>

            {/* Per-CA Breakdown Table / List */}
            {filteredCaStats.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-500 border border-dashed border-white/10 rounded-md">
                Chưa có CA nào nhận thông báo đẩy trong khung thời gian này.
              </div>
            ) : (
              <div className="overflow-x-auto border border-white/[0.06] rounded-md">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-white/[0.08] bg-[#0B0F17]/80 text-[11px] font-medium text-slate-400">
                      <th className="py-2.5 px-3">Token / CA</th>
                      <th className="py-2.5 px-2.5 text-right whitespace-nowrap">5p</th>
                      <th className="py-2.5 px-2.5 text-right whitespace-nowrap">1h</th>
                      <th className="py-2.5 px-2.5 text-right whitespace-nowrap">6h</th>
                      <th className="py-2.5 px-2.5 text-right whitespace-nowrap">24h</th>
                      <th className="py-2.5 px-2.5 text-right whitespace-nowrap hidden sm:table-cell">Tổng</th>
                      <th className="py-2.5 px-3 text-right whitespace-nowrap hidden md:table-cell">Đẩy gần nhất</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.05] text-xs">
                    {filteredCaStats.map((item) => (
                      <tr key={item.mint} className="hover:bg-white/[0.02] transition-colors">
                        <td className="py-2.5 px-3">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <button
                              type="button"
                              onClick={() => onSelectToken(item.mint)}
                              className="font-display font-bold text-emerald-400 hover:underline whitespace-nowrap"
                            >
                              ${item.symbol}
                            </button>
                            <a
                              href={getDebotAppUrl(item.mint)}
                              {...getDebotLinkProps()}
                              className="inline-flex items-center gap-1 font-mono-tabular text-[11px] text-slate-400 hover:text-emerald-300"
                              title="Mở CA trong Debot.ai"
                            >
                              <span>{item.mint.slice(0, 4)}...{item.mint.slice(-4)}</span>
                              <ExternalLink className="h-2.5 w-2.5" />
                            </a>
                          </div>
                          <div className="mt-0.5 text-[11px] font-mono-tabular text-slate-500">
                            MC {formatUsd(item.latestMc)} · {formatAge(item.latestAgeMinutes)} · {formatTimeAgo(item.latestTriggeredAt)}
                          </div>
                        </td>
                        <td
                          className={`py-2.5 px-2.5 text-right font-mono-tabular ${
                            item.count5m > 0
                              ? statsWindow === '5m'
                                ? 'font-bold text-emerald-300'
                                : 'font-semibold text-emerald-400'
                              : 'text-slate-600'
                          }`}
                        >
                          {item.count5m}
                        </td>
                        <td
                          className={`py-2.5 px-2.5 text-right font-mono-tabular ${
                            item.count1h > 0
                              ? statsWindow === '1h'
                                ? 'font-bold text-emerald-300'
                                : 'font-semibold text-slate-200'
                              : 'text-slate-600'
                          }`}
                        >
                          {item.count1h}
                        </td>
                        <td
                          className={`py-2.5 px-2.5 text-right font-mono-tabular ${
                            item.count6h > 0
                              ? statsWindow === '6h'
                                ? 'font-bold text-emerald-300'
                                : 'text-slate-300'
                              : 'text-slate-600'
                          }`}
                        >
                          {item.count6h}
                        </td>
                        <td
                          className={`py-2.5 px-2.5 text-right font-mono-tabular ${
                            item.count24h > 0
                              ? statsWindow === '24h'
                                ? 'font-bold text-emerald-300'
                                : 'text-slate-300'
                              : 'text-slate-600'
                          }`}
                        >
                          {item.count24h}
                        </td>
                        <td className="py-2.5 px-2.5 text-right font-mono-tabular text-slate-400 hidden sm:table-cell">
                          {item.totalCount}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono-tabular text-slate-400 whitespace-nowrap hidden md:table-cell">
                          {formatTimeAgo(item.latestTriggeredAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Alert History Feed */}
      <div className="rounded-lg border border-white/10 bg-[#111723]">
        <div className="border-b border-white/10 px-5 py-3.5 flex items-center justify-between">
          <h2 className="font-display text-sm font-semibold text-slate-100">
            Lịch sử thông báo đã bắn ({alerts.length})
          </h2>
        </div>

        {alerts.length === 0 ? (
          <div className="px-5 py-12 text-center text-xs text-slate-400">
            <p className="text-sm font-medium text-slate-300">Chưa có thông báo nào được kích hoạt</p>
            <p className="mt-1 text-slate-500">
              Radar vẫn đang quét real-time mỗi 20 giây. Ngay khi có ca đạt MC $35K–$250K, tuổi 6h–7d, ≥ 420 holders và KOL thật có tương tác, thông báo sẽ xuất hiện tại đây.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06]">
            {alerts.map((alert) => (
              <div
                key={alert.id}
                className="flex flex-wrap items-center justify-between gap-4 px-5 py-3.5 hover:bg-white/[0.02] transition-colors"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => onSelectToken(alert.mint)}
                      className={`font-display text-sm font-bold hover:underline ${
                        alert.alertKind === 'multi_call' ? 'text-sky-400' : 'text-emerald-400'
                      }`}
                    >
                      ${alert.symbol}
                    </button>
                    <span className="text-xs text-slate-400">
                      {alert.alertKind === 'multi_call' ? 'Multi-Call độc lập' : 'Đạt 5/5 điều kiện'}
                    </span>
                    <span className="text-slate-600" aria-hidden="true">·</span>
                    <span className="text-xs font-mono-tabular text-slate-400">
                      {formatTimeAgo(alert.triggeredAt)}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-mono-tabular text-slate-300">
                    <a
                      href={getDebotAppUrl(alert.mint)}
                      {...getDebotLinkProps()}
                      className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-400 hover:text-emerald-300 underline decoration-dotted"
                      title="Mở CA trong app Debot.ai trên iPhone"
                    >
                      <span>CA: {alert.mint.slice(0, 4)}...{alert.mint.slice(-4)}</span>
                      <ExternalLink className="h-2.5 w-2.5" />
                    </a>
                    <span className="text-slate-600">·</span>
                    <span>MC {formatUsd(alert.mc)}</span>
                    <span className="text-slate-600">·</span>
                    <span>Tuổi {formatAge(alert.ageMinutes)}</span>
                    <span className="text-slate-600">·</span>
                    <span>{alert.holders} holders</span>
                  </div>
                  <p className="text-[11px] text-slate-400">{alert.reason}</p>
                </div>

                <div className="flex items-center gap-2 text-xs shrink-0">
                  <a
                    href={getDebotAppUrl(alert.mint)}
                    {...getDebotLinkProps()}
                    className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 font-medium text-emerald-300 hover:bg-emerald-500/20 shadow-sm whitespace-nowrap shrink-0"
                    title="Mở ngay trên app Debot.ai (iPhone)"
                  >
                    <span>Debot App</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                  {alert.tweetUrl && (
                    <a
                      href={alert.tweetUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded border border-white/10 px-2 py-1 text-slate-400 hover:text-slate-200 hover:bg-white/5 whitespace-nowrap shrink-0"
                    >
                      <span>Bài X</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                  <a
                    href={alert.dexUrl || `https://dexscreener.com/solana/${alert.mint}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-white/10 px-2 py-1 text-slate-400 hover:text-slate-200 hover:bg-white/5 whitespace-nowrap shrink-0"
                  >
                    <span>Dex</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

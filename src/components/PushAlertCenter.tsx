import { Bell, ExternalLink, Send, Volume2, VolumeX } from 'lucide-react';
import { useState } from 'react';
import type { PushAlertEvent } from '../shared/types';
import { formatAge, formatTimeAgo, formatUsd } from '../utils/format';

interface PushAlertCenterProps {
  alerts: PushAlertEvent[];
  pushPermission: NotificationPermission | 'unsupported';
  soundEnabled: boolean;
  onRequestPush: () => void;
  onToggleSound: () => void;
  onTestPush: () => void;
  onSelectToken: (mint: string) => void;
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

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-xl font-bold text-slate-50">
          Trung tâm Thông báo đẩy (Push Alerts)
        </h1>
        <p className="mt-1 text-xs text-slate-400">
          Tự động bắn thông báo đẩy trên trình duyệt, âm thanh cảnh báo và webhook ngay khi một token đạt đủ 5/5 điều kiện.
        </p>
      </div>

      {/* Controls Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="rounded-lg border border-white/10 bg-[#111723] p-5 space-y-4">
          <h2 className="font-display text-sm font-semibold text-slate-100">
            Thông báo đẩy trên thiết bị
          </h2>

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
              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 transition-colors"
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
              className="inline-flex items-center gap-1.5 rounded-md border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-white/10 transition-colors"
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
              className="rounded-md border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-white/10 transition-colors"
            >
              Gửi thông báo thử
            </button>
          </div>
        </div>

        <form
          onSubmit={handleSaveWebhook}
          className="rounded-lg border border-white/10 bg-[#111723] p-5 space-y-4"
        >
          <div>
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Đẩy kèo qua Discord / Telegram Webhook (Tùy chọn)
            </h2>
            <p className="mt-1 text-[11px] text-slate-400">
              Hỗ trợ URL HTTPS từ <span className="font-mono-tabular text-slate-300">discord.com</span> hoặc{' '}
              <span className="font-mono-tabular text-slate-300">api.telegram.org</span>. Để trống và lưu để tắt.
            </p>
          </div>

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
              className="inline-flex items-center gap-1.5 rounded-md bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-white disabled:opacity-50 transition-colors"
            >
              <Send className="h-3.5 w-3.5" />
              <span>{savingWebhook ? 'Đang lưu...' : 'Lưu cấu hình Webhook'}</span>
            </button>
          </div>
        </form>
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
                      href={alert.debotUrl || `https://app.debot.ai/token/solana/${alert.mint}`}
                      target="_blank"
                      rel="noopener noreferrer"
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
                    href={alert.debotUrl || `https://app.debot.ai/token/solana/${alert.mint}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 font-medium text-emerald-300 hover:bg-emerald-500/20 shadow-sm"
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
                      className="inline-flex items-center gap-1 rounded border border-white/10 px-2 py-1 text-slate-400 hover:text-slate-200 hover:bg-white/5"
                    >
                      <span>Bài X</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                  <a
                    href={alert.dexUrl || `https://dexscreener.com/solana/${alert.mint}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-white/10 px-2 py-1 text-slate-400 hover:text-slate-200 hover:bg-white/5"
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

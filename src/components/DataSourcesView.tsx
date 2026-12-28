import {
  Activity,
  CheckCircle2,
  FileUp,
  PlusCircle,
  Radio,
  RefreshCw,
  Search,
  Send,
  Trash2,
  UserPlus,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { KolHunterSource, SocialScanBudgetStatus } from '../shared/types';
import { formatTimeAgo } from '../utils/format';

interface DataSourcesViewProps {
  sourceTitle: string;
  tokenCount: number;
  hunterSources: KolHunterSource[];
  isHunting: boolean;
  lastHuntAt: string | null;
  onHunterRun: () => Promise<{ addedKols: number; addedTokens: number; addedCalls: number } | void>;
  onAddHunterSource: (kind: 'telegram_channel' | 'dex_keyword_search', target: string) => Promise<{ ok: boolean; msg: string }>;
  onToggleHunterSource: (id: string) => Promise<void>;
  onDeleteHunterSource: (id: string) => Promise<void>;
  onAddWatchlistKol: (handle: string) => Promise<{ ok: boolean; msg: string }>;
  onRefreshDone: () => void;
}

export function DataSourcesView({
  sourceTitle,
  tokenCount,
  hunterSources,
  isHunting,
  lastHuntAt,
  onHunterRun,
  onAddHunterSource,
  onToggleHunterSource,
  onDeleteHunterSource,
  onAddWatchlistKol,
  onRefreshDone,
}: DataSourcesViewProps) {
  const [tgInput, setTgInput] = useState('');
  const [kwInput, setKwInput] = useState('');
  const [watchHandle, setWatchHandle] = useState('');
  const [hunterMsg, setHunterMsg] = useState<{ ok: boolean; msg: string } | null>(null);
  const [submittingHunter, setSubmittingHunter] = useState(false);

  const [mint, setMint] = useState('');
  const [tweetUrl, setTweetUrl] = useState('');
  const [addStatus, setAddStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const [adding, setAdding] = useState(false);

  const [markdownText, setMarkdownText] = useState('');
  const [replaceLog, setReplaceLog] = useState(false);
  const [importStatus, setImportStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const [importing, setImporting] = useState(false);
  const [ssStatus, setSsStatus] = useState<SocialScanBudgetStatus | null>(null);

  useEffect(() => {
    let active = true;
    const loadStatus = async () => {
      try {
        const res = await fetch('/api/system/socialscan-status', { cache: 'no-store' });
        if (!res.ok) return;
        const data = (await res.json()) as SocialScanBudgetStatus;
        if (active) setSsStatus(data);
      } catch {
        // Non-fatal status check
      }
    };
    void loadStatus();
    const timer = window.setInterval(() => void loadStatus(), 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  const handleRunNow = async () => {
    setHunterMsg(null);
    const res = await onHunterRun();
    if (res) {
      setHunterMsg({
        ok: true,
        msg: `Đã quét xong các nguồn săn: +${res.addedKols} KOL mới, +${res.addedTokens} token mới, +${res.addedCalls} bài X.`,
      });
    }
  };

  const handleAddTelegram = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tgInput.trim()) return;
    setSubmittingHunter(true);
    setHunterMsg(null);
    try {
      const res = await onAddHunterSource('telegram_channel', tgInput.trim());
      setHunterMsg(res);
      if (res.ok) setTgInput('');
    } finally {
      setSubmittingHunter(false);
    }
  };

  const handleAddKeyword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kwInput.trim()) return;
    setSubmittingHunter(true);
    setHunterMsg(null);
    try {
      const res = await onAddHunterSource('dex_keyword_search', kwInput.trim());
      setHunterMsg(res);
      if (res.ok) setKwInput('');
    } finally {
      setSubmittingHunter(false);
    }
  };

  const handleWatchKol = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!watchHandle.trim()) return;
    setSubmittingHunter(true);
    setHunterMsg(null);
    try {
      const res = await onAddWatchlistKol(watchHandle.trim());
      setHunterMsg(res);
      if (res.ok) setWatchHandle('');
    } finally {
      setSubmittingHunter(false);
    }
  };

  const handleAddManual = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdding(true);
    setAddStatus(null);
    try {
      const res = await fetch('/api/tokens/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mint: mint.trim(), tweetUrl: tweetUrl.trim() }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setAddStatus({ ok: false, msg: data.error || 'Không thể thêm token.' });
      } else {
        setAddStatus({ ok: true, msg: 'Đã thêm vào radar và kiểm tra 5 cổng thành công.' });
        setMint('');
        setTweetUrl('');
        onRefreshDone();
      }
    } catch {
      setAddStatus({ ok: false, msg: 'Lỗi kết nối tới server.' });
    } finally {
      setAdding(false);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setMarkdownText(text);
  };

  const handleImportMarkdown = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!markdownText.trim()) return;
    setImporting(true);
    setImportStatus(null);
    try {
      const res = await fetch('/api/import-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: markdownText, replace: replaceLog }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        addedTokens?: number;
        addedCalls?: number;
        error?: string;
      };
      if (!res.ok) {
        setImportStatus({ ok: false, msg: data.error || 'Không đọc được file log.' });
      } else {
        setImportStatus({
          ok: true,
          msg: `Đã nạp ${data.addedTokens ?? 0} token mới và ${data.addedCalls ?? 0} bài X vào luồng quét.`,
        });
        setMarkdownText('');
        onRefreshDone();
      }
    } catch {
      setImportStatus({ ok: false, msg: 'Lỗi kết nối tới server.' });
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-xl font-bold text-slate-50">
            Nguồn săn KOL mới &amp; Dữ liệu đầu vào
          </h1>
          <p className="mt-1 text-xs text-slate-400">
            Nguồn gốc: <span className="text-slate-200">{sourceTitle}</span> · Đang giám sát{' '}
            <span className="font-mono-tabular text-slate-200">{tokenCount}</span> token Solana
            {lastHuntAt ? ` · Săn KOL gần nhất: ${formatTimeAgo(lastHuntAt)}` : ''}
          </p>
        </div>

        <button
          type="button"
          onClick={() => void handleRunNow()}
          disabled={isHunting}
          className="inline-flex items-center gap-2 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50 transition-colors"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isHunting ? 'animate-spin' : ''}`} />
          <span>{isHunting ? 'Đang quét các nguồn săn...' : 'Chạy săn KOL & CA ngay'}</span>
        </button>
      </div>

      {hunterMsg && (
        <div
          className={`rounded-lg border px-4 py-3 text-xs ${
            hunterMsg.ok
              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
              : 'border-rose-500/30 bg-rose-500/10 text-rose-300'
          }`}
        >
          {hunterMsg.msg}
        </div>
      )}

      {/* SocialScan On-Chain Fallback & Credit Quota Status */}
      {ssStatus && (
        <section className="rounded-lg border border-white/10 bg-[#111723] px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Activity className="h-4 w-4 text-sky-400 shrink-0" />
              <span className="font-semibold text-slate-100">
                SocialScan On-Chain (Dự phòng &amp; Chống Bundler)
              </span>
              <span className="text-slate-600" aria-hidden="true">·</span>
              {!ssStatus.configured ? (
                <span className="text-slate-400">Chưa gắn SOCIALSCAN_API_KEY</span>
              ) : ssStatus.blockedReason ? (
                <span className="text-amber-300">{ssStatus.blockedReason}</span>
              ) : (
                <span className="text-emerald-400">Đang bật (batch 8p/lần)</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-3 font-mono-tabular text-[11px] text-slate-300">
              <span>
                Hôm nay: <span className="text-slate-100">{ssStatus.creditsUsedToday}</span> /{' '}
                {ssStatus.dailyBudget} credits
              </span>
              {ssStatus.creditsRemainingServer !== null && (
                <span>
                  Còn lại: <span className="text-sky-300">{ssStatus.creditsRemainingServer.toLocaleString()}</span>
                </span>
              )}
              {ssStatus.lastUpdatedAt && (
                <span className="text-slate-500">
                  Cập nhật {formatTimeAgo(ssStatus.lastUpdatedAt)}
                </span>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Multi-Source KOL Hunter Panel */}
      <section className="rounded-lg border border-white/10 bg-[#111723] p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Radio className="h-4 w-4 text-emerald-400" />
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Các nguồn săn KOL &amp; Kèo X tự động (Quét nền liên tục mỗi 30 giây)
            </h2>
          </div>
          <span className="text-xs text-slate-400">
            Tự động lọc hồ sơ X qua FxTwitter, kiểm tra Bot &amp; đo ROI sau khi gọi
          </span>
        </div>

        {/* Connected Hunter Sources List */}
        <div className="divide-y divide-white/[0.06] rounded-lg border border-white/10 bg-[#0B0F17]">
          {hunterSources.map((src) => (
            <div
              key={src.id}
              className="flex flex-wrap items-center justify-between gap-4 px-4 py-3 text-xs"
            >
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-slate-100">{src.label}</span>
                  <span className="text-slate-600" aria-hidden="true">·</span>
                  <span className="font-mono-tabular text-slate-400">{src.target}</span>
                  <span className="text-slate-600" aria-hidden="true">·</span>
                  {src.status === 'active' ? (
                    <span className="inline-flex items-center gap-1 text-emerald-400">
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      Đang bật
                    </span>
                  ) : src.status === 'needs_key' ? (
                    <span className="text-amber-400">Chờ biến môi trường</span>
                  ) : src.status === 'error' ? (
                    <span className="text-rose-400">Lỗi kết nối</span>
                  ) : src.enabled ? (
                    <span className="text-amber-300">Đang chờ / Cooldown</span>
                  ) : (
                    <span className="text-slate-500">Đang tắt</span>
                  )}
                </div>

                <p className="text-[11px] text-slate-400 font-mono-tabular">
                  Phát hiện: {src.discoveredKolsCount} KOL mới · {src.discoveredCasCount} CA mới
                  {src.lastRunAt ? ` · Quét ${formatTimeAgo(src.lastRunAt)}` : ''}
                  {src.circuitOpenUntil && Date.parse(src.circuitOpenUntil) > Date.now()
                    ? ` · Tạm ngắt mạch tới ${new Date(src.circuitOpenUntil).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' })}`
                    : (src.consecutiveErrors ?? 0) > 0
                      ? ` · Lỗi liên tiếp: ${src.consecutiveErrors}`
                      : ''}
                  {src.lastError ? ` · ${src.lastError}` : ''}
                </p>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void onToggleHunterSource(src.id)}
                  disabled={src.status === 'needs_key'}
                  className={`rounded-md border px-3 py-1.5 text-[11px] font-medium transition-colors disabled:opacity-40 ${
                    src.enabled
                      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                      : 'border-white/10 text-slate-300 hover:bg-white/5'
                  }`}
                >
                  {src.enabled ? 'Đang bật' : 'Bật nguồn'}
                </button>
                {!src.builtIn && (
                  <button
                    type="button"
                    onClick={() => void onDeleteHunterSource(src.id)}
                    className="rounded-md border border-white/10 p-1.5 text-slate-400 hover:text-rose-400 hover:border-rose-500/30 transition-colors"
                    title="Xóa nguồn này"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        {/* Connect New Hunter Connectors Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 pt-1">
          {/* Connect Public Telegram Alpha Channel */}
          <form
            onSubmit={handleAddTelegram}
            className="rounded-lg border border-white/10 bg-[#0B0F17] p-4 space-y-3"
          >
            <div className="flex items-center gap-2">
              <Send className="h-4 w-4 text-sky-400" />
              <h3 className="text-xs font-semibold text-slate-100">
                Kết nối kênh Telegram Alpha công khai
              </h3>
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Quét bản tin công khai (t.me/s) để rút trích CA Solana + link bài X được chia sẻ trong kênh.
            </p>
            <div className="flex gap-2">
              <input
                type="text"
                value={tgInput}
                onChange={(e) => setTgInput(e.target.value)}
                placeholder="@ten_kenh hoặc t.me/..."
                className="min-w-0 flex-1 rounded-md border border-white/10 bg-[#111723] px-3 py-1.5 text-xs font-mono-tabular text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={submittingHunter || !tgInput.trim()}
                className="rounded-md bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-40 whitespace-nowrap"
              >
                Kết nối
              </button>
            </div>
          </form>

          {/* Add DexScreener Narrative Keyword */}
          <form
            onSubmit={handleAddKeyword}
            className="rounded-lg border border-white/10 bg-[#0B0F17] p-4 space-y-3"
          >
            <div className="flex items-center gap-2">
              <Search className="h-4 w-4 text-amber-400" />
              <h3 className="text-xs font-semibold text-slate-100">
                Thêm từ khóa săn DexScreener Socials
              </h3>
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Tìm các token Solana theo từ khóa/chủ đề có gắn link bài X thật (ví dụ: cto, ai, pepe, dog).
            </p>
            <div className="flex gap-2">
              <input
                type="text"
                value={kwInput}
                onChange={(e) => setKwInput(e.target.value)}
                placeholder="Ví dụ: cto, ai, cat..."
                className="min-w-0 flex-1 rounded-md border border-white/10 bg-[#111723] px-3 py-1.5 text-xs font-mono-tabular text-slate-100 placeholder:text-slate-600 focus:border-amber-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={submittingHunter || !kwInput.trim()}
                className="rounded-md bg-amber-400 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-40 whitespace-nowrap"
              >
                Thêm luồng
              </button>
            </div>
          </form>

          {/* Add X Handle Watchlist */}
          <form
            onSubmit={handleWatchKol}
            className="rounded-lg border border-white/10 bg-[#0B0F17] p-4 space-y-3"
          >
            <div className="flex items-center gap-2">
              <UserPlus className="h-4 w-4 text-emerald-400" />
              <h3 className="text-xs font-semibold text-slate-100">
                Thêm KOL X mới để thẩm định ngay
              </h3>
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Kiểm tra ngay followers, tuổi tài khoản, điểm bot và đưa vào danh sách theo dõi KOL.
            </p>
            <div className="flex gap-2">
              <input
                type="text"
                value={watchHandle}
                onChange={(e) => setWatchHandle(e.target.value)}
                placeholder="@handle_X"
                className="min-w-0 flex-1 rounded-md border border-white/10 bg-[#111723] px-3 py-1.5 text-xs font-mono-tabular text-slate-100 placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={submittingHunter || !watchHandle.trim()}
                className="rounded-md bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40 whitespace-nowrap"
              >
                Kiểm tra
              </button>
            </div>
          </form>
        </div>
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Manual CA + X Post */}
        <form
          onSubmit={handleAddManual}
          className="rounded-lg border border-white/10 bg-[#111723] p-5 space-y-4"
        >
          <div className="flex items-center gap-2">
            <PlusCircle className="h-4 w-4 text-emerald-400" />
            <h2 className="font-display text-sm font-semibold text-slate-100">
              Thêm CA Solana &amp; Link bài gọi X thủ công
            </h2>
          </div>

          <label className="block">
            <span className="block text-xs text-slate-400 mb-1">Địa chỉ Token Solana (CA)</span>
            <input
              type="text"
              required
              value={mint}
              onChange={(e) => setMint(e.target.value)}
              placeholder="Ví dụ: 5rThazb6kbFztehvCtaminYPoVFf6eN9sQxHnZYwpump"
              className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
            />
          </label>

          <label className="block">
            <span className="block text-xs text-slate-400 mb-1">
              Link bài đăng X của KOL (Tùy chọn)
            </span>
            <input
              type="url"
              value={tweetUrl}
              onChange={(e) => setTweetUrl(e.target.value)}
              placeholder="https://x.com/handle/status/..."
              className="w-full rounded-md border border-white/10 bg-[#0B0F17] px-3 py-2 text-xs font-mono-tabular text-slate-100 placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
            />
          </label>

          {addStatus && (
            <p className={`text-xs ${addStatus.ok ? 'text-emerald-400' : 'text-rose-400'}`}>
              {addStatus.msg}
            </p>
          )}

          <button
            type="submit"
            disabled={adding}
            className="rounded-md bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50 transition-colors"
          >
            {adding ? 'Đang kiểm tra dữ liệu...' : 'Thêm vào Radar'}
          </button>
        </form>

        {/* Markdown Log Import */}
        <form
          onSubmit={handleImportMarkdown}
          className="rounded-lg border border-white/10 bg-[#111723] p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <FileUp className="h-4 w-4 text-sky-400" />
              <h2 className="font-display text-sm font-semibold text-slate-100">
                Nạp thêm file báo cáo từ x-call-monitor (.md)
              </h2>
            </div>

            <label className="cursor-pointer rounded-md border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-white/10 transition-colors">
              <span>Chọn file .md</span>
              <input
                type="file"
                accept=".md,.txt"
                onChange={handleFileUpload}
                className="hidden"
              />
            </label>
          </div>

          <textarea
            rows={4}
            value={markdownText}
            onChange={(e) => setMarkdownText(e.target.value)}
            placeholder="Dán nội dung file markdown lượt chạy x-call-monitor vào đây hoặc chọn file .md ở nút bên trên..."
            className="w-full rounded-md border border-white/10 bg-[#0B0F17] p-3 text-xs font-mono-tabular text-slate-100 placeholder:text-slate-600 focus:border-emerald-500 focus:outline-none"
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={replaceLog}
                onChange={(e) => setReplaceLog(e.target.checked)}
                className="h-4 w-4 rounded border-white/20 bg-[#0B0F17] text-emerald-500"
              />
              <span>Thay thế danh sách hiện tại</span>
            </label>

            <button
              type="submit"
              disabled={importing || !markdownText.trim()}
              className="rounded-md bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-white disabled:opacity-40 transition-colors"
            >
              {importing ? 'Đang nạp dữ liệu...' : 'Nạp và quét ngay'}
            </button>
          </div>

          {importStatus && (
            <p className={`text-xs ${importStatus.ok ? 'text-emerald-400' : 'text-rose-400'}`}>
              {importStatus.msg}
            </p>
          )}
        </form>
      </div>
    </div>
  );
}

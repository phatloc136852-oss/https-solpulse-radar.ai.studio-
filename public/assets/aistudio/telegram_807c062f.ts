import type { NormalizedSignal } from '../types';

// Bot API (dùng ở đây) CHỈ đọc được tin nhắn ở group/channel đã add bot vào
// và bật quyền đọc. Nếu cần đọc các kênh/group KHÔNG thể add bot (phần lớn
// kênh call public), phải dùng user-mode client (MTProto, vd thư viện
// `telegram` / gramjs) đăng nhập bằng số điện thoại — khác kiến trúc polling
// đơn giản dưới đây. Để job này ở dạng riêng nếu anh cần.

const CA_REGEX = /[1-9A-HJ-NP-Za-km-z]{32,44}/g; // pattern thô cho base58 Solana mint

interface TelegramUpdate {
  update_id: number;
  message?: { message_id: number; chat: { id: number }; text?: string; date: number };
}

export function makeTelegramPoller(botToken: string, chatIds: number[]) {
  let lastUpdateId = 0;

  return async function pollTelegram(): Promise<NormalizedSignal[]> {
    const res = await fetch(
      `https://api.telegram.org/bot${botToken}/getUpdates?offset=${lastUpdateId + 1}&timeout=0`
    );
    if (!res.ok) throw new Error(`Telegram getUpdates ${res.status}`);
    const json = (await res.json()) as { result: TelegramUpdate[] };

    const signals: NormalizedSignal[] = [];
    for (const update of json.result) {
      lastUpdateId = Math.max(lastUpdateId, update.update_id);
      const msg = update.message;
      if (!msg?.text) continue;
      if (chatIds.length && !chatIds.includes(msg.chat.id)) continue;

      const mints = msg.text.match(CA_REGEX) ?? [];
      for (const mint of mints) {
        signals.push({
          source: 'telegram',
          sourceEventId: `telegram:${msg.chat.id}:${msg.message_id}:${mint}`,
          mint,
          chain: 'solana',
          detectedAt: new Date(msg.date * 1000).toISOString(),
          kind: 'social_call',
          rawText: msg.text,
          raw: msg,
        });
      }
    }
    return signals;
  };
}

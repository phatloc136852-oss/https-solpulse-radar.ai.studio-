import type { CallClass, NormalizedSignal } from '../types';

/** Cửa sổ rolling cluster mặc định: 1 CA được gọi lại trong X phút vẫn tính
 * cùng 1 "đợt", chỉ đổi lớp theo nguồn/khác nguồn chứ không tạo alert mới. */
const DEFAULT_WINDOW_MINUTES = 15;

export interface PriorCall {
  source: string;
  handle?: string;
  calledAt: string;
}

/**
 * Phân loại 1 tín hiệu mới dựa trên lịch sử gọi gần nhất của cùng mint.
 * - fresh: chưa từng có ai gọi trong cửa sổ window
 * - repeat_same_source: cùng nguồn/cùng handle đã gọi trong cửa sổ
 * - repeat_independent: nguồn/handle khác đã gọi trong cửa sổ (tín hiệu mạnh hơn noise)
 */
export function classifyCall(
  signal: NormalizedSignal,
  priorCalls: PriorCall[],
  windowMinutes = DEFAULT_WINDOW_MINUTES
): CallClass {
  const cutoff = Date.now() - windowMinutes * 60_000;
  const inWindow = priorCalls.filter((c) => new Date(c.calledAt).getTime() >= cutoff);
  if (inWindow.length === 0) return 'fresh';

  const sameSource = inWindow.some(
    (c) => c.source === signal.source && (c.handle ?? null) === (signal.handle ?? null)
  );
  return sameSource ? 'repeat_same_source' : 'repeat_independent';
}

/** Dùng để build dedupe_key cho bảng alerts: 1 mint chỉ alert lại sau cooldown. */
export function buildAlertDedupeKey(mint: string, cooldownBucketMinutes = 10): string {
  const bucket = Math.floor(Date.now() / (cooldownBucketMinutes * 60_000));
  return `${mint}:${bucket}`;
}

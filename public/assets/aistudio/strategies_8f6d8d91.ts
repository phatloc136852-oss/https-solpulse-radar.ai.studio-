import type { StrategyParams } from '../types';

/** Bộ tham số CHUẨN mà CAI học — chỉ đổi qua createStrategyVersion (bump version),
 * KHÔNG chỉnh tay trực tiếp để tránh làm nhiễu dữ liệu huấn luyện CAI. */
export const DEFAULT_STANDARD_PARAMS: StrategyParams = {
  slPct: 25,
  tp1Pct: 50,
  tp1SizePct: 50,
  tp2Pct: 150,
  trailingPct: 20,
  capitalUsd: 100,
  feeBps: 100, // 1% tổng phí + priority fee quy đổi
  maxSlippagePct: 15,
  timeoutMinutes: 240,
};

/** Bộ tham số SANDBOX — anh tự chỉnh thoải mái để test tay, CAI không đọc bảng này. */
export const DEFAULT_SANDBOX_PARAMS: StrategyParams = {
  ...DEFAULT_STANDARD_PARAMS,
  slPct: 20,
  tp1Pct: 40,
};

export function validateStrategyParams(params: StrategyParams): string[] {
  const errors: string[] = [];
  if (params.slPct <= 0 || params.slPct >= 100) errors.push('slPct phải trong (0,100)');
  if (params.tp1SizePct <= 0 || params.tp1SizePct > 100) errors.push('tp1SizePct phải trong (0,100]');
  if (params.tp2Pct <= params.tp1Pct) errors.push('tp2Pct phải lớn hơn tp1Pct');
  if (params.capitalUsd <= 0) errors.push('capitalUsd phải > 0');
  if (params.maxSlippagePct <= 0) errors.push('maxSlippagePct phải > 0');
  return errors;
}

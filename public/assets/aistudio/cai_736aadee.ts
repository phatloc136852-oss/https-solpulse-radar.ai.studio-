import type { CaiDecisionInput, CaiDecisionOutput } from '../types';
import { getCaiMemory, setCaiMemory } from '../db/queries';

export const CAI_MODEL_VERSION = 'cai-heuristic-v1';

/**
 * Baseline heuristic — KHÔNG phải bộ não CAI đầy đủ đã mô tả ở Revision
 * Summary (Walk-Forward calibration, break-even win-rate formula, 4 lớp
 * chống noise, v.v.). Đây là 1 approve/skip tối thiểu để pipeline chạy
 * được end-to-end ngay, và là nơi gắn Gemini vào theo đúng kiến trúc đã
 * chốt: Gemini chỉ được PROPOSE, hàm `decide()` dưới đây vẫn là nơi
 * QUYẾT ĐỊNH cuối cùng (JSON Schema Validation → Quant Constraints →
 * CAI Approval → Audit Log).
 */
export async function decide(input: CaiDecisionInput): Promise<CaiDecisionOutput> {
  const reasons: string[] = [];
  let confidence = input.gateReport.score / 100;

  if (!input.gateReport.passed) {
    return {
      decision: 'skip',
      confidence: 0,
      reasons: [`Không qua hết Gate: ${input.gateReport.gatesFailed.join(', ')}`],
      modelVersion: CAI_MODEL_VERSION,
    };
  }

  // Ví dụ dùng cai_memory: điều chỉnh confidence theo hiệu suất lịch sử của nguồn tín hiệu.
  const sourceStats = (await getCaiMemory(`source_winrate:${input.signal.source}`, 'global', CAI_MODEL_VERSION)) as
    | { winRate: number; sampleSize: number }
    | null;
  if (sourceStats && sourceStats.sampleSize >= 20) {
    confidence = confidence * 0.6 + sourceStats.winRate * 0.4;
    reasons.push(`Điều chỉnh theo win-rate lịch sử của nguồn ${input.signal.source}: ${(sourceStats.winRate * 100).toFixed(0)}%`);
  } else {
    reasons.push('Chưa đủ mẫu lịch sử cho nguồn này — dùng điểm Gate thuần');
  }

  const MIN_CONFIDENCE_TO_ENTER = 0.55;
  const decision = confidence >= MIN_CONFIDENCE_TO_ENTER ? 'enter' : 'skip';
  reasons.push(`Gate score: ${input.gateReport.score}/100`);

  return { decision, confidence, reasons, modelVersion: CAI_MODEL_VERSION };
}

/** Gọi định kỳ (vd sau mỗi N lệnh đóng) để cập nhật win-rate theo nguồn vào cai_memory. */
export async function updateSourceWinRate(source: string, winRate: number, sampleSize: number): Promise<void> {
  await setCaiMemory(`source_winrate:${source}`, 'global', CAI_MODEL_VERSION, { winRate, sampleSize });
}

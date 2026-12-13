import type { OhlcvCandle, StrategyParams } from '../types';

export interface EntrySimulation {
  entryPrice: number;
  slippagePct: number;
  rejected: boolean; // true nếu trượt giá vượt maxSlippagePct
  rejectReason?: string;
}

export interface TradeCheckpoint {
  t: number;
  price: number;
  pnlPct: number;
}

export interface TradeOutcome {
  exitPrice: number;
  exitReason: 'tp1_partial' | 'tp2' | 'trailing_stop' | 'hard_sl' | 'timeout' | 'open';
  realizedPnlPct: number; // tính trên TOÀN BỘ vị thế, đã trộn phần TP1 + phần còn lại
  realizedPnlUsd: number;
  checkpoints: TradeCheckpoint[];
}

/**
 * Ước lượng trượt giá theo tỉ lệ size lệnh / LP pool (xấp xỉ constant-product,
 * nhân hệ số bảo thủ x2 để phản ánh trượt giá 2 chiều — vào lệnh và thoát lệnh).
 * Đây là xấp xỉ, KHÔNG phải mô phỏng AMM chính xác — đủ dùng cho paper trading
 * để tránh "ảo tưởng PnL" trên coin thanh khoản mỏng, không dùng cho giao dịch thật.
 */
export function estimateSlippagePct(positionSizeUsd: number, lpUsd: number): number {
  if (lpUsd <= 0) return 100;
  const impact = (positionSizeUsd / (lpUsd + positionSizeUsd)) * 100;
  return Math.min(impact * 2, 100);
}

export function simulateEntry(
  signalPriceUsd: number,
  lpUsd: number,
  params: StrategyParams
): EntrySimulation {
  const slippagePct = estimateSlippagePct(params.capitalUsd, lpUsd);
  if (slippagePct > params.maxSlippagePct) {
    return { entryPrice: signalPriceUsd, slippagePct, rejected: true, rejectReason: `Trượt giá ước tính ${slippagePct.toFixed(1)}% > giới hạn ${params.maxSlippagePct}%` };
  }
  const feeMultiplier = 1 + params.feeBps / 10_000;
  const entryPrice = signalPriceUsd * (1 + slippagePct / 100) * feeMultiplier;
  return { entryPrice, slippagePct, rejected: false };
}

/**
 * Chạy mô phỏng lệnh qua chuỗi nến 1 phút. Trong cùng 1 nến, ưu tiên kiểm
 * tra Hard SL TRƯỚC Take-Profit (giả định bảo thủ — nến có cả 2 thì coi như
 * giá chạm đáy trước đỉnh) để tránh phóng đại win-rate.
 */
export function simulateTrade(
  entryPrice: number,
  entryAtMs: number,
  candles: OhlcvCandle[],
  params: StrategyParams,
  checkpointEveryNCandles = 3
): TradeOutcome {
  const hardSlPrice = entryPrice * (1 - params.slPct / 100);
  const tp1Price = entryPrice * (1 + params.tp1Pct / 100);
  const tp2Price = entryPrice * (1 + params.tp2Pct / 100);

  let remainingSizePct = 100;
  let realizedPnlPct = 0; // tích luỹ theo trọng số % đã bán
  let peakPrice = entryPrice;
  let tp1Taken = false;
  const checkpoints: TradeCheckpoint[] = [];

  for (let i = 0; i < candles.length; i++) {
    const candle = candles[i];
    peakPrice = Math.max(peakPrice, candle.h);

    // 1) Hard SL — kiểm tra trước, bảo thủ
    if (candle.l <= hardSlPrice) {
      const pnlThisLeg = ((hardSlPrice - entryPrice) / entryPrice) * 100;
      realizedPnlPct += (remainingSizePct / 100) * pnlThisLeg;
      return finish(hardSlPrice, 'hard_sl');
    }

    // 2) TP1 — chốt 1 phần, kích hoạt trailing cho phần còn lại
    if (!tp1Taken && candle.h >= tp1Price) {
      const soldPct = params.tp1SizePct;
      const pnlThisLeg = ((tp1Price - entryPrice) / entryPrice) * 100;
      realizedPnlPct += (soldPct / 100) * pnlThisLeg;
      remainingSizePct -= soldPct;
      tp1Taken = true;
      pushCheckpoint(candle, pnlThisLeg);
      if (remainingSizePct <= 0) return finish(tp1Price, 'tp1_partial');
    }

    // 3) Trailing stop cho phần còn lại (chỉ sau khi đã chốt TP1)
    if (tp1Taken) {
      const trailingStopPrice = peakPrice * (1 - params.trailingPct / 100);
      if (candle.l <= trailingStopPrice) {
        const pnlThisLeg = ((trailingStopPrice - entryPrice) / entryPrice) * 100;
        realizedPnlPct += (remainingSizePct / 100) * pnlThisLeg;
        return finish(trailingStopPrice, 'trailing_stop');
      }
    }

    // 4) TP2 — chốt toàn bộ phần còn lại
    if (candle.h >= tp2Price) {
      const pnlThisLeg = ((tp2Price - entryPrice) / entryPrice) * 100;
      realizedPnlPct += (remainingSizePct / 100) * pnlThisLeg;
      return finish(tp2Price, 'tp2');
    }

    if (i % checkpointEveryNCandles === 0) pushCheckpoint(candle, 0);

    // 5) Timeout
    const elapsedMinutes = (candle.t * 1000 - entryAtMs) / 60_000;
    if (elapsedMinutes >= params.timeoutMinutes) {
      const pnlThisLeg = ((candle.c - entryPrice) / entryPrice) * 100;
      realizedPnlPct += (remainingSizePct / 100) * pnlThisLeg;
      return finish(candle.c, 'timeout');
    }
  }

  // Hết dữ liệu nến mà chưa đóng lệnh — trả về trạng thái "open" để vòng polling
  // sau tiếp tục theo dõi, KHÔNG tính PnL cuối cùng ở đây.
  return {
    exitPrice: candles.at(-1)?.c ?? entryPrice,
    exitReason: 'open',
    realizedPnlPct: 0,
    realizedPnlUsd: 0,
    checkpoints,
  };

  function pushCheckpoint(candle: OhlcvCandle, pnlPctSoFar: number) {
    checkpoints.push({ t: candle.t * 1000, price: candle.c, pnlPct: pnlPctSoFar });
  }

  function finish(exitPrice: number, exitReason: TradeOutcome['exitReason']): TradeOutcome {
    return {
      exitPrice,
      exitReason,
      realizedPnlPct,
      realizedPnlUsd: (params.capitalUsd * realizedPnlPct) / 100,
      checkpoints,
    };
  }
}

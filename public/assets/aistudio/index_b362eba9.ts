import type { NormalizedSignal, SourceName } from '../types';
import {
  insertRawEvent,
  markSourceSuccess,
  markSourceError,
  openCircuitBreaker,
  isCircuitOpen,
  upsertTokenSeen,
  insertTokenCall,
  countPriorCallsInWindow,
} from '../db/queries';
import { classifyCall } from '../engine/cluster';
import { EnrichmentQueue, computeFunnelPriority } from '../enrichment';
import { radarBus } from '../events';
import { processEnrichmentQueue } from '../enrichment/processor';

const CIRCUIT_BREAKER_THRESHOLD = 5; // số lỗi liên tiếp trước khi mở circuit
const CIRCUIT_BREAKER_COOLDOWN_MS = 5 * 60_000;

export const enrichmentQueue = new EnrichmentQueue();

export interface SourceDefinition {
  name: SourceName;
  pollIntervalMs: number;
  poll: () => Promise<NormalizedSignal[]>;
}

/** Ngưỡng tầng 1 trước khi "tốn" lệnh gọi RugCheck/X — rẻ tiền, chỉ lọc rõ rác. */
function passesCheapFunnel(signal: NormalizedSignal): boolean {
  if (signal.kind === 'onchain_pump') {
    return (signal.lpUsd ?? 0) > 1_000 && (signal.mcUsd ?? 0) > 5_000;
  }
  return true; // social_call luôn qua tầng 1, lọc kỹ hơn ở Gate thật sự
}

async function handleSignal(signal: NormalizedSignal): Promise<void> {
  const { isNew } = await insertRawEvent(signal); // idempotency đầu tiên
  if (!isNew) return; // đã xử lý event này ở lần poll trước, bỏ qua im lặng

  await upsertTokenSeen(signal);

  if (signal.kind === 'social_call') {
    const sinceIso = new Date(Date.now() - 15 * 60_000).toISOString();
    const priorCount = await countPriorCallsInWindow(signal.mint, sinceIso);
    const callClass = classifyCall(signal, [], 15); // TODO: nạp priorCalls thật nếu cần phân loại chính xác theo handle
    await insertTokenCall(signal, priorCount === 0 ? 'fresh' : callClass);
  }

  if (!passesCheapFunnel(signal)) return;

  enrichmentQueue.push(signal, computeFunnelPriority(signal));
}

async function runSourceLoop(def: SourceDefinition): Promise<void> {
  const tick = async () => {
    if (await isCircuitOpen(def.name)) return;
    try {
      const signals = await def.poll();
      for (const signal of signals) {
        await handleSignal(signal);
      }
      await markSourceSuccess(def.name);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const consecutiveErrors = await markSourceError(def.name, message);
      radarBus.emitEvent({ type: 'source_error', payload: { source: def.name, message, consecutiveErrors } });
      if (consecutiveErrors >= CIRCUIT_BREAKER_THRESHOLD) {
        const until = new Date(Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS).toISOString();
        await openCircuitBreaker(def.name, until);
      }
    }
  };

  await tick();
  setInterval(tick, def.pollIntervalMs);
}

export function startIngestion(sources: SourceDefinition[]): void {
  for (const def of sources) {
    runSourceLoop(def).catch((err) => {
      // eslint-disable-next-line no-console
      console.error(`[ingest] vòng lặp ${def.name} crash:`, err);
    });
  }
  // Tầng 2 chạy song song, rút liên tục từ enrichmentQueue
  setInterval(() => processEnrichmentQueue(enrichmentQueue), 1000);
}

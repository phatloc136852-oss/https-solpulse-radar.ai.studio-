// =============================================================
// Shared types — mọi module (ingest/enrichment/engine/api) import từ đây
// =============================================================

export type SourceName = 'gmgn' | 'dexscreener' | 'geckoterminal' | 'telegram' | 'x_search';

/** Định dạng chuẩn hoá mà MỌI connector tầng 1 phải trả ra. */
export interface NormalizedSignal {
  source: SourceName;
  /** id ổn định qua các lần poll — dùng cho UNIQUE(source, source_event_id) ở raw_events */
  sourceEventId: string;
  mint: string;
  chain: 'solana';
  detectedAt: string; // ISO timestamp
  kind: 'onchain_pump' | 'social_call';
  handle?: string;
  tweetId?: string;
  rawText?: string;
  priceUsd?: number;
  mcUsd?: number;
  lpUsd?: number;
  buySellRatio?: number;
  ageMinutes?: number;
  /** payload gốc để ghi raw_events, phục vụ replay/audit */
  raw: unknown;
}

export type CallClass = 'fresh' | 'repeat_independent' | 'repeat_same_source';

export interface EnrichedToken {
  mint: string;
  mintAuthorityRenounced?: boolean;
  freezeAuthorityRenounced?: boolean;
  isToken2022?: boolean;
  lpLocked?: boolean;
  lpOwner?: string;
  bundlerPct?: number;
  holderCount?: number;
  ageMinutesAtDetection?: number;
  rugCheckRaw?: unknown;
}

export interface GateInput {
  signal: NormalizedSignal;
  token: EnrichedToken;
  /** số lần đã bị gọi trước đó trong cửa sổ rolling cluster */
  priorCallsInWindow: number;
}

export interface GateResult {
  gate: string;
  passed: boolean;
  reason: string;
}

export interface GateReport {
  passed: boolean;
  gatesPassed: string[];
  gatesFailed: string[];
  details: GateResult[];
  score: number; // 0-100, dùng để xếp hạng alert, không thay thế quyết định CAI
}

export interface StrategyParams {
  slPct: number; // stop loss, % so với entry
  tp1Pct: number;
  tp1SizePct: number; // % vị thế chốt ở TP1
  tp2Pct: number;
  trailingPct: number; // trailing stop sau khi chạm TP1
  capitalUsd: number;
  feeBps: number; // phí giao dịch, basis points
  maxSlippagePct: number; // giới hạn trượt giá chấp nhận khi vào lệnh
  timeoutMinutes: number; // đóng lệnh cưỡng bức nếu không chạm TP/SL
}

export interface Strategy {
  id: string;
  name: string;
  kind: 'standard' | 'sandbox';
  version: number;
  params: StrategyParams;
  isActive: boolean;
}

export interface OhlcvCandle {
  t: number; // unix seconds
  o: number;
  h: number;
  l: number;
  c: number;
  volumeUsd: number;
  liquidityUsd?: number;
}

export interface CaiDecisionInput {
  mint: string;
  alertId: string;
  gateReport: GateReport;
  token: EnrichedToken;
  signal: NormalizedSignal;
}

export type CaiDecision = 'enter' | 'skip' | 'exit';

export interface CaiDecisionOutput {
  decision: CaiDecision;
  confidence: number; // 0-1
  reasons: string[];
  modelVersion: string;
}

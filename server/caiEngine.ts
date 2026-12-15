import fs from 'node:fs';
import path from 'node:path';
import type {
  CaiBacktestSummary,
  CaiCallEvent,
  CaiConfig,
  CaiDistilledPattern,
  CaiEvaluation,
  CaiFactorContribution,
  CaiLessonEntry,
  CaiLiveCandidate,
  CaiLongTermMemory,
  CaiPreTradeRejectLog,
  CaiSnapshot,
  DeepQuantForensics,
  MonitoredToken,
  PaperTradePosition,
  PaperTradeStatus,
} from '../src/shared/types.ts';
import { DEFAULT_CAI_CONFIG } from '../src/shared/types.ts';
import {
  buildDeepForensics,
  buildPairComboKeys,
  computeLearnedComboStats,
  extractComboTags,
  type LearnedComboStat,
} from './forensics.ts';
import { getRecentCaiDecisions } from './db/repository.ts';
import { computeTokenBuySellRatio, type DexPair, type GeckoOhlcvCandle } from './liveFetcher.ts';

export interface FeatureVector {
  mcBucket: string | null;
  smartMoneyBucket: string | null;
  bundlerBucket: string | null;
  gmgnKolBucket: string | null;
  holdersBucket: string | null;
  lpRatioBucket: string | null;
  momentum5mBucket: string | null;
  buyPressureBucket: string | null;
  ageBucket: string | null;
  interactionsBucket: string;
  callerKey: string;
  comboKeys: string[];
}

interface BucketStats {
  tp: number;
  sl: number;
  wTp: number;
  wSl: number;
  pnlSol: number;
  deltaLogit: number;
  reliability: number;
  winRatePct: number;
}

export type CaiDimensionId = keyof Omit<FeatureVector, 'callerKey' | 'comboKeys'>;

interface DimensionSpec {
  id: CaiDimensionId;
  title: string;
  weight: number;
}

// Core signal dimensions ranked by stability & anti-instant-dump relevance
export const CAI_DIMENSIONS: DimensionSpec[] = [
  { id: 'mcBucket', title: 'Vốn hóa (MC)', weight: 1.35 },
  { id: 'smartMoneyBucket', title: 'Smart Money GMGN', weight: 1.25 },
  { id: 'bundlerBucket', title: 'Ví gom (Bundler)', weight: 1.2 },
  { id: 'momentum5mBucket', title: 'Động lượng 5m', weight: 1.15 },
  { id: 'gmgnKolBucket', title: 'KOL GMGN', weight: 1.1 },
  { id: 'lpRatioBucket', title: 'Độ dày LP/MC', weight: 1.05 },
  { id: 'holdersBucket', title: 'Holders', weight: 1.0 },
  { id: 'buyPressureBucket', title: 'Áp lực Mua/Bán', weight: 0.75 },
  { id: 'interactionsBucket', title: 'Tương tác X', weight: 0.45 },
  { id: 'ageBucket', title: 'Tuổi coin', weight: 0.4 },
];

const CALLER_WEIGHT = 0.65;
const COMBO_WEIGHT = 0.45;
const SMOOTHING_ALPHA = 6;
const RELIABILITY_K = 6;
const TIME_DECAY_HALF_LIFE_DAYS = 10;
const MIN_TIME_WEIGHT = 0.1;
const LEGACY_REGIME_WEIGHT = 0.12;
const OUT_OF_BAND_MC_WEIGHT = 0.5;
const CAI_SELF_FEEDBACK_WEIGHT = 0.65;
const NB_CORRELATION_DAMPING = 0.45;
const SCORE_LOGIT_SCALE = 32;
const MIN_TRAIN_TRADES = 3;
const MIN_SHADOW_WARMUP_TRADES = 20;
const MIN_LIVE_SCORE_FLOOR = 52;
const CORE_QUALITY_DIM_IDS = new Set<string>([
  'mcBucket',
  'smartMoneyBucket',
  'bundlerBucket',
  'gmgnKolBucket',
]);
const NON_KOL_CALLER_HANDLES = new Set<string>([
  'unknown',
  'bitcoincom',
  'coindesk',
  'cointelegraph',
  'decryptmedia',
  'theblock__',
  'blockworks_',
  'watcher_guru',
  'solana',
  'pumpdotfun',
  'dexscreener',
  'gmgnai',
  'webradar',
]);
const CLEAN_REGIME_CUTOFF_ISO = '2026-12-14T09:30:00.000Z';
const CLEAN_REGIME_CUTOFF_MS = Date.parse(CLEAN_REGIME_CUTOFF_ISO);
const PRIOR_PSEUDO_COUNT = 2;
const PRIOR_WIN_RATE = 0.35;
const TP_REENTRY_COOLDOWN_MS = 2 * 60 * 60_000;
const SL_REENTRY_COOLDOWN_MS = 24 * 60 * 60_000;
const MAX_SL_PER_24H = 1;

export interface PendingPreTradeApproval {
  token: MonitoredToken;
  evaluation: CaiEvaluation;
  earlyUnlocked: boolean;
}

export interface GeminiBrainPatch {
  lessonSummary: string;
  recommendedMinScore?: number;
  dimensionAdjustments?: Array<{
    dimensionId: string;
    multiplier: number;
    reason?: string;
  }>;
  trapComboKeysToPenalize?: string[];
}

interface PersistedCaiState {
  config: CaiConfig;
  calls: CaiCallEvent[];
  memory?: CaiLongTermMemory;
}

function clampProb(p: number): number {
  return Math.min(0.97, Math.max(0.03, p));
}

function logit(p: number): number {
  const cp = clampProb(p);
  return Math.log(cp / (1 - cp));
}

function sigmoid(x: number): number {
  if (x >= 20) return 0.999999;
  if (x <= -20) return 0.000001;
  return 1 / (1 + Math.exp(-x));
}

function computeTimeWeight(isoDate: string | null | undefined, nowMs: number): number {
  if (!isoDate) return 1;
  const t = Date.parse(isoDate);
  if (!Number.isFinite(t)) return 1;
  const ageDays = Math.max(0, (nowMs - t) / 86_400_000);
  return Math.max(MIN_TIME_WEIGHT, Math.exp((-Math.LN2 * ageDays) / TIME_DECAY_HALF_LIFE_DAYS));
}

function createDefaultMemory(nowIso = new Date().toISOString()): CaiLongTermMemory {
  return {
    modelVersion: 0,
    trainedAt: null,
    trainedTradesCount: 0,
    regimeCutoffIso: nowIso,
    dimensionMultipliers: {},
    aiBlockedCombos: [],
    aiLessons: [],
    lastAutoCalibratedMinScore: null,
    lastBreakEvenWinPct: 40,
    lastAiLearnAt: null,
    lastAiLearnError: null,
    preTradeGateStats: {
      checked: 0,
      approved: 0,
      rejected: 0,
      fallback: 0,
    },
    preTradeRejectLogs: [],
  };
}

function extractFeatureVector(input: {
  mc: number | null;
  lp: number | null | undefined;
  holders: number | null;
  ageMinutes: number | null;
  priceChange5m: number | null | undefined;
  buySellRatio: number | null | undefined;
  interactions: number;
  gmgnSmartMoneyCount: number | null | undefined;
  gmgnKolCount: number | null | undefined;
  gmgnBundlerRate: number | null | undefined;
  caller: string;
}): FeatureVector {
  const mc = input.mc;
  const mcBucket =
    mc === null || mc === undefined || !Number.isFinite(mc) || mc <= 0
      ? null
      : mc < 60_000
        ? 'MC < $60K'
        : mc < 100_000
          ? 'MC $60K–$100K'
          : mc <= 150_000
            ? 'MC $100K–$150K'
            : mc <= 350_000
              ? 'MC $150K–$350K'
              : 'MC > $350K';

  const lp = input.lp;
  let lpRatioBucket: string | null = null;
  if (
    mc !== null &&
    mc !== undefined &&
    Number.isFinite(mc) &&
    mc > 0 &&
    lp !== null &&
    lp !== undefined &&
    Number.isFinite(lp) &&
    lp > 0
  ) {
    const ratio = lp / mc;
    lpRatioBucket =
      ratio < 0.12
        ? 'LP mỏng < 12% MC'
        : ratio <= 0.25
          ? 'LP vừa 12%–25% MC'
          : 'LP dày > 25% MC';
  }

  const p5m = input.priceChange5m;
  const momentum5mBucket =
    p5m === null || p5m === undefined || !Number.isFinite(p5m)
      ? null
      : p5m <= -5
        ? '5m ≤ -5% (Đang xả)'
        : p5m < 0
          ? '5m -5%..0% (Đỏ nhẹ)'
          : p5m <= 12
            ? '5m 0%..+12% (Đà tăng đẹp)'
            : '5m > +12% (FOMO nóng)';

  const bsr = input.buySellRatio;
  const buyPressureBucket =
    bsr === null || bsr === undefined || !Number.isFinite(bsr) || bsr < 0
      ? null
      : bsr < 0.9
        ? 'Bán đè (Mua/Bán < 0.9)'
        : bsr <= 1.35
          ? 'Cân bằng (0.9–1.35)'
          : 'Mua mạnh (> 1.35)';

  const sm = input.gmgnSmartMoneyCount;
  const smartMoneyBucket =
    sm === null || sm === undefined || !Number.isFinite(sm)
      ? null
      : sm < 15
        ? 'Smart Money < 15'
        : sm < 50
          ? 'Smart Money 15–49'
          : sm < 100
            ? 'Smart Money 50–99'
            : 'Smart Money ≥ 100';

  const br = input.gmgnBundlerRate;
  const bundlerBucket =
    br === null || br === undefined || !Number.isFinite(br)
      ? null
      : br < 0.08
        ? 'Bundler < 8%'
        : br <= 0.18
          ? 'Bundler 8%–18%'
          : 'Bundler > 18%';

  const gKol = input.gmgnKolCount;
  const gmgnKolBucket =
    gKol === null || gKol === undefined || !Number.isFinite(gKol)
      ? null
      : gKol < 3
        ? 'KOL GMGN < 3'
        : gKol < 8
          ? 'KOL GMGN 3–7'
          : 'KOL GMGN ≥ 8';

  const h = input.holders;
  const holdersBucket =
    h === null || h === undefined || !Number.isFinite(h) || h <= 0
      ? null
      : h < 500
        ? 'Holders < 500'
        : h < 1500
          ? 'Holders 500–1.5K'
          : h <= 5000
            ? 'Holders 1.5K–5K'
            : 'Holders > 5K';

  const age = input.ageMinutes;
  const ageBucket =
    age === null || age === undefined || !Number.isFinite(age) || age < 0
      ? null
      : age < 360
        ? 'Tuổi < 6h'
        : age < 1440
          ? 'Tuổi 6h–24h'
          : age <= 4320
            ? 'Tuổi 1–3 ngày'
            : 'Tuổi > 3 ngày';

  const inter = Number.isFinite(input.interactions) ? input.interactions : 0;
  const interactionsBucket =
    inter <= 50
      ? 'X ≤ 50 tương tác'
      : inter <= 250
        ? 'X 50–250 tương tác'
        : inter <= 1000
          ? 'X 250–1.000 tương tác'
          : 'X > 1.000 tương tác';

  const trimmedCaller = (input.caller ?? '').trim().toLowerCase();
  const callerKey =
    trimmedCaller.length > 0 && !NON_KOL_CALLER_HANDLES.has(trimmedCaller)
      ? trimmedCaller
      : 'unknown';

  const comboTags = extractComboTags(input);
  const comboKeys = buildPairComboKeys(comboTags).map((p) => p.key);

  return {
    mcBucket,
    smartMoneyBucket,
    bundlerBucket,
    gmgnKolBucket,
    holdersBucket,
    lpRatioBucket,
    momentum5mBucket,
    buyPressureBucket,
    ageBucket,
    interactionsBucket,
    callerKey,
    comboKeys,
  };
}

export class CaiLearningEngine {
  private config: CaiConfig = { ...DEFAULT_CAI_CONFIG, minScore: MIN_LIVE_SCORE_FLOOR };
  private calls: CaiCallEvent[] = [];
  private memory: CaiLongTermMemory = createDefaultMemory();
  private hasPersistedMemory = false;
  private readonly persistPath: string;
  private baselineWinRate = 0.35;
  private weightedBaselineWinRate = 0.35;
  private weightedTotalTp = 0;
  private weightedTotalSl = 0;
  private stopLossPct = 10;
  private takeProfitPct = 20;
  private slippageFeePct = 0;
  private buyAmountSol = 1;
  private maxHoldHours = 24;
  private lastCheckedMsByCallId = new Map<string, number>();
  private lastClosedInfoByMint = new Map<
    string,
    { closedAtMs: number; status: PaperTradeStatus; netPnlSol: number }
  >();
  private dimensionStats = new Map<string, Map<string, BucketStats>>();
  private callerStats = new Map<string, BucketStats>();
  private comboStats = new Map<string, LearnedComboStat>();
  private learnedPatterns: CaiDistilledPattern[] = [];
  private forensics: DeepQuantForensics | undefined = undefined;
  private backtest: CaiBacktestSummary = {
    sampleSize: 0,
    baselineTp: 0,
    baselineSl: 0,
    baselineWinRatePct: null,
    baselinePnlSol: 0,
    caiPickedCount: 0,
    caiTp: 0,
    caiSl: 0,
    caiWinRatePct: null,
    caiPnlSol: 0,
    caiProfitFactor: null,
    avoidedSlCount: 0,
  };
  private liveCandidates: CaiLiveCandidate[] = [];

  constructor(persistPath: string) {
    this.persistPath = persistPath;
    this.loadFromDisk();
    this.ensureCleanRegimeUpgrade();
  }

  private ensureCleanRegimeUpgrade(): void {
    const currentCutoffMs = Date.parse(this.memory.regimeCutoffIso) || 0;
    if (currentCutoffMs < CLEAN_REGIME_CUTOFF_MS) {
      this.memory.regimeCutoffIso = CLEAN_REGIME_CUTOFF_ISO;
      if (this.config.autoCalibrateOnRetrain !== false && this.config.minScore < MIN_LIVE_SCORE_FLOOR) {
        this.config.minScore = MIN_LIVE_SCORE_FLOOR;
      }
      if (this.memory.lastAutoCalibratedMinScore !== null && this.memory.lastAutoCalibratedMinScore < MIN_LIVE_SCORE_FLOOR) {
        this.memory.lastAutoCalibratedMinScore = MIN_LIVE_SCORE_FLOOR;
      }
      const upgradeLessonId = 'lesson-v2-clean-regime-20261214';
      if (!this.memory.aiLessons.some((l) => l.id === upgradeLessonId)) {
        const defaultBlocked = [
          'gkol_lt_8__mc_60_100',
          'gkol_lt_8__x_le_250',
          'mc_60_100__sm_lt_50',
          'gkol_lt_8__sm_lt_50',
        ];
        this.memory.aiBlockedCombos = Array.from(
          new Set([...defaultBlocked, ...this.memory.aiBlockedCombos])
        ).slice(0, 10);
        this.memory.aiLessons = [
          {
            id: upgradeLessonId,
            createdAt: CLEAN_REGIME_CUTOFF_ISO,
            modelVersion: this.memory.modelVersion,
            summary:
              'Bài học sau 69 ca: Repeat sau SL thua 16% WR (-1.87 SOL), MC <$100K + KOL GMGN <8 thua 5% WR. Khóa sàn 58đ, chặn repeat 24h, siết MC >=$100K.',
            adjustmentNote: `Sàn ${MIN_LIVE_SCORE_FLOOR}đ · Khóa repeat 24h · MC ≥$100K · Cutoff sạch mới`,
          },
          ...this.memory.aiLessons,
        ].slice(0, 12);
      }
      this.saveToDisk();
    }
  }

  private sanitizeMemory(input: Partial<CaiLongTermMemory>, base: CaiLongTermMemory): CaiLongTermMemory {
    const validDims = new Set<string>(CAI_DIMENSIONS.map((d) => d.id));
    const multipliers: Record<string, number> = {};
    if (input.dimensionMultipliers && typeof input.dimensionMultipliers === 'object') {
      for (const [k, v] of Object.entries(input.dimensionMultipliers)) {
        if (validDims.has(k) && typeof v === 'number' && Number.isFinite(v)) {
          const minMult = CORE_QUALITY_DIM_IDS.has(k) ? 0.85 : 0.4;
          multipliers[k] = Number(Math.min(1.8, Math.max(minMult, v)).toFixed(2));
        }
      }
    }

    const aiBlockedCombos = Array.isArray(input.aiBlockedCombos)
      ? input.aiBlockedCombos
          .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s) => s.trim().slice(0, 120))
          .slice(0, 10)
      : base.aiBlockedCombos;

    const aiLessons: CaiLessonEntry[] = Array.isArray(input.aiLessons)
      ? input.aiLessons
          .filter(
            (l): l is CaiLessonEntry =>
              Boolean(l && typeof l.id === 'string' && typeof l.summary === 'string')
          )
          .map((l) => ({
            id: l.id.slice(0, 80),
            createdAt: String(l.createdAt || new Date().toISOString()).slice(0, 64),
            modelVersion:
              typeof l.modelVersion === 'number' && Number.isFinite(l.modelVersion)
                ? Math.max(0, Math.round(l.modelVersion))
                : 0,
            summary: l.summary.trim().slice(0, 220),
            adjustmentNote: String(l.adjustmentNote || '').trim().slice(0, 200),
          }))
          .slice(0, 12)
      : base.aiLessons;

    const preTradeRejectLogs: CaiPreTradeRejectLog[] = Array.isArray(input.preTradeRejectLogs)
      ? input.preTradeRejectLogs
          .filter(
            (r): r is CaiPreTradeRejectLog =>
              Boolean(r && typeof r.id === 'string' && typeof r.mint === 'string' && typeof r.reason === 'string')
          )
          .map((r) => ({
            id: r.id.slice(0, 80),
            mint: r.mint.slice(0, 64),
            symbol: String(r.symbol || '').slice(0, 32),
            score: typeof r.score === 'number' && Number.isFinite(r.score) ? Math.round(r.score) : 0,
            reason: r.reason.trim().slice(0, 200),
            decidedAt: String(r.decidedAt || new Date().toISOString()).slice(0, 64),
          }))
          .slice(0, 15)
      : base.preTradeRejectLogs;

    const stats = input.preTradeGateStats;
    const preTradeGateStats =
      stats && typeof stats === 'object'
        ? {
            checked: typeof stats.checked === 'number' && stats.checked >= 0 ? Math.round(stats.checked) : 0,
            approved: typeof stats.approved === 'number' && stats.approved >= 0 ? Math.round(stats.approved) : 0,
            rejected: typeof stats.rejected === 'number' && stats.rejected >= 0 ? Math.round(stats.rejected) : 0,
            fallback: typeof stats.fallback === 'number' && stats.fallback >= 0 ? Math.round(stats.fallback) : 0,
          }
        : base.preTradeGateStats;

    return {
      modelVersion:
        typeof input.modelVersion === 'number' && Number.isFinite(input.modelVersion)
          ? Math.max(0, Math.round(input.modelVersion))
          : base.modelVersion,
      trainedAt: typeof input.trainedAt === 'string' ? input.trainedAt.slice(0, 64) : base.trainedAt,
      trainedTradesCount:
        typeof input.trainedTradesCount === 'number' && Number.isFinite(input.trainedTradesCount)
          ? Math.max(0, Math.round(input.trainedTradesCount))
          : base.trainedTradesCount,
      regimeCutoffIso:
        typeof input.regimeCutoffIso === 'string' && input.regimeCutoffIso.length > 0
          ? input.regimeCutoffIso.slice(0, 64)
          : base.regimeCutoffIso,
      dimensionMultipliers: Object.keys(multipliers).length > 0 ? multipliers : base.dimensionMultipliers,
      aiBlockedCombos,
      aiLessons,
      lastAutoCalibratedMinScore:
        typeof input.lastAutoCalibratedMinScore === 'number' &&
        Number.isFinite(input.lastAutoCalibratedMinScore)
          ? Math.min(85, Math.max(40, Math.round(input.lastAutoCalibratedMinScore)))
          : base.lastAutoCalibratedMinScore,
      lastBreakEvenWinPct:
        typeof input.lastBreakEvenWinPct === 'number' && Number.isFinite(input.lastBreakEvenWinPct)
          ? Math.min(95, Math.max(5, Math.round(input.lastBreakEvenWinPct)))
          : base.lastBreakEvenWinPct,
      lastAiLearnAt:
        typeof input.lastAiLearnAt === 'string' ? input.lastAiLearnAt.slice(0, 64) : base.lastAiLearnAt,
      lastAiLearnError:
        typeof input.lastAiLearnError === 'string'
          ? input.lastAiLearnError.slice(0, 200)
          : input.lastAiLearnError === null
            ? null
            : base.lastAiLearnError,
      preTradeGateStats,
      preTradeRejectLogs,
    };
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const raw = fs.readFileSync(this.persistPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedCaiState>;
      if (parsed.config && typeof parsed.config === 'object') {
        this.config = this.sanitizeConfig(parsed.config, this.config);
      }
      if (parsed.memory && typeof parsed.memory === 'object') {
        this.memory = this.sanitizeMemory(parsed.memory, this.memory);
        this.hasPersistedMemory = true;
      }
      if (Array.isArray(parsed.calls)) {
        this.calls = parsed.calls
          .filter(
            (c): c is CaiCallEvent => Boolean(c && typeof c.id === 'string' && typeof c.mint === 'string')
          )
          .map((c) => ({
            ...c,
            debotUrl: `https://debot.ai/token/solana/${c.mint}`,
          }));
        for (const c of this.calls) {
          if (c.outcomeStatus === 'open') {
            this.lastCheckedMsByCallId.set(c.id, Date.parse(c.calledAt) || Date.now());
          }
        }
      }
    } catch {
      // Ignore corrupt file and start clean
    }
  }

  private saveToDisk(): void {
    try {
      const dir = path.dirname(this.persistPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const payload: PersistedCaiState = {
        config: this.config,
        calls: this.calls.slice(0, 300),
        memory: this.memory,
      };
      const tmpPath = `${this.persistPath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.persistPath);
      this.hasPersistedMemory = true;
    } catch {
      // Non-fatal persistence error
    }
  }

  private sanitizeConfig(input: Partial<CaiConfig>, base: CaiConfig): CaiConfig {
    return {
      enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
      minScore:
        typeof input.minScore === 'number' && Number.isFinite(input.minScore)
          ? Math.min(85, Math.max(40, Math.round(input.minScore)))
          : base.minScore,
      autoRetrainOnClose:
        typeof input.autoRetrainOnClose === 'boolean'
          ? input.autoRetrainOnClose
          : base.autoRetrainOnClose,
      autoCalibrateOnRetrain:
        typeof input.autoCalibrateOnRetrain === 'boolean'
          ? input.autoCalibrateOnRetrain
          : base.autoCalibrateOnRetrain ?? true,
      preTradeAiGate:
        typeof input.preTradeAiGate === 'boolean'
          ? input.preTradeAiGate
          : base.preTradeAiGate ?? true,
    };
  }

  // True mathematical break-even including round-trip slippage fee
  public getBreakEvenWinProb(): number {
    const slLoss = Math.max(1, this.stopLossPct + this.slippageFeePct);
    const tpGain = Math.max(0.5, this.takeProfitPct - this.slippageFeePct);
    return clampProb(slLoss / (slLoss + tpGain));
  }

  public getConfig(): CaiConfig {
    return { ...this.config };
  }

  public getLongTermMemory(): CaiLongTermMemory {
    return {
      ...this.memory,
      dimensionMultipliers: { ...this.memory.dimensionMultipliers },
      aiBlockedCombos: [...this.memory.aiBlockedCombos],
      aiLessons: [...this.memory.aiLessons],
      preTradeGateStats: { ...this.memory.preTradeGateStats },
      preTradeRejectLogs: [...this.memory.preTradeRejectLogs],
    };
  }

  public updateConfig(
    patch: Partial<CaiConfig>,
    positions: PaperTradePosition[]
  ): CaiSnapshot {
    this.config = this.sanitizeConfig(patch, this.config);
    this.saveToDisk();
    this.recomputeBacktest(positions);
    return this.getSnapshot();
  }

  public syncTradeParams(params: {
    stopLossPct?: number;
    takeProfitPct?: number;
    slippageFeePct?: number;
    buyAmountSol?: number;
    maxHoldHours?: number;
  }): void {
    if (typeof params.stopLossPct === 'number' && Number.isFinite(params.stopLossPct) && params.stopLossPct > 0) {
      this.stopLossPct = params.stopLossPct;
    }
    if (typeof params.takeProfitPct === 'number' && Number.isFinite(params.takeProfitPct) && params.takeProfitPct > 0) {
      this.takeProfitPct = params.takeProfitPct;
    }
    if (typeof params.slippageFeePct === 'number' && Number.isFinite(params.slippageFeePct) && params.slippageFeePct >= 0) {
      this.slippageFeePct = params.slippageFeePct;
    }
    if (typeof params.buyAmountSol === 'number' && Number.isFinite(params.buyAmountSol) && params.buyAmountSol > 0) {
      this.buyAmountSol = params.buyAmountSol;
    }
    if (typeof params.maxHoldHours === 'number' && Number.isFinite(params.maxHoldHours) && params.maxHoldHours > 0) {
      this.maxHoldHours = params.maxHoldHours;
    }
    this.memory.lastBreakEvenWinPct = Math.round(this.getBreakEvenWinProb() * 100);
  }

  public getOpenMints(): string[] {
    const mints = new Set<string>();
    for (const c of this.calls) {
      if (c.outcomeStatus === 'open') mints.add(c.mint);
    }
    return Array.from(mints);
  }

  public isModelReady(): boolean {
    return this.memory.trainedTradesCount >= MIN_TRAIN_TRADES;
  }

  private recordCallClosed(callEv: CaiCallEvent, closedAtMs: number): void {
    const prev = this.lastClosedInfoByMint.get(callEv.mint);
    if (!prev || closedAtMs >= prev.closedAtMs) {
      this.lastClosedInfoByMint.set(callEv.mint, {
        closedAtMs,
        status: callEv.outcomeStatus,
        netPnlSol: callEv.netPnlSol,
      });
    }
  }

  private checkCallReentry(
    tok: MonitoredToken,
    _evalScore: number,
    nowMs: number
  ): { allowed: boolean; earlyUnlocked: boolean } {
    if (this.calls.some((c) => c.mint === tok.mint && c.outcomeStatus === 'open')) {
      return { allowed: false, earlyUnlocked: false };
    }

    const closedForMint = this.calls.filter(
      (c) => c.mint === tok.mint && c.outcomeStatus !== 'open'
    );
    if (closedForMint.length === 0) {
      return { allowed: true, earlyUnlocked: false };
    }

    const slCount24h = closedForMint.filter((c) => {
      if (c.outcomeStatus !== 'sl_hit') return false;
      const ms = Date.parse(c.calledAt) || 0;
      return nowMs - ms < 24 * 3_600_000;
    }).length;
    if (slCount24h >= MAX_SL_PER_24H) {
      return { allowed: false, earlyUnlocked: false };
    }

    let latestClosed = closedForMint[0];
    let latestCallMs = Date.parse(latestClosed.calledAt) || 0;
    for (const c of closedForMint) {
      const ms = Date.parse(c.calledAt) || 0;
      if (ms > latestCallMs) {
        latestCallMs = ms;
        latestClosed = c;
      }
    }

    const memClosed = this.lastClosedInfoByMint.get(tok.mint);
    const closedAtMs =
      memClosed && memClosed.closedAtMs >= latestCallMs ? memClosed.closedAtMs : latestCallMs;
    const elapsedMs = Math.max(0, nowMs - closedAtMs);
    const wasProfit =
      latestClosed.outcomeStatus === 'tp_hit' ||
      (latestClosed.outcomeStatus === 'manual_closed' && latestClosed.netPnlSol > 0);

    if (wasProfit) {
      return {
        allowed: elapsedMs >= TP_REENTRY_COOLDOWN_MS,
        earlyUnlocked: false,
      };
    }

    // Strict 24h lock after SL (early SL unlock disabled after 25 repeat trades lost 1.872 SOL at 16% WR)
    return {
      allowed: elapsedMs >= SL_REENTRY_COOLDOWN_MS,
      earlyUnlocked: false,
    };
  }

  private computeAutoCalibratedMinScore(positions: PaperTradePosition[]): number | null {
    const decided = positions.filter((p) => p.status === 'tp_hit' || p.status === 'sl_hit');
    if (decided.length < 12) return null;

    const nowMs = Date.now();
    const minSample = Math.max(3, Math.floor(decided.length * 0.12));
    const cutoffMs = Date.parse(this.memory.regimeCutoffIso) || nowMs;
    const candidates = [52, 54, 56, 58, 60, 62, 64];

    // Precompute LOO scores for every decided trade once
    const sortedChrono = [...decided].sort(
      (a, b) => (Date.parse(a.openedAt) || 0) - (Date.parse(b.openedAt) || 0)
    );
    const mintSeenCount = new Map<string, number>();
    const evaluated: Array<{
      score: number;
      isWin: boolean;
      pnlSol: number;
      weight: number;
    }> = [];

    for (const pos of sortedChrono) {
      const occ = mintSeenCount.get(pos.mint) ?? 0;
      mintSeenCount.set(pos.mint, occ + 1);
      const repeatFactor = occ === 0 ? 1.0 : occ === 1 ? 0.55 : 0.25;
      const closedIso = pos.closedAt || pos.openedAt;
      const closedMs = Date.parse(closedIso) || nowMs;
      const legacyFactor = closedMs < cutoffMs ? LEGACY_REGIME_WEIGHT : 1.0;
      const outOfBand =
        pos.entryMc > 0 && (pos.entryMc < 60_000 || pos.entryMc > 180_000)
          ? OUT_OF_BAND_MC_WEIGHT
          : 1.0;
      const tw = Math.max(0.05, computeTimeWeight(closedIso, nowMs) * repeatFactor * legacyFactor * outOfBand);

      const fv = extractFeatureVector({
        mc: pos.entryMc,
        lp: pos.entryLp,
        holders: pos.entryHolders,
        ageMinutes: pos.entryAgeMinutes,
        priceChange5m: pos.entryPriceChange5m ?? null,
        buySellRatio: pos.entryBuySellRatio ?? null,
        interactions: pos.interactions,
        gmgnSmartMoneyCount: pos.gmgnSmartMoneyCount,
        gmgnKolCount: pos.gmgnKolCount,
        gmgnBundlerRate: pos.gmgnBundlerRate,
        caller: pos.caller,
      });
      const isWin = pos.status === 'tp_hit';
      const evalRes = this.evaluateVector(fv, { isWin, timeWeight: tw });
      evaluated.push({
        score: evalRes.score,
        isWin,
        pnlSol: pos.netPnlSol,
        weight: tw,
      });
    }

    let bestThreshold: number | null = null;
    let bestObjective = -Infinity;

    for (const th of candidates) {
      const picked = evaluated.filter((e) => e.score >= th);
      if (picked.length < minSample) continue;

      let wWin = 0;
      let wTot = 0;
      let wPnl = 0;
      for (const p of picked) {
        wTot += p.weight;
        if (p.isWin) wWin += p.weight;
        wPnl += p.pnlSol * p.weight;
      }
      if (wTot <= 0) continue;
      const wr = wWin / wTot;
      const avgPnl = wPnl / wTot;
      const objective = avgPnl * Math.sqrt(picked.length) + (wr - this.baselineWinRate) * 2.5;
      if (objective > bestObjective) {
        bestObjective = objective;
        bestThreshold = th;
      }
    }

    if (bestThreshold === null && evaluated.length >= 6) {
      const descScores = evaluated.map((e) => e.score).sort((a, b) => b - a);
      const targetIdx = Math.min(descScores.length - 1, Math.max(2, Math.floor(descScores.length * 0.2)));
      bestThreshold = Math.min(62, Math.max(MIN_LIVE_SCORE_FLOOR, descScores[targetIdx]));
    }

    return bestThreshold;
  }

  public retrain(
    positions: PaperTradePosition[],
    stopLossPct = 10,
    takeProfitPct = 20,
    slippageFeePct = this.slippageFeePct,
    buyAmountSol = this.buyAmountSol,
    maxHoldHours = this.maxHoldHours,
    options?: { bumpVersion?: boolean; skipAutoCalibrate?: boolean }
  ): CaiSnapshot {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    this.syncTradeParams({
      stopLossPct,
      takeProfitPct,
      slippageFeePct,
      buyAmountSol,
      maxHoldHours,
    });

    const decided = positions.filter((p) => p.status === 'tp_hit' || p.status === 'sl_hit');
    const tpTotal = decided.filter((p) => p.status === 'tp_hit').length;
    const slTotal = decided.length - tpTotal;

    // Scrub stale pre-reset calls older than the earliest active paper_trade by >5m
    if (positions.length > 0 && this.calls.length > 0) {
      let earliestPaperMs = Infinity;
      for (const p of positions) {
        const ms = Date.parse(p.openedAt);
        if (Number.isFinite(ms) && ms > 0 && ms < earliestPaperMs) {
          earliestPaperMs = ms;
        }
      }
      if (Number.isFinite(earliestPaperMs)) {
        const cutoffStaleMs = earliestPaperMs - 5 * 60_000;
        const activeMints = new Set(positions.map((p) => p.mint));
        const filteredCalls = this.calls.filter((c) => {
          const callMs = Date.parse(c.calledAt) || 0;
          if (callMs >= cutoffStaleMs) return true;
          return activeMints.has(c.mint) && c.outcomeStatus === 'open';
        });
        if (filteredCalls.length !== this.calls.length) {
          this.calls = filteredCalls;
        }
      }
    }

    // On first initialization of persistent memory with an existing legacy sample, mark cutoff now
    // so legacy trades automatically fade down (0.35x) without wiping historical knowledge.
    if (!this.hasPersistedMemory && decided.length >= 20) {
      this.memory.regimeCutoffIso = nowIso;
    }

    const prevTradesCount = this.memory.trainedTradesCount;
    const shouldBump =
      options?.bumpVersion !== undefined
        ? options.bumpVersion
        : decided.length !== prevTradesCount || this.memory.modelVersion === 0;

    const cutoffMs = Date.parse(this.memory.regimeCutoffIso) || nowMs;
    const postCutoffDecided = decided.filter(
      (p) => (Date.parse(p.closedAt || p.openedAt) || 0) >= cutoffMs
    );
    const postCutoffTp = postCutoffDecided.filter((p) => p.status === 'tp_hit').length;

    this.memory.trainedTradesCount = decided.length;
    this.baselineWinRate =
      postCutoffDecided.length >= 10
        ? postCutoffTp / postCutoffDecided.length
        : decided.length > 0
          ? clampProb(((tpTotal / decided.length) + PRIOR_WIN_RATE) / 2)
          : 0.35;
    if (shouldBump) {
      this.memory.modelVersion += 1;
    }
    this.memory.trainedAt = nowIso;
    this.memory.lastBreakEvenWinPct = Math.round(this.getBreakEvenWinProb() * 100);
    if (decided.length < MIN_SHADOW_WARMUP_TRADES && this.config.autoCalibrateOnRetrain !== false) {
      this.config.minScore = Math.max(MIN_LIVE_SCORE_FLOOR, Math.min(this.config.minScore, MIN_LIVE_SCORE_FLOOR));
    }

    const nextDimStats = new Map<string, Map<string, BucketStats>>();
    const nextCallerStats = new Map<string, BucketStats>();
    const rawDimAccum = new Map<
      string,
      Map<string, { tp: number; sl: number; wTp: number; wSl: number; pnlSol: number }>
    >();
    const rawCallerAccum = new Map<
      string,
      { tp: number; sl: number; wTp: number; wSl: number; pnlSol: number }
    >();

    let totalWTp = 0;
    let totalWSl = 0;

    // Sort chronologically so repeat entries get progressively lower training weight
    const sortedChrono = [...decided].sort(
      (a, b) => (Date.parse(a.openedAt) || 0) - (Date.parse(b.openedAt) || 0)
    );
    const mintSeenCount = new Map<string, number>();

    for (const pos of sortedChrono) {
      const occ = mintSeenCount.get(pos.mint) ?? 0;
      mintSeenCount.set(pos.mint, occ + 1);
      const repeatFactor = occ === 0 ? 1.0 : occ === 1 ? 0.55 : 0.25;
      const closedIso = pos.closedAt || pos.openedAt;
      const closedMs = Date.parse(closedIso) || nowMs;
      const legacyFactor = closedMs < cutoffMs ? LEGACY_REGIME_WEIGHT : 1.0;
      const outOfBand =
        pos.entryMc > 0 && (pos.entryMc < 60_000 || pos.entryMc > 180_000)
          ? OUT_OF_BAND_MC_WEIGHT
          : 1.0;

      const tw = Math.max(
        0.05,
        computeTimeWeight(closedIso, nowMs) * repeatFactor * legacyFactor * outOfBand
      );
      const isWin = pos.status === 'tp_hit';
      if (isWin) totalWTp += tw;
      else totalWSl += tw;

      const fv = extractFeatureVector({
        mc: pos.entryMc,
        lp: pos.entryLp,
        holders: pos.entryHolders,
        ageMinutes: pos.entryAgeMinutes,
        priceChange5m: pos.entryPriceChange5m ?? null,
        buySellRatio: pos.entryBuySellRatio ?? null,
        interactions: pos.interactions,
        gmgnSmartMoneyCount: pos.gmgnSmartMoneyCount,
        gmgnKolCount: pos.gmgnKolCount,
        gmgnBundlerRate: pos.gmgnBundlerRate,
        caller: pos.caller,
      });

      for (const dim of CAI_DIMENSIONS) {
        const bKey = fv[dim.id];
        if (!bKey) continue;

        let dimMap = rawDimAccum.get(dim.id);
        if (!dimMap) {
          dimMap = new Map();
          rawDimAccum.set(dim.id, dimMap);
        }
        const curr = dimMap.get(bKey) ?? { tp: 0, sl: 0, wTp: 0, wSl: 0, pnlSol: 0 };
        if (isWin) {
          curr.tp += 1;
          curr.wTp += tw;
        } else {
          curr.sl += 1;
          curr.wSl += tw;
        }
        curr.pnlSol += pos.netPnlSol;
        dimMap.set(bKey, curr);
      }

      if (fv.callerKey !== 'unknown') {
        const cCurr = rawCallerAccum.get(fv.callerKey) ?? {
          tp: 0,
          sl: 0,
          wTp: 0,
          wSl: 0,
          pnlSol: 0,
        };
        if (isWin) {
          cCurr.tp += 1;
          cCurr.wTp += tw;
        } else {
          cCurr.sl += 1;
          cCurr.wSl += tw;
        }
        cCurr.pnlSol += pos.netPnlSol;
        rawCallerAccum.set(fv.callerKey, cCurr);
      }
    }

    // Closed-loop self-feedback from CAI's own settled live calls (only after warm-up >= 20 trades)
    for (const c of decided.length >= MIN_SHADOW_WARMUP_TRADES ? this.calls : []) {
      if (c.outcomeStatus !== 'tp_hit' && c.outcomeStatus !== 'sl_hit') continue;
      const callMs = Date.parse(c.calledAt) || nowMs;
      const legacyCallFactor = callMs < cutoffMs ? 0.5 : 1.0;
      const fbWeight = Math.max(
        0.08,
        computeTimeWeight(c.calledAt, nowMs) * CAI_SELF_FEEDBACK_WEIGHT * legacyCallFactor
      );
      const isWin = c.outcomeStatus === 'tp_hit';
      if (isWin) totalWTp += fbWeight * 0.5;
      else totalWSl += fbWeight * 0.5;

      const fv = extractFeatureVector({
        mc: c.entryMc,
        lp: c.entryLp,
        holders: c.entryHolders,
        ageMinutes: c.entryAgeMinutes,
        priceChange5m: c.entryPriceChange5m ?? null,
        buySellRatio: c.entryBuySellRatio ?? null,
        interactions: c.interactions,
        gmgnSmartMoneyCount: c.gmgnSmartMoneyCount,
        gmgnKolCount: c.gmgnKolCount,
        gmgnBundlerRate: c.gmgnBundlerRate,
        caller: c.caller,
      });

      for (const dim of CAI_DIMENSIONS) {
        const bKey = fv[dim.id];
        if (!bKey) continue;
        let dimMap = rawDimAccum.get(dim.id);
        if (!dimMap) {
          dimMap = new Map();
          rawDimAccum.set(dim.id, dimMap);
        }
        const curr = dimMap.get(bKey) ?? { tp: 0, sl: 0, wTp: 0, wSl: 0, pnlSol: 0 };
        if (isWin) curr.wTp += fbWeight;
        else curr.wSl += fbWeight;
        dimMap.set(bKey, curr);
      }

      if (fv.callerKey !== 'unknown') {
        const cCurr = rawCallerAccum.get(fv.callerKey) ?? {
          tp: 0,
          sl: 0,
          wTp: 0,
          wSl: 0,
          pnlSol: 0,
        };
        if (isWin) cCurr.wTp += fbWeight;
        else cCurr.wSl += fbWeight;
        rawCallerAccum.set(fv.callerKey, cCurr);
      }
    }

    this.weightedTotalTp = totalWTp;
    this.weightedTotalSl = totalWSl;
    const totalW = totalWTp + totalWSl;
    const effectivePriorWr = Math.min(PRIOR_WIN_RATE, Math.max(0.18, this.baselineWinRate + 0.04));
    this.weightedBaselineWinRate =
      clampProb((totalWTp + PRIOR_PSEUDO_COUNT * effectivePriorWr) / (totalW + PRIOR_PSEUDO_COUNT));
    const baselineLogit = logit(this.weightedBaselineWinRate);

    const patterns: CaiDistilledPattern[] = [];

    for (const dim of CAI_DIMENSIONS) {
      const dimAccum = rawDimAccum.get(dim.id) ?? new Map();
      const dimOut = new Map<string, BucketStats>();
      for (const [label, acc] of dimAccum.entries()) {
        const total = acc.tp + acc.sl;
        const wTotal = acc.wTp + acc.wSl;
        const rawWr = total > 0 ? acc.tp / total : this.baselineWinRate;
        const smoothedWr =
          (acc.wTp + SMOOTHING_ALPHA * this.weightedBaselineWinRate) /
          (wTotal + SMOOTHING_ALPHA);
        const deltaLogit = logit(smoothedWr) - baselineLogit;
        const reliability = wTotal / (wTotal + RELIABILITY_K);

        dimOut.set(label, {
          tp: acc.tp,
          sl: acc.sl,
          wTp: acc.wTp,
          wSl: acc.wSl,
          pnlSol: Number(acc.pnlSol.toFixed(3)),
          deltaLogit,
          reliability,
          winRatePct: Math.round(rawWr * 100),
        });

        if (total >= 3) {
          const smoothedLiftPct = Math.round((smoothedWr - this.weightedBaselineWinRate) * 100);
          if (Math.abs(smoothedLiftPct) >= 3 || total >= 6) {
            patterns.push({
              key: `${dim.id}:${label}`,
              dimension: dim.title,
              label,
              kind: smoothedLiftPct >= 0 ? 'win_driver' : 'loss_trap',
              tpCount: acc.tp,
              slCount: acc.sl,
              winRatePct: Math.round(rawWr * 100),
              liftPct: smoothedLiftPct,
              pnlSol: Number(acc.pnlSol.toFixed(3)),
            });
          }
        }
      }
      nextDimStats.set(dim.id, dimOut);
    }

    for (const [handle, acc] of rawCallerAccum.entries()) {
      const total = acc.tp + acc.sl;
      const wTotal = acc.wTp + acc.wSl;
      const rawWr = total > 0 ? acc.tp / total : this.baselineWinRate;
      const smoothedWr =
        (acc.wTp + (SMOOTHING_ALPHA + 2) * this.weightedBaselineWinRate) /
        (wTotal + SMOOTHING_ALPHA + 2);
      const deltaLogit = logit(smoothedWr) - baselineLogit;
      const reliability = wTotal / (wTotal + RELIABILITY_K + 4);

      nextCallerStats.set(handle, {
        tp: acc.tp,
        sl: acc.sl,
        wTp: acc.wTp,
        wSl: acc.wSl,
        pnlSol: Number(acc.pnlSol.toFixed(3)),
        deltaLogit,
        reliability,
        winRatePct: Math.round(rawWr * 100),
      });

      if (total >= 4) {
        const smoothedLiftPct = Math.round((smoothedWr - this.weightedBaselineWinRate) * 100);
        if (Math.abs(smoothedLiftPct) >= 6) {
          patterns.push({
            key: `caller:${handle}`,
            dimension: 'KOL gọi kèo',
            label: `@${handle}`,
            kind: smoothedLiftPct >= 0 ? 'win_driver' : 'loss_trap',
            tpCount: acc.tp,
            slCount: acc.sl,
            winRatePct: Math.round(rawWr * 100),
            liftPct: smoothedLiftPct,
            pnlSol: Number(acc.pnlSol.toFixed(3)),
          });
        }
      }
    }

    this.dimensionStats = nextDimStats;
    this.callerStats = nextCallerStats;
    this.comboStats = computeLearnedComboStats(positions, this.baselineWinRate);
    this.forensics = buildDeepForensics(positions, this.stopLossPct, this.takeProfitPct);

    const winDrivers = patterns
      .filter((p) => p.kind === 'win_driver')
      .sort((a, b) => b.pnlSol - a.pnlSol || b.liftPct - a.liftPct)
      .slice(0, 6);
    const lossTraps = patterns
      .filter((p) => p.kind === 'loss_trap')
      .sort((a, b) => a.pnlSol - b.pnlSol || a.liftPct - b.liftPct)
      .slice(0, 6);
    this.learnedPatterns = [...winDrivers, ...lossTraps];

    // Auto-calibrate minScore from LOO backtest when enabled (never drop below MIN_LIVE_SCORE_FLOOR)
    if (!options?.skipAutoCalibrate) {
      const calibrated = this.computeAutoCalibratedMinScore(positions);
      if (calibrated !== null) {
        const floored = Math.max(MIN_LIVE_SCORE_FLOOR, calibrated);
        this.memory.lastAutoCalibratedMinScore = floored;
        if (this.config.autoCalibrateOnRetrain !== false) {
          this.config.minScore = Math.max(MIN_LIVE_SCORE_FLOOR, floored);
        }
      } else if (this.config.autoCalibrateOnRetrain !== false && this.config.minScore < MIN_LIVE_SCORE_FLOOR) {
        this.config.minScore = MIN_LIVE_SCORE_FLOOR;
      }
    } else if (this.config.autoCalibrateOnRetrain !== false && this.config.minScore < MIN_LIVE_SCORE_FLOOR) {
      this.config.minScore = MIN_LIVE_SCORE_FLOOR;
    }

    this.recomputeBacktest(positions, slTotal, tpTotal);
    this.saveToDisk();
    return this.getSnapshot();
  }

  public applyGeminiBrainUpdate(
    patch: GeminiBrainPatch | null,
    positions: PaperTradePosition[],
    meta?: { error?: string | null }
  ): CaiSnapshot {
    const nowIso = new Date().toISOString();
    if (meta?.error) {
      this.memory.lastAiLearnError = meta.error.slice(0, 200);
      this.saveToDisk();
      return this.getSnapshot();
    }
    if (!patch) return this.getSnapshot();

    this.memory.lastAiLearnAt = nowIso;
    this.memory.lastAiLearnError = null;

    const validDims = new Set<string>(CAI_DIMENSIONS.map((d) => d.id));
    const appliedNotes: string[] = [];

    if (Array.isArray(patch.dimensionAdjustments)) {
      for (const adj of patch.dimensionAdjustments.slice(0, 5)) {
        if (!adj || !validDims.has(adj.dimensionId)) continue;
        if (typeof adj.multiplier !== 'number' || !Number.isFinite(adj.multiplier)) continue;
        const minMult = CORE_QUALITY_DIM_IDS.has(adj.dimensionId) ? 0.85 : 0.5;
        const clamped = Number(Math.min(1.6, Math.max(minMult, adj.multiplier)).toFixed(2));
        this.memory.dimensionMultipliers[adj.dimensionId] = clamped;
        const dimTitle = CAI_DIMENSIONS.find((d) => d.id === adj.dimensionId)?.title || adj.dimensionId;
        appliedNotes.push(`${dimTitle} x${clamped}`);
      }
    }

    if (Array.isArray(patch.trapComboKeysToPenalize)) {
      const knownKeys = new Set(this.comboStats.keys());
      const validBlocked = patch.trapComboKeysToPenalize
        .filter((k) => typeof k === 'string' && knownKeys.has(k))
        .slice(0, 8);
      if (validBlocked.length > 0) {
        this.memory.aiBlockedCombos = Array.from(
          new Set([...validBlocked, ...this.memory.aiBlockedCombos])
        ).slice(0, 10);
        appliedNotes.push(`Chặn ${validBlocked.length} bẫy 2D`);
      }
    }

    // Recompute weights & run LOO auto-calibration with Gemini's updated multipliers
    this.retrain(
      positions,
      this.stopLossPct,
      this.takeProfitPct,
      this.slippageFeePct,
      this.buyAmountSol,
      this.maxHoldHours,
      { bumpVersion: false }
    );

    // Blend Gemini's recommendedMinScore cautiously only after warm-up (>=20 settled trades),
    // and never push minScore into a 0-pick deadlock relative to LOO backtest
    const settledCount = positions.filter((p) => p.status === 'tp_hit' || p.status === 'sl_hit').length;
    if (
      settledCount >= MIN_SHADOW_WARMUP_TRADES &&
      this.config.autoCalibrateOnRetrain !== false &&
      typeof patch.recommendedMinScore === 'number' &&
      Number.isFinite(patch.recommendedMinScore)
    ) {
      const gemScore = Math.min(68, Math.max(MIN_LIVE_SCORE_FLOOR, Math.round(patch.recommendedMinScore)));
      const looScore = Math.max(
        MIN_LIVE_SCORE_FLOOR,
        this.memory.lastAutoCalibratedMinScore ?? this.config.minScore
      );
      let blended = Math.round((looScore + gemScore * 2) / 3);
      if (this.backtest.caiPickedCount === 0 && looScore < blended) {
        blended = Math.min(60, looScore);
      }
      this.config.minScore = Math.min(68, Math.max(MIN_LIVE_SCORE_FLOOR, blended));
      this.memory.lastAutoCalibratedMinScore = this.config.minScore;
      appliedNotes.push(`Ngưỡng ${this.config.minScore}đ`);
      this.recomputeBacktest(positions);
    }

    if (patch.lessonSummary && patch.lessonSummary.trim().length > 0) {
      const nextSummary = patch.lessonSummary.trim().slice(0, 220);
      const nextNote = appliedNotes.join(' · ').slice(0, 200) || 'Cập nhật trọng số cân bằng';
      const topLesson = this.memory.aiLessons[0];
      const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
      const isDuplicateTop =
        Boolean(topLesson) &&
        topLesson.modelVersion === this.memory.modelVersion &&
        norm(topLesson.summary) === norm(nextSummary);

      if (isDuplicateTop && topLesson) {
        topLesson.createdAt = nowIso;
        topLesson.adjustmentNote = nextNote;
      } else {
        const lesson: CaiLessonEntry = {
          id: `lesson-${Date.now()}`,
          createdAt: nowIso,
          modelVersion: this.memory.modelVersion,
          summary: nextSummary,
          adjustmentNote: nextNote,
        };
        this.memory.aiLessons = [lesson, ...this.memory.aiLessons].slice(0, 12);
      }
    }

    this.saveToDisk();
    return this.getSnapshot();
  }

  private evaluateVector(
    fv: FeatureVector,
    leaveOut?: { isWin: boolean; timeWeight: number }
  ): CaiEvaluation {
    if (this.memory.trainedTradesCount < MIN_TRAIN_TRADES) {
      return {
        score: 50,
        winProbPct: Math.round(this.baselineWinRate * 100),
        verdict: 'watchlist',
        matchedReasons: ['Đang tích lũy thêm dữ liệu đóng lệnh để CAI hoàn thiện trọng số.'],
        riskFlags: [],
        factors: [],
      };
    }

    const looWTp = leaveOut
      ? Math.max(0, this.weightedTotalTp - (leaveOut.isWin ? leaveOut.timeWeight : 0))
      : this.weightedTotalTp;
    const looWSl = leaveOut
      ? Math.max(0, this.weightedTotalSl - (!leaveOut.isWin ? leaveOut.timeWeight : 0))
      : this.weightedTotalSl;
    const looTotalW = looWTp + looWSl;
    const effectivePriorWr = Math.min(PRIOR_WIN_RATE, Math.max(0.18, this.baselineWinRate + 0.04));
    const baseWr =
      clampProb((looWTp + PRIOR_PSEUDO_COUNT * effectivePriorWr) / (looTotalW + PRIOR_PSEUDO_COUNT));
    const baseLogit = logit(baseWr);

    let rawLogitSum = 0;
    const factors: CaiFactorContribution[] = [];

    for (const dim of CAI_DIMENSIONS) {
      const bucket = fv[dim.id];
      if (!bucket) continue;
      const stats = this.dimensionStats.get(dim.id)?.get(bucket);
      if (!stats) continue;

      let tp = stats.tp;
      let sl = stats.sl;
      let wTp = stats.wTp;
      let wSl = stats.wSl;
      let deltaLogit = stats.deltaLogit;
      let reliability = stats.reliability;

      if (leaveOut) {
        tp = Math.max(0, tp - (leaveOut.isWin ? 1 : 0));
        sl = Math.max(0, sl - (!leaveOut.isWin ? 1 : 0));
        wTp = Math.max(0, wTp - (leaveOut.isWin ? leaveOut.timeWeight : 0));
        wSl = Math.max(0, wSl - (!leaveOut.isWin ? leaveOut.timeWeight : 0));
        const wTot = wTp + wSl;
        if (wTot <= 0 && tp + sl <= 0) continue;
        const smoothedWr = (wTp + SMOOTHING_ALPHA * baseWr) / (wTot + SMOOTHING_ALPHA);
        deltaLogit = logit(smoothedWr) - baseLogit;
        reliability = wTot / (wTot + RELIABILITY_K);
      }

      const total = tp + sl;
      if (total <= 0) continue;

      const aiMultiplier = this.memory.dimensionMultipliers[dim.id] ?? 1.0;
      const contribution = dim.weight * aiMultiplier * reliability * deltaLogit;
      rawLogitSum += contribution;

      factors.push({
        feature: dim.title,
        bucket,
        impact: Number((contribution * NB_CORRELATION_DAMPING * SCORE_LOGIT_SCALE).toFixed(1)),
        sampleTp: tp,
        sampleSl: sl,
        winRatePct: Math.round((tp / total) * 100),
      });
    }

    if (fv.callerKey !== 'unknown') {
      const cStats = this.callerStats.get(fv.callerKey);
      if (cStats) {
        let tp = cStats.tp;
        let sl = cStats.sl;
        let wTp = cStats.wTp;
        let wSl = cStats.wSl;
        let deltaLogit = cStats.deltaLogit;
        let reliability = cStats.reliability;

        if (leaveOut) {
          tp = Math.max(0, tp - (leaveOut.isWin ? 1 : 0));
          sl = Math.max(0, sl - (!leaveOut.isWin ? 1 : 0));
          wTp = Math.max(0, wTp - (leaveOut.isWin ? leaveOut.timeWeight : 0));
          wSl = Math.max(0, wSl - (!leaveOut.isWin ? leaveOut.timeWeight : 0));
          const wTot = wTp + wSl;
          const smoothedWr =
            (wTp + (SMOOTHING_ALPHA + 2) * baseWr) / (wTot + SMOOTHING_ALPHA + 2);
          deltaLogit = logit(smoothedWr) - baseLogit;
          reliability = wTot / (wTot + RELIABILITY_K + 4);
        }

        const tot = tp + sl;
        if (tot >= 4) {
          const contribution = CALLER_WEIGHT * reliability * deltaLogit;
          rawLogitSum += contribution;
          factors.push({
            feature: 'KOL gọi kèo',
            bucket: `@${fv.callerKey}`,
            impact: Number(
              (contribution * NB_CORRELATION_DAMPING * SCORE_LOGIT_SCALE).toFixed(1)
            ),
            sampleTp: tp,
            sampleSl: sl,
            winRatePct: Math.round((tp / tot) * 100),
          });
        }
      }
    }

    const matchedCombos: Array<{
      key: string;
      label: string;
      tp: number;
      sl: number;
      winRatePct: number;
      deltaLogit: number;
      reliability: number;
    }> = [];

    const unweightedBaseLogit = logit(this.baselineWinRate);
    for (const cKey of fv.comboKeys) {
      const st = this.comboStats.get(cKey);
      if (!st) continue;

      let tp = st.tp;
      let sl = st.sl;
      let reliability = st.reliability;
      let deltaLogit: number;

      if (leaveOut) {
        tp = Math.max(0, tp - (leaveOut.isWin ? 1 : 0));
        sl = Math.max(0, sl - (!leaveOut.isWin ? 1 : 0));
        const tot = tp + sl;
        if (tot < 4) continue;
        const smoothedComboWr = (tp + SMOOTHING_ALPHA * baseWr) / (tot + SMOOTHING_ALPHA);
        deltaLogit = logit(smoothedComboWr) - baseLogit;
        reliability = tot / (tot + RELIABILITY_K + 2);
      } else {
        const comboSmoothedWr = clampProb(this.baselineWinRate + st.lift);
        deltaLogit = logit(comboSmoothedWr) - unweightedBaseLogit;
      }

      matchedCombos.push({
        key: cKey,
        label: st.label,
        tp,
        sl,
        winRatePct: tp + sl > 0 ? Math.round((tp / (tp + sl)) * 100) : st.winRatePct,
        deltaLogit,
        reliability,
      });
    }

    matchedCombos.sort(
      (a, b) => Math.abs(b.deltaLogit * b.reliability) - Math.abs(a.deltaLogit * a.reliability)
    );
    for (const combo of matchedCombos.slice(0, 2)) {
      const contribution = COMBO_WEIGHT * combo.reliability * combo.deltaLogit;
      rawLogitSum += contribution;
      factors.push({
        feature: 'Tổ hợp 2D',
        bucket: combo.label,
        impact: Number((contribution * NB_CORRELATION_DAMPING * SCORE_LOGIT_SCALE).toFixed(1)),
        sampleTp: combo.tp,
        sampleSl: combo.sl,
        winRatePct: combo.winRatePct,
      });
    }

    // Apply explicit Gemini AI trap combo penalty from long-term memory + structural toxic trap guard
    const blockedMatch = matchedCombos.find((c) => this.memory.aiBlockedCombos.includes(c.key));
    const isToxicGmgnTrap =
      fv.gmgnKolBucket === 'KOL GMGN < 3' ||
      (fv.gmgnKolBucket === 'KOL GMGN 3–7' &&
        (fv.smartMoneyBucket === 'Smart Money < 15' ||
          fv.smartMoneyBucket === 'Smart Money 15–49'));
    const hasStrongOnChainBacking =
      fv.gmgnKolBucket === 'KOL GMGN ≥ 8' &&
      (fv.smartMoneyBucket === 'Smart Money ≥ 100' || fv.smartMoneyBucket === 'Smart Money 50–99');
    const isLowMcLowKolTrap =
      isToxicGmgnTrap ||
      (fv.mcBucket === 'MC < $60K' && !hasStrongOnChainBacking) ||
      (fv.mcBucket === 'MC $60K–$100K' &&
        (fv.gmgnKolBucket === 'KOL GMGN < 3' || fv.gmgnKolBucket === 'KOL GMGN 3–7'));

    if (blockedMatch) {
      const trapPenalty = -0.55;
      rawLogitSum += trapPenalty;
      factors.push({
        feature: 'Cảnh báo não AI',
        bucket: `Bẫy ${blockedMatch.label}`,
        impact: Number((trapPenalty * NB_CORRELATION_DAMPING * SCORE_LOGIT_SCALE).toFixed(1)),
        sampleTp: blockedMatch.tp,
        sampleSl: blockedMatch.sl,
        winRatePct: blockedMatch.winRatePct,
      });
    }

    const dampedLogitShift = rawLogitSum * NB_CORRELATION_DAMPING;
    const finalLogit = baseLogit + dampedLogitShift;
    const estWinProb = sigmoid(finalLogit);
    const winProbPct = Math.round(estWinProb * 100);

    const breakEvenProb = this.getBreakEvenWinProb();
    const isWarmup = this.memory.trainedTradesCount < MIN_SHADOW_WARMUP_TRADES;
    const bePenalty =
      estWinProb < breakEvenProb
        ? isWarmup
          ? Math.min(3, Math.round((breakEvenProb - estWinProb) * 10))
          : Math.min(8, Math.round((breakEvenProb - estWinProb) * 28))
        : 0;
    let score = Math.max(
      0,
      Math.min(100, Math.round(50 + dampedLogitShift * SCORE_LOGIT_SCALE - bePenalty))
    );
    if (
      (blockedMatch && blockedMatch.winRatePct <= 15 && blockedMatch.tp + blockedMatch.sl >= 8 && !hasStrongOnChainBacking) ||
      isLowMcLowKolTrap
    ) {
      score = Math.min(score, MIN_LIVE_SCORE_FLOOR - 2);
    }

    const sortedPos = [...factors]
      .filter((f) => f.impact >= 0.8)
      .sort((a, b) => b.impact - a.impact)
      .slice(0, 3);
    const sortedNeg = [...factors]
      .filter((f) => f.impact <= -0.8)
      .sort((a, b) => a.impact - b.impact)
      .slice(0, 3);

    const matchedReasons = sortedPos.map(
      (f) => `${f.bucket} (${f.winRatePct}% WR · ${f.sampleTp} TP/${f.sampleSl} SL)`
    );
    const riskFlags = sortedNeg.map(
      (f) => `${f.bucket} (${f.winRatePct}% WR · ${f.sampleTp} TP/${f.sampleSl} SL)`
    );

    if (estWinProb < breakEvenProb) {
      riskFlags.unshift(
        `Xác suất thắng (${winProbPct}%) dưới hòa vốn thực (${Math.round(breakEvenProb * 100)}%)`
      );
    }

    const verdict: CaiEvaluation['verdict'] =
      score >= this.config.minScore
        ? 'cai_call'
        : score >= Math.max(35, this.config.minScore - 8)
          ? 'watchlist'
          : 'skip';

    return {
      score,
      winProbPct,
      verdict,
      matchedReasons,
      riskFlags: riskFlags.slice(0, 3),
      factors: factors.sort((a, b) => Math.abs(b.impact) - Math.abs(a.impact)),
    };
  }

  private recomputeBacktest(
    positions: PaperTradePosition[],
    knownSl?: number,
    knownTp?: number
  ): void {
    const nowMs = Date.now();
    const decided = positions.filter((p) => p.status === 'tp_hit' || p.status === 'sl_hit');
    const baselineTp = knownTp ?? decided.filter((p) => p.status === 'tp_hit').length;
    const baselineSl = knownSl ?? decided.length - baselineTp;
    const baselinePnlSol = Number(
      decided.reduce((acc, p) => acc + p.netPnlSol, 0).toFixed(3)
    );

    let caiTp = 0;
    let caiSl = 0;
    let caiPnl = 0;
    let grossProfit = 0;
    let grossLoss = 0;

    const modelReady = this.memory.trainedTradesCount >= MIN_TRAIN_TRADES;
    if (modelReady) {
      for (const pos of decided) {
        const fv = extractFeatureVector({
          mc: pos.entryMc,
          lp: pos.entryLp,
          holders: pos.entryHolders,
          ageMinutes: pos.entryAgeMinutes,
          priceChange5m: pos.entryPriceChange5m ?? null,
          buySellRatio: pos.entryBuySellRatio ?? null,
          interactions: pos.interactions,
          gmgnSmartMoneyCount: pos.gmgnSmartMoneyCount,
          gmgnKolCount: pos.gmgnKolCount,
          gmgnBundlerRate: pos.gmgnBundlerRate,
          caller: pos.caller,
        });
        const isWin = pos.status === 'tp_hit';
        const tw = computeTimeWeight(pos.closedAt || pos.openedAt, nowMs);
        const evalResult = this.evaluateVector(fv, { isWin, timeWeight: tw });
        if (evalResult.score >= this.config.minScore) {
          if (isWin) caiTp += 1;
          else caiSl += 1;
          caiPnl += pos.netPnlSol;
          if (pos.netPnlSol > 0) grossProfit += pos.netPnlSol;
          else if (pos.netPnlSol < 0) grossLoss += Math.abs(pos.netPnlSol);
        }
      }
    }

    const caiPickedCount = caiTp + caiSl;
    this.backtest = {
      sampleSize: decided.length,
      baselineTp,
      baselineSl,
      baselineWinRatePct:
        decided.length > 0 ? Math.round((baselineTp / decided.length) * 100) : null,
      baselinePnlSol,
      caiPickedCount,
      caiTp,
      caiSl,
      caiWinRatePct:
        caiPickedCount > 0 ? Math.round((caiTp / caiPickedCount) * 100) : null,
      caiPnlSol: Number(caiPnl.toFixed(3)),
      caiProfitFactor:
        grossLoss > 0
          ? Number((grossProfit / grossLoss).toFixed(2))
          : grossProfit > 0
            ? 99.9
            : null,
      avoidedSlCount: modelReady ? Math.max(0, baselineSl - caiSl) : 0,
    };
  }

  public evaluateToken(token: MonitoredToken): CaiEvaluation {
    const bestCall = token.calls.find((c) => c.handle === token.bestCaller) || token.calls[0];
    const buySellRatio = computeTokenBuySellRatio(token);
    const fv = extractFeatureVector({
      mc: token.liveMc,
      lp: token.liveLp ?? null,
      holders: token.holders,
      ageMinutes: token.liveAgeMinutes,
      priceChange5m: token.priceChange5m ?? null,
      buySellRatio,
      interactions: bestCall?.totalInteractions ?? 0,
      gmgnSmartMoneyCount: token.gmgnSmartDegenCount ?? null,
      gmgnKolCount: token.gmgnRenownedCount ?? null,
      gmgnBundlerRate: token.gmgnBundlerRate ?? null,
      caller: token.bestCaller || 'unknown',
    });
    return this.evaluateVector(fv);
  }

  private applyExactTpToCall(callEv: CaiCallEvent): void {
    const tpPct = this.takeProfitPct;
    const netPct = Number((tpPct - this.slippageFeePct).toFixed(2));
    const netSol = Number(((netPct / 100) * this.buyAmountSol).toFixed(4));
    callEv.outcomeStatus = 'tp_hit';
    callEv.currentPriceUsd = Number((callEv.entryPriceUsd * (1 + tpPct / 100)).toFixed(10));
    callEv.currentMc = Number((callEv.entryMc * (1 + tpPct / 100)).toFixed(0));
    callEv.currentChangePct = Number(tpPct.toFixed(2));
    callEv.netPnlSol = netSol;
  }

  private applyExactSlToCall(callEv: CaiCallEvent): void {
    const slPct = this.stopLossPct;
    const netPct = Number((-slPct - this.slippageFeePct).toFixed(2));
    const netSol = Number(((netPct / 100) * this.buyAmountSol).toFixed(4));
    callEv.outcomeStatus = 'sl_hit';
    callEv.currentPriceUsd = Number((callEv.entryPriceUsd * (1 - slPct / 100)).toFixed(10));
    callEv.currentMc = Number((callEv.entryMc * (1 - slPct / 100)).toFixed(0));
    callEv.currentChangePct = Number((-slPct).toFixed(2));
    callEv.netPnlSol = netSol;
  }

  private evaluateOpenCallSpot(
    callEv: CaiCallEvent,
    livePrice: number,
    liveMc: number,
    nowMs: number
  ): { changed: boolean; closed: boolean } {
    if (callEv.outcomeStatus !== 'open' || !(callEv.entryPriceUsd > 0) || !(livePrice > 0)) {
      return { changed: false, closed: false };
    }
    const rawPct = ((livePrice - callEv.entryPriceUsd) / callEv.entryPriceUsd) * 100;
    const roundedRawPct = Number(rawPct.toFixed(2));
    const netPct = Number((rawPct - this.slippageFeePct).toFixed(2));
    const netSol = Number(((netPct / 100) * this.buyAmountSol).toFixed(4));

    const prevPrice = callEv.currentPriceUsd;
    const prevPct = callEv.currentChangePct;
    const prevSol = callEv.netPnlSol;

    callEv.currentPriceUsd = livePrice;
    if (Number.isFinite(liveMc) && liveMc > 0) {
      callEv.currentMc = liveMc;
    }
    callEv.currentChangePct = roundedRawPct;
    callEv.netPnlSol = netSol;
    this.lastCheckedMsByCallId.set(callEv.id, nowMs);

    if (rawPct >= this.takeProfitPct) {
      this.applyExactTpToCall(callEv);
      this.recordCallClosed(callEv, nowMs);
      return { changed: true, closed: true };
    }
    if (rawPct <= -this.stopLossPct) {
      this.applyExactSlToCall(callEv);
      this.recordCallClosed(callEv, nowMs);
      return { changed: true, closed: true };
    }
    const calledMs = Date.parse(callEv.calledAt) || nowMs;
    const ageHours = (nowMs - calledMs) / 3_600_000;
    if (ageHours >= this.maxHoldHours) {
      callEv.outcomeStatus = 'timeout';
      this.recordCallClosed(callEv, nowMs);
      return { changed: true, closed: true };
    }

    const changed =
      Math.abs(prevPrice - livePrice) > 1e-12 ||
      prevPct !== roundedRawPct ||
      Math.abs(prevSol - netSol) > 0.0005;
    return { changed, closed: false };
  }

  public async updateOpenCallsWithBackfill(
    dexPairs: Map<string, DexPair>,
    fetchCandles: (pairAddress: string, aggregateMinutes: 1 | 5) => Promise<GeckoOhlcvCandle[]>
  ): Promise<{ updated: boolean; closedAny: boolean }> {
    let updated = false;
    let closedAny = false;
    const nowMs = Date.now();
    const GAP_THRESHOLD_MS = 120_000;

    for (const callEv of this.calls) {
      if (callEv.outcomeStatus !== 'open') continue;
      const pair = dexPairs.get(callEv.mint);
      const parsedPrice = pair?.priceUsd ? Number.parseFloat(pair.priceUsd) : Number.NaN;
      const livePrice =
        Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : callEv.currentPriceUsd;
      const liveMc = pair?.marketCap ?? pair?.fdv ?? callEv.currentMc;

      const calledMs = Date.parse(callEv.calledAt) || nowMs;
      const lastCheckedMs = this.lastCheckedMsByCallId.get(callEv.id) ?? calledMs;
      const gapMs = Math.max(0, nowMs - lastCheckedMs);

      let handledByCandles = false;
      if (gapMs > GAP_THRESHOLD_MS && pair?.pairAddress && callEv.entryPriceUsd > 0) {
        const aggregateMinutes: 1 | 5 = gapMs > 15 * 3_600_000 ? 5 : 1;
        const candles = await fetchCandles(pair.pairAddress, aggregateMinutes);
        const startScanMs = Math.max(calledMs, lastCheckedMs) - aggregateMinutes * 60_000;
        const maxHoldDeadlineMs = calledMs + this.maxHoldHours * 3_600_000;
        const tpPrice = callEv.entryPriceUsd * (1 + this.takeProfitPct / 100);
        const slPrice = callEv.entryPriceUsd * (1 - this.stopLossPct / 100);

        for (const c of candles) {
          if (c.tsMs < startScanMs) continue;
          const hitTp = c.high >= tpPrice;
          const hitSl = c.low <= slPrice;

          if (hitTp && hitSl) {
            if (c.open <= callEv.entryPriceUsd || c.close < c.open) {
              this.applyExactSlToCall(callEv);
            } else {
              this.applyExactTpToCall(callEv);
            }
            this.recordCallClosed(callEv, nowMs);
            this.lastCheckedMsByCallId.set(callEv.id, nowMs);
            handledByCandles = true;
            closedAny = true;
            updated = true;
            break;
          } else if (hitSl) {
            this.applyExactSlToCall(callEv);
            this.recordCallClosed(callEv, nowMs);
            this.lastCheckedMsByCallId.set(callEv.id, nowMs);
            handledByCandles = true;
            closedAny = true;
            updated = true;
            break;
          } else if (hitTp) {
            this.applyExactTpToCall(callEv);
            this.recordCallClosed(callEv, nowMs);
            this.lastCheckedMsByCallId.set(callEv.id, nowMs);
            handledByCandles = true;
            closedAny = true;
            updated = true;
            break;
          } else if (c.tsMs >= maxHoldDeadlineMs) {
            const closePct = Number(
              (((c.close - callEv.entryPriceUsd) / callEv.entryPriceUsd) * 100).toFixed(2)
            );
            const netPct = Number((closePct - this.slippageFeePct).toFixed(2));
            callEv.outcomeStatus = 'timeout';
            callEv.currentPriceUsd = c.close;
            callEv.currentMc = Number((callEv.entryMc * (1 + closePct / 100)).toFixed(0));
            callEv.currentChangePct = closePct;
            callEv.netPnlSol = Number(((netPct / 100) * this.buyAmountSol).toFixed(4));
            this.recordCallClosed(callEv, nowMs);
            this.lastCheckedMsByCallId.set(callEv.id, nowMs);
            handledByCandles = true;
            closedAny = true;
            updated = true;
            break;
          }
        }
      }

      if (handledByCandles) continue;

      const res = this.evaluateOpenCallSpot(callEv, livePrice, liveMc, nowMs);
      if (res.changed) updated = true;
      if (res.closed) closedAny = true;
    }

    if (updated) {
      this.saveToDisk();
    }
    return { updated, closedAny };
  }

  private openCallInternal(
    tok: MonitoredToken,
    evalResult: CaiEvaluation,
    earlyUnlocked: boolean,
    nowMs: number,
    aiNote?: string | null
  ): CaiCallEvent {
    const bestCall = tok.calls.find((c) => c.handle === tok.bestCaller) || tok.calls[0];
    const debotUrl = `https://debot.ai/token/solana/${tok.mint}`;
    const initNetSol = Number(((-this.slippageFeePct / 100) * this.buyAmountSol).toFixed(4));
    const baseReasons = [...evalResult.matchedReasons];
    if (aiNote && aiNote.trim().length > 0) {
      baseReasons.unshift(`AI Duyệt: ${aiNote.trim().slice(0, 175)}`);
    }
    if (earlyUnlocked) {
      baseReasons.unshift('Phá băng sớm sau SL (hồi + điểm CAI cao)');
    }
    const buySellRatio = computeTokenBuySellRatio(tok);

    const callEv: CaiCallEvent = {
      id: `cai-${tok.mint.slice(0, 6)}-${nowMs}`,
      mint: tok.mint,
      symbol: tok.symbol,
      name: tok.name,
      imageUrl: tok.imageUrl,
      dexUrl: tok.dexUrl,
      debotUrl,
      tweetUrl: bestCall?.tweetUrl || '',
      caller: tok.bestCaller || 'unknown',
      interactions: bestCall?.totalInteractions ?? 0,
      calledAt: new Date(nowMs).toISOString(),
      entryPriceUsd: tok.priceUsd ?? 0,
      entryMc: tok.liveMc ?? 0,
      entryLp: tok.liveLp ?? null,
      entryHolders: tok.holders ?? 0,
      entryAgeMinutes: tok.liveAgeMinutes ?? 0,
      entryPriceChange5m: tok.priceChange5m ?? null,
      entryBuySellRatio: buySellRatio,
      gmgnSmartMoneyCount: tok.gmgnSmartDegenCount ?? null,
      gmgnKolCount: tok.gmgnRenownedCount ?? null,
      gmgnBundlerRate: tok.gmgnBundlerRate ?? null,
      score: evalResult.score,
      winProbPct: evalResult.winProbPct,
      matchedReasons: baseReasons.slice(0, 10),
      riskFlags: evalResult.riskFlags,
      currentPriceUsd: tok.priceUsd ?? 0,
      currentMc: tok.liveMc ?? 0,
      currentChangePct: 0,
      outcomeStatus: 'open',
      netPnlSol: initNetSol,
    };
    this.calls.unshift(callEv);
    if (this.calls.length > 300) this.calls.length = 300;
    this.lastCheckedMsByCallId.set(callEv.id, nowMs);
    return callEv;
  }

  public commitPreTradeDecision(
    tok: MonitoredToken,
    evalResult: CaiEvaluation,
    earlyUnlocked: boolean,
    decision: { approved: boolean; note: string; isFallback?: boolean }
  ): CaiCallEvent | null {
    const nowMs = Date.now();
    this.memory.preTradeGateStats.checked += 1;

    if (decision.isFallback) {
      this.memory.preTradeGateStats.fallback += 1;
    }

    if (!decision.approved) {
      this.memory.preTradeGateStats.rejected += 1;
      const log: CaiPreTradeRejectLog = {
        id: `rej-${tok.mint.slice(0, 6)}-${nowMs}`,
        mint: tok.mint,
        symbol: tok.symbol,
        score: evalResult.score,
        reason: decision.note.trim().slice(0, 200) || 'AI chặn do dấu hiệu rủi ro',
        decidedAt: new Date(nowMs).toISOString(),
      };
      this.memory.preTradeRejectLogs = [log, ...this.memory.preTradeRejectLogs].slice(0, 15);
      this.saveToDisk();
      return null;
    }

    // Re-verify re-entry guard right before opening
    const reentry = this.checkCallReentry(tok, evalResult.score, nowMs);
    if (!reentry.allowed || tok.priceUsd === null || tok.priceUsd <= 0) {
      this.saveToDisk();
      return null;
    }

    if (!decision.isFallback) {
      this.memory.preTradeGateStats.approved += 1;
    }
    const opened = this.openCallInternal(tok, evalResult, earlyUnlocked, nowMs, decision.note);
    this.saveToDisk();
    return opened;
  }

  public syncLiveTokensAndPositions(
    tokens: Iterable<MonitoredToken>,
    _positions: PaperTradePosition[],
    deferPreTradeGate = false
  ): {
    newlyCalled: CaiCallEvent[];
    pendingPreTradeApprovals: PendingPreTradeApproval[];
    updated: boolean;
  } {
    const allTokenByMint = new Map<string, MonitoredToken>();
    const matchedTokens: MonitoredToken[] = [];
    for (const t of tokens) {
      allTokenByMint.set(t.mint, t);
      if (t.gates.overallStatus === 'matched') {
        matchedTokens.push(t);
      }
    }

    const candidates: CaiLiveCandidate[] = [];
    const newlyCalled: CaiCallEvent[] = [];
    const pendingPreTradeApprovals: PendingPreTradeApproval[] = [];
    const nowMs = Date.now();
    let changed = false;

    for (const tok of matchedTokens) {
      const evalResult = this.evaluateToken(tok);
      const bestCall = tok.calls.find((c) => c.handle === tok.bestCaller) || tok.calls[0];
      const debotUrl = `https://debot.ai/token/solana/${tok.mint}`;
      const candidate: CaiLiveCandidate = {
        mint: tok.mint,
        symbol: tok.symbol,
        name: tok.name,
        imageUrl: tok.imageUrl,
        dexUrl: tok.dexUrl,
        debotUrl,
        tweetUrl: bestCall?.tweetUrl || '',
        caller: tok.bestCaller || 'unknown',
        liveMc: tok.liveMc,
        holders: tok.holders,
        ageMinutes: tok.liveAgeMinutes,
        interactions: bestCall?.totalInteractions ?? 0,
        gmgnSmartMoneyCount: tok.gmgnSmartDegenCount ?? null,
        gmgnBundlerRate: tok.gmgnBundlerRate ?? null,
        evaluation: evalResult,
      };
      candidates.push(candidate);

      if (
        this.config.enabled &&
        this.memory.trainedTradesCount >= MIN_SHADOW_WARMUP_TRADES &&
        evalResult.score >= this.config.minScore &&
        tok.priceUsd !== null &&
        tok.priceUsd > 0
      ) {
        const reentry = this.checkCallReentry(tok, evalResult.score, nowMs);
        if (reentry.allowed) {
          if (this.config.preTradeAiGate !== false && deferPreTradeGate) {
            pendingPreTradeApprovals.push({
              token: tok,
              evaluation: evalResult,
              earlyUnlocked: reentry.earlyUnlocked,
            });
          } else {
            const callEv = this.openCallInternal(tok, evalResult, reentry.earlyUnlocked, nowMs);
            newlyCalled.push(callEv);
            changed = true;
          }
        }
      }
    }

    candidates.sort((a, b) => b.evaluation.score - a.evaluation.score);
    this.liveCandidates = candidates;

    for (const c of this.calls) {
      if (c.outcomeStatus !== 'open') continue;
      const liveTok = allTokenByMint.get(c.mint);
      if (liveTok && liveTok.priceUsd && liveTok.priceUsd > 0 && c.entryPriceUsd > 0) {
        const res = this.evaluateOpenCallSpot(
          c,
          liveTok.priceUsd,
          liveTok.liveMc ?? c.currentMc,
          nowMs
        );
        if (res.changed) changed = true;
      }
    }

    if (changed) {
      this.saveToDisk();
    }

    return { newlyCalled, pendingPreTradeApprovals, updated: changed };
  }

  public mergeFromCloud(
    cloudConfig: Partial<CaiConfig> | null | undefined,
    cloudCalls: CaiCallEvent[],
    positions: PaperTradePosition[],
    cloudMemory?: Partial<CaiLongTermMemory> | null
  ): CaiSnapshot {
    if (cloudConfig && typeof cloudConfig === 'object') {
      this.config = this.sanitizeConfig(cloudConfig, this.config);
    }

    if (cloudMemory && typeof cloudMemory === 'object') {
      const sanitizedCloudMem = this.sanitizeMemory(cloudMemory, this.memory);
      const localVer = this.memory.modelVersion;
      const cloudVer = sanitizedCloudMem.modelVersion;
      const localAiTs = Date.parse(this.memory.lastAiLearnAt || '') || 0;
      const cloudAiTs = Date.parse(sanitizedCloudMem.lastAiLearnAt || '') || 0;

      // Prefer whichever long-term memory is more advanced; merge AI lessons cleanly
      const mergedLessonsMap = new Map<string, CaiLessonEntry>();
      for (const l of [...sanitizedCloudMem.aiLessons, ...this.memory.aiLessons]) {
        mergedLessonsMap.set(l.id, l);
      }
      const mergedLessons = Array.from(mergedLessonsMap.values())
        .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0))
        .slice(0, 12);

      const mergedRejectMap = new Map<string, CaiPreTradeRejectLog>();
      for (const r of [...sanitizedCloudMem.preTradeRejectLogs, ...this.memory.preTradeRejectLogs]) {
        mergedRejectMap.set(r.id, r);
      }
      const mergedRejects = Array.from(mergedRejectMap.values())
        .sort((a, b) => (Date.parse(b.decidedAt) || 0) - (Date.parse(a.decidedAt) || 0))
        .slice(0, 15);

      const cloudCutoffMs = Date.parse(sanitizedCloudMem.regimeCutoffIso) || 0;
      const localCutoffMs = Date.parse(this.memory.regimeCutoffIso) || 0;
      const newestCutoffMs = Math.max(cloudCutoffMs, localCutoffMs, CLEAN_REGIME_CUTOFF_MS);
      const useCloudWeights = cloudVer > localVer || cloudAiTs > localAiTs;
      this.memory = {
        ...(useCloudWeights ? sanitizedCloudMem : this.memory),
        modelVersion: Math.max(localVer, cloudVer),
        regimeCutoffIso: new Date(newestCutoffMs).toISOString(),
        aiLessons: mergedLessons,
        aiBlockedCombos: Array.from(
          new Set([...this.memory.aiBlockedCombos, ...sanitizedCloudMem.aiBlockedCombos])
        ).slice(0, 10),
        preTradeRejectLogs: mergedRejects,
        preTradeGateStats: {
          checked: Math.max(
            this.memory.preTradeGateStats.checked,
            sanitizedCloudMem.preTradeGateStats.checked
          ),
          approved: Math.max(
            this.memory.preTradeGateStats.approved,
            sanitizedCloudMem.preTradeGateStats.approved
          ),
          rejected: Math.max(
            this.memory.preTradeGateStats.rejected,
            sanitizedCloudMem.preTradeGateStats.rejected
          ),
          fallback: Math.max(
            this.memory.preTradeGateStats.fallback,
            sanitizedCloudMem.preTradeGateStats.fallback
          ),
        },
      };
      this.hasPersistedMemory = true;
      this.ensureCleanRegimeUpgrade();
    }

    const byId = new Map<string, CaiCallEvent>();
    for (const c of this.calls) {
      byId.set(c.id, { ...c, debotUrl: `https://debot.ai/token/solana/${c.mint}` });
    }

    for (const cc of cloudCalls) {
      if (!cc || typeof cc.id !== 'string' || typeof cc.mint !== 'string' || !(cc.entryPriceUsd > 0)) {
        continue;
      }
      const normalizedCc: CaiCallEvent = {
        ...cc,
        debotUrl: `https://debot.ai/token/solana/${cc.mint}`,
      };
      const existing = byId.get(cc.id);
      if (!existing) {
        byId.set(cc.id, normalizedCc);
      } else {
        const ccClosed = normalizedCc.outcomeStatus !== 'open';
        const exClosed = existing.outcomeStatus !== 'open';
        if (ccClosed && !exClosed) {
          byId.set(cc.id, normalizedCc);
        } else if (!ccClosed && exClosed) {
          byId.set(cc.id, existing);
        } else {
          const ccTime = Date.parse(normalizedCc.calledAt) || 0;
          const exTime = Date.parse(existing.calledAt) || 0;
          byId.set(cc.id, exTime >= ccTime ? existing : normalizedCc);
        }
      }
    }

    const sorted = Array.from(byId.values()).sort(
      (a, b) => (Date.parse(b.calledAt) || 0) - (Date.parse(a.calledAt) || 0)
    );

    const seenOpenMints = new Set<string>();
    const deduped: CaiCallEvent[] = [];
    for (const c of sorted) {
      if (c.outcomeStatus === 'open') {
        if (seenOpenMints.has(c.mint)) continue;
        seenOpenMints.add(c.mint);
        if (!this.lastCheckedMsByCallId.has(c.id)) {
          this.lastCheckedMsByCallId.set(c.id, Date.parse(c.calledAt) || Date.now());
        }
      }
      deduped.push(c);
    }

    this.calls = deduped.slice(0, 300);
    // Rebuild weights using merged calls + cloudMemory without bumping version or overwriting cloud minScore unnecessarily
    this.retrain(
      positions,
      this.stopLossPct,
      this.takeProfitPct,
      this.slippageFeePct,
      this.buyAmountSol,
      this.maxHoldHours,
      { bumpVersion: false, skipAutoCalibrate: true }
    );
    return this.getSnapshot();
  }

  public manualCloseCall(
    id: string,
    liveQuote?: { priceUsd?: number | null; marketCap?: number | null } | null
  ): CaiCallEvent | null {
    const callEv = this.calls.find((c) => c.id === id);
    if (!callEv || callEv.outcomeStatus !== 'open') return null;

    const exitPrice =
      typeof liveQuote?.priceUsd === 'number' &&
      Number.isFinite(liveQuote.priceUsd) &&
      liveQuote.priceUsd > 0
        ? liveQuote.priceUsd
        : callEv.currentPriceUsd;

    const rawPct =
      callEv.entryPriceUsd > 0 && exitPrice > 0
        ? ((exitPrice - callEv.entryPriceUsd) / callEv.entryPriceUsd) * 100
        : callEv.currentChangePct;
    const roundedRawPct = Number(rawPct.toFixed(2));
    const netPct = Number((rawPct - this.slippageFeePct).toFixed(2));
    const netSol = Number(((netPct / 100) * this.buyAmountSol).toFixed(4));

    const exitMc =
      typeof liveQuote?.marketCap === 'number' &&
      Number.isFinite(liveQuote.marketCap) &&
      liveQuote.marketCap > 0
        ? liveQuote.marketCap
        : callEv.entryMc > 0
          ? Number((callEv.entryMc * (1 + roundedRawPct / 100)).toFixed(0))
          : callEv.currentMc;

    callEv.outcomeStatus = 'manual_closed';
    callEv.currentPriceUsd = Number(exitPrice.toFixed(10));
    callEv.currentMc = exitMc;
    callEv.currentChangePct = roundedRawPct;
    callEv.netPnlSol = netSol;
    this.recordCallClosed(callEv, Date.now());
    this.lastCheckedMsByCallId.delete(callEv.id);
    this.saveToDisk();
    return callEv;
  }

  public resetCalls(): CaiSnapshot {
    this.calls = [];
    this.lastCheckedMsByCallId.clear();
    this.lastClosedInfoByMint.clear();
    this.saveToDisk();
    return this.getSnapshot();
  }

  public getSnapshot(): CaiSnapshot {
    return {
      config: { ...this.config },
      modelVersion: this.memory.modelVersion,
      trainedAt: this.memory.trainedAt,
      trainedTradesCount: this.memory.trainedTradesCount,
      baselineWinRatePct:
        this.memory.trainedTradesCount > 0 ? Math.round(this.baselineWinRate * 100) : null,
      breakEvenWinRatePct: Math.round(this.getBreakEvenWinProb() * 100),
      learnedPatterns: this.learnedPatterns,
      backtest: this.backtest,
      calls: this.calls,
      liveCandidates: this.liveCandidates,
      forensics: this.forensics,
      memory: this.getLongTermMemory(),
      trainingSource: 'standard_benchmark',
      standardTradesCount: this.memory.trainedTradesCount,
      recentDecisions: getRecentCaiDecisions(25),
    };
  }
}

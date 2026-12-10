import fs from 'node:fs';
import path from 'node:path';
import type {
  CaiBacktestSummary,
  CaiCallEvent,
  CaiConfig,
  CaiDistilledPattern,
  CaiEvaluation,
  CaiFactorContribution,
  CaiLiveCandidate,
  CaiSnapshot,
  DeepQuantForensics,
  MonitoredToken,
  PaperTradePosition,
} from '../src/shared/types.ts';
import { DEFAULT_CAI_CONFIG } from '../src/shared/types.ts';
import {
  buildDeepForensics,
  buildPairComboKeys,
  computeLearnedComboStats,
  extractComboTags,
  type LearnedComboStat,
} from './forensics.ts';

interface FeatureVector {
  mcBucket: string | null;
  smartMoneyBucket: string | null;
  bundlerBucket: string | null;
  gmgnKolBucket: string | null;
  holdersBucket: string | null;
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

interface DimensionSpec {
  id: keyof Omit<FeatureVector, 'callerKey' | 'comboKeys'>;
  title: string;
  weight: number;
}

// Core signal dimensions ranked by out-of-sample stability on SolPulse data
const DIMENSIONS: DimensionSpec[] = [
  { id: 'mcBucket', title: 'Vốn hóa (MC)', weight: 1.35 },
  { id: 'smartMoneyBucket', title: 'Smart Money GMGN', weight: 1.25 },
  { id: 'bundlerBucket', title: 'Ví gom (Bundler)', weight: 1.2 },
  { id: 'gmgnKolBucket', title: 'KOL GMGN', weight: 1.1 },
  { id: 'holdersBucket', title: 'Holders', weight: 1.0 },
  { id: 'interactionsBucket', title: 'Tương tác X', weight: 0.45 },
  { id: 'ageBucket', title: 'Tuổi coin', weight: 0.4 },
];

const CALLER_WEIGHT = 0.65;
const COMBO_WEIGHT = 0.45; // Damped to reduce double-counting with 1D dimensions
const SMOOTHING_ALPHA = 6;
const RELIABILITY_K = 6;
const TIME_DECAY_HALF_LIFE_DAYS = 14;
const MIN_TIME_WEIGHT = 0.15;
const NB_CORRELATION_DAMPING = 0.45;
const SCORE_LOGIT_SCALE = 22;
const PRIOR_PSEUDO_COUNT = 6;
const PRIOR_WIN_RATE = 0.35;
const CALL_COOLDOWN_MS = 2 * 60 * 60_000;
const POS_MATCH_WINDOW_MS = 20 * 60_000;

interface PersistedCaiState {
  config: CaiConfig;
  calls: CaiCallEvent[];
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

function extractFeatureVector(input: {
  mc: number | null;
  holders: number | null;
  ageMinutes: number | null;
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
  const callerKey = trimmedCaller.length > 0 ? trimmedCaller : 'unknown';

  const comboTags = extractComboTags(input);
  const comboKeys = buildPairComboKeys(comboTags).map((p) => p.key);

  return {
    mcBucket,
    smartMoneyBucket,
    bundlerBucket,
    gmgnKolBucket,
    holdersBucket,
    ageBucket,
    interactionsBucket,
    callerKey,
    comboKeys,
  };
}

export class CaiLearningEngine {
  private config: CaiConfig = { ...DEFAULT_CAI_CONFIG, minScore: 52 };
  private calls: CaiCallEvent[] = [];
  private readonly persistPath: string;
  private modelVersion = 0;
  private trainedAt: string | null = null;
  private trainedTradesCount = 0;
  private baselineWinRate = 0.35;
  private weightedBaselineWinRate = 0.35;
  private weightedTotalTp = 0;
  private weightedTotalSl = 0;
  private stopLossPct = 10;
  private takeProfitPct = 20;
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
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const raw = fs.readFileSync(this.persistPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedCaiState>;
      if (parsed.config && typeof parsed.config === 'object') {
        this.config = this.sanitizeConfig(parsed.config, this.config);
      }
      if (Array.isArray(parsed.calls)) {
        this.calls = parsed.calls.filter(
          (c): c is CaiCallEvent => Boolean(c && typeof c.id === 'string' && typeof c.mint === 'string')
        );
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
      };
      const tmpPath = `${this.persistPath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.persistPath);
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
    };
  }

  private getBreakEvenWinProb(): number {
    const sl = Math.max(1, this.stopLossPct);
    const tp = Math.max(1, this.takeProfitPct);
    return clampProb(sl / (sl + tp));
  }

  public getConfig(): CaiConfig {
    return { ...this.config };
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

  public retrain(
    positions: PaperTradePosition[],
    stopLossPct = 10,
    takeProfitPct = 20
  ): CaiSnapshot {
    const nowMs = Date.now();
    this.stopLossPct = Number.isFinite(stopLossPct) && stopLossPct > 0 ? stopLossPct : 10;
    this.takeProfitPct = Number.isFinite(takeProfitPct) && takeProfitPct > 0 ? takeProfitPct : 20;

    const decided = positions.filter((p) => p.status === 'tp_hit' || p.status === 'sl_hit');
    const tpTotal = decided.filter((p) => p.status === 'tp_hit').length;
    const slTotal = decided.length - tpTotal;

    this.trainedTradesCount = decided.length;
    this.baselineWinRate = decided.length > 0 ? tpTotal / decided.length : 0.35;
    this.modelVersion += 1;
    this.trainedAt = new Date(nowMs).toISOString();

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

    for (const pos of decided) {
      const tw = computeTimeWeight(pos.closedAt || pos.openedAt, nowMs);
      const isWin = pos.status === 'tp_hit';
      if (isWin) totalWTp += tw;
      else totalWSl += tw;

      const fv = extractFeatureVector({
        mc: pos.entryMc,
        holders: pos.entryHolders,
        ageMinutes: pos.entryAgeMinutes,
        interactions: pos.interactions,
        gmgnSmartMoneyCount: pos.gmgnSmartMoneyCount,
        gmgnKolCount: pos.gmgnKolCount,
        gmgnBundlerRate: pos.gmgnBundlerRate,
        caller: pos.caller,
      });

      for (const dim of DIMENSIONS) {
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

    this.weightedTotalTp = totalWTp;
    this.weightedTotalSl = totalWSl;
    const totalW = totalWTp + totalWSl;
    this.weightedBaselineWinRate =
      clampProb((totalWTp + PRIOR_PSEUDO_COUNT * PRIOR_WIN_RATE) / (totalW + PRIOR_PSEUDO_COUNT));
    const baselineLogit = logit(this.weightedBaselineWinRate);

    const patterns: CaiDistilledPattern[] = [];

    for (const dim of DIMENSIONS) {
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

    this.recomputeBacktest(positions, slTotal, tpTotal);
    return this.getSnapshot();
  }

  private evaluateVector(
    fv: FeatureVector,
    leaveOut?: { isWin: boolean; timeWeight: number }
  ): CaiEvaluation {
    if (this.trainedTradesCount < 5) {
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
    const baseWr =
      clampProb((looWTp + PRIOR_PSEUDO_COUNT * PRIOR_WIN_RATE) / (looTotalW + PRIOR_PSEUDO_COUNT));
    const baseLogit = logit(baseWr);

    let rawLogitSum = 0;
    const factors: CaiFactorContribution[] = [];

    for (const dim of DIMENSIONS) {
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

      const contribution = dim.weight * reliability * deltaLogit;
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

    const dampedLogitShift = rawLogitSum * NB_CORRELATION_DAMPING;
    const finalLogit = baseLogit + dampedLogitShift;
    const estWinProb = sigmoid(finalLogit);
    const winProbPct = Math.round(estWinProb * 100);

    const breakEvenProb = this.getBreakEvenWinProb();
    const bePenalty =
      estWinProb < breakEvenProb ? Math.min(3, Math.round((breakEvenProb - estWinProb) * 15)) : 0;
    const score = Math.max(
      0,
      Math.min(100, Math.round(50 + dampedLogitShift * SCORE_LOGIT_SCALE - bePenalty))
    );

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
        `Xác suất thắng (${winProbPct}%) dưới ngưỡng hòa vốn (${Math.round(breakEvenProb * 100)}%)`
      );
    }

    const verdict: CaiEvaluation['verdict'] =
      score >= this.config.minScore
        ? 'cai_call'
        : score >= Math.max(42, this.config.minScore - 8)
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

    if (this.trainedTradesCount >= 5) {
      for (const pos of decided) {
        const fv = extractFeatureVector({
          mc: pos.entryMc,
          holders: pos.entryHolders,
          ageMinutes: pos.entryAgeMinutes,
          interactions: pos.interactions,
          gmgnSmartMoneyCount: pos.gmgnSmartMoneyCount,
          gmgnKolCount: pos.gmgnKolCount,
          gmgnBundlerRate: pos.gmgnBundlerRate,
          caller: pos.caller,
        });
        const isWin = pos.status === 'tp_hit';
        const tw = computeTimeWeight(pos.closedAt || pos.openedAt, nowMs);
        // Leave-One-Out out-of-sample evaluation to eliminate in-sample leakage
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
      avoidedSlCount: Math.max(0, baselineSl - caiSl),
    };
  }

  public evaluateToken(token: MonitoredToken): CaiEvaluation {
    const bestCall = token.calls.find((c) => c.handle === token.bestCaller) || token.calls[0];
    const fv = extractFeatureVector({
      mc: token.liveMc,
      holders: token.holders,
      ageMinutes: token.liveAgeMinutes,
      interactions: bestCall?.totalInteractions ?? 0,
      gmgnSmartMoneyCount: token.gmgnSmartDegenCount ?? null,
      gmgnKolCount: token.gmgnRenownedCount ?? null,
      gmgnBundlerRate: token.gmgnBundlerRate ?? null,
      caller: token.bestCaller || 'unknown',
    });
    return this.evaluateVector(fv);
  }

  public syncLiveTokensAndPositions(
    tokens: Iterable<MonitoredToken>,
    positions: PaperTradePosition[]
  ): { newlyCalled: CaiCallEvent[]; updated: boolean } {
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
    const nowMs = Date.now();
    let changed = false;

    for (const tok of matchedTokens) {
      const evalResult = this.evaluateToken(tok);
      const bestCall = tok.calls.find((c) => c.handle === tok.bestCaller) || tok.calls[0];
      const candidate: CaiLiveCandidate = {
        mint: tok.mint,
        symbol: tok.symbol,
        name: tok.name,
        imageUrl: tok.imageUrl,
        dexUrl: tok.dexUrl,
        debotUrl: tok.debotUrl,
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
        this.trainedTradesCount >= 5 &&
        evalResult.score >= this.config.minScore &&
        tok.priceUsd !== null &&
        tok.priceUsd > 0
      ) {
        const recentSameMint = this.calls.find(
          (c) =>
            c.mint === tok.mint &&
            (c.outcomeStatus === 'open' || nowMs - Date.parse(c.calledAt) < CALL_COOLDOWN_MS)
        );
        if (!recentSameMint) {
          const callEv: CaiCallEvent = {
            id: `cai-${tok.mint.slice(0, 6)}-${nowMs}`,
            mint: tok.mint,
            symbol: tok.symbol,
            name: tok.name,
            imageUrl: tok.imageUrl,
            dexUrl: tok.dexUrl,
            debotUrl: tok.debotUrl,
            tweetUrl: bestCall?.tweetUrl || '',
            caller: tok.bestCaller || 'unknown',
            interactions: bestCall?.totalInteractions ?? 0,
            calledAt: new Date(nowMs).toISOString(),
            entryPriceUsd: tok.priceUsd,
            entryMc: tok.liveMc ?? 0,
            entryLp: tok.liveLp ?? null,
            entryHolders: tok.holders ?? 0,
            entryAgeMinutes: tok.liveAgeMinutes ?? 0,
            gmgnSmartMoneyCount: tok.gmgnSmartDegenCount ?? null,
            gmgnKolCount: tok.gmgnRenownedCount ?? null,
            gmgnBundlerRate: tok.gmgnBundlerRate ?? null,
            score: evalResult.score,
            winProbPct: evalResult.winProbPct,
            matchedReasons: evalResult.matchedReasons,
            riskFlags: evalResult.riskFlags,
            currentPriceUsd: tok.priceUsd,
            currentMc: tok.liveMc ?? 0,
            currentChangePct: 0,
            outcomeStatus: 'open',
            netPnlSol: 0,
          };
          this.calls.unshift(callEv);
          if (this.calls.length > 300) this.calls.length = 300;
          newlyCalled.push(callEv);
          changed = true;
        }
      }
    }

    candidates.sort((a, b) => b.evaluation.score - a.evaluation.score);
    this.liveCandidates = candidates;

    const posByMint = new Map<string, PaperTradePosition[]>();
    for (const p of positions) {
      const arr = posByMint.get(p.mint) ?? [];
      arr.push(p);
      posByMint.set(p.mint, arr);
    }

    for (const c of this.calls) {
      const calledMs = Date.parse(c.calledAt) || 0;
      const candidatesPos = posByMint.get(c.mint);
      let relatedPos: PaperTradePosition | undefined;
      if (candidatesPos && candidatesPos.length > 0) {
        let bestDiff = Infinity;
        for (const p of candidatesPos) {
          const openedMs = Date.parse(p.openedAt) || 0;
          const diff = Math.abs(openedMs - calledMs);
          if (diff <= POS_MATCH_WINDOW_MS && diff < bestDiff) {
            bestDiff = diff;
            relatedPos = p;
          }
        }
      }

      if (relatedPos) {
        if (
          c.outcomeStatus !== relatedPos.status ||
          Math.abs(c.netPnlSol - relatedPos.netPnlSol) > 0.001 ||
          c.currentChangePct !== relatedPos.currentChangePct
        ) {
          c.outcomeStatus = relatedPos.status;
          c.netPnlSol = relatedPos.netPnlSol;
          c.currentPriceUsd = relatedPos.currentPriceUsd;
          c.currentMc = relatedPos.currentMc;
          c.currentChangePct = relatedPos.currentChangePct;
          changed = true;
        }
      } else {
        // Lookup in all monitored tokens (not just matchedTokens) to prevent survivorship freeze
        const liveTok = allTokenByMint.get(c.mint);
        if (liveTok && liveTok.priceUsd && liveTok.priceUsd > 0 && c.entryPriceUsd > 0 && c.outcomeStatus === 'open') {
          const pct = Number((((liveTok.priceUsd - c.entryPriceUsd) / c.entryPriceUsd) * 100).toFixed(2));
          if (pct !== c.currentChangePct) {
            c.currentPriceUsd = liveTok.priceUsd;
            c.currentMc = liveTok.liveMc ?? c.currentMc;
            c.currentChangePct = pct;
            changed = true;
          }
        }
      }
    }

    if (changed) {
      this.saveToDisk();
    }

    return { newlyCalled, updated: changed };
  }

  public mergeFromCloud(
    cloudConfig: Partial<CaiConfig> | null | undefined,
    cloudCalls: CaiCallEvent[],
    positions: PaperTradePosition[]
  ): CaiSnapshot {
    if (cloudConfig && typeof cloudConfig === 'object') {
      this.config = this.sanitizeConfig(cloudConfig, this.config);
    }

    const byId = new Map<string, CaiCallEvent>();
    for (const c of this.calls) {
      byId.set(c.id, c);
    }

    for (const cc of cloudCalls) {
      if (!cc || typeof cc.id !== 'string' || typeof cc.mint !== 'string' || !(cc.entryPriceUsd > 0)) {
        continue;
      }
      const existing = byId.get(cc.id);
      if (!existing) {
        byId.set(cc.id, cc);
      } else {
        const ccClosed = cc.outcomeStatus !== 'open';
        const exClosed = existing.outcomeStatus !== 'open';
        if (ccClosed && !exClosed) {
          byId.set(cc.id, cc);
        } else if (!ccClosed && exClosed) {
          byId.set(cc.id, existing);
        } else {
          const ccTime = Date.parse(cc.calledAt) || 0;
          const exTime = Date.parse(existing.calledAt) || 0;
          byId.set(cc.id, exTime >= ccTime ? existing : cc);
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
      }
      deduped.push(c);
    }

    this.calls = deduped.slice(0, 300);
    this.saveToDisk();
    this.recomputeBacktest(positions);
    return this.getSnapshot();
  }

  public resetCalls(): CaiSnapshot {
    this.calls = [];
    this.saveToDisk();
    return this.getSnapshot();
  }

  public getSnapshot(): CaiSnapshot {
    return {
      config: { ...this.config },
      modelVersion: this.modelVersion,
      trainedAt: this.trainedAt,
      trainedTradesCount: this.trainedTradesCount,
      baselineWinRatePct:
        this.trainedTradesCount > 0 ? Math.round(this.baselineWinRate * 100) : null,
      learnedPatterns: this.learnedPatterns,
      backtest: this.backtest,
      calls: this.calls,
      liveCandidates: this.liveCandidates,
      forensics: this.forensics,
    };
  }
}

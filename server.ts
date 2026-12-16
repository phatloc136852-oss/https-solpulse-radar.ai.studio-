import 'dotenv/config';
import compression from 'compression';
import express from 'express';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WsGateway } from './server/api/wsGateway.ts';
import {
  CaiLearningEngine,
  type PendingPreTradeApproval,
} from './server/caiEngine.ts';
import {
  evaluatePreTradeWithGemini,
  hasGeminiApiKey,
  runGeminiBrainReflection,
} from './server/caiGemini.ts';
import {
  getSupabaseStatus,
  verifySupabaseConnectionAndSchema,
} from './server/db/client.ts';
import {
  getRecentCaiDecisions,
  hydrateBootStateFromDb,
  recordCaiDecision,
  saveCaiStateToDb,
  saveCriteriaToDb,
  saveMonidBudgetToDb,
  syncCustomHunterSourcesToDb,
  upsertKolRecord,
  upsertTokenRecord,
} from './server/db/repository.ts';
import { DualStrategyManager } from './server/engine/strategyManager.ts';
import {
  computeKolPerformance,
  evaluateKolBotScore,
  evaluateTokenGates,
  formatShortAge,
  type ArchivedCallRoi,
} from './server/evaluator.ts';
import {
  hasApifyKey,
  hasMonidSearchKey,
  loadHunterSources,
  normalizeTelegramSlug,
  saveHunterSources,
} from './server/hunter.ts';
import { hasGmgnApiKey } from './server/gmgn.ts';
import { type HuntedSignalCandidate } from './server/hunter.ts';
import {
  HUNTER_INTERVAL_MS,
  IngestPipeline,
  SCAN_INTERVAL_MS,
} from './server/ingest/pipeline.ts';
import {
  applyDexPairToToken,
  fetchDexScreenerBatch,
  fetchDexTrendingSolanaWithX,
  fetchFxTwitterPost,
  fetchFxTwitterProfile,
  fetchPoolOhlcvCandles,
  fetchTokenHoldersAndRisk,
} from './server/liveFetcher.ts';
import {
  hydrateMonidBudgetState,
  setMonidBudgetSyncHandler,
} from './server/monid.ts';
import {
  analyzeCaiWithGemini,
  analyzeObserverWithGemini,
  buildObserverReport,
} from './server/observer.ts';
import { RollingCAIndex } from './server/rollingIndex.ts';
import type {
  FilterCriteria,
  KolHunterSource,
  KolProfile,
  MonitoredToken,
  PushAlertEvent,
  RadarSnapshot,
  WsServerMessage,
} from './src/shared/types.ts';
import { DEFAULT_FILTER_CRITERIA } from './src/shared/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.RENDER ? Number(process.env.PORT) || 3000 : 3000;
const PAPER_POLL_INTERVAL_MS = 5_000;
const DATA_DIR = path.resolve(__dirname, '.data');
const INDEX_STATE_PATH = path.join(DATA_DIR, 'live_ca_index_state.json');
const HUNTER_SOURCES_PATH = path.join(DATA_DIR, 'hunter_sources.json');
const CAI_STATE_PATH = path.join(DATA_DIR, 'cai_state.json');

const PRE_TRADE_GATE_COOLDOWN_MS = 15 * 60_000;
const AUTO_AI_LEARN_COOLDOWN_MS = 20 * 60_000;
const CAI_DB_CHECKPOINT_INTERVAL_MS = 180_000; // 3m checkpoint for open CAI price ticks (matches Paper Trader)

// Server-authoritative state
const tokenStore = new Map<string, MonitoredToken>();
const kolStore = new Map<string, KolProfile>();
const archivedRoiByHandle = new Map<string, Map<string, ArchivedCallRoi>>();
const alertedMints = new Set<string>();
const alertsHistory: PushAlertEvent[] = [];

const strategyManager = new DualStrategyManager(DATA_DIR);
const caiEngine = new CaiLearningEngine(CAI_STATE_PATH);
const rollingIndex = new RollingCAIndex({
  windowMinutes: 90,
  tightMinutes: 5,
  wideMinutes: 15,
  minDistinctForAlert: 2,
  clusterMinCooccur: 3,
  persistPath: INDEX_STATE_PATH,
});

let hunterSources: KolHunterSource[] = loadHunterSources(HUNTER_SOURCES_PATH);
let criteria: FilterCriteria = { ...DEFAULT_FILTER_CRITERIA };
let sourceTitle = 'SV2 Real-time (GMGN · DexScreener · GeckoTerminal · Telegram · X)';
let isPaperPolling = false;
let webhookUrl: string | null = null;

const preTradeGateCooldownByMint = new Map<string, number>();
const preTradeInFlightMints = new Set<string>();
let isCaiAiLearning = false;
let lastAutoAiLearnMs = 0;
let closedTradesSinceAiLearn = 0;
let lastGeminiTrainedSignature = '';
let lastCaiDbWriteMs = 0;

function isAllowedWebhookUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'discord.com' || host === 'discordapp.com' || host === 'api.telegram.org';
  } catch {
    return false;
  }
}

async function dispatchTelegramBotAlerts(summary: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chatIdsRaw = process.env.TELEGRAM_CHAT_IDS?.trim();
  if (!token || !chatIdsRaw) return;
  const chatIds = chatIdsRaw
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
    .slice(0, 5);

  await Promise.all(
    chatIds.map(async (chatId) => {
      try {
        await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: summary,
            disable_web_page_preview: true,
          }),
        });
      } catch {
        // Non-fatal Telegram delivery failure
      }
    })
  );
}

async function dispatchExternalAlert(alert: PushAlertEvent): Promise<void> {
  const prefix =
    alert.alertKind === 'multi_call'
      ? `📡 MULTI-CALL ĐỘC LẬP: $${alert.symbol}`
      : `🚀 ĐẠT ĐỦ 5/5 ĐIỀU KIỆN: $${alert.symbol}`;
  const summary = [
    `${prefix} (${alert.name})`,
    `CA: ${alert.mint}`,
    `MC: $${(alert.mc / 1000).toFixed(1)}K | Tuổi: ${formatShortAge(alert.ageMinutes)} | Holders: ${alert.holders}`,
    `KOL: @${alert.caller} (${alert.callerFollowers?.toLocaleString('en-US') ?? '?'} flw) | Tương tác: ${alert.interactions}`,
    alert.reason,
    alert.tweetUrl ? `X Post: ${alert.tweetUrl}` : '',
    `Debot: ${alert.debotUrl}`,
  ]
    .filter(Boolean)
    .join('\n');

  if (webhookUrl && isAllowedWebhookUrl(webhookUrl)) {
    try {
      await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: summary, text: summary }),
      });
    } catch {
      // Non-fatal webhook delivery failure
    }
  }

  await dispatchTelegramBotAlerts(summary);
}

function timingSafeSecretEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function retrainCaiFromStandardBenchmark(options?: {
  bumpVersion?: boolean;
  skipAutoCalibrate?: boolean;
}): void {
  const stdSummary = strategyManager.getStandardSummary();
  const stdPositions = strategyManager.standardTrader.getPositions();
  caiEngine.retrain(
    stdPositions,
    stdSummary.config.stopLossPct,
    stdSummary.config.takeProfitPct,
    stdSummary.config.slippageFeePct,
    stdSummary.config.buyAmountSol,
    stdSummary.config.maxHoldHours,
    options
  );
}

function persistCaiSnapshot(force = true): void {
  const nowMs = Date.now();
  if (!force && nowMs - lastCaiDbWriteMs < CAI_DB_CHECKPOINT_INTERVAL_MS) {
    return;
  }
  const snap = caiEngine.getSnapshot();
  if (snap.memory) {
    lastCaiDbWriteMs = nowMs;
    void saveCaiStateToDb({
      config: snap.config,
      memory: snap.memory,
      calls: snap.calls,
    });
  }
}

let wsGateway: WsGateway | null = null;
function broadcast(message: WsServerMessage): void {
  wsGateway?.broadcast(message);
}

strategyManager.setOnAsyncReconcile(() => {
  broadcast({
    type: 'paper:updated',
    payload: strategyManager.getSandboxSnapshotWithBenchmark(),
  });
});

async function processPendingPreTradeApprovals(pending: PendingPreTradeApproval[]): Promise<void> {
  if (pending.length === 0) return;
  const nowMs = Date.now();
  if (preTradeGateCooldownByMint.size > 150) {
    for (const [k, until] of preTradeGateCooldownByMint.entries()) {
      if (nowMs >= until) preTradeGateCooldownByMint.delete(k);
    }
  }
  let changed = false;

  for (const item of pending) {
    const mint = item.token.mint;
    if (preTradeInFlightMints.has(mint)) continue;
    const cooldownUntil = preTradeGateCooldownByMint.get(mint) ?? 0;
    if (nowMs < cooldownUntil) continue;

    preTradeInFlightMints.add(mint);
    preTradeGateCooldownByMint.set(mint, nowMs + PRE_TRADE_GATE_COOLDOWN_MS);
    try {
      const memory = caiEngine.getLongTermMemory();
      const decision = await evaluatePreTradeWithGemini(item.token, item.evaluation, memory);

      await recordCaiDecision({
        id: `dec-${mint.slice(0, 6)}-${Date.now()}`,
        mint,
        symbol: item.token.symbol,
        decision: decision.approved ? 'enter' : 'skip',
        confidence: decision.confidence,
        gateSource: decision.gateSource,
        reasons: [
          decision.note,
          ...decision.riskTags,
          ...item.evaluation.matchedReasons.slice(0, 2),
        ].filter(Boolean),
        modelVersion: `v${memory.modelVersion}`,
        decidedAt: new Date().toISOString(),
      });

      const opened = caiEngine.commitPreTradeDecision(
        item.token,
        item.evaluation,
        item.earlyUnlocked,
        decision
      );
      if (opened) {
        broadcast({ type: 'cai:called', payload: opened });
      }
      changed = true;
    } finally {
      preTradeInFlightMints.delete(mint);
    }
  }

  if (changed) {
    persistCaiSnapshot();
    broadcast({ type: 'cai:updated', payload: caiEngine.getSnapshot() });
  }
}

async function triggerCaiGeminiBrainLearning(force = false): Promise<boolean> {
  if (isCaiAiLearning || !hasGeminiApiKey()) return false;
  const currentSnap = caiEngine.getSnapshot();
  const sig = `${currentSnap.trainedTradesCount}:${currentSnap.modelVersion}`;
  if (!force && sig === lastGeminiTrainedSignature) {
    closedTradesSinceAiLearn = 0;
    return false;
  }
  isCaiAiLearning = true;
  try {
    const stdPositions = strategyManager.standardTrader.getPositions();
    const res = await runGeminiBrainReflection(currentSnap, stdPositions);
    caiEngine.applyGeminiBrainUpdate(res.ok ? res.patch : null, stdPositions, {
      error: res.ok ? null : res.error,
    });
    lastAutoAiLearnMs = Date.now();
    closedTradesSinceAiLearn = 0;
    const updatedSnap = caiEngine.getSnapshot();
    lastGeminiTrainedSignature = `${updatedSnap.trainedTradesCount}:${updatedSnap.modelVersion}`;
    persistCaiSnapshot();
    return true;
  } finally {
    isCaiAiLearning = false;
  }
}

function syncCaiAndBroadcast(forceBroadcast = false, forcePersist = false): void {
  const deferPreTradeGate =
    hasGeminiApiKey() && caiEngine.getConfig().preTradeAiGate !== false;
  const stdPositions = strategyManager.standardTrader.getPositions();
  const { newlyCalled, pendingPreTradeApprovals, updated } =
    caiEngine.syncLiveTokensAndPositions(
      tokenStore.values(),
      stdPositions,
      deferPreTradeGate
    );
  for (const callEv of newlyCalled) {
    broadcast({ type: 'cai:called', payload: callEv });
    void recordCaiDecision({
      id: `dec-${callEv.mint.slice(0, 6)}-${Date.now()}`,
      mint: callEv.mint,
      symbol: callEv.symbol,
      decision: 'enter',
      confidence: Number((callEv.winProbPct / 100).toFixed(2)),
      gateSource: 'quant_math',
      reasons: callEv.matchedReasons.slice(0, 4),
      modelVersion: `v${caiEngine.getSnapshot().modelVersion}`,
      decidedAt: callEv.calledAt,
    });
  }
  if (newlyCalled.length > 0 || forcePersist) {
    persistCaiSnapshot(true);
  } else if (updated) {
    persistCaiSnapshot(false);
  }
  if (forceBroadcast || updated || newlyCalled.length > 0) {
    broadcast({ type: 'cai:updated', payload: caiEngine.getSnapshot() });
  }
  if (pendingPreTradeApprovals.length > 0) {
    void processPendingPreTradeApprovals(pendingPreTradeApprovals);
  }
}

function getCaiReentryContextForToken(tok: MonitoredToken) {
  return {
    score: caiEngine.evaluateToken(tok).score,
    minScore: caiEngine.getConfig().minScore,
    modelReady: caiEngine.isModelReady(),
  };
}

const pipeline = new IngestPipeline({
  tokenStore,
  kolStore,
  archivedRoiByHandle,
  alertedMints,
  alertsHistory,
  rollingIndex,
  strategyManager,
  getCriteria: () => criteria,
  getHunterSources: () => hunterSources,
  saveHunterSourcesLocal: (srcs) => saveHunterSources(HUNTER_SOURCES_PATH, srcs),
  getCaiReentryContext: getCaiReentryContextForToken,
  dispatchAlert: dispatchExternalAlert,
  syncCaiAndBroadcast,
  broadcast,
  setSourceTitle: (t) => {
    sourceTitle = t;
  },
});

function buildSnapshot(): RadarSnapshot {
  return {
    tokens: pipeline.getSortedTokens(),
    kols: pipeline.getSortedKols(),
    clusters: pipeline.getClusters(),
    alerts: alertsHistory.slice(0, 100),
    hunterSources,
    paperTrading: strategyManager.getSandboxSnapshotWithBenchmark(),
    cai: caiEngine.getSnapshot(),
    caiDecisions: getRecentCaiDecisions(25),
    supabaseStatus: getSupabaseStatus(),
    criteria,
    isScanning: pipeline.isScanning,
    isHunting: pipeline.isHunting,
    lastScanAt: pipeline.lastScanAt,
    nextScanAt: pipeline.nextScanAt,
    lastHuntAt: pipeline.lastHuntAt,
    scanCycleCount: pipeline.scanCycleCount,
    sourceTitle,
  };
}

async function runPaperPollCycle(): Promise<void> {
  if (isPaperPolling) return;
  const strategyOpenMints = strategyManager.getOpenMints();
  const caiOpenMints = caiEngine.getOpenMints();
  const combinedMints = Array.from(new Set([...strategyOpenMints, ...caiOpenMints]));
  if (combinedMints.length === 0) return;

  isPaperPolling = true;
  try {
    const dexPairs = await fetchDexScreenerBatch(combinedMints);
    let caiUpdated = false;
    let caiClosedAny = false;
    let paperUpdated = false;
    let standardClosedDelta = 0;

    if (dexPairs.size > 0) {
      if (strategyOpenMints.length > 0) {
        const pollRes = await strategyManager.pollAndCloseOpenPositions(
          dexPairs,
          (pairAddr, agg) => fetchPoolOhlcvCandles(pairAddr, agg, 1000)
        );
        paperUpdated = pollRes.sandboxChanged || pollRes.standardChanged;
        standardClosedDelta = pollRes.standardClosedCountDelta;
      }

      if (caiOpenMints.length > 0) {
        const caiPollRes = await caiEngine.updateOpenCallsWithBackfill(
          dexPairs,
          (pairAddr, agg) => fetchPoolOhlcvCandles(pairAddr, agg, 1000)
        );
        caiUpdated = caiPollRes.updated;
        caiClosedAny = caiPollRes.closedAny;
      }

      if (paperUpdated) {
        broadcast({
          type: 'paper:updated',
          payload: strategyManager.getSandboxSnapshotWithBenchmark(),
        });
      }

      // CAI learns STRICTLY from the immutable Standard Benchmark (TP20/SL10)
      if (standardClosedDelta > 0 && caiEngine.getConfig().autoRetrainOnClose) {
        retrainCaiFromStandardBenchmark();
        closedTradesSinceAiLearn += standardClosedDelta;
        if (
          closedTradesSinceAiLearn >= 5 &&
          Date.now() - lastAutoAiLearnMs >= AUTO_AI_LEARN_COOLDOWN_MS &&
          hasGeminiApiKey()
        ) {
          await triggerCaiGeminiBrainLearning();
        }
      }

      if (paperUpdated || caiUpdated || caiClosedAny || standardClosedDelta > 0) {
        syncCaiAndBroadcast(true, caiClosedAny || standardClosedDelta > 0);
      }
    }
  } finally {
    isPaperPolling = false;
  }
}

async function bootHydrateState(): Promise<void> {
  const sbStatus = await verifySupabaseConnectionAndSchema();
  if (sbStatus.schemaReady) {
    setMonidBudgetSyncHandler((state) => {
      void saveMonidBudgetToDb(state);
    });
    try {
      const bundle = await hydrateBootStateFromDb();
      if (bundle) {
        if (bundle.monidBudget) {
          hydrateMonidBudgetState(bundle.monidBudget);
        }
        if (bundle.criteria) {
          const rawCloudCriteria = bundle.criteria as Partial<FilterCriteria>;
          criteria = { ...DEFAULT_FILTER_CRITERIA, ...rawCloudCriteria };
          let upgradedCriteria = false;
          const cloudCutoffMs = Date.parse(bundle.caiMemory?.regimeCutoffIso || '') || 0;
          const cleanUpgradeFloorMs = Date.parse('2026-12-14T09:30:00.000Z');
          if (cloudCutoffMs < cleanUpgradeFloorMs && criteria.mcMin < 100_000) {
            criteria.mcMin = 100_000;
            upgradedCriteria = true;
          }
          if (
            typeof rawCloudCriteria.minSmartMoney !== 'number' ||
            typeof rawCloudCriteria.minGmgnKol !== 'number'
          ) {
            upgradedCriteria = true;
          }
          if (upgradedCriteria) {
            void saveCriteriaToDb(criteria);
          }
        }
        await strategyManager.initFromDb({
          standardStrategyId: bundle.standardStrategy?.id ?? null,
          standardVersion: bundle.standardStrategy?.version ?? 1,
          sandboxStrategyId: bundle.sandboxStrategy?.id ?? null,
          sandboxVersion: bundle.sandboxStrategy?.version ?? 1,
          sandboxConfig: bundle.sandboxStrategy?.params ?? null,
          standardPositions: bundle.standardPositions,
          sandboxPositions: bundle.sandboxPositions,
        });

        if (bundle.caiConfig || bundle.caiMemory || bundle.caiCalls.length > 0) {
          const stdPositions = strategyManager.standardTrader.getPositions();
          const stdConf = strategyManager.getStandardSummary().config;
          caiEngine.syncTradeParams({
            stopLossPct: stdConf.stopLossPct,
            takeProfitPct: stdConf.takeProfitPct,
            slippageFeePct: stdConf.slippageFeePct,
            buyAmountSol: stdConf.buyAmountSol,
            maxHoldHours: stdConf.maxHoldHours,
          });
          caiEngine.mergeFromCloud(
            bundle.caiConfig,
            bundle.caiCalls,
            stdPositions,
            bundle.caiMemory
          );
        }

        for (const alert of bundle.recentAlerts) {
          if (!alertsHistory.some((a) => a.id === alert.id)) {
            alertsHistory.push(alert);
            alertedMints.add(alert.mint);
          }
        }
        for (const kol of bundle.kols) {
          kolStore.set(kol.handle, kol);
        }
        for (const customSrc of bundle.customHunterSources) {
          const exists = hunterSources.some(
            (s) => s.kind === customSrc.kind && s.target.toLowerCase() === customSrc.target.toLowerCase()
          );
          if (!exists) {
            hunterSources.push(customSrc);
          }
        }
      }
    } catch (err) {
      console.error('SV2 Supabase boot hydration warning:', err);
    }
  }

  retrainCaiFromStandardBenchmark({ bumpVersion: false, skipAutoCalibrate: true });
  if (sbStatus.schemaReady) {
    persistCaiSnapshot();
  }
}

async function startServer() {
  await bootHydrateState();

  const app = express();
  app.use(compression({ threshold: 1024 }));
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/radar', (_req, res) => {
    res.json(buildSnapshot());
  });

  app.get('/api/system/supabase-status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(getSupabaseStatus());
  });

  app.post('/api/system/supabase-recheck', async (_req, res) => {
    const status = await verifySupabaseConnectionAndSchema();
    if (status.schemaReady) {
      await bootHydrateState();
      broadcast({ type: 'snapshot', payload: buildSnapshot() });
    } else {
      broadcast({ type: 'supabase:status', payload: status });
    }
    res.json({ ok: true, status, supabaseStatus: status });
  });

  app.get('/api/strategies', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      standard: strategyManager.getStandardSummary(),
      sandbox: strategyManager.getSandboxSnapshotWithBenchmark(),
    });
  });

  app.get('/api/cai/decisions', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ decisions: getRecentCaiDecisions(30) });
  });

  app.get('/api/alerts', (req, res) => {
    const sinceRaw = typeof req.query.since === 'string' ? req.query.since : '';
    const sinceMs = sinceRaw ? Date.parse(sinceRaw) : Number.NaN;
    if (Number.isFinite(sinceMs)) {
      res.json({
        alerts: alertsHistory.filter((a) => (Date.parse(a.triggeredAt) || 0) > sinceMs),
      });
      return;
    }
    res.json({ alerts: alertsHistory.slice(0, 100) });
  });

  app.post('/api/scan', async (_req, res) => {
    void pipeline.runLiveScanCycle();
    res.json({ ok: true, isScanning: true });
  });

  app.post('/api/criteria', (req, res) => {
    const body = req.body as Partial<FilterCriteria>;
    const next: FilterCriteria = {
      mcMin: typeof body.mcMin === 'number' && body.mcMin >= 0 ? body.mcMin : criteria.mcMin,
      mcMax: typeof body.mcMax === 'number' && body.mcMax >= 0 ? body.mcMax : criteria.mcMax,
      ageMinMinutes:
        typeof body.ageMinMinutes === 'number' && body.ageMinMinutes >= 0
          ? body.ageMinMinutes
          : criteria.ageMinMinutes,
      ageMaxMinutes:
        typeof body.ageMaxMinutes === 'number' && body.ageMaxMinutes >= 0
          ? body.ageMaxMinutes
          : criteria.ageMaxMinutes,
      minHolders:
        typeof body.minHolders === 'number' && body.minHolders >= 0
          ? Math.floor(body.minHolders)
          : criteria.minHolders,
      minSmartMoney:
        typeof body.minSmartMoney === 'number' && body.minSmartMoney >= 0
          ? Math.floor(body.minSmartMoney)
          : criteria.minSmartMoney,
      minGmgnKol:
        typeof body.minGmgnKol === 'number' && body.minGmgnKol >= 0
          ? Math.floor(body.minGmgnKol)
          : criteria.minGmgnKol,
      minInteractions:
        typeof body.minInteractions === 'number' && body.minInteractions >= 0
          ? Math.floor(body.minInteractions)
          : criteria.minInteractions,
      minViews:
        typeof body.minViews === 'number' && body.minViews >= 0
          ? Math.floor(body.minViews)
          : criteria.minViews,
      minFollowers:
        typeof body.minFollowers === 'number' && body.minFollowers >= 0
          ? Math.floor(body.minFollowers)
          : criteria.minFollowers,
      excludeBots:
        typeof body.excludeBots === 'boolean' ? body.excludeBots : criteria.excludeBots,
    };
    if (next.mcMax < next.mcMin) next.mcMax = next.mcMin;
    if (next.ageMaxMinutes < next.ageMinMinutes) next.ageMaxMinutes = next.ageMinMinutes;

    criteria = next;
    void saveCriteriaToDb(criteria);

    alertedMints.clear();
    pipeline.archiveAndPruneOutOfRangeTokens();

    for (const [handle, kol] of kolStore.entries()) {
      kolStore.set(handle, evaluateKolBotScore(kol, criteria.minFollowers));
    }
    pipeline.reevaluateAllAndCheckAlerts();

    broadcast({ type: 'criteria:updated', payload: { criteria } });
    broadcast({
      type: 'kols:updated',
      payload: { kols: pipeline.getSortedKols(), clusters: pipeline.getClusters() },
    });
    broadcast({
      type: 'tokens:updated',
      payload: {
        tokens: pipeline.getSortedTokens(),
        clusters: pipeline.getClusters(),
        lastScanAt: pipeline.lastScanAt ?? new Date().toISOString(),
        nextScanAt: pipeline.nextScanAt ?? new Date(Date.now() + SCAN_INTERVAL_MS).toISOString(),
        scanCycleCount: pipeline.scanCycleCount,
        isScanning: pipeline.isScanning,
      },
    });
    res.json({ ok: true, criteria });
  });

  app.post('/api/kols/:handle/override', (req, res) => {
    const handle = req.params.handle;
    if (!/^[A-Za-z0-9_]{1,30}$/.test(handle)) {
      res.status(400).json({ error: 'Handle không hợp lệ' });
      return;
    }
    const existing = kolStore.get(handle);
    if (!existing) {
      res.status(404).json({ error: 'Không tìm thấy tài khoản X' });
      return;
    }
    const override = req.body?.override;
    if (override !== 'trusted' && override !== 'bot' && override !== null) {
      res.status(400).json({ error: 'Giá trị override không hợp lệ' });
      return;
    }

    const updated = evaluateKolBotScore(
      { ...existing, manualOverride: override },
      criteria.minFollowers
    );
    kolStore.set(handle, updated);
    void upsertKolRecord(updated);
    pipeline.reevaluateAllAndCheckAlerts();

    broadcast({
      type: 'kols:updated',
      payload: { kols: pipeline.getSortedKols(), clusters: pipeline.getClusters() },
    });
    broadcast({
      type: 'tokens:updated',
      payload: {
        tokens: pipeline.getSortedTokens(),
        clusters: pipeline.getClusters(),
        lastScanAt: pipeline.lastScanAt ?? new Date().toISOString(),
        nextScanAt: pipeline.nextScanAt ?? new Date(Date.now() + SCAN_INTERVAL_MS).toISOString(),
        scanCycleCount: pipeline.scanCycleCount,
        isScanning: pipeline.isScanning,
      },
    });
    res.json({ ok: true, kol: updated });
  });

  app.post('/api/tokens/add', async (req, res) => {
    const mintRaw = typeof req.body?.mint === 'string' ? req.body.mint.trim() : '';
    const tweetUrlRaw = typeof req.body?.tweetUrl === 'string' ? req.body.tweetUrl.trim() : '';

    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mintRaw)) {
      res.status(400).json({ error: 'Địa chỉ CA Solana không hợp lệ (Base58 32-44 ký tự).' });
      return;
    }

    let handle = '';
    let tweetId = '';
    if (tweetUrlRaw) {
      const m = tweetUrlRaw.match(
        /^https:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,30})\/status\/(\d+)/
      );
      if (!m) {
        res.status(400).json({ error: 'Link bài X phải có dạng https://x.com/<handle>/status/<id>.' });
        return;
      }
      handle = m[1];
      tweetId = m[2];
    }

    const existingTok = tokenStore.get(mintRaw);
    let token: MonitoredToken = existingTok ?? {
      mint: mintRaw,
      symbol: mintRaw.slice(0, 6),
      name: mintRaw.slice(0, 8),
      imageUrl: null,
      dexUrl: `https://dexscreener.com/solana/${mintRaw}`,
      debotUrl: `https://debot.ai/token/solana/${mintRaw}`,
      dexId: null,
      priceUsd: null,
      priceChange5m: null,
      priceChange1h: null,
      priceChange24h: null,
      volume24h: null,
      buys24h: null,
      sells24h: null,
      liveMc: null,
      liveLp: null,
      pairCreatedAt: null,
      liveAgeMinutes: null,
      holders: null,
      holdersSource: null,
      top10Pct: null,
      lpLockedPct: null,
      rugScore: null,
      logMc: null,
      logLp: null,
      logAgeMinutes: null,
      calls: [],
      bestCaller: handle,
      totalCallCount: 0,
      uniqueCallerCount: 0,
      signal: rollingIndex.getSignal(mintRaw, handle ? [handle] : []),
      source: 'manual',
      lastUpdatedAt: null,
      gates: {
        mcPass: null,
        agePass: null,
        holdersPass: null,
        nonBotPass: null,
        engagementPass: null,
        overallStatus: 'pending',
        failReasons: [],
        passCount: 0,
        totalGates: 5,
      },
    };

    const [dexMap, onChain] = await Promise.all([
      fetchDexScreenerBatch([mintRaw]),
      fetchTokenHoldersAndRisk(mintRaw),
    ]);
    token = applyDexPairToToken(token, dexMap.get(mintRaw));
    if (onChain.holders !== null) token.holders = onChain.holders;
    if (onChain.holdersSource !== null) token.holdersSource = onChain.holdersSource;
    if (onChain.top10Pct !== null) token.top10Pct = onChain.top10Pct;
    if (onChain.lpLockedPct !== null) token.lpLockedPct = onChain.lpLockedPct;
    if (onChain.rugScore !== null) token.rugScore = onChain.rugScore;
    if (!token.imageUrl && onChain.imageUrl) token.imageUrl = onChain.imageUrl;

    if (handle && tweetId && !token.calls.some((c) => c.tweetId === tweetId)) {
      const nowIso = new Date().toISOString();
      const newCall = {
        tweetId,
        tweetUrl: `https://x.com/${handle}/status/${tweetId}`,
        handle,
        calledAt: nowIso,
        mcAtCall: token.liveMc,
        text: null,
        likes: null,
        retweets: null,
        replies: null,
        bookmarks: null,
        views: null,
        totalInteractions: null,
        delayMinutes: 0,
        logVerdict: 'manual',
        logScore: null,
        engagementLoaded: false,
      };
      const { updatedCall, authorData } = await fetchFxTwitterPost(newCall);
      token.calls.unshift(updatedCall);
      token.totalCallCount = token.calls.length;
      token.uniqueCallerCount = new Set(token.calls.map((c) => c.handle)).size;

      const sig = rollingIndex.addCase({
        ca: mintRaw,
        token: token.symbol,
        account: handle,
        tsMs: Date.now(),
      });
      token.signal = sig;

      if (sig.isMultiCallAlert) {
        const multiAlert: PushAlertEvent = {
          id: `multicall-${mintRaw}-${Date.now()}`,
          mint: mintRaw,
          symbol: token.symbol,
          name: token.name,
          triggeredAt: nowIso,
          alertKind: 'multi_call',
          mc: token.liveMc ?? 0,
          ageMinutes: token.liveAgeMinutes ?? 0,
          holders: token.holders ?? 0,
          caller: sig.effectiveIndependentSources.join(', '),
          callerFollowers: authorData?.followers ?? null,
          interactions: updatedCall.totalInteractions ?? 0,
          signalTier: sig.tier,
          independentSources: sig.effectiveIndependentSources.length,
          spreadMinutes: sig.spreadMinutes,
          tweetUrl: updatedCall.tweetUrl,
          debotUrl: token.debotUrl,
          dexUrl: token.dexUrl,
          reason: `${sig.rawDistinctAccounts.length} tài khoản (${sig.effectiveIndependentSources.length} nguồn độc lập) · Spread ${sig.spreadMinutes}p`,
        };
        const opened = await pipeline.emitAlertAndPaperTrade(
          multiAlert,
          token,
          dexMap.get(mintRaw)?.pairAddress ?? null
        );
        if (opened) {
          broadcast({
            type: 'paper:updated',
            payload: strategyManager.getSandboxSnapshotWithBenchmark(),
          });
        }
      }

      if (!kolStore.has(handle)) {
        const baseKol: KolProfile = {
          handle,
          name: authorData?.name || handle,
          avatarUrl: authorData?.avatar_url || null,
          followers: authorData?.followers ?? null,
          following: authorData?.following ?? null,
          tweetsCount: null,
          joinedAt: authorData?.joined || null,
          verified: Boolean(authorData?.verification?.verified),
          description: authorData?.description || '',
          callsInLog: 1,
          uniqueTokensCalled: 1,
          avgCallIntervalMinutes: null,
          clusteredWith: rollingIndex.getClusteredPeersFor(handle),
          botScore: 20,
          botReasons: [],
          verdict: 'human_kol',
          manualOverride: null,
          lastCheckedAt: nowIso,
          discoveredVia: 'manual',
          discoveredAt: nowIso,
          trackedCallsWithMc: 0,
          winningCalls: 0,
          x2Calls: 0,
          winRatePct: null,
          avgMultiplier: null,
          bestMultiplier: null,
          bestSymbol: null,
        };
        const fullKol = await fetchFxTwitterProfile(handle, baseKol);
        const scored = evaluateKolBotScore(fullKol, criteria.minFollowers);
        kolStore.set(handle, scored);
        void upsertKolRecord(scored);
      }
    }

    tokenStore.set(mintRaw, token);
    void upsertTokenRecord(token);
    await pipeline.reevaluateAllAndCheckAlerts();

    broadcast({
      type: 'kols:updated',
      payload: { kols: pipeline.getSortedKols(), clusters: pipeline.getClusters() },
    });
    broadcast({
      type: 'tokens:updated',
      payload: {
        tokens: pipeline.getSortedTokens(),
        clusters: pipeline.getClusters(),
        lastScanAt: pipeline.lastScanAt ?? new Date().toISOString(),
        nextScanAt: pipeline.nextScanAt ?? new Date(Date.now() + SCAN_INTERVAL_MS).toISOString(),
        scanCycleCount: pipeline.scanCycleCount,
        isScanning: pipeline.isScanning,
      },
    });
    res.json({ ok: true, token: tokenStore.get(mintRaw) });
  });

  app.post('/api/import-log', (req, res) => {
    const markdown = typeof req.body?.markdown === 'string' ? req.body.markdown : '';
    const replace = Boolean(req.body?.replace);
    if (!markdown.trim() || markdown.length > 900_000) {
      res.status(400).json({ error: 'Nội dung file markdown không hợp lệ hoặc quá lớn.' });
      return;
    }
    const result = pipeline.ingestMarkdownLog(markdown, replace, true);
    if (result.addedTokens === 0 && result.addedCalls === 0) {
      res.status(400).json({ error: 'Không tìm thấy case token Solana hợp lệ trong file markdown.' });
      return;
    }
    broadcast({ type: 'snapshot', payload: buildSnapshot() });
    void pipeline.runLiveScanCycle();
    res.json({ ok: true, ...result });
  });

  app.post('/api/discover', async (_req, res) => {
    const discovered = await fetchDexTrendingSolanaWithX();
    const newItems = discovered.filter((d) => !tokenStore.has(d.mint));
    let added = 0;

    if (newItems.length > 0) {
      const dexMap = await fetchDexScreenerBatch(newItems.map((i) => i.mint));
      for (const item of newItems) {
        const pair = dexMap.get(item.mint);
        if (!pair) continue;
        const mc = pair.marketCap ?? pair.fdv ?? 0;
        if (mc < criteria.mcMin * 0.5 || mc > criteria.mcMax * 2) continue;

        let tok: MonitoredToken = {
          mint: item.mint,
          symbol: pair.baseToken?.symbol || item.mint.slice(0, 5),
          name: pair.baseToken?.name || item.mint.slice(0, 8),
          imageUrl: pair.info?.imageUrl || null,
          dexUrl: pair.url || `https://dexscreener.com/solana/${item.mint}`,
          debotUrl: `https://debot.ai/token/solana/${item.mint}`,
          dexId: pair.dexId || null,
          priceUsd: null,
          priceChange5m: null,
          priceChange1h: null,
          priceChange24h: null,
          volume24h: null,
          buys24h: null,
          sells24h: null,
          liveMc: null,
          liveLp: null,
          pairCreatedAt: null,
          liveAgeMinutes: null,
          holders: null,
          holdersSource: null,
          top10Pct: null,
          lpLockedPct: null,
          rugScore: null,
          logMc: null,
          logLp: null,
          logAgeMinutes: null,
          calls: [],
          bestCaller: '',
          totalCallCount: 0,
          uniqueCallerCount: 0,
          signal: rollingIndex.getSignal(item.mint, []),
          source: 'dex_discovery',
          lastUpdatedAt: null,
          gates: {
            mcPass: null,
            agePass: null,
            holdersPass: null,
            nonBotPass: null,
            engagementPass: null,
            overallStatus: 'pending',
            failReasons: [],
            passCount: 0,
            totalGates: 5,
          },
        };
        tok = applyDexPairToToken(tok, pair);
        tokenStore.set(item.mint, tok);
        void upsertTokenRecord(tok);
        added += 1;
      }
      if (added > 0) {
        void pipeline.runLiveScanCycle();
      }
    }

    res.json({ ok: true, discoveredCount: added });
  });

  app.post('/api/hunter/run', async (_req, res) => {
    const summary = await pipeline.runHunterCycle(true);
    res.json({ ok: true, ...summary, hunterSources });
  });

  app.post('/api/hunter/sources', async (req, res) => {
    const kind = req.body?.kind;
    const rawTarget = typeof req.body?.target === 'string' ? req.body.target.trim() : '';
    const customLabel = typeof req.body?.label === 'string' ? req.body.label.trim() : '';

    if (kind === 'telegram_channel') {
      const slug = normalizeTelegramSlug(rawTarget);
      if (!slug) {
        res.status(400).json({
          error: 'Nhập username kênh Telegram công khai hợp lệ (ví dụ: @solana_alpha hoặc https://t.me/s/solana_alpha).',
        });
        return;
      }
      const existing = hunterSources.find(
        (s) => s.kind === 'telegram_channel' && s.target.toLowerCase() === slug.toLowerCase()
      );
      if (existing) {
        res.status(400).json({ error: `Kênh Telegram @${slug} đã được kết nối.` });
        return;
      }

      const newSource: KolHunterSource = {
        id: `tg-${slug.toLowerCase()}-${Date.now()}`,
        kind: 'telegram_channel',
        label: customLabel || `Telegram Alpha @${slug}`,
        target: slug,
        builtIn: false,
        enabled: true,
        status: 'idle',
        lastRunAt: null,
        lastError: null,
        discoveredKolsCount: 0,
        discoveredCasCount: 0,
      };
      hunterSources.push(newSource);
      saveHunterSources(HUNTER_SOURCES_PATH, hunterSources);
      void syncCustomHunterSourcesToDb(hunterSources);
      const summary = await pipeline.runHunterCycle();
      res.json({ ok: true, source: newSource, ...summary, hunterSources });
      return;
    }

    if (kind === 'dex_keyword_search') {
      if (!/^[A-Za-z0-9 _-]{2,40}$/.test(rawTarget)) {
        res.status(400).json({
          error: 'Từ khóa săn DexScreener chỉ gồm chữ/số/khoảng trắng (2–40 ký tự).',
        });
        return;
      }
      const existing = hunterSources.find(
        (s) => s.kind === 'dex_keyword_search' && s.target.toLowerCase() === rawTarget.toLowerCase()
      );
      if (existing) {
        res.status(400).json({ error: `Từ khóa "${rawTarget}" đã tồn tại.` });
        return;
      }

      const newSource: KolHunterSource = {
        id: `dexkw-${Date.now()}`,
        kind: 'dex_keyword_search',
        label: customLabel || `DexScreener Social Sweep (${rawTarget})`,
        target: rawTarget,
        builtIn: false,
        enabled: true,
        status: 'idle',
        lastRunAt: null,
        lastError: null,
        discoveredKolsCount: 0,
        discoveredCasCount: 0,
      };
      hunterSources.push(newSource);
      saveHunterSources(HUNTER_SOURCES_PATH, hunterSources);
      void syncCustomHunterSourcesToDb(hunterSources);
      const summary = await pipeline.runHunterCycle();
      res.json({ ok: true, source: newSource, ...summary, hunterSources });
      return;
    }

    res.status(400).json({ error: 'Loại nguồn săn không hợp lệ.' });
  });

  app.post('/api/hunter/sources/:id/toggle', (req, res) => {
    const id = req.params.id;
    const src = hunterSources.find((s) => s.id === id);
    if (!src) {
      res.status(404).json({ error: 'Không tìm thấy nguồn săn.' });
      return;
    }
    if (src.kind === 'x_search_api' && !hasMonidSearchKey()) {
      res.status(400).json({
        error: 'Cần cấu hình MONID_API_KEY, TWITTERAPI_IO_KEY hoặc X_BEARER_TOKEN trong biến môi trường server.',
      });
      return;
    }
    if (src.kind === 'apify_x_sniper' && !hasApifyKey()) {
      res.status(400).json({
        error: 'Cần cấu hình APIFY_API_TOKEN trong biến môi trường server.',
      });
      return;
    }
    if ((src.kind === 'gmgn_smart_rank' || src.kind === 'gmgn_kol_feed') && !hasGmgnApiKey()) {
      res.status(400).json({
        error: 'Cần thêm GMGN_API_KEY vào biến môi trường server.',
      });
      return;
    }
    src.enabled = !src.enabled;
    src.status = src.enabled ? 'active' : 'idle';
    saveHunterSources(HUNTER_SOURCES_PATH, hunterSources);
    void syncCustomHunterSourcesToDb(hunterSources);
    broadcast({
      type: 'hunter:updated',
      payload: { hunterSources, isHunting: pipeline.isHunting, lastHuntAt: pipeline.lastHuntAt },
    });
    res.json({ ok: true, source: src, hunterSources });
  });

  app.delete('/api/hunter/sources/:id', (req, res) => {
    const id = req.params.id;
    const idx = hunterSources.findIndex((s) => s.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Không tìm thấy nguồn săn.' });
      return;
    }
    if (hunterSources[idx].builtIn) {
      res.status(400).json({ error: 'Không thể xóa nguồn tích hợp mặc định, bạn có thể tắt nguồn này.' });
      return;
    }
    hunterSources.splice(idx, 1);
    saveHunterSources(HUNTER_SOURCES_PATH, hunterSources);
    broadcast({
      type: 'hunter:updated',
      payload: { hunterSources, isHunting: pipeline.isHunting, lastHuntAt: pipeline.lastHuntAt },
    });
    res.json({ ok: true, hunterSources });
  });

  app.post('/api/hunter/watchlist', async (req, res) => {
    const rawHandle = typeof req.body?.handle === 'string' ? req.body.handle.trim().replace(/^@/, '') : '';
    if (!/^[A-Za-z0-9_]{1,30}$/.test(rawHandle)) {
      res.status(400).json({ error: 'Handle X không hợp lệ (chỉ gồm chữ, số, dấu gạch dưới).' });
      return;
    }
    const nowIso = new Date().toISOString();
    const existing = kolStore.get(rawHandle);
    const baseKol: KolProfile = existing ?? {
      handle: rawHandle,
      name: rawHandle,
      avatarUrl: null,
      followers: null,
      following: null,
      tweetsCount: null,
      joinedAt: null,
      verified: false,
      description: '',
      callsInLog: 0,
      uniqueTokensCalled: 0,
      avgCallIntervalMinutes: null,
      clusteredWith: rollingIndex.getClusteredPeersFor(rawHandle),
      botScore: 25,
      botReasons: ['Đã thêm theo dõi · Đang kiểm tra hồ sơ X...'],
      verdict: 'suspect',
      manualOverride: null,
      lastCheckedAt: null,
      discoveredVia: 'manual',
      discoveredAt: nowIso,
      trackedCallsWithMc: 0,
      winningCalls: 0,
      x2Calls: 0,
      winRatePct: null,
      avgMultiplier: null,
      bestMultiplier: null,
      bestSymbol: null,
    };

    const refreshed = await fetchFxTwitterProfile(rawHandle, baseKol, { allowMonidFallback: true });
    const evaluated = computeKolPerformance(
      evaluateKolBotScore(refreshed, criteria.minFollowers),
      tokenStore.values()
    );
    kolStore.set(rawHandle, evaluated);
    void upsertKolRecord(evaluated);

    broadcast({
      type: 'kols:updated',
      payload: { kols: pipeline.getSortedKols(), clusters: pipeline.getClusters() },
    });
    res.json({ ok: true, kol: evaluated });
  });

  app.post('/api/hunter/ingest', async (req, res) => {
    const expectedSecret = process.env.WEBHOOK_SECRET?.trim();
    if (expectedSecret) {
      const headerSecret =
        (req.header('x-webhook-secret') ?? '').trim() ||
        (req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
      if (!headerSecret || !timingSafeSecretEquals(headerSecret, expectedSecret)) {
        res.status(401).json({ error: 'Unauthorized: WEBHOOK_SECRET không khớp.' });
        return;
      }
    }

    const rawItems = Array.isArray(req.body?.items)
      ? req.body.items
      : req.body?.ca
        ? [req.body]
        : [];
    if (rawItems.length === 0 || rawItems.length > 50) {
      res.status(400).json({ error: 'Cần truyền từ 1 đến 50 case hợp lệ.' });
      return;
    }

    const candidates: HuntedSignalCandidate[] = [];
    for (const item of rawItems) {
      const ca = typeof item?.ca === 'string' ? item.ca.trim() : '';
      const account = typeof item?.account === 'string' ? item.account.trim().replace(/^@/, '') : '';
      const tweetUrl = typeof item?.tweetUrl === 'string' ? item.tweetUrl.trim() : '';
      if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(ca)) continue;
      if (!/^[A-Za-z0-9_]{1,30}$/.test(account)) continue;

      let tweetId: string | null = null;
      let cleanUrl: string | null = `https://x.com/${account}`;
      if (tweetUrl) {
        const m = tweetUrl.match(/^https:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,30})\/status\/(\d+)/);
        if (m) {
          tweetId = m[2];
          cleanUrl = `https://x.com/${m[1]}/status/${m[2]}`;
        }
      }

      const tsMs = typeof item?.tsMs === 'number' && Number.isFinite(item.tsMs) ? item.tsMs : Date.now();
      candidates.push({
        mint: ca,
        symbolHint: typeof item?.token === 'string' ? item.token.slice(0, 20) : undefined,
        handle: account,
        tweetId,
        tweetUrl: cleanUrl,
        calledAt: new Date(tsMs).toISOString(),
        text: typeof item?.text === 'string' ? item.text.slice(0, 280) : null,
        discoveredVia: 'x_search_api',
        sourceId: 'webhook-ingest',
      });
    }

    if (candidates.length === 0) {
      res.status(400).json({ error: 'Không có case nào đúng định dạng CA Solana + tài khoản X.' });
      return;
    }

    const summary = await pipeline.ingestHuntedCandidates(candidates);
    broadcast({
      type: 'kols:updated',
      payload: { kols: pipeline.getSortedKols(), clusters: pipeline.getClusters() },
    });
    broadcast({
      type: 'tokens:updated',
      payload: {
        tokens: pipeline.getSortedTokens(),
        clusters: pipeline.getClusters(),
        lastScanAt: pipeline.lastScanAt ?? new Date().toISOString(),
        nextScanAt: pipeline.nextScanAt ?? new Date(Date.now() + SCAN_INTERVAL_MS).toISOString(),
        scanCycleCount: pipeline.scanCycleCount,
        isScanning: pipeline.isScanning,
      },
    });
    res.json({
      ok: true,
      addedKols: summary.addedKols,
      addedTokens: summary.addedTokens,
      addedCalls: summary.addedCalls,
    });
  });

  app.post('/api/webhook', (req, res) => {
    const raw = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!raw) {
      webhookUrl = null;
      res.json({ ok: true, configured: false });
      return;
    }
    if (!isAllowedWebhookUrl(raw)) {
      res.status(400).json({
        error: 'Chỉ hỗ trợ HTTPS webhook chính thức của discord.com hoặc api.telegram.org.',
      });
      return;
    }
    webhookUrl = raw;
    res.json({ ok: true, configured: true });
  });

  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      status: 'alive',
      version: 'sv2',
      uptimeSec: Math.round(process.uptime()),
      monitoredTokens: tokenStore.size,
      openPaperTrades: strategyManager.getOpenMints().length,
      supabase: getSupabaseStatus(),
      lastScanAt: pipeline.lastScanAt,
      lastHuntAt: pipeline.lastHuntAt,
    });
  });

  app.get('/api/paper-trading', (_req, res) => {
    res.json(strategyManager.getSandboxSnapshotWithBenchmark());
  });

  app.post('/api/paper-trading/config', async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const patch = {
      enabled: typeof body?.enabled === 'boolean' ? body.enabled : undefined,
      buyAmountSol: typeof body?.buyAmountSol === 'number' ? body.buyAmountSol : undefined,
      takeProfitPct: typeof body?.takeProfitPct === 'number' ? body.takeProfitPct : undefined,
      stopLossPct: typeof body?.stopLossPct === 'number' ? body.stopLossPct : undefined,
      slippageFeePct:
        typeof body?.slippageFeePct === 'number' ? body.slippageFeePct : undefined,
      triggerMode:
        body?.triggerMode === 'five_gates' || body?.triggerMode === 'all_alerts'
          ? (body.triggerMode as 'five_gates' | 'all_alerts')
          : undefined,
      maxHoldHours: typeof body?.maxHoldHours === 'number' ? body.maxHoldHours : undefined,
    };
    await strategyManager.updateSandboxConfig(patch);
    strategyManager.reconcileActiveSignals(tokenStore.values(), alertsHistory);
    const snapshot = strategyManager.getSandboxSnapshotWithBenchmark();
    broadcast({ type: 'paper:updated', payload: snapshot });
    // Note: sandbox config changes DO NOT touch CAI's standard benchmark training!
    res.json({ ok: true, paperTrading: snapshot });
  });

  app.post('/api/paper-trading/seed', (_req, res) => {
    const result = strategyManager.seedFromMatchedTokens(
      Array.from(tokenStore.values()),
      alertsHistory
    );
    const snapshot = strategyManager.getSandboxSnapshotWithBenchmark();
    const opened = result.sandboxOpened;
    if (opened > 0 || result.standardOpened > 0) {
      broadcast({ type: 'paper:updated', payload: snapshot });
      syncCaiAndBroadcast(true);
    }
    res.json({ ok: true, opened, paperTrading: snapshot });
  });

  app.post('/api/paper-trading/positions/:id/close', (req, res) => {
    const id = req.params.id;
    if (!id || id.length > 80) {
      res.status(400).json({ error: 'ID lệnh không hợp lệ.' });
      return;
    }
    const closed = strategyManager.manualCloseSandboxPosition(id);
    if (!closed) {
      res.status(404).json({ error: 'Không tìm thấy lệnh Sandbox đang mở.' });
      return;
    }
    const snapshot = strategyManager.getSandboxSnapshotWithBenchmark();
    broadcast({ type: 'paper:updated', payload: snapshot });
    res.json({ ok: true, position: closed, paperTrading: snapshot });
  });

  app.post('/api/paper-trading/reset', async (_req, res) => {
    const snapshot = await strategyManager.resetSandbox();
    broadcast({ type: 'paper:updated', payload: snapshot });
    res.json({ ok: true, paperTrading: snapshot });
  });

  app.get('/api/cai', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    syncCaiAndBroadcast(false);
    res.json(caiEngine.getSnapshot());
  });

  app.post('/api/cai/retrain', async (_req, res) => {
    retrainCaiFromStandardBenchmark();
    await triggerCaiGeminiBrainLearning();
    persistCaiSnapshot();
    syncCaiAndBroadcast(true);
    res.json({ ok: true, cai: caiEngine.getSnapshot() });
  });

  app.post('/api/cai/config', (req, res) => {
    const body = req.body as Record<string, unknown>;
    const patch = {
      enabled: typeof body?.enabled === 'boolean' ? body.enabled : undefined,
      minScore: typeof body?.minScore === 'number' ? body.minScore : undefined,
      autoRetrainOnClose:
        typeof body?.autoRetrainOnClose === 'boolean' ? body.autoRetrainOnClose : undefined,
      autoCalibrateOnRetrain:
        typeof body?.autoCalibrateOnRetrain === 'boolean'
          ? body.autoCalibrateOnRetrain
          : undefined,
      preTradeAiGate:
        typeof body?.preTradeAiGate === 'boolean' ? body.preTradeAiGate : undefined,
    };
    const stdSummary = strategyManager.getStandardSummary();
    caiEngine.syncTradeParams({
      stopLossPct: stdSummary.config.stopLossPct,
      takeProfitPct: stdSummary.config.takeProfitPct,
      slippageFeePct: stdSummary.config.slippageFeePct,
      buyAmountSol: stdSummary.config.buyAmountSol,
      maxHoldHours: stdSummary.config.maxHoldHours,
    });
    caiEngine.updateConfig(patch, strategyManager.standardTrader.getPositions());
    persistCaiSnapshot();
    syncCaiAndBroadcast(true);
    res.json({ ok: true, cai: caiEngine.getSnapshot() });
  });

  app.post('/api/cai/calls/:id/close', async (req, res) => {
    const id = req.params.id;
    if (!id || id.length > 128) {
      res.status(400).json({ error: 'ID kèo CAI không hợp lệ.' });
      return;
    }

    const existing = caiEngine.getSnapshot().calls.find((c) => c.id === id);
    if (!existing || existing.outcomeStatus !== 'open') {
      res.status(404).json({ error: 'Không tìm thấy kèo CAI đang mở.' });
      return;
    }

    const stdSummary = strategyManager.getStandardSummary();
    caiEngine.syncTradeParams({
      stopLossPct: stdSummary.config.stopLossPct,
      takeProfitPct: stdSummary.config.takeProfitPct,
      slippageFeePct: stdSummary.config.slippageFeePct,
      buyAmountSol: stdSummary.config.buyAmountSol,
      maxHoldHours: stdSummary.config.maxHoldHours,
    });

    let liveQuote: { priceUsd?: number | null; marketCap?: number | null } | null = null;
    try {
      const pairs = await fetchDexScreenerBatch([existing.mint]);
      const pair = pairs.get(existing.mint);
      const parsedPrice = pair?.priceUsd ? Number.parseFloat(pair.priceUsd) : Number.NaN;
      if (Number.isFinite(parsedPrice) && parsedPrice > 0) {
        liveQuote = {
          priceUsd: parsedPrice,
          marketCap: pair?.marketCap ?? pair?.fdv ?? null,
        };
      }
    } catch {
      // Fall back to tokenStore
    }
    if (!liveQuote) {
      const tok = tokenStore.get(existing.mint);
      if (tok && tok.priceUsd && tok.priceUsd > 0) {
        liveQuote = { priceUsd: tok.priceUsd, marketCap: tok.liveMc ?? null };
      }
    }

    const closed = caiEngine.manualCloseCall(id, liveQuote);
    if (!closed) {
      res.status(404).json({ error: 'Không tìm thấy kèo CAI đang mở.' });
      return;
    }

    persistCaiSnapshot();
    syncCaiAndBroadcast(true);
    res.json({ ok: true, call: closed, cai: caiEngine.getSnapshot() });
  });

  app.post('/api/cai/reset', (_req, res) => {
    caiEngine.resetCalls();
    persistCaiSnapshot();
    syncCaiAndBroadcast(true);
    res.json({ ok: true, cai: caiEngine.getSnapshot() });
  });

  const getObserverInput = (scope: 'standard' | 'sandbox' = 'standard') => ({
    uptimeSec: process.uptime(),
    lastScanAt: pipeline.lastScanAt,
    lastHuntAt: pipeline.lastHuntAt,
    tokens: Array.from(tokenStore.values()),
    kols: Array.from(kolStore.values()),
    clusters: pipeline.getClusters(),
    hunterSources,
    criteria,
    paper: strategyManager.getSandboxSnapshotWithBenchmark(),
    standardSummary: strategyManager.getStandardSummary(),
    standardPositions: strategyManager.standardTrader.getPositions(),
    analysisScope: scope,
    cai: caiEngine.getSnapshot(),
    supabaseStatus: getSupabaseStatus(),
    webhookConfigured: Boolean(webhookUrl || process.env.TELEGRAM_BOT_TOKEN?.trim()),
    dataDir: DATA_DIR,
  });

  app.post('/api/cai/analyze', async (req, res) => {
    const question =
      typeof req.body?.question === 'string' ? req.body.question.trim().slice(0, 500) : '';
    retrainCaiFromStandardBenchmark();
    syncCaiAndBroadcast(false);
    const caiSnap = caiEngine.getSnapshot();
    const obsReport = buildObserverReport(getObserverInput('standard'));
    const analysis = await analyzeCaiWithGemini(
      caiSnap,
      strategyManager.standardTrader.getPositions(),
      question,
      obsReport.architecture
    );
    res.json({ cai: caiSnap, analysis });
  });

  app.get('/api/observer', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const scope = req.query.scope === 'sandbox' ? 'sandbox' : 'standard';
    res.json(buildObserverReport(getObserverInput(scope)));
  });

  app.post('/api/observer/analyze', async (req, res) => {
    const question =
      typeof req.body?.question === 'string' ? req.body.question.trim().slice(0, 500) : '';
    const scope = req.body?.scope === 'sandbox' ? 'sandbox' : 'standard';
    const input = getObserverInput(scope);
    const report = buildObserverReport(input);
    const analysis = await analyzeObserverWithGemini(report, input, question);
    res.json({ report, analysis });
  });

  const server = http.createServer(app);
  wsGateway = new WsGateway({
    getSnapshot: buildSnapshot,
    getAlertsSince: (sinceIso) => {
      const sinceMs = Date.parse(sinceIso);
      if (!Number.isFinite(sinceMs)) return [];
      return alertsHistory.filter((a) => (Date.parse(a.triggeredAt) || 0) > sinceMs);
    },
  });

  const isDev = process.env.NODE_ENV !== 'production';
  if (isDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        watch: null,
        allowedHosts: true,
        ws: {
          server,
          path: '/vite-ws',
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use('/assets', express.static(path.join(distDir, 'assets'), { maxAge: '7d', immutable: true }));
    app.use(express.static(distDir, { index: false, maxAge: '1h' }));
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.on('upgrade', (req, socket, head) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname === '/ws') {
      wsGateway?.handleUpgrade(req, socket, head);
    } else if (!isDev || pathname !== '/vite-ws') {
      socket.destroy();
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    const sb = getSupabaseStatus();
    console.log(
      `SolPulse Radar SV2 listening on http://localhost:${PORT} [storage=${sb.storageMode}]`
    );
    void (async () => {
      await pipeline.runHunterCycle();
      await pipeline.runLiveScanCycle();
    })();
    setInterval(() => {
      void pipeline.runLiveScanCycle();
    }, SCAN_INTERVAL_MS);
    setInterval(() => {
      void pipeline.runHunterCycle();
    }, HUNTER_INTERVAL_MS);
    setInterval(() => {
      void runPaperPollCycle();
    }, PAPER_POLL_INTERVAL_MS);
  });
}

void startServer();

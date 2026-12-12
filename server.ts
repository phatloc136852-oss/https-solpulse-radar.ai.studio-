import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  computeKolPerformance,
  evaluateKolBotScore,
  evaluateTokenGates,
  formatShortAge,
  type ArchivedCallRoi,
} from './server/evaluator.ts';
import {
  applyGmgnSnapshotToToken,
  fetchGmgnTokenInfoCached,
  getGmgnCachedSnapshot,
  hasGmgnApiKey,
  isGmgnInCooldown,
} from './server/gmgn.ts';
import {
  hasXSearchKey,
  loadHunterSources,
  normalizeTelegramSlug,
  runDexKeywordSource,
  runDexXFeedSource,
  runGeckoSolanaFeedSource,
  runGmgnCalloutHunterSource,
  runGmgnRankHunterSource,
  runTelegramChannelSource,
  runTinyFishWebSource,
  runXSearchApiSource,
  saveHunterSources,
  type Gate5SniperTarget,
  type HuntedSignalCandidate,
} from './server/hunter.ts';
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
  CaiLearningEngine,
  type PendingPreTradeApproval,
} from './server/caiEngine.ts';
import {
  evaluatePreTradeWithGemini,
  hasGeminiApiKey,
  runGeminiBrainReflection,
} from './server/caiGemini.ts';
import {
  analyzeCaiWithGemini,
  analyzeObserverWithGemini,
  buildObserverReport,
} from './server/observer.ts';
import { parseXCallMarkdown } from './server/parser.ts';
import { PaperTradingEngine } from './server/paperTrader.ts';
import { RollingCAIndex } from './server/rollingIndex.ts';
import type {
  CoordinatedClusterPair,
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
const SCAN_INTERVAL_MS = 15_000;
const HUNTER_INTERVAL_MS = 30_000;
const PAPER_POLL_INTERVAL_MS = 5_000;
const INDEX_STATE_PATH = path.resolve(__dirname, '.data/live_ca_index_state.json');
const HUNTER_SOURCES_PATH = path.resolve(__dirname, '.data/hunter_sources.json');
const PAPER_TRADES_PATH = path.resolve(__dirname, '.data/paper_trades.json');
const CAI_STATE_PATH = path.resolve(__dirname, '.data/cai_state.json');

// Server-authoritative state
const tokenStore = new Map<string, MonitoredToken>();
const kolStore = new Map<string, KolProfile>();
const archivedRoiByHandle = new Map<string, Map<string, ArchivedCallRoi>>();
const alertedMints = new Set<string>();
const alertsHistory: PushAlertEvent[] = [];
const paperTrader = new PaperTradingEngine(PAPER_TRADES_PATH);
const caiEngine = new CaiLearningEngine(CAI_STATE_PATH);
{
  const pSnap = paperTrader.getSnapshot();
  caiEngine.retrain(
    pSnap.positions,
    pSnap.config.stopLossPct,
    pSnap.config.takeProfitPct,
    pSnap.config.slippageFeePct,
    pSnap.config.buyAmountSol,
    pSnap.config.maxHoldHours,
    { bumpVersion: false, skipAutoCalibrate: true }
  );
}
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
let sourceTitle = 'Săn tự động Real-time (GMGN · DexScreener · GeckoTerminal · X)';
let isScanning = false;
let isHunting = false;
let isPaperPolling = false;
let lastScanAt: string | null = null;
let nextScanAt: string | null = null;
let lastHuntAt: string | null = null;
let scanCycleCount = 0;
let bgCursor = 0;
let webhookUrl: string | null = null;

function isMcQualified(mc: number | null): boolean {
  return mc !== null && Number.isFinite(mc) && mc >= criteria.mcMin && mc <= criteria.mcMax;
}

function archiveAndPruneOutOfRangeTokens(): number {
  let pruned = 0;
  for (const [mint, tok] of tokenStore.entries()) {
    if (isMcQualified(tok.liveMc)) continue;

    if (tok.liveMc !== null && tok.liveMc > 0) {
      for (const c of tok.calls) {
        const entryMc = c.mcAtCall ?? tok.logMc;
        if (entryMc !== null && entryMc >= 500) {
          const hKey = c.handle.toLowerCase();
          let hMap = archivedRoiByHandle.get(hKey);
          if (!hMap) {
            hMap = new Map<string, ArchivedCallRoi>();
            archivedRoiByHandle.set(hKey, hMap);
          }
          hMap.set(mint, {
            mint,
            symbol: tok.symbol,
            mcAtCall: entryMc,
            lastLiveMc: tok.liveMc,
          });
        }
      }
    }

    tokenStore.delete(mint);
    alertedMints.delete(mint);
    pruned += 1;
  }
  return pruned;
}

function isAllowedWebhookUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'discord.com' ||
      host === 'discordapp.com' ||
      host === 'api.telegram.org'
    );
  } catch {
    return false;
  }
}

async function dispatchExternalWebhook(alert: PushAlertEvent): Promise<void> {
  if (!webhookUrl || !isAllowedWebhookUrl(webhookUrl)) return;
  try {
    const prefix =
      alert.alertKind === 'multi_call'
        ? `📡 MULTI-CALL ĐỘC LẬP: $${alert.symbol}`
        : `🚀 ĐẠT ĐỦ 5/5 ĐIỀU KIỆN: $${alert.symbol}`;
    const summary = [
      `${prefix} (${alert.name})`,
      `MC: $${(alert.mc / 1000).toFixed(1)}K | Tuổi: ${formatShortAge(alert.ageMinutes)} | Holders: ${alert.holders}`,
      `KOL: @${alert.caller} (${alert.callerFollowers?.toLocaleString('en-US') ?? '?'} flw) | Tương tác: ${alert.interactions}`,
      alert.reason,
      `X Post: ${alert.tweetUrl}`,
      `Debot: ${alert.debotUrl}`,
    ].join('\n');

    await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: summary, text: summary }),
    });
  } catch {
    // Silent failure for optional external webhook
  }
}

function getSortedTokens(): MonitoredToken[] {
  const rankOrder: Record<MonitoredToken['gates']['overallStatus'], number> = {
    matched: 0,
    partial: 1,
    pending: 2,
    rejected: 3,
  };
  return Array.from(tokenStore.values()).sort((a, b) => {
    const ra = rankOrder[a.gates.overallStatus];
    const rb = rankOrder[b.gates.overallStatus];
    if (ra !== rb) return ra - rb;
    if (b.gates.passCount !== a.gates.passCount) return b.gates.passCount - a.gates.passCount;
    const aMulti = a.signal.tier === 'independent_confirmation' ? 2 : a.signal.tier === 'borderline' ? 1 : 0;
    const bMulti = b.signal.tier === 'independent_confirmation' ? 2 : b.signal.tier === 'borderline' ? 1 : 0;
    if (bMulti !== aMulti) return bMulti - aMulti;
    const aMc = a.liveMc ?? a.logMc ?? 0;
    const bMc = b.liveMc ?? b.logMc ?? 0;
    return bMc - aMc;
  });
}

function getSortedKols(): KolProfile[] {
  return Array.from(kolStore.values()).sort((a, b) => {
    if (a.verdict !== b.verdict) {
      const ord = { human_kol: 0, suspect: 1, bot: 2 };
      return ord[a.verdict] - ord[b.verdict];
    }
    return (b.followers ?? 0) - (a.followers ?? 0);
  });
}

function getClusters(): CoordinatedClusterPair[] {
  return rollingIndex.getCoordinatedClusters();
}

function buildSnapshot(): RadarSnapshot {
  return {
    tokens: getSortedTokens(),
    kols: getSortedKols(),
    clusters: getClusters(),
    alerts: alertsHistory.slice(0, 50),
    hunterSources,
    paperTrading: paperTrader.getSnapshot(),
    cai: caiEngine.getSnapshot(),
    criteria,
    isScanning,
    isHunting,
    lastScanAt,
    nextScanAt,
    lastHuntAt,
    scanCycleCount,
    sourceTitle,
  };
}

let wss: WebSocketServer | null = null;

function broadcast(message: WsServerMessage): void {
  if (!wss) return;
  const serialized = JSON.stringify(message);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(serialized);
    }
  }
}

const PRE_TRADE_GATE_COOLDOWN_MS = 15 * 60_000;
const AUTO_AI_LEARN_COOLDOWN_MS = 20 * 60_000;
const preTradeGateCooldownByMint = new Map<string, number>();
const preTradeInFlightMints = new Set<string>();
let isCaiAiLearning = false;
let lastAutoAiLearnMs = 0;
let closedTradesSinceAiLearn = 0;

async function processPendingPreTradeApprovals(
  pending: PendingPreTradeApproval[]
): Promise<void> {
  if (pending.length === 0) return;
  const nowMs = Date.now();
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
    broadcast({ type: 'cai:updated', payload: caiEngine.getSnapshot() });
  }
}

async function triggerCaiGeminiBrainLearning(): Promise<void> {
  if (isCaiAiLearning || !hasGeminiApiKey()) return;
  isCaiAiLearning = true;
  try {
    const pSnap = paperTrader.getSnapshot();
    const res = await runGeminiBrainReflection(caiEngine.getSnapshot(), pSnap.positions);
    caiEngine.applyGeminiBrainUpdate(res.ok ? res.patch : null, pSnap.positions, {
      error: res.ok ? null : res.error,
    });
    lastAutoAiLearnMs = Date.now();
    closedTradesSinceAiLearn = 0;
  } finally {
    isCaiAiLearning = false;
  }
}

function syncCaiAndBroadcast(forceBroadcast = false): void {
  const deferPreTradeGate =
    hasGeminiApiKey() && caiEngine.getConfig().preTradeAiGate !== false;
  const { newlyCalled, pendingPreTradeApprovals, updated } =
    caiEngine.syncLiveTokensAndPositions(
      tokenStore.values(),
      paperTrader.getSnapshot().positions,
      deferPreTradeGate
    );
  for (const callEv of newlyCalled) {
    broadcast({ type: 'cai:called', payload: callEv });
  }
  if (forceBroadcast || updated || newlyCalled.length > 0) {
    broadcast({ type: 'cai:updated', payload: caiEngine.getSnapshot() });
  }
  if (pendingPreTradeApprovals.length > 0) {
    void processPendingPreTradeApprovals(pendingPreTradeApprovals);
  }
}

function syncSignalsAndClusters(): void {
  const allTokens = Array.from(tokenStore.values());
  for (const [handle, kol] of kolStore.entries()) {
    const clusteredWith = rollingIndex.getClusteredPeersFor(handle);
    const scored = evaluateKolBotScore({ ...kol, clusteredWith }, criteria.minFollowers);
    kolStore.set(handle, computeKolPerformance(scored, allTokens, archivedRoiByHandle));
  }

  for (const [mint, token] of tokenStore.entries()) {
    const signal = rollingIndex.getSignal(
      mint,
      token.calls.map((c) => c.handle)
    );
    tokenStore.set(mint, { ...token, signal });
  }
}

function ingestMarkdownLog(
  markdown: string,
  replaceExisting = false,
  broadcastLiveAlerts = false
): { addedTokens: number; addedCalls: number; multiCallAlerts: number } {
  const parsed = parseXCallMarkdown(markdown);
  sourceTitle = parsed.title;

  if (replaceExisting) {
    tokenStore.clear();
    kolStore.clear();
    alertedMints.clear();
    rollingIndex.reset();
  }

  let addedTokens = 0;
  let addedCalls = 0;
  let multiCallAlerts = 0;

  for (const [handle, stats] of Object.entries(parsed.rawCallCountByHandle)) {
    const sortedTs = [...stats.timestamps].sort((a, b) => a - b);
    let avgInterval: number | null = null;
    if (sortedTs.length >= 2) {
      let totalDiff = 0;
      for (let i = 1; i < sortedTs.length; i++) {
        totalDiff += (sortedTs[i] - sortedTs[i - 1]) / 60_000;
      }
      avgInterval = totalDiff / (sortedTs.length - 1);
    }

    const existingKol = kolStore.get(handle);
    const baseKol: KolProfile = existingKol
      ? {
          ...existingKol,
          callsInLog: existingKol.callsInLog + stats.callCount,
          uniqueTokensCalled: existingKol.uniqueTokensCalled + stats.mints.size,
          avgCallIntervalMinutes: avgInterval ?? existingKol.avgCallIntervalMinutes,
        }
      : {
          handle,
          name: handle,
          avatarUrl: null,
          followers: null,
          following: null,
          tweetsCount: null,
          joinedAt: null,
          verified: false,
          description: '',
          callsInLog: stats.callCount,
          uniqueTokensCalled: stats.mints.size,
          avgCallIntervalMinutes: avgInterval,
          clusteredWith: [],
          botScore: 25,
          botReasons: ['Đang phân tích hồ sơ X...'],
          verdict: 'suspect',
          manualOverride: null,
          lastCheckedAt: null,
          discoveredVia: 'log_file',
          discoveredAt: null,
          trackedCallsWithMc: 0,
          winningCalls: 0,
          x2Calls: 0,
          winRatePct: null,
          avgMultiplier: null,
          bestMultiplier: null,
          bestSymbol: null,
        };
    kolStore.set(handle, evaluateKolBotScore(baseKol, criteria.minFollowers));
  }

  for (const incoming of parsed.tokens) {
    const existing = tokenStore.get(incoming.mint);
    if (!existing) {
      tokenStore.set(incoming.mint, incoming);
      addedTokens += 1;
      addedCalls += incoming.calls.length;
    } else {
      const existingTweetIds = new Set(existing.calls.map((c) => c.tweetId));
      const newCalls = incoming.calls.filter((c) => !existingTweetIds.has(c.tweetId));
      if (newCalls.length > 0) {
        existing.calls = [...newCalls, ...existing.calls].sort(
          (a, b) => Date.parse(b.calledAt) - Date.parse(a.calledAt)
        );
        existing.totalCallCount = existing.calls.length;
        existing.uniqueCallerCount = new Set(existing.calls.map((c) => c.handle)).size;
        addedCalls += newCalls.length;
      }
      tokenStore.set(incoming.mint, existing);
    }
  }

  // Replay all events chronologically through RollingCAIndex (tight/wide spread + Union-Find)
  for (const ev of parsed.chronologicalEvents) {
    const sig = rollingIndex.addCase(ev, true);
    if (sig.isMultiCallAlert) {
      multiCallAlerts += 1;
      const tok = tokenStore.get(ev.ca);
      if (tok) {
        const latestCall = tok.calls[0];
        const tierLabel =
          sig.tier === 'independent_confirmation'
            ? 'Xác nhận độc lập'
            : 'Chưa rõ ràng (Borderline)';
        const alert: PushAlertEvent = {
          id: `multicall-${ev.ca}-${ev.tsMs}`,
          mint: ev.ca,
          symbol: tok.symbol,
          name: tok.name,
          triggeredAt: new Date(ev.tsMs).toISOString(),
          alertKind: 'multi_call',
          mc: tok.liveMc ?? tok.logMc ?? 0,
          ageMinutes: tok.liveAgeMinutes ?? tok.logAgeMinutes ?? 0,
          holders: tok.holders ?? 0,
          caller: sig.effectiveIndependentSources.join(', '),
          callerFollowers: null,
          interactions: latestCall?.totalInteractions ?? 0,
          signalTier: sig.tier,
          independentSources: sig.effectiveIndependentSources.length,
          spreadMinutes: sig.spreadMinutes,
          tweetUrl: latestCall?.tweetUrl || '',
          debotUrl: tok.debotUrl,
          dexUrl: tok.dexUrl,
          reason: `${sig.rawDistinctAccounts.length} tài khoản (${sig.effectiveIndependentSources.length} nguồn độc lập) · Spread ${sig.spreadMinutes}p · ${tierLabel}`,
        };
        if (!alertsHistory.some((a) => a.id === alert.id)) {
          alertsHistory.unshift(alert);
          if (alertsHistory.length > 100) alertsHistory.length = 100;
          if (broadcastLiveAlerts) {
            broadcast({ type: 'alert:triggered', payload: alert });
          }
        }
      }
    }
  }
  rollingIndex.flushPersist();
  syncSignalsAndClusters();

  for (const [mint, tok] of tokenStore.entries()) {
    tokenStore.set(mint, evaluateTokenGates(tok, kolStore, criteria));
  }

  return { addedTokens, addedCalls, multiCallAlerts };
}

function getCaiReentryContextForToken(tok: MonitoredToken) {
  return {
    score: caiEngine.evaluateToken(tok).score,
    minScore: caiEngine.getConfig().minScore,
    modelReady: caiEngine.isModelReady(),
  };
}

function reevaluateAllAndCheckAlerts(): void {
  syncSignalsAndClusters();
  let paperUpdated = false;

  for (const [mint, token] of tokenStore.entries()) {
    const updated = evaluateTokenGates(token, kolStore, criteria);
    tokenStore.set(mint, updated);

    if (updated.gates.overallStatus === 'matched' && !alertedMints.has(mint)) {
      alertedMints.add(mint);
      const bestCall = updated.calls.find((c) => c.handle === updated.bestCaller) || updated.calls[0];
      const kol = bestCall ? kolStore.get(bestCall.handle) : undefined;
      const alert: PushAlertEvent = {
        id: `${mint}-${Date.now()}`,
        mint,
        symbol: updated.symbol,
        name: updated.name,
        triggeredAt: new Date().toISOString(),
        alertKind: 'five_gates',
        mc: updated.liveMc ?? 0,
        ageMinutes: updated.liveAgeMinutes ?? 0,
        holders: updated.holders ?? 0,
        caller: updated.bestCaller || 'unknown',
        callerFollowers: kol?.followers ?? null,
        interactions: bestCall?.totalInteractions ?? 0,
        signalTier: updated.signal.tier,
        independentSources: updated.signal.effectiveIndependentSources.length,
        spreadMinutes: updated.signal.spreadMinutes,
        tweetUrl: bestCall?.tweetUrl || '',
        debotUrl: updated.debotUrl,
        dexUrl: updated.dexUrl,
        reason: `MC $${((updated.liveMc ?? 0) / 1000).toFixed(1)}K · Tuổi ${formatShortAge(updated.liveAgeMinutes ?? 0)} · ${updated.holders ?? 0} holders · @${updated.bestCaller} (${bestCall?.totalInteractions ?? 0} tương tác)`,
      };
      alertsHistory.unshift(alert);
      if (alertsHistory.length > 100) alertsHistory.length = 100;
      broadcast({ type: 'alert:triggered', payload: alert });
      void dispatchExternalWebhook(alert);
      if (paperTrader.onAlertTriggered(alert, updated, false, getCaiReentryContextForToken(updated))) {
        paperUpdated = true;
      }
    }
  }

  if (
    paperTrader.reconcileActiveSignals(
      tokenStore.values(),
      alertsHistory,
      getCaiReentryContextForToken
    ) > 0
  ) {
    paperUpdated = true;
  }

  if (paperUpdated) {
    broadcast({ type: 'paper:updated', payload: paperTrader.getSnapshot() });
  }
  syncCaiAndBroadcast();
}

async function runPaperPollCycle(): Promise<void> {
  if (isPaperPolling) return;
  const paperOpenMints = paperTrader.getOpenMints();
  const caiOpenMints = caiEngine.getOpenMints();
  const combinedMints = Array.from(new Set([...paperOpenMints, ...caiOpenMints]));
  if (combinedMints.length === 0) return;

  isPaperPolling = true;
  try {
    const prevClosed = paperTrader.getSnapshot().stats.closedTrades;
    const dexPairs = await fetchDexScreenerBatch(combinedMints);
    let paperUpdated = false;
    let closedIncreased = false;

    if (dexPairs.size > 0) {
      if (paperOpenMints.length > 0) {
        paperUpdated = await paperTrader.updateOpenPositionsWithBackfill(
          dexPairs,
          (pairAddr, agg) => fetchPoolOhlcvCandles(pairAddr, agg, 1000)
        );
      }

      const caiPollRes =
        caiOpenMints.length > 0
          ? await caiEngine.updateOpenCallsWithBackfill(dexPairs, (pairAddr, agg) =>
              fetchPoolOhlcvCandles(pairAddr, agg, 1000)
            )
          : { updated: false, closedAny: false };

      if (paperUpdated) {
        const nextSnap = paperTrader.getSnapshot();
        broadcast({ type: 'paper:updated', payload: nextSnap });
        closedIncreased = nextSnap.stats.closedTrades > prevClosed;
        if (closedIncreased && caiEngine.getConfig().autoRetrainOnClose) {
          caiEngine.retrain(
            nextSnap.positions,
            nextSnap.config.stopLossPct,
            nextSnap.config.takeProfitPct,
            nextSnap.config.slippageFeePct,
            nextSnap.config.buyAmountSol,
            nextSnap.config.maxHoldHours
          );
          closedTradesSinceAiLearn += 1;
          if (
            closedTradesSinceAiLearn >= 5 &&
            Date.now() - lastAutoAiLearnMs >= AUTO_AI_LEARN_COOLDOWN_MS &&
            hasGeminiApiKey()
          ) {
            void triggerCaiGeminiBrainLearning().then(() => {
              syncCaiAndBroadcast(true);
            });
          }
        }
      }

      if (paperUpdated || caiPollRes.updated || caiPollRes.closedAny || closedIncreased) {
        syncCaiAndBroadcast(true);
      }
    }
  } finally {
    isPaperPolling = false;
  }
}

async function runLiveScanCycle(): Promise<void> {
  if (isScanning) return;
  isScanning = true;
  broadcast({ type: 'scan:status', payload: { isScanning: true, lastScanAt, nextScanAt } });

  try {
    const allMints = Array.from(tokenStore.keys());

    // 1. Batch fetch live DexScreener prices, MC, LP, Age for ALL monitored tokens
    if (allMints.length > 0) {
      const dexPairs = await fetchDexScreenerBatch(allMints);
      for (const mint of allMints) {
        const tok = tokenStore.get(mint);
        if (!tok) continue;
        const updated = applyDexPairToToken(tok, dexPairs.get(mint));
        tokenStore.set(mint, updated);
      }
    }

    // Immediately remove any CAs whose live MC no longer satisfies [mcMin, mcMax]
    archiveAndPruneOutOfRangeTokens();

    // 2. Refresh KOL X profiles (stale > 10m or never checked)
    const staleKols = Array.from(kolStore.values()).filter((k) => {
      if (!k.lastCheckedAt) return true;
      return Date.now() - Date.parse(k.lastCheckedAt) > 10 * 60_000;
    });

    if (staleKols.length > 0) {
      const batch = staleKols.slice(0, 12);
      const refreshed = await Promise.all(batch.map((k) => fetchFxTwitterProfile(k.handle, k)));
      for (const k of refreshed) {
        const clusteredWith = rollingIndex.getClusteredPeersFor(k.handle);
        kolStore.set(k.handle, evaluateKolBotScore({ ...k, clusteredWith }, criteria.minFollowers));
      }
      broadcast({
        type: 'kols:updated',
        payload: { kols: getSortedKols(), clusters: getClusters() },
      });
    }

    // 3. Identify priority tokens (within MC >= $60K + Age window, unhydrated, multi-call, or manual)
    const tokensArr = Array.from(tokenStore.values());
    const priorityTokens = tokensArr.filter((t) => {
      if (t.liveMc === null || t.liveMc < 60_000) return false;
      const needsHydration =
        t.holders === null ||
        t.calls.some((c) => /^\d+$/.test(c.tweetId) && !c.engagementLoaded);
      const ageOk =
        t.liveAgeMinutes !== null &&
        t.liveAgeMinutes >= criteria.ageMinMinutes * 0.5 &&
        t.liveAgeMinutes <= criteria.ageMaxMinutes;
      const isMultiCall =
        t.signal.tier === 'independent_confirmation' || t.signal.tier === 'borderline';
      return needsHydration || ageOk || isMultiCall || t.source === 'manual';
    });

    // Rotate through remaining tokens in background chunks of 10
    const bgBatch: MonitoredToken[] = [];
    if (tokensArr.length > 0) {
      for (let i = 0; i < Math.min(10, tokensArr.length); i++) {
        bgBatch.push(tokensArr[(bgCursor + i) % tokensArr.length]);
      }
      bgCursor = (bgCursor + 10) % tokensArr.length;
    }

    const hydrateSet = new Map<string, MonitoredToken>();
    for (const t of [...priorityTokens.slice(0, 20), ...bgBatch]) {
      hydrateSet.set(t.mint, t);
    }

    // 4. Hydrate live holder counts & X post engagement concurrently
    let gmgnInfoLookupsLeft = hasGmgnApiKey() && !isGmgnInCooldown() ? 1 : 0;
    const toHydrate = Array.from(hydrateSet.values());
    for (let i = 0; i < toHydrate.length; i += 5) {
      const slice = toHydrate.slice(i, i + 5);
      await Promise.all(
        slice.map(async (tok) => {
          const isPriority = priorityTokens.some((p) => p.mint === tok.mint);
          const cachedGmgn = getGmgnCachedSnapshot(tok.mint);
          if (cachedGmgn) {
            Object.assign(tok, applyGmgnSnapshotToToken(tok, cachedGmgn));
          } else if (
            isPriority &&
            gmgnInfoLookupsLeft > 0 &&
            !isGmgnInCooldown() &&
            (tok.holders === null || tok.gmgnSmartDegenCount == null)
          ) {
            gmgnInfoLookupsLeft -= 1;
            const gmgnInfo = await fetchGmgnTokenInfoCached(tok.mint);
            if (gmgnInfo) {
              Object.assign(tok, applyGmgnSnapshotToToken(tok, gmgnInfo));
            }
          }

          if (tok.holders === null || isPriority) {
            const onChain = await fetchTokenHoldersAndRisk(tok.mint);
            if (onChain.holders !== null) tok.holders = onChain.holders;
            if (onChain.holdersSource !== null) tok.holdersSource = onChain.holdersSource;
            if (onChain.top10Pct !== null) tok.top10Pct = onChain.top10Pct;
            if (onChain.lpLockedPct !== null) tok.lpLockedPct = onChain.lpLockedPct;
            if (onChain.rugScore !== null) tok.rugScore = onChain.rugScore;
            if (!tok.imageUrl && onChain.imageUrl) tok.imageUrl = onChain.imageUrl;
          }

          const callsToFetch = tok.calls
            .filter((c) => /^\d+$/.test(c.tweetId) && (!c.engagementLoaded || isPriority))
            .sort((a, b) => {
              if (a.engagementLoaded !== b.engagementLoaded) {
                return a.engagementLoaded ? 1 : -1;
              }
              const ka = kolStore.get(a.handle);
              const kb = kolStore.get(b.handle);
              const aBot = ka?.verdict === 'bot' ? 1 : 0;
              const bBot = kb?.verdict === 'bot' ? 1 : 0;
              return aBot - bBot;
            })
            .slice(0, 2);

          for (const call of callsToFetch) {
            const { updatedCall, authorData } = await fetchFxTwitterPost(call);
            const idx = tok.calls.findIndex((c) => c.tweetId === call.tweetId);
            if (idx !== -1) {
              tok.calls[idx] = updatedCall;
            }
            if (authorData && !kolStore.has(call.handle)) {
              const newKol: KolProfile = {
                handle: call.handle,
                name: authorData.name || call.handle,
                avatarUrl: authorData.avatar_url || null,
                followers: authorData.followers ?? null,
                following: authorData.following ?? null,
                tweetsCount: null,
                joinedAt: authorData.joined || null,
                verified: Boolean(authorData.verification?.verified),
                description: authorData.description || '',
                callsInLog: 1,
                uniqueTokensCalled: 1,
                avgCallIntervalMinutes: null,
                clusteredWith: rollingIndex.getClusteredPeersFor(call.handle),
                botScore: 20,
                botReasons: [],
                verdict: 'human_kol',
                manualOverride: null,
                lastCheckedAt: new Date().toISOString(),
                discoveredVia: 'log_file',
                discoveredAt: null,
                trackedCallsWithMc: 0,
                winningCalls: 0,
                x2Calls: 0,
                winRatePct: null,
                avgMultiplier: null,
                bestMultiplier: null,
                bestSymbol: null,
              };
              kolStore.set(call.handle, evaluateKolBotScore(newKol, criteria.minFollowers));
            }
          }

          tok.lastUpdatedAt = new Date().toISOString();
          tokenStore.set(tok.mint, tok);
        })
      );
    }

    reevaluateAllAndCheckAlerts();
    scanCycleCount += 1;
    lastScanAt = new Date().toISOString();
    nextScanAt = new Date(Date.now() + SCAN_INTERVAL_MS).toISOString();
  } finally {
    isScanning = false;
    broadcast({
      type: 'tokens:updated',
      payload: {
        tokens: getSortedTokens(),
        clusters: getClusters(),
        lastScanAt: lastScanAt ?? new Date().toISOString(),
        nextScanAt: nextScanAt ?? new Date(Date.now() + SCAN_INTERVAL_MS).toISOString(),
        scanCycleCount,
        isScanning: false,
      },
    });
  }
}

async function startServer() {
  // Autonomous live-hunting mode: do NOT pre-load static 110-CA log file on boot.
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/radar', (_req, res) => {
    res.json(buildSnapshot());
  });

  app.post('/api/scan', async (_req, res) => {
    void runLiveScanCycle();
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
    alertedMints.clear();
    archiveAndPruneOutOfRangeTokens();

    for (const [handle, kol] of kolStore.entries()) {
      kolStore.set(handle, evaluateKolBotScore(kol, criteria.minFollowers));
    }
    reevaluateAllAndCheckAlerts();

    broadcast({ type: 'criteria:updated', payload: { criteria } });
    broadcast({
      type: 'kols:updated',
      payload: { kols: getSortedKols(), clusters: getClusters() },
    });
    broadcast({
      type: 'tokens:updated',
      payload: {
        tokens: getSortedTokens(),
        clusters: getClusters(),
        lastScanAt: lastScanAt ?? new Date().toISOString(),
        nextScanAt: nextScanAt ?? new Date(Date.now() + SCAN_INTERVAL_MS).toISOString(),
        scanCycleCount,
        isScanning,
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
    reevaluateAllAndCheckAlerts();

    broadcast({
      type: 'kols:updated',
      payload: { kols: getSortedKols(), clusters: getClusters() },
    });
    broadcast({
      type: 'tokens:updated',
      payload: {
        tokens: getSortedTokens(),
        clusters: getClusters(),
        lastScanAt: lastScanAt ?? new Date().toISOString(),
        nextScanAt: nextScanAt ?? new Date(Date.now() + SCAN_INTERVAL_MS).toISOString(),
        scanCycleCount,
        isScanning,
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
      const m = tweetUrlRaw.match(/^https:\/\/(?:x|twitter)\.com\/([A-Za-z0-9_]{1,30})\/status\/(\d+)/);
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
        alertsHistory.unshift(multiAlert);
        broadcast({ type: 'alert:triggered', payload: multiAlert });
        if (paperTrader.onAlertTriggered(multiAlert, token)) {
          broadcast({ type: 'paper:updated', payload: paperTrader.getSnapshot() });
        }
        void dispatchExternalWebhook(multiAlert);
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
        kolStore.set(handle, evaluateKolBotScore(fullKol, criteria.minFollowers));
      }
    }

    tokenStore.set(mintRaw, token);
    reevaluateAllAndCheckAlerts();

    broadcast({
      type: 'kols:updated',
      payload: { kols: getSortedKols(), clusters: getClusters() },
    });
    broadcast({
      type: 'tokens:updated',
      payload: {
        tokens: getSortedTokens(),
        clusters: getClusters(),
        lastScanAt: lastScanAt ?? new Date().toISOString(),
        nextScanAt: nextScanAt ?? new Date(Date.now() + SCAN_INTERVAL_MS).toISOString(),
        scanCycleCount,
        isScanning,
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
    const result = ingestMarkdownLog(markdown, replace, true);
    if (result.addedTokens === 0 && result.addedCalls === 0) {
      res.status(400).json({ error: 'Không tìm thấy case token Solana hợp lệ trong file markdown.' });
      return;
    }
    broadcast({ type: 'snapshot', payload: buildSnapshot() });
    void runLiveScanCycle();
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
        added += 1;
      }
      if (added > 0) {
        void runLiveScanCycle();
      }
    }

    res.json({ ok: true, discoveredCount: added });
  });

  async function ingestHuntedCandidates(
    candidates: HuntedSignalCandidate[]
  ): Promise<{ addedKols: number; addedTokens: number; addedCalls: number; perSourceStats: Map<string, { kols: number; cas: number }> }> {
    const perSourceStats = new Map<string, { kols: number; cas: number }>();
    if (candidates.length === 0) {
      return { addedKols: 0, addedTokens: 0, addedCalls: 0, perSourceStats };
    }

    const uniqueMints = Array.from(new Set(candidates.map((c) => c.mint)));
    const dexMap = await fetchDexScreenerBatch(uniqueMints);

    let addedKols = 0;
    let addedTokens = 0;
    let addedCalls = 0;

    // Prioritize candidates that have a real tweet status link
    const ordered = [...candidates].sort((a, b) => {
      const aHasTweet = a.tweetId ? 1 : 0;
      const bHasTweet = b.tweetId ? 1 : 0;
      return bHasTweet - aHasTweet;
    });

    const newHandlesToAudit = new Map<string, HuntedSignalCandidate>();

    for (const cand of ordered) {
      const pair = dexMap.get(cand.mint);
      if (!pair) continue;

      // Strictly only admit CAs whose live Market Cap qualifies [criteria.mcMin, criteria.mcMax]
      const pairMc = pair.marketCap ?? pair.fdv ?? null;
      if (!isMcQualified(pairMc)) continue;

      const stat = perSourceStats.get(cand.sourceId) ?? { kols: 0, cas: 0 };
      const nowIso = new Date().toISOString();

      let tok = tokenStore.get(cand.mint);
      const isNewToken = !tok;
      const gmgnSnap = getGmgnCachedSnapshot(cand.mint);
      if (!tok) {
        const sourceTag: MonitoredToken['source'] =
          cand.discoveredVia === 'gmgn_kol_feed' || cand.discoveredVia === 'gmgn_smart_rank'
            ? 'hunter_gmgn'
            : cand.discoveredVia === 'telegram_channel'
              ? 'hunter_tg'
              : cand.discoveredVia === 'x_search_api'
                ? 'hunter_x'
                : 'hunter_dex';

        tok = {
          mint: cand.mint,
          symbol: pair.baseToken?.symbol || cand.symbolHint || cand.mint.slice(0, 5),
          name: pair.baseToken?.name || cand.mint.slice(0, 8),
          imageUrl: pair.info?.imageUrl || null,
          dexUrl: pair.url || `https://dexscreener.com/solana/${cand.mint}`,
          debotUrl: `https://debot.ai/token/solana/${cand.mint}`,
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
          bestCaller: cand.handle,
          totalCallCount: 0,
          uniqueCallerCount: 0,
          signal: rollingIndex.getSignal(cand.mint, [cand.handle]),
          source: sourceTag,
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
        tok = applyGmgnSnapshotToToken(tok, gmgnSnap);
        addedTokens += 1;
        stat.cas += 1;
      } else {
        tok = applyDexPairToToken(tok, pair);
        tok = applyGmgnSnapshotToToken(tok, gmgnSnap);
      }

      const effectiveTweetId = cand.tweetId || `profile-${cand.handle.toLowerCase()}`;
      const alreadyHasCall = tok.calls.some(
        (c) =>
          c.tweetId === effectiveTweetId ||
          (c.handle.toLowerCase() === cand.handle.toLowerCase() && !cand.tweetId)
      );

      if (!alreadyHasCall) {
        if (cand.tweetId) {
          const placeholderId = `profile-${cand.handle.toLowerCase()}`;
          tok.calls = tok.calls.filter((c) => c.tweetId !== placeholderId);
        }
        const hasMetrics = typeof cand.likes === 'number' || typeof cand.views === 'number';
        const likes = cand.likes ?? 0;
        const retweets = cand.retweets ?? 0;
        const replies = cand.replies ?? 0;
        const callPost = {
          tweetId: effectiveTweetId,
          tweetUrl: cand.tweetUrl || `https://x.com/${cand.handle}`,
          handle: cand.handle,
          calledAt: cand.calledAt || nowIso,
          mcAtCall:
            typeof cand.mcAtCall === 'number' && cand.mcAtCall >= 500
              ? cand.mcAtCall
              : tok.liveMc,
          text: cand.text,
          likes: hasMetrics ? likes : null,
          retweets: hasMetrics ? retweets : null,
          replies: hasMetrics ? replies : null,
          bookmarks: null,
          views: hasMetrics ? (cand.views ?? 0) : null,
          totalInteractions: hasMetrics ? likes + retweets + replies : null,
          delayMinutes: null,
          logVerdict: cand.tweetId ? 'hunter_tweet' : 'hunter_profile',
          logScore: null,
          engagementLoaded: hasMetrics,
        };
        tok.calls.unshift(callPost);
        tok.totalCallCount = tok.calls.length;
        tok.uniqueCallerCount = new Set(tok.calls.map((c) => c.handle)).size;
        addedCalls += 1;

        const evTs = Date.parse(callPost.calledAt);
        const sig = rollingIndex.addCase({
          ca: cand.mint,
          token: tok.symbol,
          account: cand.handle,
          tsMs: Number.isFinite(evTs) ? evTs : Date.now(),
        });
        tok.signal = sig;

        if (sig.isMultiCallAlert) {
          const alertId = `multicall-${cand.mint}-${sig.effectiveIndependentSources.join(',')}`;
          if (!alertsHistory.some((a) => a.id === alertId)) {
            const multiAlert: PushAlertEvent = {
              id: alertId,
              mint: cand.mint,
              symbol: tok.symbol,
              name: tok.name,
              triggeredAt: nowIso,
              alertKind: 'multi_call',
              mc: tok.liveMc ?? 0,
              ageMinutes: tok.liveAgeMinutes ?? 0,
              holders: tok.holders ?? 0,
              caller: sig.effectiveIndependentSources.join(', '),
              callerFollowers: cand.authorFollowers ?? null,
              interactions: callPost.totalInteractions ?? 0,
              signalTier: sig.tier,
              independentSources: sig.effectiveIndependentSources.length,
              spreadMinutes: sig.spreadMinutes,
              tweetUrl: callPost.tweetUrl,
              debotUrl: tok.debotUrl,
              dexUrl: tok.dexUrl,
              reason: `${sig.rawDistinctAccounts.length} tài khoản (${sig.effectiveIndependentSources.length} nguồn độc lập) · Spread ${sig.spreadMinutes}p`,
            };
            alertsHistory.unshift(multiAlert);
            if (alertsHistory.length > 100) alertsHistory.length = 100;
            broadcast({ type: 'alert:triggered', payload: multiAlert });
            if (paperTrader.onAlertTriggered(multiAlert, tok, false, getCaiReentryContextForToken(tok))) {
              broadcast({ type: 'paper:updated', payload: paperTrader.getSnapshot() });
            }
            void dispatchExternalWebhook(multiAlert);
          }
        }
      }

      tokenStore.set(cand.mint, tok);

      if (!kolStore.has(cand.handle)) {
        const newKol: KolProfile = {
          handle: cand.handle,
          name: cand.authorName || cand.handle,
          avatarUrl: cand.authorAvatar || null,
          followers: cand.authorFollowers ?? null,
          following: cand.authorFollowing ?? null,
          tweetsCount: null,
          joinedAt: cand.authorJoined || null,
          verified: Boolean(cand.authorVerified),
          description: cand.authorBio || '',
          callsInLog: 1,
          uniqueTokensCalled: 1,
          avgCallIntervalMinutes: null,
          clusteredWith: rollingIndex.getClusteredPeersFor(cand.handle),
          botScore: 25,
          botReasons: ['Mới phát hiện · Đang kiểm tra hồ sơ X...'],
          verdict: 'suspect',
          manualOverride: null,
          lastCheckedAt: cand.authorFollowers !== undefined ? nowIso : null,
          discoveredVia: cand.discoveredVia,
          discoveredAt: nowIso,
          trackedCallsWithMc: 0,
          winningCalls: 0,
          x2Calls: 0,
          winRatePct: null,
          avgMultiplier: null,
          bestMultiplier: null,
          bestSymbol: null,
        };
        kolStore.set(cand.handle, evaluateKolBotScore(newKol, criteria.minFollowers));
        if (cand.authorFollowers === undefined) {
          newHandlesToAudit.set(cand.handle, cand);
        }
        addedKols += 1;
        stat.kols += 1;
      } else if (isNewToken) {
        stat.cas += 0;
      }

      perSourceStats.set(cand.sourceId, stat);
    }

    // Live FxTwitter profile audit for newly hunted KOLs (capped at 12 per run)
    const toAudit = Array.from(newHandlesToAudit.keys()).slice(0, 12);
    if (toAudit.length > 0) {
      await Promise.all(
        toAudit.map(async (handle) => {
          const existing = kolStore.get(handle);
          if (!existing) return;
          const refreshed = await fetchFxTwitterProfile(handle, existing);
          kolStore.set(
            handle,
            evaluateKolBotScore(
              { ...refreshed, clusteredWith: rollingIndex.getClusteredPeersFor(handle) },
              criteria.minFollowers
            )
          );
        })
      );
    }

    if (addedTokens > 0 || addedCalls > 0 || addedKols > 0) {
      rollingIndex.flushPersist();
      reevaluateAllAndCheckAlerts();
    }

    return { addedKols, addedTokens, addedCalls, perSourceStats };
  }

  async function runHunterCycle(forceXSearch = false): Promise<{
    addedKols: number;
    addedTokens: number;
    addedCalls: number;
  }> {
    if (isHunting) {
      return { addedKols: 0, addedTokens: 0, addedCalls: 0 };
    }
    isHunting = true;
    broadcast({
      type: 'hunter:updated',
      payload: { hunterSources, isHunting: true, lastHuntAt },
    });

    try {
      const gmgnReady = hasGmgnApiKey();
      const xSearchReady = hasXSearchKey();
      for (const src of hunterSources) {
        if (
          (src.kind === 'gmgn_smart_rank' || src.kind === 'gmgn_kol_feed') &&
          src.status === 'needs_key' &&
          gmgnReady
        ) {
          src.enabled = true;
          src.status = 'active';
          src.lastError = null;
        } else if (
          src.kind === 'x_search_api' &&
          src.status === 'needs_key' &&
          xSearchReady
        ) {
          src.enabled = true;
          src.status = 'active';
          src.lastError = null;
        }
      }

      const enabledSources = hunterSources.filter((s) => s.enabled);
      const allCandidates: HuntedSignalCandidate[] = [];
      const nowIso = new Date().toISOString();

      const gate5SniperTargets: Gate5SniperTarget[] = Array.from(tokenStore.values())
        .filter(
          (t) =>
            (t.liveMc ?? 0) >= 60_000 &&
            t.gates.mcPass === true &&
            t.gates.agePass === true &&
            t.gates.holdersPass === true &&
            t.gates.nonBotPass === true &&
            t.gates.engagementPass === null &&
            !t.calls.some((c) => /^\d+$/.test(c.tweetId))
        )
        .sort((a, b) => {
          const aScore =
            (a.gmgnSmartDegenCount ?? 0) * 10 +
            (a.gmgnRenownedCount ?? 0) * 15 +
            a.uniqueCallerCount * 5;
          const bScore =
            (b.gmgnSmartDegenCount ?? 0) * 10 +
            (b.gmgnRenownedCount ?? 0) * 15 +
            b.uniqueCallerCount * 5;
          if (bScore !== aScore) return bScore - aScore;
          return (b.pairCreatedAt ?? 0) - (a.pairCreatedAt ?? 0);
        })
        .slice(0, 8)
        .map((t) => ({
          mint: t.mint,
          symbol: t.symbol,
          handles: Array.from(
            new Set(
              t.calls
                .map((c) => c.handle)
                .filter((h) => kolStore.get(h)?.verdict !== 'bot')
            )
          ),
        }));

      await Promise.all(
        enabledSources.map(async (src) => {
          let result: {
            candidates: HuntedSignalCandidate[];
            error: string | null;
            needsKey?: boolean;
            skipped?: boolean;
          } = { candidates: [], error: null };

          if (src.kind === 'gmgn_smart_rank') {
            result = await runGmgnRankHunterSource(src.id, criteria);
          } else if (src.kind === 'gmgn_kol_feed') {
            result = await runGmgnCalloutHunterSource(src.id);
          } else if (src.kind === 'dex_x_feed') {
            result = await runDexXFeedSource(src.id);
          } else if (src.kind === 'gecko_solana_feed') {
            result = await runGeckoSolanaFeedSource(src.id);
          } else if (src.kind === 'dex_keyword_search') {
            if (src.id === 'builtin-tinyfish-web') {
              result = await runTinyFishWebSource(src.id, src.target);
            } else {
              result = await runDexKeywordSource(src.id, src.target);
            }
          } else if (src.kind === 'telegram_channel') {
            result = await runTelegramChannelSource(src.id, src.target);
          } else if (src.kind === 'x_search_api') {
            result = await runXSearchApiSource(
              src.id,
              src.target,
              forceXSearch,
              gate5SniperTargets
            );
          }

          if (!result.skipped) {
            src.lastRunAt = nowIso;
          }
          if (result.needsKey) {
            src.status = 'needs_key';
            src.enabled = false;
            src.lastError = result.error;
          } else if (result.error) {
            src.status = 'error';
            src.lastError = result.error;
          } else {
            src.status = 'active';
            src.lastError = null;
          }
          allCandidates.push(...result.candidates);
        })
      );

      const summary = await ingestHuntedCandidates(allCandidates);
      for (const src of hunterSources) {
        const delta = summary.perSourceStats.get(src.id);
        if (delta) {
          src.discoveredKolsCount += delta.kols;
          src.discoveredCasCount += delta.cas;
        }
      }

      lastHuntAt = nowIso;
      saveHunterSources(HUNTER_SOURCES_PATH, hunterSources);

      if (summary.addedTokens > 0 || summary.addedCalls > 0 || summary.addedKols > 0) {
        broadcast({
          type: 'kols:updated',
          payload: { kols: getSortedKols(), clusters: getClusters() },
        });
        broadcast({
          type: 'tokens:updated',
          payload: {
            tokens: getSortedTokens(),
            clusters: getClusters(),
            lastScanAt: lastScanAt ?? nowIso,
            nextScanAt: nextScanAt ?? new Date(Date.now() + SCAN_INTERVAL_MS).toISOString(),
            scanCycleCount,
            isScanning,
          },
        });
        void runLiveScanCycle();
      }

      return {
        addedKols: summary.addedKols,
        addedTokens: summary.addedTokens,
        addedCalls: summary.addedCalls,
      };
    } finally {
      isHunting = false;
      broadcast({
        type: 'hunter:updated',
        payload: { hunterSources, isHunting: false, lastHuntAt },
      });
    }
  }

  app.post('/api/hunter/run', async (_req, res) => {
    const summary = await runHunterCycle(true);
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
      const summary = await runHunterCycle();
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
      const summary = await runHunterCycle();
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
    if (src.kind === 'x_search_api' && !hasXSearchKey()) {
      res.status(400).json({
        error: 'Cần cấu hình APIFY_API_TOKEN, TWITTERAPI_IO_KEY hoặc X_BEARER_TOKEN trong biến môi trường server.',
      });
      return;
    }
    if ((src.kind === 'gmgn_smart_rank' || src.kind === 'gmgn_kol_feed') && !hasGmgnApiKey()) {
      res.status(400).json({
        error: 'Cần thêm GMGN_API_KEY vào file .env ở thư mục gốc dự án hoặc biến môi trường server.',
      });
      return;
    }
    src.enabled = !src.enabled;
    src.status = src.enabled ? 'active' : 'idle';
    saveHunterSources(HUNTER_SOURCES_PATH, hunterSources);
    broadcast({
      type: 'hunter:updated',
      payload: { hunterSources, isHunting, lastHuntAt },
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
      payload: { hunterSources, isHunting, lastHuntAt },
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

    const refreshed = await fetchFxTwitterProfile(rawHandle, baseKol);
    const evaluated = computeKolPerformance(
      evaluateKolBotScore(refreshed, criteria.minFollowers),
      tokenStore.values()
    );
    kolStore.set(rawHandle, evaluated);

    broadcast({
      type: 'kols:updated',
      payload: { kols: getSortedKols(), clusters: getClusters() },
    });
    res.json({ ok: true, kol: evaluated });
  });

  app.post('/api/hunter/ingest', async (req, res) => {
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

    const summary = await ingestHuntedCandidates(candidates);
    broadcast({
      type: 'kols:updated',
      payload: { kols: getSortedKols(), clusters: getClusters() },
    });
    broadcast({
      type: 'tokens:updated',
      payload: {
        tokens: getSortedTokens(),
        clusters: getClusters(),
        lastScanAt: lastScanAt ?? new Date().toISOString(),
        nextScanAt: nextScanAt ?? new Date(Date.now() + SCAN_INTERVAL_MS).toISOString(),
        scanCycleCount,
        isScanning,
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
      uptimeSec: Math.round(process.uptime()),
      monitoredTokens: tokenStore.size,
      openPaperTrades: paperTrader.getOpenMints().length,
      lastScanAt,
      lastHuntAt,
    });
  });

  app.get('/api/paper-trading', (_req, res) => {
    res.json(paperTrader.getSnapshot());
  });

  app.post('/api/hunter/sources/hydrate', (req, res) => {
    const rawSources = Array.isArray(req.body?.sources) ? req.body.sources : [];
    let added = 0;
    for (const item of rawSources) {
      if (!item || typeof item !== 'object') continue;
      const kind = item.kind;
      const target = typeof item.target === 'string' ? item.target.trim() : '';
      if (kind !== 'telegram_channel' && kind !== 'dex_keyword_search') continue;
      if (!target || target.length > 80) continue;
      const exists = hunterSources.some(
        (s) => s.kind === kind && s.target.toLowerCase() === target.toLowerCase()
      );
      if (exists) continue;
      hunterSources.push({
        id:
          typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 80
            ? item.id
            : `${kind === 'telegram_channel' ? 'tg' : 'dex'}-${Date.now()}-${added}`,
        kind,
        label: typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 80) : target,
        target,
        builtIn: false,
        enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
        status: 'idle',
        lastRunAt: null,
        lastError: null,
        discoveredKolsCount: 0,
        discoveredCasCount: 0,
      });
      added += 1;
    }
    if (added > 0) {
      saveHunterSources(HUNTER_SOURCES_PATH, hunterSources);
      broadcast({
        type: 'hunter:updated',
        payload: { hunterSources, isHunting, lastHuntAt },
      });
    }
    res.json({ ok: true, added, hunterSources });
  });

  app.post('/api/paper-trading/config', (req, res) => {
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
    paperTrader.updateConfig(patch);
    paperTrader.reconcileActiveSignals(tokenStore.values(), alertsHistory);
    const snapshot = paperTrader.getSnapshot();
    broadcast({ type: 'paper:updated', payload: snapshot });
    caiEngine.retrain(
      snapshot.positions,
      snapshot.config.stopLossPct,
      snapshot.config.takeProfitPct,
      snapshot.config.slippageFeePct,
      snapshot.config.buyAmountSol,
      snapshot.config.maxHoldHours
    );
    syncCaiAndBroadcast(true);
    res.json({ ok: true, paperTrading: snapshot });
  });

  app.post('/api/paper-trading/hydrate', async (req, res) => {
    const body = req.body as Record<string, unknown>;
    const cloudConfig =
      body?.config && typeof body.config === 'object'
        ? (body.config as Partial<import('./src/shared/types.ts').PaperTradeConfig>)
        : null;
    const cloudPositions = Array.isArray(body?.positions)
      ? (body.positions as import('./src/shared/types.ts').PaperTradePosition[])
      : [];

    paperTrader.mergeFromCloud(cloudConfig, cloudPositions);
    paperTrader.reconcileActiveSignals(tokenStore.values(), alertsHistory);
    await runPaperPollCycle();
    const snapshot = paperTrader.getSnapshot();
    broadcast({ type: 'paper:updated', payload: snapshot });
    caiEngine.retrain(
      snapshot.positions,
      snapshot.config.stopLossPct,
      snapshot.config.takeProfitPct,
      snapshot.config.slippageFeePct,
      snapshot.config.buyAmountSol,
      snapshot.config.maxHoldHours
    );
    syncCaiAndBroadcast(true);
    res.json({ ok: true, paperTrading: snapshot });
  });

  app.post('/api/paper-trading/seed', (_req, res) => {
    const opened = paperTrader.seedFromMatchedTokens(
      Array.from(tokenStore.values()),
      alertsHistory
    );
    const snapshot = paperTrader.getSnapshot();
    if (opened > 0) {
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
    const closed = paperTrader.manualClosePosition(id);
    if (!closed) {
      res.status(404).json({ error: 'Không tìm thấy lệnh đang mở.' });
      return;
    }
    const snapshot = paperTrader.getSnapshot();
    broadcast({ type: 'paper:updated', payload: snapshot });
    syncCaiAndBroadcast(true);
    res.json({ ok: true, position: closed, paperTrading: snapshot });
  });

  app.post('/api/paper-trading/reset', (_req, res) => {
    const snapshot = paperTrader.resetAll();
    broadcast({ type: 'paper:updated', payload: snapshot });
    caiEngine.retrain(
      snapshot.positions,
      snapshot.config.stopLossPct,
      snapshot.config.takeProfitPct,
      snapshot.config.slippageFeePct,
      snapshot.config.buyAmountSol,
      snapshot.config.maxHoldHours
    );
    syncCaiAndBroadcast(true);
    res.json({ ok: true, paperTrading: snapshot });
  });

  app.get('/api/cai', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    syncCaiAndBroadcast(false);
    res.json(caiEngine.getSnapshot());
  });

  app.post('/api/cai/retrain', async (_req, res) => {
    const pSnap = paperTrader.getSnapshot();
    caiEngine.retrain(
      pSnap.positions,
      pSnap.config.stopLossPct,
      pSnap.config.takeProfitPct,
      pSnap.config.slippageFeePct,
      pSnap.config.buyAmountSol,
      pSnap.config.maxHoldHours
    );
    await triggerCaiGeminiBrainLearning();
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
    const pSnap = paperTrader.getSnapshot();
    caiEngine.syncTradeParams({
      stopLossPct: pSnap.config.stopLossPct,
      takeProfitPct: pSnap.config.takeProfitPct,
      slippageFeePct: pSnap.config.slippageFeePct,
      buyAmountSol: pSnap.config.buyAmountSol,
      maxHoldHours: pSnap.config.maxHoldHours,
    });
    caiEngine.updateConfig(patch, pSnap.positions);
    syncCaiAndBroadcast(true);
    res.json({ ok: true, cai: caiEngine.getSnapshot() });
  });

  app.post('/api/cai/hydrate', (req, res) => {
    const body = req.body as Record<string, unknown>;
    const cloudConfig =
      body?.config && typeof body.config === 'object'
        ? (body.config as Partial<import('./src/shared/types.ts').CaiConfig>)
        : null;
    const cloudCalls = Array.isArray(body?.calls)
      ? (body.calls as import('./src/shared/types.ts').CaiCallEvent[])
      : [];
    const cloudMemory =
      body?.memory && typeof body.memory === 'object'
        ? (body.memory as Partial<import('./src/shared/types.ts').CaiLongTermMemory>)
        : null;

    const pSnap = paperTrader.getSnapshot();
    caiEngine.syncTradeParams({
      stopLossPct: pSnap.config.stopLossPct,
      takeProfitPct: pSnap.config.takeProfitPct,
      slippageFeePct: pSnap.config.slippageFeePct,
      buyAmountSol: pSnap.config.buyAmountSol,
      maxHoldHours: pSnap.config.maxHoldHours,
    });
    caiEngine.mergeFromCloud(cloudConfig, cloudCalls, pSnap.positions, cloudMemory);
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

    const pSnap = paperTrader.getSnapshot();
    caiEngine.syncTradeParams({
      stopLossPct: pSnap.config.stopLossPct,
      takeProfitPct: pSnap.config.takeProfitPct,
      slippageFeePct: pSnap.config.slippageFeePct,
      buyAmountSol: pSnap.config.buyAmountSol,
      maxHoldHours: pSnap.config.maxHoldHours,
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
      // Fall back to tokenStore or cached currentPriceUsd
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

    syncCaiAndBroadcast(true);
    res.json({ ok: true, call: closed, cai: caiEngine.getSnapshot() });
  });

  app.post('/api/cai/reset', (_req, res) => {
    caiEngine.resetCalls();
    syncCaiAndBroadcast(true);
    res.json({ ok: true, cai: caiEngine.getSnapshot() });
  });

  const getObserverInput = () => ({
    uptimeSec: process.uptime(),
    lastScanAt,
    lastHuntAt,
    tokens: Array.from(tokenStore.values()),
    kols: Array.from(kolStore.values()),
    clusters: getClusters(),
    hunterSources,
    criteria,
    paper: paperTrader.getSnapshot(),
    cai: caiEngine.getSnapshot(),
    webhookConfigured: Boolean(webhookUrl),
    dataDir: path.resolve(__dirname, '.data'),
  });

  app.post('/api/cai/analyze', async (req, res) => {
    const question =
      typeof req.body?.question === 'string' ? req.body.question.trim().slice(0, 500) : '';
    const pSnap = paperTrader.getSnapshot();
    caiEngine.retrain(
      pSnap.positions,
      pSnap.config.stopLossPct,
      pSnap.config.takeProfitPct,
      pSnap.config.slippageFeePct,
      pSnap.config.buyAmountSol,
      pSnap.config.maxHoldHours
    );
    syncCaiAndBroadcast(false);
    const caiSnap = caiEngine.getSnapshot();
    const obsReport = buildObserverReport(getObserverInput());
    const analysis = await analyzeCaiWithGemini(
      caiSnap,
      pSnap.positions,
      question,
      obsReport.architecture
    );
    res.json({ cai: caiSnap, analysis });
  });

  app.get('/api/observer', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildObserverReport(getObserverInput()));
  });

  app.post('/api/observer/analyze', async (req, res) => {
    const question =
      typeof req.body?.question === 'string' ? req.body.question.trim().slice(0, 500) : '';
    const input = getObserverInput();
    const report = buildObserverReport(input);
    const analysis = await analyzeObserverWithGemini(report, input, question);
    res.json({ report, analysis });
  });

  const server = http.createServer(app);
  wss = new WebSocketServer({ noServer: true });

  wss.on('connection', (ws) => {
    const snapshotMsg: WsServerMessage = {
      type: 'snapshot',
      payload: buildSnapshot(),
    };
    ws.send(JSON.stringify(snapshotMsg));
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
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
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
      wss?.handleUpgrade(req, socket, head, (ws) => {
        wss?.emit('connection', ws, req);
      });
    } else if (!isDev || pathname !== '/vite-ws') {
      socket.destroy();
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`SolPulse Radar listening on http://localhost:${PORT}`);
    // Start autonomous KOL & CA hunting immediately on boot, then refresh every 30s
    void (async () => {
      await runHunterCycle();
      await runLiveScanCycle();
    })();
    setInterval(() => {
      void runLiveScanCycle();
    }, SCAN_INTERVAL_MS);
    setInterval(() => {
      void runHunterCycle();
    }, HUNTER_INTERVAL_MS);
    setInterval(() => {
      void runPaperPollCycle();
    }, PAPER_POLL_INTERVAL_MS);
  });
}

void startServer();

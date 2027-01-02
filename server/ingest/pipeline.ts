import type {
  CoordinatedClusterPair,
  FilterCriteria,
  KolHunterSource,
  KolProfile,
  MonitoredToken,
  PushAlertEvent,
  WsServerMessage,
} from '../../src/shared/types.ts';
import {
  classifyCallFromDb,
  deleteKolRecords,
  insertAlertWithDedupe,
  insertRawEvent,
  insertTokenCallRecord,
  isSourceCircuitOpen,
  markSourceError,
  markSourceSuccess,
  syncCustomHunterSourcesToDb,
  upsertKolRecord,
  upsertTokenRecord,
} from '../db/repository.ts';
import type { DualStrategyManager } from '../engine/strategyManager.ts';
import {
  computeKolPerformance,
  evaluateKolBotScore,
  evaluateTokenGates,
  formatShortAge,
  type ArchivedCallRoi,
} from '../evaluator.ts';
import {
  applyGmgnSnapshotToToken,
  fetchGmgnTokenInfoCached,
  getGmgnCachedSnapshot,
  hasGmgnApiKey,
  isGmgnInCooldown,
  pruneExpiredGmgnCaches,
} from '../gmgn.ts';
import {
  getApifyTelemetryTarget,
  hasApifyKey,
  hasMonidSearchKey,
  runApifySniperSource,
  runDexKeywordSource,
  runDexXFeedSource,
  runFomoHunterSource,
  runGeckoSolanaFeedSource,
  runGmgnCalloutHunterSource,
  runGmgnRankHunterSource,
  runLarpcheckHunterSource,
  runRedditHunterSource,
  runSocialScanTrendingHunterSource,
  runTelegramChannelSource,
  runXSearchApiSource,
  type Gate5SniperTarget,
  type HuntedSignalCandidate,
  type HuntedSignalCandidateWithFomo,
} from '../hunter.ts';
import {
  applyDexPairToToken,
  computeTokenBuySellRatio,
  fetchDexScreenerBatch,
  fetchFxTwitterPost,
  fetchFxTwitterProfile,
  fetchFxTwitterProfileDetailed,
  fetchTokenHoldersAndRisk,
  pruneExpiredLiveFetcherCaches,
} from '../liveFetcher.ts';
import {
  getMonidBlockStatusMessage,
  getMonidTelemetryTarget,
  hasMonidApiKey,
  pruneExpiredMonidCaches,
} from '../monid.ts';
import {
  getRedditBlockStatusMessage,
  getRedditTelemetryTarget,
  hasRedditMonidApiKey,
} from '../reddit.ts';
import {
  getFomoBlockStatusMessage,
  getFomoTelemetryTarget,
  hasFomoApiKey,
  verifyKolAndMintWithFomo,
} from '../fomo.ts';
import {
  getCachedLarpcheckVerification,
  getLarpcheckBlockStatusMessage,
  getLarpcheckTelemetryTarget,
  hasLarpcheckApiKey,
  lookupTokenWithLarpcheck,
} from '../larpcheck.ts';
import {
  enrichTokenWithSocialScan,
  fetchSocialScanTokensFallback,
  getCachedSocialScanEnrichment,
  getSocialScanBlockStatusMessage,
  getSocialScanTrendingBlockMessage,
  getSocialScanTrendingTelemetryTarget,
  hasSocialScanApiKey,
} from '../socialscan.ts';
import { parseXCallMarkdown } from '../parser.ts';
import type { RollingCAIndex } from '../rollingIndex.ts';

export const SCAN_INTERVAL_MS = 30_000;
export const HUNTER_INTERVAL_MS = 60_000;

const NON_KOL_PROJECT_NEWS_HANDLES = new Set([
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
  'larpcheckfeed',
  'socialscantrending',
]);

function isMetadataProjectOrNewsProfile(
  cand: HuntedSignalCandidate,
  tokenSymbol: string
): boolean {
  if (
    cand.discoveredVia === 'reddit_feed' ||
    cand.discoveredVia === 'larpcheck_feed' ||
    cand.discoveredVia === 'socialscan_trending'
  ) {
    return true;
  }
  if (cand.discoveredVia === 'gmgn_kol_feed' && cand.gmgnIsKol !== true) return true;
  const lower = cand.handle.replace(/^@/, '').trim().toLowerCase();
  if (!lower) return true;
  if (
    lower.startsWith('rd_') ||
    lower === 'fomotrending' ||
    lower === 'fomotrader' ||
    lower === 'larpcheckfeed' ||
    lower === 'socialscantrending'
  ) {
    return true;
  }
  if (NON_KOL_PROJECT_NEWS_HANDLES.has(lower)) return true;
  if (cand.tweetId) return false;
  if (
    cand.discoveredVia === 'dex_x_feed' ||
    cand.discoveredVia === 'gecko_solana_feed' ||
    cand.discoveredVia === 'gmgn_smart_rank'
  ) {
    return true;
  }
  const cleanSym = tokenSymbol.replace(/[^a-z0-9]/gi, '').toLowerCase();
  const cleanHandle = lower.replace(/[^a-z0-9]/g, '');
  if (cleanSym.length >= 3 && cleanHandle.includes(cleanSym)) {
    return true;
  }
  if (/(?:_onsol|onsol|official|token|coin|memesol|solana)$/i.test(lower)) {
    return true;
  }
  return false;
}

export interface IngestPipelineDeps {
  tokenStore: Map<string, MonitoredToken>;
  kolStore: Map<string, KolProfile>;
  archivedRoiByHandle: Map<string, Map<string, ArchivedCallRoi>>;
  alertedMints: Set<string>;
  alertsHistory: PushAlertEvent[];
  rollingIndex: RollingCAIndex;
  strategyManager: DualStrategyManager;
  getCriteria: () => FilterCriteria;
  getHunterSources: () => KolHunterSource[];
  saveHunterSourcesLocal: (sources: KolHunterSource[]) => void;
  dispatchAlert: (alert: PushAlertEvent) => Promise<void>;
  broadcast: (message: WsServerMessage) => void;
  setSourceTitle: (title: string) => void;
}

export class IngestPipeline {
  private deps: IngestPipelineDeps;
  public isScanning = false;
  public isHunting = false;
  public lastScanAt: string | null = null;
  public nextScanAt: string | null = null;
  public lastHuntAt: string | null = null;
  public scanCycleCount = 0;
  private bgCursor = 0;
  private lastCachePruneAtMs = 0;
  private tweetEngagementFetchedAtMs = new Map<string, number>();
  private seenRawEventKeys = new Set<string>();
  private hydratedTop10ThisBoot = new Set<string>();
  private rejectedKolCache = new Map<string, number>();
  private kolErrorBackoffUntilMs = new Map<string, number>();
  private lastTokenDbSync = new Map<string, { atMs: number; stateHash: string }>();
  private lastStaleKolRefreshAtMs = 0;
  private lastSocialScanBatchAtMs = 0;
  private lastHunterSourcesSyncDigest = '';
  private lastHunterSourcesSyncAtMs = 0;
  private static readonly TWEET_REFRESH_INTERVAL_MS = 5 * 60_000;
  private static readonly TOKEN_DB_SYNC_INTERVAL_MS = 5 * 60_000;
  private static readonly SOCIALSCAN_BATCH_INTERVAL_MS = 8 * 60_000;
  private static readonly STALE_KOL_TTL_MS = 12 * 60 * 60_000;
  private static readonly STALE_KOL_BATCH_INTERVAL_MS = 4 * 60_000;
  private static readonly REJECTED_KOL_TTL_MS = 6 * 60 * 60_000;
  private static readonly REJECTED_KOL_CACHE_MAX = 1500;

  private isKolRecentlyRejected(handle: string, nowMs = Date.now()): boolean {
    const key = handle.replace(/^@/, '').trim().toLowerCase();
    const exp = this.rejectedKolCache.get(key);
    if (!exp) return false;
    if (nowMs >= exp) {
      this.rejectedKolCache.delete(key);
      return false;
    }
    return true;
  }

  private markKolRejected(handle: string, nowMs = Date.now()): void {
    const key = handle.replace(/^@/, '').trim().toLowerCase();
    if (!key) return;
    if (this.rejectedKolCache.size >= IngestPipeline.REJECTED_KOL_CACHE_MAX) {
      for (const [k, exp] of this.rejectedKolCache.entries()) {
        if (nowMs >= exp) this.rejectedKolCache.delete(k);
      }
      while (this.rejectedKolCache.size >= IngestPipeline.REJECTED_KOL_CACHE_MAX) {
        const oldest = this.rejectedKolCache.keys().next().value;
        if (!oldest) break;
        this.rejectedKolCache.delete(oldest);
      }
    }
    this.rejectedKolCache.set(key, nowMs + IngestPipeline.REJECTED_KOL_TTL_MS);
  }

  private findKolEntryByHandle(handle: string): { key: string; kol: KolProfile } | null {
    const clean = handle.replace(/^@/, '').trim();
    if (!clean) return null;
    const direct = this.deps.kolStore.get(clean);
    if (direct) return { key: clean, kol: direct };
    const lower = clean.toLowerCase();
    for (const [k, v] of this.deps.kolStore.entries()) {
      if (k.toLowerCase() === lower) {
        return { key: k, kol: v };
      }
    }
    return null;
  }

  private markKolCheckError(handle: string, nowMs = Date.now()): void {
    const key = handle.replace(/^@/, '').trim().toLowerCase();
    if (!key) return;
    if (this.kolErrorBackoffUntilMs.size >= 500) {
      for (const [k, until] of this.kolErrorBackoffUntilMs.entries()) {
        if (nowMs >= until) this.kolErrorBackoffUntilMs.delete(k);
      }
      while (this.kolErrorBackoffUntilMs.size >= 500) {
        const oldest = this.kolErrorBackoffUntilMs.keys().next().value;
        if (!oldest) break;
        this.kolErrorBackoffUntilMs.delete(oldest);
      }
    }
    this.kolErrorBackoffUntilMs.set(key, nowMs + 3 * 60_000);
  }

  private tryCollectKolFromCandidate(params: {
    cand: HuntedSignalCandidateWithFomo;
    tokenSymbol: string;
    minFollowers: number;
    nowIso: string;
    newHandlesToAudit: Map<string, HuntedSignalCandidateWithFomo>;
  }): { verifiedNow: boolean; queuedHandle: string | null } {
    const { cand, tokenSymbol, minFollowers, nowIso, newHandlesToAudit } = params;
    if (isMetadataProjectOrNewsProfile(cand, tokenSymbol)) {
      return { verifiedNow: false, queuedHandle: null };
    }
    const cleanHandle = cand.handle.replace(/^@/, '').trim();
    if (!cleanHandle) {
      return { verifiedNow: false, queuedHandle: null };
    }

    const existingEntry = this.findKolEntryByHandle(cleanHandle);
    if (!existingEntry) {
      if (this.isKolRecentlyRejected(cleanHandle)) {
        return { verifiedNow: false, queuedHandle: null };
      }
      const hasInlineFollowers =
        typeof cand.authorFollowers === 'number' && Number.isFinite(cand.authorFollowers);
      const requiredMinFollowers = Math.max(300, minFollowers);
      const belowGmgnMinInline =
        hasInlineFollowers &&
        cand.discoveredVia === 'gmgn_kol_feed' &&
        (cand.authorFollowers as number) < requiredMinFollowers;
      if (hasInlineFollowers && ((cand.authorFollowers as number) <= 0 || belowGmgnMinInline)) {
        this.markKolRejected(cleanHandle);
        return { verifiedNow: false, queuedHandle: null };
      }

      const fomoSeed = cand.fomoSolWallet
        ? {
            status: 'verified' as const,
            fomoHandle: cleanHandle,
            solWallet: cand.fomoSolWallet,
            pnlUsd: cand.fomoPnlUsd ?? null,
            resolvedAt: nowIso,
          }
        : null;

      const newKol: KolProfile = {
        handle: cleanHandle,
        name: cand.authorName || cleanHandle,
        avatarUrl: cand.authorAvatar || null,
        followers: hasInlineFollowers ? (cand.authorFollowers as number) : null,
        following: cand.authorFollowing ?? null,
        tweetsCount: null,
        joinedAt: cand.authorJoined || null,
        verified: Boolean(cand.authorVerified),
        description: cand.authorBio || '',
        callsInLog: 1,
        uniqueTokensCalled: 1,
        avgCallIntervalMinutes: null,
        clusteredWith: this.deps.rollingIndex.getClusteredPeersFor(cleanHandle),
        botScore: 40,
        botReasons: ['Mới phát hiện · Đang kiểm tra hồ sơ X...'],
        verdict: 'suspect',
        manualOverride: null,
        lastCheckedAt: hasInlineFollowers ? nowIso : null,
        discoveredVia: cand.discoveredVia,
        discoveredAt: nowIso,
        trackedCallsWithMc: 0,
        winningCalls: 0,
        x2Calls: 0,
        winRatePct: null,
        avgMultiplier: null,
        bestMultiplier: null,
        bestSymbol: null,
        fomo: fomoSeed,
      };
      const scoredKol = evaluateKolBotScore(newKol, minFollowers);
      this.deps.kolStore.set(cleanHandle, scoredKol);

      if (hasInlineFollowers) {
        void upsertKolRecord(scoredKol);
        return { verifiedNow: true, queuedHandle: null };
      }
      newHandlesToAudit.set(cleanHandle, cand);
      return { verifiedNow: false, queuedHandle: cleanHandle };
    }

    if (cand.fomoSolWallet && !existingEntry.kol.fomo) {
      const upgraded: KolProfile = {
        ...existingEntry.kol,
        fomo: {
          status: 'verified',
          fomoHandle: existingEntry.key,
          solWallet: cand.fomoSolWallet,
          pnlUsd: cand.fomoPnlUsd ?? null,
          resolvedAt: nowIso,
        },
      };
      this.deps.kolStore.set(existingEntry.key, upgraded);
      if (upgraded.followers !== null && upgraded.followers > 0) {
        void upsertKolRecord(upgraded);
      }
    }
    return { verifiedNow: false, queuedHandle: null };
  }

  constructor(deps: IngestPipelineDeps) {
    this.deps = deps;
  }

  private computeTokenDbStateHash(tok: MonitoredToken): string {
    return [
      tok.holders ?? '',
      tok.holdersSource ?? '',
      tok.top10Pct ?? '',
      tok.gmgnSmartDegenCount ?? '',
      tok.gmgnRenownedCount ?? '',
      tok.rugScore ?? '',
      tok.lpLockedPct ?? '',
      tok.gates.overallStatus,
      tok.gates.passCount,
      tok.totalCallCount,
      tok.signal.tier,
      tok.larpcheck?.verdict ?? '',
      tok.larpcheck?.score ?? '',
      tok.larpcheck?.coinWord ?? '',
      tok.larpcheck?.tier ?? '',
      tok.socialscan?.fetchedAt ?? '',
      tok.socialscan?.ohlcv?.structure ?? '',
      tok.socialscan?.holders?.bundlerPct ?? '',
    ].join('|');
  }

  private markTokenDbSynced(tok: MonitoredToken, atMs = Date.now()): void {
    if (this.lastTokenDbSync.size > 500) {
      const oldest = this.lastTokenDbSync.keys().next().value;
      if (oldest) this.lastTokenDbSync.delete(oldest);
    }
    this.lastTokenDbSync.set(tok.mint, {
      atMs,
      stateHash: this.computeTokenDbStateHash(tok),
    });
  }

  private syncTokenToDbIfNeeded(tok: MonitoredToken, force = false): void {
    const nowMs = Date.now();
    const stateHash = this.computeTokenDbStateHash(tok);
    const prev = this.lastTokenDbSync.get(tok.mint);
    if (!force && prev) {
      const elapsed = nowMs - prev.atMs;
      const changed = prev.stateHash !== stateHash;
      if (!changed && elapsed < IngestPipeline.TOKEN_DB_SYNC_INTERVAL_MS) {
        return;
      }
      if (changed && elapsed < 60_000 && tok.gates.overallStatus !== 'matched') {
        return;
      }
    }
    this.markTokenDbSynced(tok, nowMs);
    void upsertTokenRecord(tok);
  }

  public isMcQualified(mc: number | null): boolean {
    const c = this.deps.getCriteria();
    return mc !== null && Number.isFinite(mc) && mc >= c.mcMin && mc <= c.mcMax;
  }

  private isWithinPruneBuffer(mc: number | null): boolean {
    const c = this.deps.getCriteria();
    const pruneMcMin = c.mcMin >= 100_000 ? 85_000 : c.mcMin;
    return mc !== null && Number.isFinite(mc) && mc >= pruneMcMin && mc <= c.mcMax;
  }

  public getSortedTokens(): MonitoredToken[] {
    const rankOrder: Record<MonitoredToken['gates']['overallStatus'], number> = {
      matched: 0,
      partial: 1,
      pending: 2,
      rejected: 3,
    };
    return Array.from(this.deps.tokenStore.values()).sort((a, b) => {
      const ra = rankOrder[a.gates.overallStatus];
      const rb = rankOrder[b.gates.overallStatus];
      if (ra !== rb) return ra - rb;
      if (b.gates.passCount !== a.gates.passCount) return b.gates.passCount - a.gates.passCount;
      const aMulti = a.signal.tier === 'independent_confirmation' ? 2 : a.signal.tier === 'borderline' ? 1 : 0;
      const bMulti = b.signal.tier === 'independent_confirmation' ? 2 : b.signal.tier === 'borderline' ? 1 : 0;
      if (bMulti !== aMulti) return bMulti - aMulti;
      const larpRank = (t: MonitoredToken): number => {
        const tier = t.larpcheck?.tier;
        if (tier === 'clean') return 0;
        if (tier === 'caution') return 1;
        if (!tier || tier === 'unchecked') return 2;
        return 3; // danger pushed below clean/caution/unchecked
      };
      const la = larpRank(a);
      const lb = larpRank(b);
      if (la !== lb) return la - lb;
      const aMc = a.liveMc ?? a.logMc ?? 0;
      const bMc = b.liveMc ?? b.logMc ?? 0;
      return bMc - aMc;
    });
  }

  public getSortedKols(): KolProfile[] {
    return Array.from(this.deps.kolStore.values()).sort((a, b) => {
      if (a.verdict !== b.verdict) {
        const ord = { human_kol: 0, suspect: 1, bot: 2 };
        return ord[a.verdict] - ord[b.verdict];
      }
      return (b.followers ?? 0) - (a.followers ?? 0);
    });
  }

  public getClusters(): CoordinatedClusterPair[] {
    return this.deps.rollingIndex.getCoordinatedClusters();
  }

  public archiveAndPruneOutOfRangeTokens(): number {
    let pruned = 0;
    for (const [mint, tok] of this.deps.tokenStore.entries()) {
      if (this.isWithinPruneBuffer(tok.liveMc)) continue;

      if (tok.liveMc !== null && tok.liveMc > 0) {
        for (const c of tok.calls) {
          const entryMc = c.mcAtCall ?? tok.logMc;
          if (entryMc !== null && entryMc >= 500) {
            const hKey = c.handle.toLowerCase();
            let hMap = this.deps.archivedRoiByHandle.get(hKey);
            if (!hMap) {
              if (this.deps.archivedRoiByHandle.size >= 500) {
                const oldestHandle = this.deps.archivedRoiByHandle.keys().next().value;
                if (oldestHandle) this.deps.archivedRoiByHandle.delete(oldestHandle);
              }
              hMap = new Map<string, ArchivedCallRoi>();
              this.deps.archivedRoiByHandle.set(hKey, hMap);
            }
            if (!hMap.has(mint) && hMap.size >= 120) {
              const oldestMint = hMap.keys().next().value;
              if (oldestMint) hMap.delete(oldestMint);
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

      this.deps.tokenStore.delete(mint);
      this.deps.alertedMints.delete(mint);
      this.lastTokenDbSync.delete(mint);
      pruned += 1;
    }

    const nowMs = Date.now();
    if (nowMs - this.lastCachePruneAtMs >= 5 * 60_000) {
      this.lastCachePruneAtMs = nowMs;
      this.deps.rollingIndex.pruneStale(nowMs);
      pruneExpiredMonidCaches(nowMs);
      pruneExpiredGmgnCaches(nowMs);
      pruneExpiredLiveFetcherCaches(nowMs);
      for (const [tweetId, ts] of this.tweetEngagementFetchedAtMs.entries()) {
        if (nowMs - ts >= 30 * 60_000) {
          this.tweetEngagementFetchedAtMs.delete(tweetId);
        }
      }
      for (const [mint, syncInfo] of this.lastTokenDbSync.entries()) {
        if (!this.deps.tokenStore.has(mint) && nowMs - syncInfo.atMs >= 10 * 60_000) {
          this.lastTokenDbSync.delete(mint);
        }
      }
    }

    return pruned;
  }

  public syncSignalsAndClusters(): void {
    const allTokens = Array.from(this.deps.tokenStore.values());
    const minFollowers = this.deps.getCriteria().minFollowers;

    for (const [handle, kol] of this.deps.kolStore.entries()) {
      const clusteredWith = this.deps.rollingIndex.getClusteredPeersFor(handle);
      const scored = evaluateKolBotScore({ ...kol, clusteredWith }, minFollowers);
      this.deps.kolStore.set(
        handle,
        computeKolPerformance(scored, allTokens, this.deps.archivedRoiByHandle)
      );
    }

    for (const [mint, token] of this.deps.tokenStore.entries()) {
      const signal = this.deps.rollingIndex.getSignal(
        mint,
        token.calls.map((c) => c.handle)
      );
      this.deps.tokenStore.set(mint, { ...token, signal });
    }
  }

  public async emitAlertAndPaperTrade(
    alert: PushAlertEvent,
    token: MonitoredToken,
    poolAddress?: string | null
  ): Promise<boolean> {
    const gatesPassed = [
      token.gates.mcPass ? 'mc' : '',
      token.gates.agePass ? 'age' : '',
      token.gates.holdersPass ? 'holders' : '',
      token.gates.nonBotPass ? 'non_bot' : '',
      token.gates.engagementPass ? 'engagement' : '',
    ].filter(Boolean);

    const dedupe = await insertAlertWithDedupe(alert, {
      gatesPassed,
      gatesFailed: token.gates.failReasons,
      score: Math.round((token.gates.passCount / Math.max(1, token.gates.totalGates)) * 100),
      poolAddress: poolAddress ?? null,
      cooldownMinutes: 30,
    });

    if (!dedupe.isNew) {
      return false;
    }

    if (!this.deps.alertsHistory.some((a) => a.id === alert.id)) {
      this.deps.alertsHistory.unshift(alert);
      if (this.deps.alertsHistory.length > 100) this.deps.alertsHistory.length = 100;
    }

    this.deps.broadcast({ type: 'alert:triggered', payload: alert });
    void this.deps.dispatchAlert(alert);

    const opened = this.deps.strategyManager.onAlertTriggered(
      alert,
      token,
      false
    );
    return Boolean(opened.sandboxPos || opened.standardPos);
  }

  public async reevaluateAllAndCheckAlerts(): Promise<void> {
    this.syncSignalsAndClusters();
    const criteria = this.deps.getCriteria();
    const gmgnRequired = hasGmgnApiKey();
    let paperUpdated = false;
    const pendingAlerts: Array<{ alert: PushAlertEvent; token: MonitoredToken }> = [];

    for (const [mint, token] of this.deps.tokenStore.entries()) {
      const updated = evaluateTokenGates(token, this.deps.kolStore, criteria, gmgnRequired);
      this.deps.tokenStore.set(mint, updated);

      if (updated.gates.overallStatus === 'matched' && !this.deps.alertedMints.has(mint)) {
        this.deps.alertedMints.add(mint);
        const bestCall = updated.calls.find((c) => c.handle === updated.bestCaller) || updated.calls[0];
        const kol = bestCall ? this.deps.kolStore.get(bestCall.handle) : undefined;
        const gmgnNote =
          updated.gmgnSmartDegenCount != null || updated.gmgnRenownedCount != null
            ? ` · SM ${updated.gmgnSmartDegenCount ?? '—'}/gKOL ${updated.gmgnRenownedCount ?? '—'}`
            : '';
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
          reason: `MC $${((updated.liveMc ?? 0) / 1000).toFixed(1)}K · Tuổi ${formatShortAge(updated.liveAgeMinutes ?? 0)} · ${updated.holders ?? 0} holders${gmgnNote} · @${updated.bestCaller} (${bestCall?.totalInteractions ?? 0} tương tác)`,
        };
        pendingAlerts.push({ alert, token: updated });
      }
    }

    const maxTop10 = Math.max(1, Math.min(100, criteria.maxTop10Pct ?? 25));
    const reconciled = this.deps.strategyManager.reconcileActiveSignals(
      this.deps.tokenStore.values(),
      this.deps.alertsHistory,
      (mint) => {
        const tok = this.deps.tokenStore.get(mint);
        if (!tok) return false;
        return tok.top10Pct !== null && tok.top10Pct <= maxTop10;
      }
    );
    if (reconciled.sandboxOpened > 0 || reconciled.standardOpened > 0) {
      paperUpdated = true;
    }

    if (pendingAlerts.length > 0) {
      for (const item of pendingAlerts) {
        this.syncTokenToDbIfNeeded(item.token, true);
        const opened = await this.emitAlertAndPaperTrade(item.alert, item.token);
        if (opened) paperUpdated = true;
      }
    }

    if (paperUpdated) {
      this.deps.broadcast({
        type: 'paper:updated',
        payload: this.deps.strategyManager.getSandboxSnapshotWithBenchmark(),
      });
    }
  }

  public ingestMarkdownLog(
    markdown: string,
    replaceExisting = false,
    broadcastLiveAlerts = false
  ): { addedTokens: number; addedCalls: number; multiCallAlerts: number } {
    const parsed = parseXCallMarkdown(markdown);
    this.deps.setSourceTitle(parsed.title);

    if (replaceExisting) {
      this.deps.tokenStore.clear();
      this.deps.kolStore.clear();
      this.deps.alertedMints.clear();
      this.deps.rollingIndex.reset();
    }

    let addedTokens = 0;
    let addedCalls = 0;
    let multiCallAlerts = 0;
    const minFollowers = this.deps.getCriteria().minFollowers;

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

      const existingKol = this.deps.kolStore.get(handle);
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
      const evaluated = evaluateKolBotScore(baseKol, minFollowers);
      this.deps.kolStore.set(handle, evaluated);
      void upsertKolRecord(evaluated);
    }

    for (const incoming of parsed.tokens) {
      const existing = this.deps.tokenStore.get(incoming.mint);
      if (!existing) {
        this.deps.tokenStore.set(incoming.mint, incoming);
        addedTokens += 1;
        addedCalls += incoming.calls.length;
        void upsertTokenRecord(incoming);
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
        this.deps.tokenStore.set(incoming.mint, existing);
        void upsertTokenRecord(existing);
      }
    }

    const logCriteria = this.deps.getCriteria();
    const logMaxTop10 = Math.max(1, Math.min(100, logCriteria.maxTop10Pct ?? 25));
    for (const ev of parsed.chronologicalEvents) {
      const sig = this.deps.rollingIndex.addCase(ev, true);
      if (sig.isMultiCallAlert) {
        const tok = this.deps.tokenStore.get(ev.ca);
        if (tok && tok.top10Pct !== null && tok.top10Pct <= logMaxTop10) {
          multiCallAlerts += 1;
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
          if (!this.deps.alertsHistory.some((a) => a.id === alert.id)) {
            this.deps.alertsHistory.unshift(alert);
            if (this.deps.alertsHistory.length > 100) this.deps.alertsHistory.length = 100;
            if (broadcastLiveAlerts) {
              this.deps.broadcast({ type: 'alert:triggered', payload: alert });
            }
          }
        }
      }
    }
    this.deps.rollingIndex.flushPersist();
    this.syncSignalsAndClusters();

    const criteria = this.deps.getCriteria();
    const gmgnRequired = hasGmgnApiKey();
    for (const [mint, tok] of this.deps.tokenStore.entries()) {
      this.deps.tokenStore.set(
        mint,
        evaluateTokenGates(tok, this.deps.kolStore, criteria, gmgnRequired)
      );
    }

    return { addedTokens, addedCalls, multiCallAlerts };
  }

  public async ingestHuntedCandidates(candidates: HuntedSignalCandidateWithFomo[]): Promise<{
    addedKols: number;
    addedTokens: number;
    addedCalls: number;
    perSourceStats: Map<string, { kols: number; cas: number }>;
  }> {
    const perSourceStats = new Map<string, { kols: number; cas: number }>();
    if (candidates.length === 0) {
      return { addedKols: 0, addedTokens: 0, addedCalls: 0, perSourceStats };
    }

    const uniqueMints = Array.from(new Set(candidates.map((c) => c.mint)));
    const dexMap = await fetchDexScreenerBatch(uniqueMints);

    let addedKols = 0;
    let addedTokens = 0;
    let addedCalls = 0;

    const ordered = [...candidates].sort((a, b) => {
      const aHasTweet = a.tweetId ? 1 : 0;
      const bHasTweet = b.tweetId ? 1 : 0;
      return bHasTweet - aHasTweet;
    });

    const newHandlesToAudit = new Map<string, HuntedSignalCandidateWithFomo>();
    const newHandleSourceIds = new Map<string, string>();
    const minFollowers = this.deps.getCriteria().minFollowers;
    const nowIso = new Date().toISOString();

    for (const cand of ordered) {
      const pair = dexMap.get(cand.mint);
      const pairMc = pair ? (pair.marketCap ?? pair.fdv ?? null) : null;
      const symHint = pair?.baseToken?.symbol || cand.symbolHint || '';
      if (!pair || !this.isWithinPruneBuffer(pairMc)) {
        const kolRes = this.tryCollectKolFromCandidate({
          cand,
          tokenSymbol: symHint,
          minFollowers,
          nowIso,
          newHandlesToAudit,
        });
        if (kolRes.queuedHandle) {
          newHandleSourceIds.set(kolRes.queuedHandle, cand.sourceId);
        } else if (kolRes.verifiedNow) {
          addedKols += 1;
          const stat = perSourceStats.get(cand.sourceId) ?? { kols: 0, cas: 0 };
          stat.kols += 1;
          perSourceStats.set(cand.sourceId, stat);
        }
        continue;
      }

      const dbSourceName =
        cand.discoveredVia === 'gmgn_kol_feed' || cand.discoveredVia === 'gmgn_smart_rank'
          ? 'gmgn'
          : cand.discoveredVia === 'telegram_channel'
            ? 'telegram'
            : cand.discoveredVia === 'gecko_solana_feed'
              ? 'geckoterminal'
              : cand.discoveredVia === 'x_search_api'
                ? 'x_search'
                : cand.discoveredVia === 'reddit_feed'
                  ? 'reddit'
                  : cand.discoveredVia === 'fomo_feed'
                    ? 'fomo'
                    : cand.discoveredVia === 'larpcheck_feed'
                      ? 'larpcheck'
                      : cand.discoveredVia === 'socialscan_trending'
                        ? 'socialscan'
                        : 'dexscreener';

      const sourceEventId = cand.tweetId
        ? `${cand.mint}:${cand.tweetId}`
        : `${cand.mint}:${cand.sourceId}:${cand.handle.toLowerCase()}`;

      const rawEventKey = `${dbSourceName}:${sourceEventId}`;
      if (!this.seenRawEventKeys.has(rawEventKey)) {
        if (this.seenRawEventKeys.size >= 3000) {
          const oldestKey = this.seenRawEventKeys.values().next().value;
          if (oldestKey) this.seenRawEventKeys.delete(oldestKey);
        }
        this.seenRawEventKeys.add(rawEventKey);
        await insertRawEvent({
          source: dbSourceName,
          sourceEventId,
          mint: cand.mint,
          payload: {
            sourceId: cand.sourceId,
            handle: cand.handle,
            tweetUrl: cand.tweetUrl,
            mc: pairMc,
          },
        });
      }

      const stat = perSourceStats.get(cand.sourceId) ?? { kols: 0, cas: 0 };

      let tok = this.deps.tokenStore.get(cand.mint);
      const gmgnSnap = getGmgnCachedSnapshot(cand.mint);
      if (!tok) {
        const sourceTag: MonitoredToken['source'] =
          cand.discoveredVia === 'gmgn_kol_feed' || cand.discoveredVia === 'gmgn_smart_rank'
            ? 'hunter_gmgn'
            : cand.discoveredVia === 'telegram_channel'
              ? 'hunter_tg'
              : cand.discoveredVia === 'x_search_api'
                ? 'hunter_x'
                : cand.discoveredVia === 'reddit_feed'
                  ? 'hunter_reddit'
                  : cand.discoveredVia === 'fomo_feed'
                    ? 'hunter_fomo'
                    : cand.discoveredVia === 'larpcheck_feed'
                      ? 'hunter_larpcheck'
                      : cand.discoveredVia === 'socialscan_trending'
                        ? 'hunter_socialscan'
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
          signal: this.deps.rollingIndex.getSignal(cand.mint, [cand.handle]),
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
        const cachedLarp = cand.larpcheckVerification ?? getCachedLarpcheckVerification(cand.mint);
        if (cachedLarp) tok.larpcheck = cachedLarp;
        const cachedSs = getCachedSocialScanEnrichment(cand.mint);
        if (cachedSs) tok.socialscan = cachedSs;
        addedTokens += 1;
        stat.cas += 1;
      } else {
        tok = applyDexPairToToken(tok, pair);
        tok = applyGmgnSnapshotToToken(tok, gmgnSnap);
        const cachedLarp = cand.larpcheckVerification ?? getCachedLarpcheckVerification(cand.mint);
        if (cachedLarp && !tok.larpcheck) {
          tok.larpcheck = cachedLarp;
        }
        const cachedSs = getCachedSocialScanEnrichment(cand.mint);
        if (cachedSs && !tok.socialscan) {
          tok.socialscan = cachedSs;
        }
      }

      if (cand.socialscanTrending) {
        const { rank, window: trWin, snapshot: snap } = cand.socialscanTrending;
        const prevSs = tok.socialscan;
        tok.socialscan = {
          fetchedAt: prevSs?.ohlcv || prevSs?.trades ? prevSs.fetchedAt : new Date().toISOString(),
          ohlcv: prevSs?.ohlcv ?? null,
          trades: prevSs?.trades ?? null,
          holders: snap.holderBreakdown,
          trendingRank: rank,
          trendingWindow: trWin,
        };
        if (tok.holders === null && snap.holders !== null) {
          tok.holders = snap.holders;
          tok.holdersSource = 'socialscan';
        }
        if (tok.top10Pct === null && snap.top10Pct !== null) {
          tok.top10Pct = snap.top10Pct;
        }
        if (tok.lpLockedPct === null && snap.holderBreakdown.lpBurntPct !== null) {
          tok.lpLockedPct = snap.holderBreakdown.lpBurntPct;
        }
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
        const calledAtIso = cand.calledAt || nowIso;

        const callClass = await classifyCallFromDb({
          mint: cand.mint,
          handle: cand.handle,
          source: dbSourceName,
          fallbackPriorCalls: tok.calls,
          windowMinutes: 15,
        });

        const callPost = {
          tweetId: effectiveTweetId,
          tweetUrl: cand.tweetUrl || `https://x.com/${cand.handle}`,
          handle: cand.handle,
          calledAt: calledAtIso,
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
          logVerdict:
            cand.discoveredVia === 'reddit_feed'
              ? 'reddit_post'
              : cand.discoveredVia === 'fomo_feed' && cand.handle === 'FomoTrending'
                ? 'fomo_trending'
                : cand.discoveredVia === 'larpcheck_feed'
                  ? 'larpcheck_feed'
                  : cand.discoveredVia === 'socialscan_trending'
                    ? 'socialscan_trending'
                    : cand.tweetId
                    ? 'hunter_tweet'
                    : isMetadataProjectOrNewsProfile(cand, tok.symbol)
                      ? 'token_social_profile'
                      : 'hunter_profile',
          logScore: null,
          engagementLoaded: hasMetrics,
        };
        tok.calls.unshift(callPost);
        tok.totalCallCount = tok.calls.length;
        tok.uniqueCallerCount = new Set(tok.calls.map((c) => c.handle)).size;
        addedCalls += 1;

        const evTs = Date.parse(callPost.calledAt);
        const sig = this.deps.rollingIndex.addCase({
          ca: cand.mint,
          token: tok.symbol,
          account: cand.handle,
          tsMs: Number.isFinite(evTs) ? evTs : Date.now(),
        });
        tok.signal = sig;

        const bsr = computeTokenBuySellRatio(tok);

        this.markTokenDbSynced(tok);
        await upsertTokenRecord(tok);
        await insertTokenCallRecord({
          mint: cand.mint,
          source: dbSourceName,
          handle: cand.handle,
          tweetId: cand.tweetId || null,
          callClass,
          priceUsdAtCall: tok.priceUsd,
          mcUsdAtCall: callPost.mcAtCall ?? tok.liveMc,
          lpUsdAtCall: tok.liveLp,
          buySellRatioAtCall: bsr,
          rawText: cand.text,
          calledAt: calledAtIso,
        });

        if (sig.isMultiCallAlert) {
          const criteria = this.deps.getCriteria();
          const maxTop10 = Math.max(1, Math.min(100, criteria.maxTop10Pct ?? 25));
          if (tok.top10Pct === null) {
            const onChain = await fetchTokenHoldersAndRisk(cand.mint);
            if (onChain) {
              if (onChain.holders !== null) {
                tok.holders = onChain.holders;
                tok.holdersSource = onChain.holdersSource;
              }
              if (onChain.top10Pct !== null) tok.top10Pct = onChain.top10Pct;
              if (onChain.lpLockedPct !== null) tok.lpLockedPct = onChain.lpLockedPct;
              if (onChain.rugScore !== null) tok.rugScore = onChain.rugScore;
            }
          }
          if (tok.top10Pct !== null && tok.top10Pct <= maxTop10) {
            const alertId = `multicall-${cand.mint}-${sig.effectiveIndependentSources.join(',')}`;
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
            const opened = await this.emitAlertAndPaperTrade(multiAlert, tok, pair.pairAddress ?? null);
            if (opened) {
              this.deps.broadcast({
                type: 'paper:updated',
                payload: this.deps.strategyManager.getSandboxSnapshotWithBenchmark(),
              });
            }
          }
        }
      }

      this.deps.tokenStore.set(cand.mint, tok);

      const kolRes = this.tryCollectKolFromCandidate({
        cand,
        tokenSymbol: tok.symbol,
        minFollowers,
        nowIso,
        newHandlesToAudit,
      });
      if (kolRes.queuedHandle) {
        newHandleSourceIds.set(kolRes.queuedHandle, cand.sourceId);
      } else if (kolRes.verifiedNow) {
        addedKols += 1;
        stat.kols += 1;
      }

      perSourceStats.set(cand.sourceId, stat);
    }

    const toAudit = Array.from(newHandlesToAudit.keys()).slice(0, 12);
    if (toAudit.length > 0) {
      await Promise.all(
        toAudit.map(async (handle) => {
          const existing = this.deps.kolStore.get(handle);
          if (!existing) return;
          const res = await fetchFxTwitterProfileDetailed(handle, existing, {
            allowMonidFallback: true,
          });
          if (res.status === 'not_found' && existing.manualOverride !== 'trusted') {
            this.deps.kolStore.delete(handle);
            this.markKolRejected(handle);
            this.kolErrorBackoffUntilMs.delete(handle.toLowerCase());
            void deleteKolRecords([handle]);
            return;
          }
          if (res.status === 'error') {
            this.markKolCheckError(handle);
            return;
          }
          if (res.status === 'found') {
            this.kolErrorBackoffUntilMs.delete(handle.toLowerCase());
            const evaluated = evaluateKolBotScore(
              { ...res.profile, clusteredWith: this.deps.rollingIndex.getClusteredPeersFor(handle) },
              minFollowers
            );
            const requiredMinFollowers = Math.max(300, minFollowers);
            const belowGmgnMin =
              evaluated.discoveredVia === 'gmgn_kol_feed' &&
              (evaluated.followers === null || evaluated.followers < requiredMinFollowers);
            if (
              evaluated.manualOverride !== 'trusted' &&
              (evaluated.followers === null || evaluated.followers <= 0 || belowGmgnMin)
            ) {
              this.deps.kolStore.delete(handle);
              this.markKolRejected(handle);
              void deleteKolRecords([handle]);
              return;
            }
            this.deps.kolStore.set(handle, evaluated);
            void upsertKolRecord(evaluated);
            addedKols += 1;
            const srcId = newHandleSourceIds.get(handle);
            if (srcId) {
              const srcStat = perSourceStats.get(srcId) ?? { kols: 0, cas: 0 };
              srcStat.kols += 1;
              perSourceStats.set(srcId, srcStat);
            }
          }
        })
      );
    }

    if (addedTokens > 0 || addedCalls > 0 || addedKols > 0) {
      this.deps.rollingIndex.flushPersist();
      await this.reevaluateAllAndCheckAlerts();
    }

    return { addedKols, addedTokens, addedCalls, perSourceStats };
  }

  public async runHunterCycle(forceXSearch = false): Promise<{
    addedKols: number;
    addedTokens: number;
    addedCalls: number;
  }> {
    if (this.isHunting) {
      return { addedKols: 0, addedTokens: 0, addedCalls: 0 };
    }
    const hunterSources = this.deps.getHunterSources();
    this.isHunting = true;
    this.deps.broadcast({
      type: 'hunter:updated',
      payload: { hunterSources, isHunting: true, lastHuntAt: this.lastHuntAt },
    });

    try {
      const gmgnReady = hasGmgnApiKey();
      const monidReady = hasMonidSearchKey();
      const monidKeyPresent = hasMonidApiKey();
      const apifyReady = hasApifyKey();
      const redditReady = hasRedditMonidApiKey();
      const fomoReady = hasFomoApiKey();
      const larpcheckReady = hasLarpcheckApiKey();
      const socialscanReady = hasSocialScanApiKey();
      for (const src of hunterSources) {
        if (
          (src.kind === 'gmgn_smart_rank' || src.kind === 'gmgn_kol_feed') &&
          src.status === 'needs_key' &&
          gmgnReady
        ) {
          src.enabled = true;
          src.status = 'active';
          src.lastError = null;
        } else if (src.kind === 'x_search_api') {
          if (monidKeyPresent) {
            src.target = getMonidTelemetryTarget(true);
          }
          if (src.status === 'needs_key' && monidReady) {
            src.enabled = true;
            src.status = 'active';
            src.lastError = null;
          }
        } else if (src.kind === 'apify_x_sniper') {
          src.target = getApifyTelemetryTarget();
          if (src.status === 'needs_key' && apifyReady) {
            src.enabled = true;
            src.status = 'active';
            src.lastError = null;
          }
        } else if (src.kind === 'reddit_feed') {
          src.target = getRedditTelemetryTarget();
          if (src.status === 'needs_key' && redditReady) {
            src.enabled = true;
            src.status = 'active';
            src.lastError = null;
          }
        } else if (src.kind === 'fomo_feed') {
          src.target = getFomoTelemetryTarget();
          if (src.status === 'needs_key' && fomoReady) {
            src.enabled = true;
            src.status = 'active';
            src.lastError = null;
          }
        } else if (src.kind === 'larpcheck_feed') {
          src.target = getLarpcheckTelemetryTarget();
          if (src.status === 'needs_key' && larpcheckReady) {
            src.enabled = true;
            src.status = 'active';
            src.lastError = null;
          }
        } else if (src.kind === 'socialscan_trending') {
          src.target = getSocialScanTrendingTelemetryTarget();
          if (src.status === 'needs_key' && socialscanReady) {
            src.enabled = true;
            src.status = 'active';
            src.lastError = null;
          }
        }
      }

      const enabledSources = hunterSources.filter((s) => s.enabled);
      const allCandidates: HuntedSignalCandidateWithFomo[] = [];
      const nowIso = new Date().toISOString();
      const criteria = this.deps.getCriteria();

      // Quota-first Gate 5 Sniper: prioritize tokens passing Gates 1-4, with high-conviction GMGN fallback so Apify does not sit idle
      const allNeedGate5 = Array.from(this.deps.tokenStore.values()).filter(
        (t) =>
          (t.liveMc ?? 0) >= criteria.mcMin &&
          t.gates.mcPass === true &&
          t.gates.agePass === true &&
          t.gates.engagementPass === null &&
          !t.calls.some((c) => /^\d+$/.test(c.tweetId))
      );
      const strictTargets = allNeedGate5.filter(
        (t) => t.gates.holdersPass === true && t.gates.nonBotPass !== false
      );
      const sniperPool =
        strictTargets.length > 0
          ? strictTargets
          : allNeedGate5.filter(
              (t) =>
                t.gates.nonBotPass !== false &&
                ((t.gmgnRenownedCount ?? 0) >= criteria.minGmgnKol ||
                  (t.gmgnSmartDegenCount ?? 0) >= criteria.minSmartMoney)
            );
      const gate5SniperTargets: Gate5SniperTarget[] = sniperPool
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
                .filter((h) => this.deps.kolStore.get(h)?.verdict !== 'bot')
            )
          ),
        }));

      const runSingleSource = async (
        src: KolHunterSource,
        sniperTargetsForSrc: Gate5SniperTarget[]
      ): Promise<void> => {
        const breakerName = src.builtIn ? src.id : src.kind;
        if (!forceXSearch && isSourceCircuitOpen(breakerName)) {
          src.status = 'error';
          src.lastError = `Circuit Breaker đang mở tạm (tự thử lại sau)`;
          return;
        }

        let result: {
          candidates: HuntedSignalCandidateWithFomo[];
          error: string | null;
          needsKey?: boolean;
          skipped?: boolean;
          skipReason?: 'cooldown' | 'budget' | 'no_targets';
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
          result = await runDexKeywordSource(src.id, src.target);
        } else if (src.kind === 'telegram_channel') {
          result = await runTelegramChannelSource(src.id, src.target);
        } else if (src.kind === 'x_search_api') {
          result = await runXSearchApiSource(
            src.id,
            src.target,
            forceXSearch,
            sniperTargetsForSrc
          );
          if (monidKeyPresent) {
            src.target = getMonidTelemetryTarget(sniperTargetsForSrc.length === 0);
          }
        } else if (src.kind === 'apify_x_sniper') {
          result = await runApifySniperSource(src.id, forceXSearch, sniperTargetsForSrc);
          src.target = getApifyTelemetryTarget();
        } else if (src.kind === 'reddit_feed') {
          result = await runRedditHunterSource(src.id, forceXSearch);
          src.target = getRedditTelemetryTarget();
        } else if (src.kind === 'fomo_feed') {
          result = await runFomoHunterSource(src.id, forceXSearch);
          src.target = getFomoTelemetryTarget();
        } else if (src.kind === 'larpcheck_feed') {
          result = await runLarpcheckHunterSource(src.id, forceXSearch);
          src.target = getLarpcheckTelemetryTarget();
        } else if (src.kind === 'socialscan_trending') {
          result = await runSocialScanTrendingHunterSource(src.id, criteria, forceXSearch);
          src.target = getSocialScanTrendingTelemetryTarget();
        }

        if (!result.skipped) {
          src.lastRunAt = nowIso;
        }
        if (result.needsKey) {
          src.status = 'needs_key';
          src.enabled = false;
          src.lastError = result.error;
          src.consecutiveErrors = 0;
          src.circuitOpenUntil = null;
        } else if (result.error) {
          const cb = await markSourceError(breakerName, result.error);
          src.status = 'error';
          src.lastError = result.error;
          src.consecutiveErrors = cb.consecutiveErrors;
          src.circuitOpenUntil = cb.circuitOpenUntil;
        } else if (result.skipped && src.kind === 'x_search_api' && monidKeyPresent) {
          src.target = getMonidTelemetryTarget(sniperTargetsForSrc.length === 0);
          const blockMsg = getMonidBlockStatusMessage();
          if (blockMsg) {
            src.status = 'idle';
            src.lastError = blockMsg;
          } else {
            src.status = 'active';
            src.lastError = null;
          }
        } else if (result.skipped && src.kind === 'apify_x_sniper') {
          src.target = getApifyTelemetryTarget();
          if (result.skipReason === 'no_targets') {
            src.status = 'active';
            src.lastError = null;
            src.consecutiveErrors = 0;
            src.circuitOpenUntil = null;
          }
        } else if (result.skipped && src.kind === 'reddit_feed' && redditReady) {
          src.target = getRedditTelemetryTarget();
          const blockMsg = getRedditBlockStatusMessage();
          src.status = blockMsg ? 'idle' : 'active';
          src.lastError = blockMsg;
        } else if (result.skipped && src.kind === 'fomo_feed' && fomoReady) {
          src.target = getFomoTelemetryTarget();
          const blockMsg = getFomoBlockStatusMessage();
          src.status = blockMsg ? 'idle' : 'active';
          src.lastError = blockMsg;
        } else if (result.skipped && src.kind === 'larpcheck_feed' && larpcheckReady) {
          src.target = getLarpcheckTelemetryTarget();
          const blockMsg = getLarpcheckBlockStatusMessage();
          src.status = blockMsg ? 'idle' : 'active';
          src.lastError = blockMsg;
        } else if (result.skipped && src.kind === 'socialscan_trending' && socialscanReady) {
          src.target = getSocialScanTrendingTelemetryTarget();
          const blockMsg = getSocialScanTrendingBlockMessage();
          src.status = blockMsg ? 'idle' : 'active';
          src.lastError = blockMsg;
        } else if (!result.skipped) {
          await markSourceSuccess(breakerName);
          src.status = 'active';
          src.lastError = null;
          src.consecutiveErrors = 0;
          src.circuitOpenUntil = null;
        }
        allCandidates.push(...result.candidates);
      };

      const primarySources = enabledSources.filter((s) => s.kind !== 'apify_x_sniper');
      const apifySources = enabledSources.filter((s) => s.kind === 'apify_x_sniper');

      // Run free/GMGN/Monid sources first so Apify only fills genuine Gate 5 gaps
      await Promise.all(primarySources.map((src) => runSingleSource(src, gate5SniperTargets)));

      if (apifySources.length > 0) {
        const resolvedTweetMints = new Set(
          allCandidates
            .filter((c) => c.tweetId && /^\d+$/.test(c.tweetId))
            .map((c) => c.mint)
        );
        const remainingApifyTargets = gate5SniperTargets.filter(
          (t) => !resolvedTweetMints.has(t.mint)
        );
        await Promise.all(apifySources.map((src) => runSingleSource(src, remainingApifyTargets)));
      }

      const summary = await this.ingestHuntedCandidates(allCandidates);
      for (const src of hunterSources) {
        const delta = summary.perSourceStats.get(src.id);
        if (delta) {
          src.discoveredKolsCount += delta.kols;
          src.discoveredCasCount += delta.cas;
        }
      }

      this.lastHuntAt = nowIso;
      this.deps.saveHunterSourcesLocal(hunterSources);
      const customSourcesDigest = JSON.stringify(
        hunterSources
          .filter((s) => !s.builtIn)
          .map((s) => ({
            id: s.id,
            enabled: s.enabled,
            label: s.label,
            target: s.target,
            kols: s.discoveredKolsCount,
            cas: s.discoveredCasCount,
          }))
      );
      const nowHuntSyncMs = Date.now();
      if (
        customSourcesDigest !== this.lastHunterSourcesSyncDigest ||
        nowHuntSyncMs - this.lastHunterSourcesSyncAtMs >= 10 * 60_000
      ) {
        this.lastHunterSourcesSyncDigest = customSourcesDigest;
        this.lastHunterSourcesSyncAtMs = nowHuntSyncMs;
        void syncCustomHunterSourcesToDb(hunterSources);
      }

      if (summary.addedTokens > 0 || summary.addedCalls > 0 || summary.addedKols > 0) {
        this.deps.broadcast({
          type: 'kols:updated',
          payload: { kols: this.getSortedKols(), clusters: this.getClusters() },
        });
        this.deps.broadcast({
          type: 'tokens:updated',
          payload: {
            tokens: this.getSortedTokens(),
            clusters: this.getClusters(),
            lastScanAt: this.lastScanAt ?? nowIso,
            nextScanAt: this.nextScanAt ?? new Date(Date.now() + SCAN_INTERVAL_MS).toISOString(),
            scanCycleCount: this.scanCycleCount,
            isScanning: this.isScanning,
          },
        });
        void this.runLiveScanCycle();
      }

      return {
        addedKols: summary.addedKols,
        addedTokens: summary.addedTokens,
        addedCalls: summary.addedCalls,
      };
    } finally {
      this.isHunting = false;
      this.deps.broadcast({
        type: 'hunter:updated',
        payload: {
          hunterSources: this.deps.getHunterSources(),
          isHunting: false,
          lastHuntAt: this.lastHuntAt,
        },
      });
    }
  }

  public async runLiveScanCycle(): Promise<void> {
    if (this.isScanning) return;
    this.isScanning = true;
    this.deps.broadcast({
      type: 'scan:status',
      payload: { isScanning: true, lastScanAt: this.lastScanAt, nextScanAt: this.nextScanAt },
    });

    const criteria = this.deps.getCriteria();

    try {
      const allMints = Array.from(this.deps.tokenStore.keys());

      if (allMints.length > 0) {
        const dexPairs = await fetchDexScreenerBatch(allMints, { allowSocialScanFallback: true });
        for (const mint of allMints) {
          const tok = this.deps.tokenStore.get(mint);
          if (!tok) continue;
          const updated = applyDexPairToToken(tok, dexPairs.get(mint));
          this.deps.tokenStore.set(mint, updated);
        }
      }

      this.archiveAndPruneOutOfRangeTokens();

      const nowKolCheckMs = Date.now();
      const uncheckedKols = Array.from(this.deps.kolStore.values()).filter((k) => {
        if (k.manualOverride === 'trusted') return false;
        if ((this.kolErrorBackoffUntilMs.get(k.handle.toLowerCase()) ?? 0) > nowKolCheckMs) {
          return false;
        }
        return (
          !k.lastCheckedAt ||
          (k.followers === null && nowKolCheckMs - (Date.parse(k.lastCheckedAt) || 0) >= 10 * 60_000)
        );
      });
      const dueStaleKols =
        uncheckedKols.length > 0
          ? uncheckedKols
          : nowKolCheckMs - this.lastStaleKolRefreshAtMs >= IngestPipeline.STALE_KOL_BATCH_INTERVAL_MS
            ? Array.from(this.deps.kolStore.values()).filter(
                (k) => nowKolCheckMs - Date.parse(k.lastCheckedAt || '') > IngestPipeline.STALE_KOL_TTL_MS
              )
            : [];

      if (dueStaleKols.length > 0) {
        this.lastStaleKolRefreshAtMs = nowKolCheckMs;
        const batch = dueStaleKols.slice(0, uncheckedKols.length > 0 ? 10 : 4);
        const prevByHandle = new Map(batch.map((k) => [k.handle, k]));
        const refreshedResults = await Promise.all(
          batch.map((k) =>
            fetchFxTwitterProfileDetailed(k.handle, k, {
              allowMonidFallback: !k.lastCheckedAt || k.followers === null,
            })
          )
        );
        let anyKolMaterialChange = false;
        const handlesToDelete: string[] = [];
        for (const res of refreshedResults) {
          const prev = prevByHandle.get(res.profile.handle);
          if (res.status === 'not_found' && prev?.manualOverride !== 'trusted') {
            this.deps.kolStore.delete(res.profile.handle);
            this.markKolRejected(res.profile.handle);
            this.kolErrorBackoffUntilMs.delete(res.profile.handle.toLowerCase());
            handlesToDelete.push(res.profile.handle);
            anyKolMaterialChange = true;
            continue;
          }
          if (res.status === 'error') {
            this.markKolCheckError(res.profile.handle, nowKolCheckMs);
            continue;
          }
          this.kolErrorBackoffUntilMs.delete(res.profile.handle.toLowerCase());
          const k = res.profile;
          const clusteredWith = this.deps.rollingIndex.getClusteredPeersFor(k.handle);
          const evaluated = evaluateKolBotScore(
            { ...k, clusteredWith },
            criteria.minFollowers
          );
          const requiredMinFollowers = Math.max(300, criteria.minFollowers);
          const belowGmgnMin =
            evaluated.discoveredVia === 'gmgn_kol_feed' &&
            (evaluated.followers === null || evaluated.followers < requiredMinFollowers);
          if (
            evaluated.manualOverride !== 'trusted' &&
            (evaluated.followers === null || evaluated.followers <= 0 || belowGmgnMin)
          ) {
            this.deps.kolStore.delete(k.handle);
            this.markKolRejected(k.handle);
            handlesToDelete.push(k.handle);
            anyKolMaterialChange = true;
            continue;
          }
          this.deps.kolStore.set(k.handle, evaluated);

          const materialChanged =
            !prev ||
            !prev.lastCheckedAt ||
            prev.followers !== evaluated.followers ||
            prev.following !== evaluated.following ||
            prev.verified !== evaluated.verified ||
            prev.verdict !== evaluated.verdict ||
            prev.botScore !== evaluated.botScore ||
            prev.description !== evaluated.description;

          if (materialChanged) {
            anyKolMaterialChange = true;
            void upsertKolRecord(evaluated);
          }
        }
        if (handlesToDelete.length > 0) {
          void deleteKolRecords(handlesToDelete);
        }
        if (anyKolMaterialChange) {
          this.deps.broadcast({
            type: 'kols:updated',
            payload: { kols: this.getSortedKols(), clusters: this.getClusters() },
          });
        }
      }

      const tokensArr = Array.from(this.deps.tokenStore.values());
      const priorityMcMin = criteria.mcMin >= 100_000 ? 85_000 : criteria.mcMin;
      const priorityTokens = tokensArr
        .filter((t) => {
          if (
            t.source !== 'manual' &&
            (t.liveMc === null || t.liveMc < priorityMcMin || t.liveMc > criteria.mcMax * 1.15)
          ) {
            return false;
          }
          const needsHydration =
            t.holders === null ||
            t.top10Pct === null ||
            t.gmgnSmartDegenCount == null ||
            t.gmgnRenownedCount == null ||
            t.calls.some((c) => /^\d+$/.test(c.tweetId) && !c.engagementLoaded);
          const ageOk =
            t.liveAgeMinutes !== null &&
            t.liveAgeMinutes >= criteria.ageMinMinutes * 0.5 &&
            t.liveAgeMinutes <= criteria.ageMaxMinutes;
          const isMultiCall =
            t.signal.tier === 'independent_confirmation' || t.signal.tier === 'borderline';
          return needsHydration || ageOk || isMultiCall || t.source === 'manual';
        })
        .sort((a, b) => {
          const score = (t: MonitoredToken): number => {
            let s = 0;
            if (t.liveMc !== null && t.liveMc >= criteria.mcMin && t.liveMc <= criteria.mcMax) s += 4;
            if (
              t.liveAgeMinutes !== null &&
              t.liveAgeMinutes >= criteria.ageMinMinutes &&
              t.liveAgeMinutes <= criteria.ageMaxMinutes
            ) {
              s += 3;
            }
            if (t.holders !== null && t.holders >= criteria.minHolders) s += 2;
            if (t.gmgnSmartDegenCount == null || t.gmgnRenownedCount == null) s += 2;
            return s;
          };
          return score(b) - score(a);
        });

      const bgBatch: MonitoredToken[] = [];
      if (tokensArr.length > 0) {
        const bgCount = Math.min(5, tokensArr.length);
        for (let i = 0; i < bgCount; i++) {
          bgBatch.push(tokensArr[(this.bgCursor + i) % tokensArr.length]);
        }
        this.bgCursor = (this.bgCursor + bgCount) % tokensArr.length;
      }

      const hydrateSet = new Map<string, MonitoredToken>();
      for (const t of [...priorityTokens.slice(0, 12), ...bgBatch]) {
        hydrateSet.set(t.mint, t);
      }

      let gmgnInfoLookupsLeft = hasGmgnApiKey() && !isGmgnInCooldown() ? 3 : 0;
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
              (tok.holders === null ||
                tok.gmgnSmartDegenCount == null ||
                tok.gmgnRenownedCount == null)
            ) {
              gmgnInfoLookupsLeft -= 1;
              const gmgnInfo = await fetchGmgnTokenInfoCached(tok.mint);
              if (gmgnInfo) {
                Object.assign(tok, applyGmgnSnapshotToToken(tok, gmgnInfo));
              }
            }

            const prevTop10 = tok.top10Pct;
            const needsTop10Refresh =
              tok.holders === null ||
              tok.top10Pct === null ||
              tok.holdersSource === 'geckoterminal' ||
              !this.hydratedTop10ThisBoot.has(tok.mint);

            if (isPriority || needsTop10Refresh) {
              const onChain = await fetchTokenHoldersAndRisk(tok.mint);
              if (onChain.holders !== null) tok.holders = onChain.holders;
              if (onChain.holdersSource !== null) tok.holdersSource = onChain.holdersSource;
              if (onChain.top10Pct !== null) tok.top10Pct = onChain.top10Pct;
              if (onChain.lpLockedPct !== null) tok.lpLockedPct = onChain.lpLockedPct;
              if (onChain.rugScore !== null) tok.rugScore = onChain.rugScore;
              if (!tok.imageUrl && onChain.imageUrl) tok.imageUrl = onChain.imageUrl;
              if (onChain.top10Pct !== null) {
                if (this.hydratedTop10ThisBoot.size > 1000) this.hydratedTop10ThisBoot.clear();
                this.hydratedTop10ThisBoot.add(tok.mint);
              }
            }

            const nowTweetCheckMs = Date.now();
            const callsToFetch = tok.calls
              .filter((c) => {
                if (!/^\d+$/.test(c.tweetId)) return false;
                if (!c.engagementLoaded) return true;
                if (!isPriority) return false;
                const lastFetchedMs = this.tweetEngagementFetchedAtMs.get(c.tweetId) ?? 0;
                return nowTweetCheckMs - lastFetchedMs >= IngestPipeline.TWEET_REFRESH_INTERVAL_MS;
              })
              .sort((a, b) => {
                if (a.engagementLoaded !== b.engagementLoaded) {
                  return a.engagementLoaded ? 1 : -1;
                }
                const ka = this.deps.kolStore.get(a.handle);
                const kb = this.deps.kolStore.get(b.handle);
                const aBot = ka?.verdict === 'bot' ? 1 : 0;
                const bBot = kb?.verdict === 'bot' ? 1 : 0;
                return aBot - bBot;
              })
              .slice(0, 2);

            for (const call of callsToFetch) {
              this.tweetEngagementFetchedAtMs.set(call.tweetId, Date.now());
              const { updatedCall, authorData } = await fetchFxTwitterPost(call);
              const idx = tok.calls.findIndex((c) => c.tweetId === call.tweetId);
              if (idx !== -1) {
                tok.calls[idx] = updatedCall;
              }
              if (
                authorData &&
                typeof authorData.followers === 'number' &&
                authorData.followers > 0 &&
                !this.isKolRecentlyRejected(call.handle) &&
                !NON_KOL_PROJECT_NEWS_HANDLES.has(call.handle.toLowerCase()) &&
                !this.findKolEntryByHandle(call.handle)
              ) {
                const newKol: KolProfile = {
                  handle: call.handle,
                  name: authorData.name || call.handle,
                  avatarUrl: authorData.avatar_url || null,
                  followers: authorData.followers,
                  following: authorData.following ?? null,
                  tweetsCount: null,
                  joinedAt: authorData.joined || null,
                  verified: Boolean(authorData.verification?.verified),
                  description: authorData.description || '',
                  callsInLog: 1,
                  uniqueTokensCalled: 1,
                  avgCallIntervalMinutes: null,
                  clusteredWith: this.deps.rollingIndex.getClusteredPeersFor(call.handle),
                  botScore: 20,
                  botReasons: [],
                  verdict: 'suspect',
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
                const evaluated = evaluateKolBotScore(newKol, criteria.minFollowers);
                this.deps.kolStore.set(call.handle, evaluated);
                void upsertKolRecord(evaluated);
              }
            }

            tok.lastUpdatedAt = new Date().toISOString();
            this.deps.tokenStore.set(tok.mint, tok);
            if (isPriority || prevTop10 !== tok.top10Pct) {
              this.syncTokenToDbIfNeeded(tok);
            }
          })
        );
      }

      await this.reevaluateAllAndCheckAlerts();

      // FOMO Class 2: Only on 4-5 gate qualified tokens, verify X KOL real wallet & self-buy (permanently cached in DB)
      if (hasFomoApiKey()) {
        const NOT_FOUND_TTL_MS = 14 * 24 * 60 * 60_000;
        const pickEligibleFomoKol = (t: MonitoredToken): KolProfile | null => {
          const orderedHandles = [
            t.bestCaller,
            ...t.calls
              .map((c) => c.handle)
              .sort((a, b) => {
                const fa = this.deps.kolStore.get(a)?.followers ?? 0;
                const fb = this.deps.kolStore.get(b)?.followers ?? 0;
                return fb - fa;
              }),
          ];
          for (const h of orderedHandles) {
            if (!h || h.startsWith('rd_') || h === 'FomoTrending' || h === 'LarpcheckFeed' || h === 'WebRadar') continue;
            const k = this.deps.kolStore.get(h);
            if (k && k.verdict !== 'bot') return k;
          }
          return null;
        };

        const nowVerifyMs = Date.now();
        const candidatesToVerify = Array.from(this.deps.tokenStore.values())
          .map((t) => ({ tok: t, kol: t.gates.passCount >= 4 ? pickEligibleFomoKol(t) : null }))
          .filter((item): item is { tok: MonitoredToken; kol: KolProfile } => {
            const { tok: t, kol: k } = item;
            if (!k || t.gates.passCount < 4) return false;
            if (t.fomoVerification?.verdict === 'self_bought') return false;
            if (
              t.fomoVerification?.verdict === 'no_fomo_profile' &&
              k.fomo?.status === 'not_found' &&
              nowVerifyMs - (Date.parse(k.fomo.resolvedAt) || 0) < NOT_FOUND_TTL_MS
            ) {
              return false;
            }
            const lastMintCheckMs = k.fomo?.checkedMintsAt?.[t.mint] ?? 0;
            if (t.fomoVerification && nowVerifyMs - lastMintCheckMs < 30 * 60_000) return false;
            return true;
          })
          .sort((a, b) => b.tok.gates.passCount - a.tok.gates.passCount);

        const nextTarget = candidatesToVerify[0];
        if (nextTarget) {
          const { tok: targetTok, kol: targetKol } = nextTarget;
          const fomoRes = await verifyKolAndMintWithFomo({
            kol: targetKol,
            token: targetTok,
          });
          if (fomoRes.kolChanged) {
            this.deps.kolStore.set(targetKol.handle, fomoRes.updatedKol);
            void upsertKolRecord(fomoRes.updatedKol);
            this.deps.broadcast({
              type: 'kols:updated',
              payload: { kols: this.getSortedKols(), clusters: this.getClusters() },
            });
          }
          if (fomoRes.verification) {
            targetTok.fomoVerification = fomoRes.verification;
            this.deps.tokenStore.set(targetTok.mint, targetTok);
            this.syncTokenToDbIfNeeded(targetTok);
          }
        }
      }

      // Larpcheck Free Read-Only Anti-LARP Check: enrich prioritized Radar tokens (0 credit burn)
      if (hasLarpcheckApiKey() && !getLarpcheckBlockStatusMessage()) {
        const nowLarpMs = Date.now();
        const larpTargets = Array.from(this.deps.tokenStore.values())
          .filter((t) => {
            if (!this.isWithinPruneBuffer(t.liveMc)) return false;
            if (!t.larpcheck) return true;
            if (t.gates.passCount >= 4 && t.larpcheck.checked && t.larpcheck.insiderPct === undefined) {
              return true;
            }
            if (t.larpcheck.freshUntil) {
              const freshMs = Date.parse(t.larpcheck.freshUntil);
              if (Number.isFinite(freshMs)) {
                return nowLarpMs >= freshMs;
              }
            }
            const checkedMs = Date.parse(t.larpcheck.checkedAt) || 0;
            const ttlMs = t.larpcheck.checked ? 45 * 60_000 : 25 * 60_000;
            return nowLarpMs - checkedMs >= ttlMs;
          })
          .sort((a, b) => {
            const aUnchecked = a.larpcheck ? 0 : 1;
            const bUnchecked = b.larpcheck ? 0 : 1;
            if (bUnchecked !== aUnchecked) return bUnchecked - aUnchecked;
            if (b.gates.passCount !== a.gates.passCount) return b.gates.passCount - a.gates.passCount;
            const aMulti = a.signal.isMultiCallAlert ? 1 : 0;
            const bMulti = b.signal.isMultiCallAlert ? 1 : 0;
            if (bMulti !== aMulti) return bMulti - aMulti;
            return (b.totalCallCount ?? 0) - (a.totalCallCount ?? 0);
          })
          .slice(0, 2);

        for (const targetTok of larpTargets) {
          const wantHolders = targetTok.gates.passCount >= 4;
          const larpRes = await lookupTokenWithLarpcheck(targetTok.mint, false, wantHolders);
          if (larpRes.rateLimited) break;
          if (larpRes.verification) {
            targetTok.larpcheck = larpRes.verification;
            this.deps.tokenStore.set(targetTok.mint, targetTok);
            this.syncTokenToDbIfNeeded(targetTok);
          }
        }
      }

      // SocialScan batch /v1/tokens sync every 8 minutes (1 credit covers up to 100 Gate-1 tokens)
      // Fills bundler/insider/sniper/phishing/dev/proTrader/fomo + missing holders/top10 without delaying Paper Trading
      if (hasSocialScanApiKey() && !getSocialScanBlockStatusMessage()) {
        const nowSsMs = Date.now();
        if (nowSsMs - this.lastSocialScanBatchAtMs >= IngestPipeline.SOCIALSCAN_BATCH_INTERVAL_MS) {
          const batchCandidates = Array.from(this.deps.tokenStore.values())
            .filter((t) => this.isWithinPruneBuffer(t.liveMc))
            .sort((a, b) => {
              const aMissing = a.socialscan?.holders ? 0 : 1;
              const bMissing = b.socialscan?.holders ? 0 : 1;
              if (bMissing !== aMissing) return bMissing - aMissing;
              return b.gates.passCount - a.gates.passCount;
            })
            .slice(0, 100);

          if (batchCandidates.length > 0) {
            this.lastSocialScanBatchAtMs = nowSsMs;
            const ssMap = await fetchSocialScanTokensFallback(batchCandidates.map((t) => t.mint));
            const nowIso = new Date().toISOString();
            for (const tok of batchCandidates) {
              const snap = ssMap.get(tok.mint);
              if (!snap) continue;
              const prevSs = tok.socialscan;
              const hasFullEnrich = Boolean(prevSs?.ohlcv || prevSs?.trades);
              tok.socialscan = {
                fetchedAt: hasFullEnrich ? (prevSs as NonNullable<typeof prevSs>).fetchedAt : nowIso,
                ohlcv: prevSs?.ohlcv ?? null,
                trades: prevSs?.trades ?? null,
                holders: snap.holderBreakdown,
                trendingRank: prevSs?.trendingRank ?? null,
                trendingWindow: prevSs?.trendingWindow ?? null,
              };
              if (tok.holders === null && snap.holders !== null) {
                tok.holders = snap.holders;
                tok.holdersSource = 'socialscan';
              }
              if (tok.top10Pct === null && snap.top10Pct !== null) {
                tok.top10Pct = snap.top10Pct;
              }
              if (tok.lpLockedPct === null && snap.holderBreakdown.lpBurntPct !== null) {
                tok.lpLockedPct = snap.holderBreakdown.lpBurntPct;
              }
              this.deps.tokenStore.set(tok.mint, tok);
              this.syncTokenToDbIfNeeded(tok);
            }
          }
        }
      }

      // SocialScan priority-token enrichment (max 1 token/cycle, >= 4/5 gates, 45m cache + daily credit cap)
      if (hasSocialScanApiKey() && !getSocialScanBlockStatusMessage()) {
        const nowSsMs = Date.now();
        const ssTarget = Array.from(this.deps.tokenStore.values())
          .filter((t) => {
            if (!this.isWithinPruneBuffer(t.liveMc)) return false;
            if (t.gates.passCount < 4) return false;
            if (!t.socialscan || (!t.socialscan.ohlcv && !t.socialscan.trades)) return true;
            const fetchedMs = Date.parse(t.socialscan.fetchedAt) || 0;
            return nowSsMs - fetchedMs >= 45 * 60_000;
          })
          .sort((a, b) => {
            const aMissing = a.socialscan?.ohlcv || a.socialscan?.trades ? 0 : 1;
            const bMissing = b.socialscan?.ohlcv || b.socialscan?.trades ? 0 : 1;
            if (bMissing !== aMissing) return bMissing - aMissing;
            if (b.gates.passCount !== a.gates.passCount) return b.gates.passCount - a.gates.passCount;
            const aMulti = a.signal.isMultiCallAlert ? 1 : 0;
            const bMulti = b.signal.isMultiCallAlert ? 1 : 0;
            if (bMulti !== aMulti) return bMulti - aMulti;
            return (b.totalCallCount ?? 0) - (a.totalCallCount ?? 0);
          })[0];

        if (ssTarget) {
          const ssRes = await enrichTokenWithSocialScan(ssTarget.mint, {
            force: false,
            includePositions: true,
          });
          if (ssRes.enrichment) {
            ssTarget.socialscan = {
              ...ssRes.enrichment,
              trendingRank: ssTarget.socialscan?.trendingRank ?? null,
              trendingWindow: ssTarget.socialscan?.trendingWindow ?? null,
            };
            this.deps.tokenStore.set(ssTarget.mint, ssTarget);
            this.syncTokenToDbIfNeeded(ssTarget);
          }
        }
      }

      this.scanCycleCount += 1;
      this.lastScanAt = new Date().toISOString();
      this.nextScanAt = new Date(Date.now() + SCAN_INTERVAL_MS).toISOString();
    } finally {
      this.isScanning = false;
      this.deps.broadcast({
        type: 'tokens:updated',
        payload: {
          tokens: this.getSortedTokens(),
          clusters: this.getClusters(),
          lastScanAt: this.lastScanAt ?? new Date().toISOString(),
          nextScanAt: this.nextScanAt ?? new Date(Date.now() + SCAN_INTERVAL_MS).toISOString(),
          scanCycleCount: this.scanCycleCount,
          isScanning: false,
        },
      });
    }
  }
}

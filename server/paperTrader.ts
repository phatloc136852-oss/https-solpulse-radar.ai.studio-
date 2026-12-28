import fs from 'node:fs';
import path from 'node:path';
import type {
  MonitoredToken,
  PaperTradeConfig,
  PaperTradePosition,
  PaperTradeSnapshot,
  PaperTradeStats,
  PushAlertEvent,
} from '../src/shared/types.ts';
import {
  DEFAULT_PAPER_TRADE_CONFIG,
  DEFAULT_STANDARD_PAPER_CONFIG,
} from '../src/shared/types.ts';
import type { DexPair, GeckoOhlcvCandle } from './liveFetcher.ts';
import { computeTokenBuySellRatio } from './liveFetcher.ts';
import { estimateEntrySlippagePct } from './engine/slippage.ts';

interface PersistedPaperState {
  config: PaperTradeConfig;
  positions: PaperTradePosition[];
}

export class PaperTradingEngine {
  private config: PaperTradeConfig;
  private positions: PaperTradePosition[] = [];
  private readonly persistPath: string;
  private readonly strategyKind: 'standard' | 'sandbox';
  private lastDiskWriteMs = 0;

  constructor(persistPath: string, strategyKind: 'standard' | 'sandbox' = 'sandbox') {
    this.persistPath = persistPath;
    this.strategyKind = strategyKind;
    this.config =
      strategyKind === 'standard'
        ? { ...DEFAULT_STANDARD_PAPER_CONFIG }
        : { ...DEFAULT_PAPER_TRADE_CONFIG };
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.persistPath)) return;
      const raw = fs.readFileSync(this.persistPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedPaperState>;
      if (parsed.config && typeof parsed.config === 'object') {
        this.config = this.sanitizeConfig(parsed.config, this.config);
      }
      if (Array.isArray(parsed.positions)) {
        this.positions = parsed.positions.filter(
          (p): p is PaperTradePosition =>
            Boolean(p && typeof p.id === 'string' && typeof p.mint === 'string' && p.entryPriceUsd > 0)
        );
        this.repairOvershotClosedPositions();
      }
    } catch {
      // Ignore corrupt file and start clean
    }
  }

  private repairOvershotClosedPositions(): void {
    let repaired = false;
    const maxTpNet = Number((this.config.takeProfitPct - this.config.slippageFeePct).toFixed(2));
    const maxSlNet = Number((-this.config.stopLossPct - this.config.slippageFeePct).toFixed(2));
    for (const pos of this.positions) {
      if (pos.status === 'tp_hit' && pos.netPnlPct > maxTpNet + 0.05) {
        pos.netPnlPct = maxTpNet;
        pos.netPnlSol = Number(((maxTpNet / 100) * pos.amountSol).toFixed(4));
        pos.exitPriceUsd = Number((pos.entryPriceUsd * (1 + this.config.takeProfitPct / 100)).toFixed(10));
        pos.exitMc = Number((pos.entryMc * (1 + this.config.takeProfitPct / 100)).toFixed(0));
        pos.closeReason = `Chốt lời +${this.config.takeProfitPct}% (đã chuẩn hóa đúng ngưỡng TP)`;
        repaired = true;
      } else if (pos.status === 'sl_hit' && pos.netPnlPct < maxSlNet - 0.05) {
        pos.netPnlPct = maxSlNet;
        pos.netPnlSol = Number(((maxSlNet / 100) * pos.amountSol).toFixed(4));
        pos.exitPriceUsd = Number((pos.entryPriceUsd * (1 - this.config.stopLossPct / 100)).toFixed(10));
        pos.exitMc = Number((pos.entryMc * (1 - this.config.stopLossPct / 100)).toFixed(0));
        pos.closeReason = `Cắt lỗ -${this.config.stopLossPct}% (đã chuẩn hóa đúng ngưỡng SL)`;
        repaired = true;
      }

      const actualExitOrCurr = pos.exitPriceUsd ?? pos.currentPriceUsd;
      const actualMult =
        pos.entryPriceUsd > 0 && actualExitOrCurr > 0 ? actualExitOrCurr / pos.entryPriceUsd : 1;
      if (pos.maxPeakPct > 5000 && actualMult < 10) {
        pos.maxPeakPct = Number(
          Math.max(0, pos.currentChangePct, pos.status === 'tp_hit' ? this.config.takeProfitPct : 0).toFixed(2)
        );
        repaired = true;
      }
    }
    if (repaired) {
      this.saveToDisk(true);
    }
  }

  private saveToDisk(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastDiskWriteMs < 10_000) return;
    try {
      const dir = path.dirname(this.persistPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const payload: PersistedPaperState = {
        config: this.config,
        positions: this.positions.slice(0, 500),
      };
      const tmpPath = `${this.persistPath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.persistPath);
      this.lastDiskWriteMs = now;
    } catch {
      // Non-fatal persistence error
    }
  }

  private sanitizeConfig(
    input: Partial<PaperTradeConfig>,
    base: PaperTradeConfig
  ): PaperTradeConfig {
    const next: PaperTradeConfig = {
      enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
      buyAmountSol:
        typeof input.buyAmountSol === 'number' && Number.isFinite(input.buyAmountSol)
          ? Math.min(100, Math.max(0.05, Number(input.buyAmountSol.toFixed(2))))
          : base.buyAmountSol,
      takeProfitPct:
        typeof input.takeProfitPct === 'number' && Number.isFinite(input.takeProfitPct)
          ? Math.min(1000, Math.max(1, Number(input.takeProfitPct.toFixed(1))))
          : base.takeProfitPct,
      stopLossPct:
        typeof input.stopLossPct === 'number' && Number.isFinite(input.stopLossPct)
          ? Math.min(95, Math.max(1, Number(input.stopLossPct.toFixed(1))))
          : base.stopLossPct,
      slippageFeePct:
        typeof input.slippageFeePct === 'number' && Number.isFinite(input.slippageFeePct)
          ? Math.min(20, Math.max(0, Number(input.slippageFeePct.toFixed(2))))
          : base.slippageFeePct,
      triggerMode:
        input.triggerMode === 'five_gates' || input.triggerMode === 'all_alerts'
          ? input.triggerMode
          : base.triggerMode,
      maxHoldHours:
        typeof input.maxHoldHours === 'number' && Number.isFinite(input.maxHoldHours)
          ? Math.min(168, Math.max(1, Math.round(input.maxHoldHours)))
          : base.maxHoldHours,
    };
    return next;
  }

  private resetAtMs = 0;
  private static readonly TP_REENTRY_COOLDOWN_MS = 2 * 60 * 60_000;
  private static readonly SL_REENTRY_COOLDOWN_MS = 24 * 60 * 60_000;
  private static readonly MAX_SL_PER_24H = 1;

  public getStrategyKind(): 'standard' | 'sandbox' {
    return this.strategyKind;
  }

  public getPositions(): PaperTradePosition[] {
    return this.positions;
  }

  public getConfig(): PaperTradeConfig {
    return { ...this.config };
  }

  public updateConfig(patch: Partial<PaperTradeConfig>): PaperTradeSnapshot {
    if (this.strategyKind === 'standard') {
      return this.getSnapshot();
    }
    this.config = this.sanitizeConfig(patch, this.config);
    this.saveToDisk(true);
    return this.getSnapshot();
  }

  public hydrateFromDb(
    dbConfig: Partial<PaperTradeConfig> | null | undefined,
    dbPositions: PaperTradePosition[]
  ): void {
    if (this.strategyKind === 'sandbox' && dbConfig && typeof dbConfig === 'object') {
      this.config = this.sanitizeConfig(dbConfig, this.config);
    }
    if (dbPositions.length > 0) {
      this.mergeFromCloud(null, dbPositions);
    }
  }

  public getOpenMints(): string[] {
    const set = new Set<string>();
    for (const p of this.positions) {
      if (p.status === 'open') set.add(p.mint);
    }
    return Array.from(set);
  }

  public hasOpenMint(mint: string): boolean {
    return this.positions.some((p) => p.mint === mint && p.status === 'open');
  }

  public canReenterMint(mint: string): boolean {
    if (this.hasOpenMint(mint)) return false;

    const now = Date.now();
    const closedForMint = this.positions.filter((p) => p.mint === mint && p.status !== 'open');
    if (closedForMint.length === 0) return true;

    const slCount24h = closedForMint.filter((p) => {
      if (p.status !== 'sl_hit') return false;
      const closedMs = Date.parse(p.closedAt || p.openedAt) || 0;
      return now - closedMs < 24 * 3_600_000;
    }).length;
    if (slCount24h >= PaperTradingEngine.MAX_SL_PER_24H) {
      return false;
    }

    let latestClosed = closedForMint[0];
    let latestClosedMs = Date.parse(latestClosed.closedAt || latestClosed.openedAt) || 0;
    for (const p of closedForMint) {
      const ms = Date.parse(p.closedAt || p.openedAt) || 0;
      if (ms > latestClosedMs) {
        latestClosedMs = ms;
        latestClosed = p;
      }
    }

    const elapsedMs = Math.max(0, now - latestClosedMs);
    const wasProfit =
      latestClosed.status === 'tp_hit' ||
      (latestClosed.status === 'manual_closed' && latestClosed.netPnlSol > 0);

    if (wasProfit) {
      return elapsedMs >= PaperTradingEngine.TP_REENTRY_COOLDOWN_MS;
    }

    return elapsedMs >= PaperTradingEngine.SL_REENTRY_COOLDOWN_MS;
  }

  public isMintInCooldown(mint: string): boolean {
    return !this.canReenterMint(mint);
  }

  private passesPreEntrySafetyGuards(token: MonitoredToken | undefined, entryMc: number): boolean {
    if (!token) return true;

    // 1. Skip tokens currently dumping sharply right at alert time (-8% or worse in 5m)
    if (
      typeof token.priceChange5m === 'number' &&
      Number.isFinite(token.priceChange5m) &&
      token.priceChange5m <= -8
    ) {
      return false;
    }

    // 2. Skip paper-thin liquidity pools (LP < 8% of Market Cap)
    if (
      entryMc > 0 &&
      typeof token.liveLp === 'number' &&
      Number.isFinite(token.liveLp) &&
      token.liveLp >= 0 &&
      token.liveLp / entryMc < 0.08
    ) {
      return false;
    }

    // 3. Skip extreme bundler concentration (> 25% of supply) using GMGN first, SocialScan cached fallback when null
    let effectiveBundlerPct: number | null = null;
    if (typeof token.gmgnBundlerRate === 'number' && Number.isFinite(token.gmgnBundlerRate)) {
      effectiveBundlerPct =
        token.gmgnBundlerRate <= 1 ? token.gmgnBundlerRate * 100 : token.gmgnBundlerRate;
    } else if (
      typeof token.socialscan?.holders?.bundlerPct === 'number' &&
      Number.isFinite(token.socialscan.holders.bundlerPct)
    ) {
      effectiveBundlerPct = token.socialscan.holders.bundlerPct;
    }
    if (effectiveBundlerPct !== null && effectiveBundlerPct > 25) {
      return false;
    }

    return true;
  }

  public removePositionById(id: string): boolean {
    const idx = this.positions.findIndex((p) => p.id === id);
    if (idx === -1) return false;
    this.positions.splice(idx, 1);
    this.saveToDisk(true);
    return true;
  }

  public onAlertTriggered(
    alert: PushAlertEvent,
    token: MonitoredToken | undefined,
    forceOpen = false
  ): PaperTradePosition | null {
    if (!forceOpen && !this.config.enabled) return null;
    if (!forceOpen && this.config.triggerMode === 'five_gates') {
      if (alert.alertKind !== 'five_gates' || token?.gates.overallStatus !== 'matched') {
        return null;
      }
    }

    // Never duplicate open positions; auto triggers respect Smart Re-entry rules
    if (
      forceOpen
        ? this.hasOpenMint(alert.mint)
        : !this.canReenterMint(alert.mint)
    ) {
      return null;
    }

    const entryPrice =
      token?.priceUsd !== null && token?.priceUsd !== undefined && token.priceUsd > 0
        ? token.priceUsd
        : null;
    if (entryPrice === null) return null;

    const entryMc =
      token?.liveMc !== null && token?.liveMc !== undefined && token.liveMc > 0
        ? token.liveMc
        : alert.mc;

    if (!forceOpen && !this.passesPreEntrySafetyGuards(token, entryMc)) {
      return null;
    }

    const nowIso = new Date().toISOString();

    const entryBuySellRatio = token ? computeTokenBuySellRatio(token) : null;

    const effectiveSlippagePct = estimateEntrySlippagePct({
      buyAmountSol: this.config.buyAmountSol,
      lpUsd: token?.liveLp,
      configuredFeePct: this.config.slippageFeePct,
    });
    const prefix = this.strategyKind === 'standard' ? 'std' : 'pt';

    const pos: PaperTradePosition = {
      id: `${prefix}-${alert.mint.slice(0, 6)}-${Date.now()}`,
      mint: alert.mint,
      symbol: token?.symbol || alert.symbol,
      name: token?.name || alert.name,
      imageUrl: token?.imageUrl || null,
      dexUrl: token?.dexUrl || alert.dexUrl,
      alertId: alert.id,
      alertKind: alert.alertKind,
      caller: alert.caller,
      callerFollowers: alert.callerFollowers,
      interactions: alert.interactions,
      status: 'open',
      openedAt: nowIso,
      closedAt: null,
      amountSol: this.config.buyAmountSol,
      entryPriceUsd: entryPrice,
      entryMc,
      entryLp: token?.liveLp ?? null,
      entryHolders: token?.holders ?? alert.holders,
      entryAgeMinutes: token?.liveAgeMinutes ?? alert.ageMinutes,
      entryPriceChange5m: token?.priceChange5m ?? null,
      entryBuySellRatio,
      gmgnKolCount: token?.gmgnRenownedCount ?? null,
      gmgnSmartMoneyCount: token?.gmgnSmartDegenCount ?? null,
      gmgnBundlerRate: token?.gmgnBundlerRate ?? null,
      currentPriceUsd: entryPrice,
      currentMc: entryMc,
      exitPriceUsd: null,
      exitMc: null,
      currentChangePct: 0,
      netPnlPct: -effectiveSlippagePct,
      netPnlSol: Number(((-effectiveSlippagePct / 100) * this.config.buyAmountSol).toFixed(4)),
      maxPeakPct: 0,
      maxDrawdownPct: 0,
      lastCheckedAt: nowIso,
      closeReason: null,
      strategyKind: this.strategyKind,
      entrySlippagePct: effectiveSlippagePct,
    };

    this.positions.unshift(pos);
    if (this.positions.length > 500) this.positions.length = 500;
    this.saveToDisk(true);
    return pos;
  }

  public reconcileActiveSignals(
    tokens: Iterable<MonitoredToken>,
    alerts: PushAlertEvent[],
    shouldAllowMint?: (mint: string) => boolean
  ): number {
    if (!this.config.enabled) return 0;

    const alertByMint = new Map<string, PushAlertEvent>();
    for (const a of alerts) {
      if (this.config.triggerMode === 'five_gates' && a.alertKind !== 'five_gates') continue;
      if (!alertByMint.has(a.mint)) {
        alertByMint.set(a.mint, a);
      }
    }

    let opened = 0;
    for (const tok of tokens) {
      if (shouldAllowMint && !shouldAllowMint(tok.mint)) continue;
      const fiveGatesReady = tok.gates.overallStatus === 'matched';
      const multiCallReady =
        this.config.triggerMode === 'all_alerts' && tok.signal.isMultiCallAlert;
      if (!fiveGatesReady && !multiCallReady) continue;
      if (tok.priceUsd === null || tok.priceUsd <= 0) continue;
      if (!this.canReenterMint(tok.mint)) continue;

      const existingAlert = alertByMint.get(tok.mint);

      const alertKind = fiveGatesReady ? 'five_gates' : 'multi_call';
      const fallbackAlert: PushAlertEvent = existingAlert ?? {
        id: `auto-${tok.mint}-${Date.now()}`,
        mint: tok.mint,
        symbol: tok.symbol,
        name: tok.name,
        triggeredAt: new Date().toISOString(),
        alertKind,
        mc: tok.liveMc ?? 0,
        ageMinutes: tok.liveAgeMinutes ?? 0,
        holders: tok.holders ?? 0,
        caller: tok.bestCaller || 'unknown',
        callerFollowers: null,
        interactions: tok.calls[0]?.totalInteractions ?? 0,
        tweetUrl: tok.calls[0]?.tweetUrl ?? '',
        debotUrl: tok.debotUrl,
        dexUrl: tok.dexUrl,
        reason: fiveGatesReady
          ? 'Tự động khớp ca đạt 5/5 trên Radar'
          : 'Tự động khớp tín hiệu Multi-Call độc lập',
      };

      if (this.onAlertTriggered(fallbackAlert, tok, false)) {
        opened += 1;
      }
    }
    return opened;
  }

  public seedFromMatchedTokens(
    tokens: MonitoredToken[],
    alerts: PushAlertEvent[]
  ): number {
    let opened = 0;
    const alertByMint = new Map<string, PushAlertEvent>();
    for (const a of alerts) {
      if (a.alertKind === 'five_gates' && !alertByMint.has(a.mint)) {
        alertByMint.set(a.mint, a);
      }
    }

    for (const tok of tokens) {
      if (tok.gates.overallStatus !== 'matched') continue;
      if (this.hasOpenMint(tok.mint)) continue;
      const existingAlert = alertByMint.get(tok.mint);
      const syntheticAlert: PushAlertEvent = existingAlert ?? {
        id: `seed-${tok.mint}-${Date.now()}`,
        mint: tok.mint,
        symbol: tok.symbol,
        name: tok.name,
        triggeredAt: new Date().toISOString(),
        alertKind: 'five_gates',
        mc: tok.liveMc ?? 0,
        ageMinutes: tok.liveAgeMinutes ?? 0,
        holders: tok.holders ?? 0,
        caller: tok.bestCaller || 'unknown',
        callerFollowers: null,
        interactions: tok.calls[0]?.totalInteractions ?? 0,
        tweetUrl: tok.calls[0]?.tweetUrl ?? '',
        debotUrl: tok.debotUrl,
        dexUrl: tok.dexUrl,
        reason: 'Mở lệnh kiểm thử từ ca đang đạt 5/5 trên Radar',
      };
      if (this.onAlertTriggered(syntheticAlert, tok, true)) {
        opened += 1;
      }
    }
    return opened;
  }

  public mergeFromCloud(
    cloudConfig: Partial<PaperTradeConfig> | null | undefined,
    cloudPositions: PaperTradePosition[]
  ): PaperTradeSnapshot {
    if (cloudConfig && typeof cloudConfig === 'object') {
      this.config = this.sanitizeConfig(cloudConfig, this.config);
    }

    const byId = new Map<string, PaperTradePosition>();
    for (const p of this.positions) {
      byId.set(p.id, p);
    }

    for (const cp of cloudPositions) {
      if (!cp || typeof cp.id !== 'string' || typeof cp.mint !== 'string' || !(cp.entryPriceUsd > 0)) {
        continue;
      }
      const existing = byId.get(cp.id);
      if (!existing) {
        byId.set(cp.id, cp);
      } else {
        // Closed terminal status wins; otherwise keep the richer/newer metrics
        const cpClosed = cp.status !== 'open';
        const exClosed = existing.status !== 'open';
        if (cpClosed && !exClosed) {
          byId.set(cp.id, cp);
        } else if (!cpClosed && exClosed) {
          byId.set(cp.id, existing);
        } else {
          const cpTime = Date.parse(cp.lastCheckedAt || cp.openedAt) || 0;
          const exTime = Date.parse(existing.lastCheckedAt || existing.openedAt) || 0;
          const newer = exTime >= cpTime ? existing : cp;
          byId.set(cp.id, {
            ...newer,
            maxPeakPct: Number(Math.max(existing.maxPeakPct, cp.maxPeakPct).toFixed(2)),
            maxDrawdownPct: Number(Math.min(existing.maxDrawdownPct, cp.maxDrawdownPct).toFixed(2)),
          });
        }
      }
    }

    // Deduplicate concurrent open trades & deploy-overlap duplicates opened within 5m for the same mint
    const chronoAsc = Array.from(byId.values()).sort(
      (a, b) => (Date.parse(a.openedAt) || 0) - (Date.parse(b.openedAt) || 0)
    );
    const seenOpenMints = new Set<string>();
    const lastOpenedMsByMint = new Map<string, number>();
    const dedupedAsc: PaperTradePosition[] = [];
    for (const p of chronoAsc) {
      const openedMs = Date.parse(p.openedAt) || 0;
      const prevMs = lastOpenedMsByMint.get(p.mint);
      if (prevMs !== undefined && Math.abs(openedMs - prevMs) <= 5 * 60_000) {
        continue;
      }
      if (p.status === 'open') {
        if (seenOpenMints.has(p.mint)) continue;
        seenOpenMints.add(p.mint);
      }
      lastOpenedMsByMint.set(p.mint, openedMs);
      dedupedAsc.push(p);
    }

    const deduped = dedupedAsc.reverse();

    this.positions = deduped.slice(0, 500);
    this.repairOvershotClosedPositions();
    this.saveToDisk(true);
    return this.getSnapshot();
  }

  private applyExactTpExit(pos: PaperTradePosition, closedAtIso: string, note: string): void {
    const tpPct = this.config.takeProfitPct;
    const slip = pos.entrySlippagePct ?? this.config.slippageFeePct;
    const netPct = Number((tpPct - slip).toFixed(2));
    const netSol = Number(((netPct / 100) * pos.amountSol).toFixed(4));
    pos.status = 'tp_hit';
    pos.closedAt = closedAtIso;
    pos.exitPriceUsd = Number((pos.entryPriceUsd * (1 + tpPct / 100)).toFixed(10));
    pos.exitMc = Number((pos.entryMc * (1 + tpPct / 100)).toFixed(0));
    pos.netPnlPct = netPct;
    pos.netPnlSol = netSol;
    pos.closeReason = note;
  }

  private applyExactSlExit(pos: PaperTradePosition, closedAtIso: string, note: string): void {
    const slPct = this.config.stopLossPct;
    const slip = pos.entrySlippagePct ?? this.config.slippageFeePct;
    const netPct = Number((-slPct - slip).toFixed(2));
    const netSol = Number(((netPct / 100) * pos.amountSol).toFixed(4));
    pos.status = 'sl_hit';
    pos.closedAt = closedAtIso;
    pos.exitPriceUsd = Number((pos.entryPriceUsd * (1 - slPct / 100)).toFixed(10));
    pos.exitMc = Number((pos.entryMc * (1 - slPct / 100)).toFixed(0));
    pos.netPnlPct = netPct;
    pos.netPnlSol = netSol;
    pos.closeReason = note;
  }

  public async updateOpenPositionsWithBackfill(
    dexPairs: Map<string, DexPair>,
    fetchCandles: (
      pairAddress: string,
      aggregateMinutes: 1 | 5,
      tokenMint?: string
    ) => Promise<GeckoOhlcvCandle[]>
  ): Promise<boolean> {
    let changed = false;
    let closedAny = false;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const GAP_THRESHOLD_MS = 120_000;

    for (const pos of this.positions) {
      if (pos.status !== 'open') continue;
      const pair = dexPairs.get(pos.mint);
      const parsedPrice = pair?.priceUsd ? Number.parseFloat(pair.priceUsd) : Number.NaN;
      const livePrice = Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : pos.currentPriceUsd;
      const liveMc = pair?.marketCap ?? pair?.fdv ?? pos.currentMc;

      const lastCheckedMs = Date.parse(pos.lastCheckedAt || pos.openedAt) || nowMs;
      const gapMs = Math.max(0, nowMs - lastCheckedMs);

      // If polling suffered a gap > 2 minutes (sleep/restart), backfill from GeckoTerminal OHLCV
      let handledByCandles = false;
      if (gapMs > GAP_THRESHOLD_MS && pair?.pairAddress && pos.entryPriceUsd > 0) {
        const aggregateMinutes: 1 | 5 = gapMs > 15 * 3_600_000 ? 5 : 1;
        const candles = await fetchCandles(pair.pairAddress, aggregateMinutes, pos.mint);
        const startScanMs = Math.max(Date.parse(pos.openedAt) || 0, lastCheckedMs) - aggregateMinutes * 60_000;
        const maxHoldDeadlineMs = (Date.parse(pos.openedAt) || nowMs) + this.config.maxHoldHours * 3_600_000;
        const tpPrice = pos.entryPriceUsd * (1 + this.config.takeProfitPct / 100);
        const slPrice = pos.entryPriceUsd * (1 - this.config.stopLossPct / 100);
        const scaleRefPrice = Math.max(pos.entryPriceUsd, livePrice > 0 ? livePrice : pos.entryPriceUsd);

        for (const c of candles) {
          if (c.tsMs < startScanMs) continue;
          // Reject candles from an inverted pool base/quote orientation (e.g. hSOL ~$73 vs token ~$0.0001)
          if (
            (c.open > scaleRefPrice * 25 && c.low > scaleRefPrice * 20) ||
            c.high < scaleRefPrice / 25
          ) {
            continue;
          }
          const highPct = Number((((c.high - pos.entryPriceUsd) / pos.entryPriceUsd) * 100).toFixed(2));
          const lowPct = Number((((c.low - pos.entryPriceUsd) / pos.entryPriceUsd) * 100).toFixed(2));
          pos.maxPeakPct = Number(Math.max(pos.maxPeakPct, highPct).toFixed(2));
          pos.maxDrawdownPct = Number(Math.min(pos.maxDrawdownPct, lowPct).toFixed(2));

          const hitTp = c.high >= tpPrice;
          const hitSl = c.low <= slPrice;
          const candleEndIso = new Date(Math.min(nowMs, c.tsMs + aggregateMinutes * 60_000)).toISOString();

          if (hitTp && hitSl) {
            // Conservative tie-breaker inside the same candle
            if (c.open <= pos.entryPriceUsd || c.close < c.open) {
              this.applyExactSlExit(
                pos,
                candleEndIso,
                `Cắt lỗ -${this.config.stopLossPct}% (nến ${aggregateMinutes}p lúc gián đoạn)`
              );
            } else {
              this.applyExactTpExit(
                pos,
                candleEndIso,
                `Chốt lời +${this.config.takeProfitPct}% (nến ${aggregateMinutes}p lúc gián đoạn)`
              );
            }
            pos.currentPriceUsd = livePrice;
            pos.currentMc = Number.isFinite(liveMc) ? liveMc : pos.currentMc;
            pos.currentChangePct = Number((((livePrice - pos.entryPriceUsd) / pos.entryPriceUsd) * 100).toFixed(2));
            pos.lastCheckedAt = nowIso;
            handledByCandles = true;
            closedAny = true;
            changed = true;
            break;
          } else if (hitSl) {
            this.applyExactSlExit(
              pos,
              candleEndIso,
              `Cắt lỗ -${this.config.stopLossPct}% (nến ${aggregateMinutes}p lúc gián đoạn)`
            );
            pos.currentPriceUsd = livePrice;
            pos.currentMc = Number.isFinite(liveMc) ? liveMc : pos.currentMc;
            pos.currentChangePct = Number((((livePrice - pos.entryPriceUsd) / pos.entryPriceUsd) * 100).toFixed(2));
            pos.lastCheckedAt = nowIso;
            handledByCandles = true;
            closedAny = true;
            changed = true;
            break;
          } else if (hitTp) {
            this.applyExactTpExit(
              pos,
              candleEndIso,
              `Chốt lời +${this.config.takeProfitPct}% (nến ${aggregateMinutes}p lúc gián đoạn)`
            );
            pos.currentPriceUsd = livePrice;
            pos.currentMc = Number.isFinite(liveMc) ? liveMc : pos.currentMc;
            pos.currentChangePct = Number((((livePrice - pos.entryPriceUsd) / pos.entryPriceUsd) * 100).toFixed(2));
            pos.lastCheckedAt = nowIso;
            handledByCandles = true;
            closedAny = true;
            changed = true;
            break;
          } else if (c.tsMs >= maxHoldDeadlineMs) {
            const closePct = Number((((c.close - pos.entryPriceUsd) / pos.entryPriceUsd) * 100).toFixed(2));
            const slip = pos.entrySlippagePct ?? this.config.slippageFeePct;
            const netPct = Number((closePct - slip).toFixed(2));
            pos.status = 'timeout';
            pos.closedAt = new Date(maxHoldDeadlineMs).toISOString();
            pos.exitPriceUsd = c.close;
            pos.exitMc = Number((pos.entryMc * (1 + closePct / 100)).toFixed(0));
            pos.currentPriceUsd = livePrice;
            pos.currentMc = Number.isFinite(liveMc) ? liveMc : pos.currentMc;
            pos.currentChangePct = closePct;
            pos.netPnlPct = netPct;
            pos.netPnlSol = Number(((netPct / 100) * pos.amountSol).toFixed(4));
            pos.closeReason = `Hết thời gian giữ ${this.config.maxHoldHours}h (nến ${aggregateMinutes}p)`;
            pos.lastCheckedAt = nowIso;
            handledByCandles = true;
            closedAny = true;
            changed = true;
            break;
          }
        }
      }

      if (handledByCandles) continue;

      const rawPct =
        pos.entryPriceUsd > 0
          ? ((livePrice - pos.entryPriceUsd) / pos.entryPriceUsd) * 100
          : 0;
      const roundedRawPct = Number(rawPct.toFixed(2));
      const slip = pos.entrySlippagePct ?? this.config.slippageFeePct;
      const netPct = Number((rawPct - slip).toFixed(2));
      const netSol = Number(((netPct / 100) * pos.amountSol).toFixed(4));

      pos.currentPriceUsd = livePrice;
      pos.currentMc = Number.isFinite(liveMc) ? liveMc : pos.currentMc;
      if (pair?.pairAddress && !pos.poolAddress) pos.poolAddress = pair.pairAddress;
      pos.currentChangePct = roundedRawPct;
      pos.netPnlPct = netPct;
      pos.netPnlSol = netSol;
      pos.maxPeakPct = Number(Math.max(pos.maxPeakPct, roundedRawPct).toFixed(2));
      pos.maxDrawdownPct = Number(Math.min(pos.maxDrawdownPct, roundedRawPct).toFixed(2));
      pos.lastCheckedAt = nowIso;
      changed = true;

      const ageHours = (nowMs - Date.parse(pos.openedAt)) / 3_600_000;

      if (rawPct >= this.config.takeProfitPct) {
        const suffix = gapMs > GAP_THRESHOLD_MS ? ' (giới hạn ngưỡng sau gián đoạn)' : ` (chạm đỉnh +${roundedRawPct.toFixed(1)}%)`;
        this.applyExactTpExit(
          pos,
          nowIso,
          `Chốt lời +${this.config.takeProfitPct}%${suffix}`
        );
        closedAny = true;
      } else if (rawPct <= -this.config.stopLossPct) {
        const suffix = gapMs > GAP_THRESHOLD_MS ? ' (giới hạn ngưỡng sau gián đoạn)' : ` (chạm đáy ${roundedRawPct.toFixed(1)}%)`;
        this.applyExactSlExit(
          pos,
          nowIso,
          `Cắt lỗ -${this.config.stopLossPct}%${suffix}`
        );
        closedAny = true;
      } else if (ageHours >= this.config.maxHoldHours) {
        pos.status = 'timeout';
        pos.closedAt = nowIso;
        pos.exitPriceUsd = livePrice;
        pos.exitMc = pos.currentMc;
        pos.closeReason = `Hết thời gian giữ ${this.config.maxHoldHours}h`;
        closedAny = true;
      }
    }

    if (changed) {
      this.saveToDisk(closedAny);
    }
    return changed;
  }

  public updateOpenPositionsFromPairs(dexPairs: Map<string, DexPair>): boolean {
    let changed = false;
    let closedAny = false;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    for (const pos of this.positions) {
      if (pos.status !== 'open') continue;
      const pair = dexPairs.get(pos.mint);
      const parsedPrice = pair?.priceUsd ? Number.parseFloat(pair.priceUsd) : Number.NaN;
      const livePrice = Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : pos.currentPriceUsd;
      const liveMc = pair?.marketCap ?? pair?.fdv ?? pos.currentMc;

      const rawPct =
        pos.entryPriceUsd > 0
          ? ((livePrice - pos.entryPriceUsd) / pos.entryPriceUsd) * 100
          : 0;
      const roundedRawPct = Number(rawPct.toFixed(2));
      const netPct = Number((rawPct - this.config.slippageFeePct).toFixed(2));
      const netSol = Number(((netPct / 100) * pos.amountSol).toFixed(4));

      pos.currentPriceUsd = livePrice;
      pos.currentMc = Number.isFinite(liveMc) ? liveMc : pos.currentMc;
      pos.currentChangePct = roundedRawPct;
      pos.netPnlPct = netPct;
      pos.netPnlSol = netSol;
      pos.maxPeakPct = Number(Math.max(pos.maxPeakPct, roundedRawPct).toFixed(2));
      pos.maxDrawdownPct = Number(Math.min(pos.maxDrawdownPct, roundedRawPct).toFixed(2));
      pos.lastCheckedAt = nowIso;
      changed = true;

      const ageHours = (nowMs - Date.parse(pos.openedAt)) / 3_600_000;

      if (rawPct >= this.config.takeProfitPct) {
        this.applyExactTpExit(
          pos,
          nowIso,
          `Chốt lời +${this.config.takeProfitPct}% (đạt ngưỡng)`
        );
        closedAny = true;
      } else if (rawPct <= -this.config.stopLossPct) {
        this.applyExactSlExit(
          pos,
          nowIso,
          `Cắt lỗ -${this.config.stopLossPct}% (chạm ngưỡng)`
        );
        closedAny = true;
      } else if (ageHours >= this.config.maxHoldHours) {
        pos.status = 'timeout';
        pos.closedAt = nowIso;
        pos.exitPriceUsd = livePrice;
        pos.exitMc = pos.currentMc;
        pos.closeReason = `Hết thời gian giữ ${this.config.maxHoldHours}h`;
        closedAny = true;
      }
    }

    if (changed) {
      this.saveToDisk(closedAny);
    }
    return changed;
  }

  public manualClosePosition(id: string): PaperTradePosition | null {
    const pos = this.positions.find((p) => p.id === id);
    if (!pos || pos.status !== 'open') return null;
    const nowIso = new Date().toISOString();
    pos.status = 'manual_closed';
    pos.closedAt = nowIso;
    pos.exitPriceUsd = pos.currentPriceUsd;
    pos.exitMc = pos.currentMc;
    pos.closeReason = 'Đóng lệnh thủ công';
    this.saveToDisk(true);
    return pos;
  }

  public resetAll(): PaperTradeSnapshot {
    this.positions = [];
    this.resetAtMs = Date.now();
    this.saveToDisk(true);
    return this.getSnapshot();
  }

  public computeStats(): PaperTradeStats {
    let openTrades = 0;
    let closedTrades = 0;
    let tpHits = 0;
    let slHits = 0;
    let timeouts = 0;
    let manualClosed = 0;
    let realizedPnlSol = 0;
    let unrealizedPnlSol = 0;
    let grossProfitSol = 0;
    let grossLossSol = 0;
    let peakSum = 0;
    let ddSum = 0;

    for (const p of this.positions) {
      peakSum += p.maxPeakPct;
      ddSum += p.maxDrawdownPct;
      if (p.status === 'open') {
        openTrades += 1;
        unrealizedPnlSol += p.netPnlSol;
      } else {
        closedTrades += 1;
        realizedPnlSol += p.netPnlSol;
        if (p.netPnlSol > 0) grossProfitSol += p.netPnlSol;
        else if (p.netPnlSol < 0) grossLossSol += Math.abs(p.netPnlSol);

        if (p.status === 'tp_hit') tpHits += 1;
        else if (p.status === 'sl_hit') slHits += 1;
        else if (p.status === 'timeout') timeouts += 1;
        else if (p.status === 'manual_closed') manualClosed += 1;
      }
    }

    const total = this.positions.length;
    const decided = tpHits + slHits;
    const winRatePct =
      decided > 0
        ? Math.round((tpHits / decided) * 100)
        : closedTrades > 0
          ? Math.round((this.positions.filter((p) => p.status !== 'open' && p.netPnlSol > 0).length / closedTrades) * 100)
          : null;

    return {
      totalTrades: total,
      openTrades,
      closedTrades,
      tpHits,
      slHits,
      timeouts,
      manualClosed,
      winRatePct,
      realizedPnlSol: Number(realizedPnlSol.toFixed(4)),
      unrealizedPnlSol: Number(unrealizedPnlSol.toFixed(4)),
      totalPnlSol: Number((realizedPnlSol + unrealizedPnlSol).toFixed(4)),
      profitFactor:
        grossLossSol > 0
          ? Number((grossProfitSol / grossLossSol).toFixed(2))
          : grossProfitSol > 0
            ? 99.9
            : null,
      avgPeakPct: total > 0 ? Number((peakSum / total).toFixed(1)) : null,
      avgDrawdownPct: total > 0 ? Number((ddSum / total).toFixed(1)) : null,
    };
  }

  public getSnapshot(): PaperTradeSnapshot {
    return {
      config: { ...this.config },
      positions: this.positions,
      stats: this.computeStats(),
      strategyKind: this.strategyKind,
    };
  }
}

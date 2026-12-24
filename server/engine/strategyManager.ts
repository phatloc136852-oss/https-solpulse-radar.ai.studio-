import path from 'node:path';
import type {
  MonitoredToken,
  PaperTradeConfig,
  PaperTradePosition,
  PaperTradeSnapshot,
  PushAlertEvent,
  StrategySummarySnapshot,
} from '../../src/shared/types.ts';
import {
  bumpSandboxStrategyVersion,
  deletePaperTradesByKind,
  findRecentPaperTradesInDb,
  getActiveStrategyRecord,
  upsertPaperTradeToDb,
} from '../db/repository.ts';
import type { DexPair, GeckoOhlcvCandle } from '../liveFetcher.ts';
import { PaperTradingEngine } from '../paperTrader.ts';

const CHECKPOINT_INTERVAL_MS = 180_000; // 3 phút checkpoint vào Supabase (tránh spam DB mỗi 5s)
const DB_CONFLICT_COOLDOWN_MS = 5 * 60_000;

export class DualStrategyManager {
  public readonly standardTrader: PaperTradingEngine;
  public readonly sandboxTrader: PaperTradingEngine;
  private standardStrategyId: string | null = null;
  private sandboxStrategyId: string | null = null;
  private standardVersion = 1;
  private sandboxVersion = 1;
  private lastCheckpointWriteMs = new Map<string, number>();
  private inFlightDbGuards = new Set<string>();
  private dbCooldownUntilMs = new Map<string, number>();
  private onAsyncReconcile?: () => void;

  constructor(dataDir: string) {
    this.standardTrader = new PaperTradingEngine(
      path.join(dataDir, 'paper_trades_standard.json'),
      'standard'
    );
    this.sandboxTrader = new PaperTradingEngine(
      path.join(dataDir, 'paper_trades_sandbox.json'),
      'sandbox'
    );
  }

  public setOnAsyncReconcile(cb: () => void): void {
    this.onAsyncReconcile = cb;
  }

  private isMintBlockedByDbGuard(kind: 'standard' | 'sandbox', mint: string): boolean {
    const key = `${kind}:${mint}`;
    const until = this.dbCooldownUntilMs.get(key);
    if (!until) return false;
    if (Date.now() >= until) {
      this.dbCooldownUntilMs.delete(key);
      return false;
    }
    return true;
  }

  public async initFromDb(params: {
    standardStrategyId?: string | null;
    standardVersion?: number;
    sandboxStrategyId?: string | null;
    sandboxVersion?: number;
    sandboxConfig?: Partial<PaperTradeConfig> | null;
    standardPositions?: PaperTradePosition[];
    sandboxPositions?: PaperTradePosition[];
  }): Promise<void> {
    if (params.standardStrategyId) this.standardStrategyId = params.standardStrategyId;
    if (params.standardVersion) this.standardVersion = params.standardVersion;
    if (params.sandboxStrategyId) this.sandboxStrategyId = params.sandboxStrategyId;
    if (params.sandboxVersion) this.sandboxVersion = params.sandboxVersion;

    if (params.standardPositions && params.standardPositions.length > 0) {
      const preMaxPeak = new Map(params.standardPositions.map((p) => [p.id, p.maxPeakPct]));
      this.standardTrader.hydrateFromDb(null, params.standardPositions);
      for (const p of this.standardTrader.getPositions()) {
        if (preMaxPeak.has(p.id) && preMaxPeak.get(p.id) !== p.maxPeakPct) {
          void upsertPaperTradeToDb(p, this.standardStrategyId, 'standard');
        }
      }
    }
    if ((params.sandboxPositions && params.sandboxPositions.length > 0) || params.sandboxConfig) {
      const preMaxPeak = new Map((params.sandboxPositions ?? []).map((p) => [p.id, p.maxPeakPct]));
      this.sandboxTrader.hydrateFromDb(params.sandboxConfig, params.sandboxPositions ?? []);
      for (const p of this.sandboxTrader.getPositions()) {
        if (preMaxPeak.has(p.id) && preMaxPeak.get(p.id) !== p.maxPeakPct) {
          void upsertPaperTradeToDb(p, this.sandboxStrategyId, 'sandbox');
        }
      }
    }

    if (!this.standardStrategyId) {
      const s = await getActiveStrategyRecord('standard');
      if (s) {
        this.standardStrategyId = s.id;
        this.standardVersion = s.version;
      }
    }
    if (!this.sandboxStrategyId) {
      const sbx = await getActiveStrategyRecord('sandbox');
      if (sbx) {
        this.sandboxStrategyId = sbx.id;
        this.sandboxVersion = sbx.version;
      }
    }

    // Sync legacy v1 0%-slippage Sandbox seed to 2% so Standard & Sandbox benchmark stay apples-to-apples
    if (this.sandboxVersion <= 1 && this.sandboxTrader.getConfig().slippageFeePct === 0) {
      await this.updateSandboxConfig({ slippageFeePct: 2 });
    }
  }

  private async persistOpenedPositionGuarded(
    pos: PaperTradePosition,
    strategyId: string | null,
    kind: 'standard' | 'sandbox',
    forceOpen = false
  ): Promise<void> {
    const lockKey = `${kind}:${pos.mint}`;
    if (this.inFlightDbGuards.has(lockKey)) return;
    this.inFlightDbGuards.add(lockKey);
    try {
      if (!forceOpen) {
        const dbMatch = await findRecentPaperTradesInDb(pos.mint, kind, 45);
        if (dbMatch.conflict) {
          const trader = kind === 'standard' ? this.standardTrader : this.sandboxTrader;
          trader.removePositionById(pos.id);
          if (dbMatch.positions.length > 0) {
            trader.mergeFromCloud(null, dbMatch.positions);
          }
          this.dbCooldownUntilMs.set(lockKey, Date.now() + DB_CONFLICT_COOLDOWN_MS);
          this.onAsyncReconcile?.();
          return;
        }
      }
      await upsertPaperTradeToDb(pos, strategyId, kind);
    } finally {
      this.inFlightDbGuards.delete(lockKey);
    }
  }

  public getOpenMints(): string[] {
    return Array.from(
      new Set([...this.standardTrader.getOpenMints(), ...this.sandboxTrader.getOpenMints()])
    );
  }

  public onAlertTriggered(
    alert: PushAlertEvent,
    token: MonitoredToken | undefined,
    forceOpen = false
  ): { sandboxPos: PaperTradePosition | null; standardPos: PaperTradePosition | null } {
    const standardPos =
      !forceOpen && this.isMintBlockedByDbGuard('standard', alert.mint)
        ? null
        : this.standardTrader.onAlertTriggered(alert, token, forceOpen);
    const sandboxPos =
      !forceOpen && this.isMintBlockedByDbGuard('sandbox', alert.mint)
        ? null
        : this.sandboxTrader.onAlertTriggered(alert, token, forceOpen);

    if (standardPos) {
      void this.persistOpenedPositionGuarded(standardPos, this.standardStrategyId, 'standard', forceOpen);
    }
    if (sandboxPos) {
      void this.persistOpenedPositionGuarded(sandboxPos, this.sandboxStrategyId, 'sandbox', forceOpen);
    }
    return { sandboxPos, standardPos };
  }

  public reconcileActiveSignals(
    tokens: Iterable<MonitoredToken>,
    alerts: PushAlertEvent[],
    extraShouldAllowMint?: (mint: string) => boolean
  ): { sandboxOpened: number; standardOpened: number } {
    const tokensArr = Array.from(tokens);
    const standardOpened = this.standardTrader.reconcileActiveSignals(
      tokensArr,
      alerts,
      (mint) =>
        !this.isMintBlockedByDbGuard('standard', mint) &&
        (!extraShouldAllowMint || extraShouldAllowMint(mint))
    );
    const sandboxOpened = this.sandboxTrader.reconcileActiveSignals(
      tokensArr,
      alerts,
      (mint) =>
        !this.isMintBlockedByDbGuard('sandbox', mint) &&
        (!extraShouldAllowMint || extraShouldAllowMint(mint))
    );

    if (standardOpened > 0) {
      for (const p of this.standardTrader.getPositions().slice(0, standardOpened + 2)) {
        if (p.status === 'open') {
          void this.persistOpenedPositionGuarded(p, this.standardStrategyId, 'standard', false);
        }
      }
    }
    if (sandboxOpened > 0) {
      for (const p of this.sandboxTrader.getPositions().slice(0, sandboxOpened + 2)) {
        if (p.status === 'open') {
          void this.persistOpenedPositionGuarded(p, this.sandboxStrategyId, 'sandbox', false);
        }
      }
    }

    return { sandboxOpened, standardOpened };
  }

  public seedFromMatchedTokens(
    tokens: MonitoredToken[],
    alerts: PushAlertEvent[]
  ): { sandboxOpened: number; standardOpened: number } {
    const standardOpened = this.standardTrader.seedFromMatchedTokens(tokens, alerts);
    const sandboxOpened = this.sandboxTrader.seedFromMatchedTokens(tokens, alerts);

    if (standardOpened > 0) {
      for (const p of this.standardTrader.getPositions().slice(0, standardOpened + 2)) {
        if (p.status === 'open') {
          void this.persistOpenedPositionGuarded(p, this.standardStrategyId, 'standard', true);
        }
      }
    }
    if (sandboxOpened > 0) {
      for (const p of this.sandboxTrader.getPositions().slice(0, sandboxOpened + 2)) {
        if (p.status === 'open') {
          void this.persistOpenedPositionGuarded(p, this.sandboxStrategyId, 'sandbox', true);
        }
      }
    }

    return { sandboxOpened, standardOpened };
  }

  public async updateSandboxConfig(patch: Partial<PaperTradeConfig>): Promise<PaperTradeSnapshot> {
    const snap = this.sandboxTrader.updateConfig(patch);
    const bumped = await bumpSandboxStrategyVersion(snap.config);
    if (bumped) {
      this.sandboxStrategyId = bumped.id;
      this.sandboxVersion = bumped.version;
    }
    return this.getSandboxSnapshotWithBenchmark();
  }

  public async pollAndCloseOpenPositions(
    dexPairs: Map<string, DexPair>,
    fetchCandles: (
      pairAddress: string,
      aggregateMinutes: 1 | 5,
      tokenMint?: string
    ) => Promise<GeckoOhlcvCandle[]>
  ): Promise<{
    sandboxChanged: boolean;
    standardChanged: boolean;
    standardClosedCountDelta: number;
  }> {
    const prevStdClosed = this.standardTrader.computeStats().closedTrades;
    const prevOpenStd = new Set(
      this.standardTrader
        .getPositions()
        .filter((p) => p.status === 'open')
        .map((p) => p.id)
    );
    const prevOpenSbx = new Set(
      this.sandboxTrader
        .getPositions()
        .filter((p) => p.status === 'open')
        .map((p) => p.id)
    );

    const [standardChanged, sandboxChanged] = await Promise.all([
      this.standardTrader.getOpenMints().length > 0
        ? this.standardTrader.updateOpenPositionsWithBackfill(dexPairs, fetchCandles)
        : Promise.resolve(false),
      this.sandboxTrader.getOpenMints().length > 0
        ? this.sandboxTrader.updateOpenPositionsWithBackfill(dexPairs, fetchCandles)
        : Promise.resolve(false),
    ]);

    const nowMs = Date.now();

    if (standardChanged) {
      for (const p of this.standardTrader.getPositions()) {
        const justClosed = prevOpenStd.has(p.id) && p.status !== 'open';
        const lastWrite = this.lastCheckpointWriteMs.get(p.id) ?? 0;
        if (justClosed) {
          this.lastCheckpointWriteMs.delete(p.id);
          void upsertPaperTradeToDb(p, this.standardStrategyId, 'standard');
        } else if (p.status === 'open' && nowMs - lastWrite >= CHECKPOINT_INTERVAL_MS) {
          this.lastCheckpointWriteMs.set(p.id, nowMs);
          void upsertPaperTradeToDb(p, this.standardStrategyId, 'standard');
        }
      }
    }

    if (sandboxChanged) {
      for (const p of this.sandboxTrader.getPositions()) {
        const justClosed = prevOpenSbx.has(p.id) && p.status !== 'open';
        const lastWrite = this.lastCheckpointWriteMs.get(p.id) ?? 0;
        if (justClosed) {
          this.lastCheckpointWriteMs.delete(p.id);
          void upsertPaperTradeToDb(p, this.sandboxStrategyId, 'sandbox');
        } else if (p.status === 'open' && nowMs - lastWrite >= CHECKPOINT_INTERVAL_MS) {
          this.lastCheckpointWriteMs.set(p.id, nowMs);
          void upsertPaperTradeToDb(p, this.sandboxStrategyId, 'sandbox');
        }
      }
    }

    for (const [key, until] of this.dbCooldownUntilMs.entries()) {
      if (nowMs >= until) this.dbCooldownUntilMs.delete(key);
    }
    while (this.lastCheckpointWriteMs.size > 500) {
      const oldest = this.lastCheckpointWriteMs.keys().next().value;
      if (!oldest) break;
      this.lastCheckpointWriteMs.delete(oldest);
    }

    const nextStdClosed = this.standardTrader.computeStats().closedTrades;
    return {
      sandboxChanged,
      standardChanged,
      standardClosedCountDelta: Math.max(0, nextStdClosed - prevStdClosed),
    };
  }

  public manualCloseSandboxPosition(id: string): PaperTradePosition | null {
    const pos = this.sandboxTrader.manualClosePosition(id);
    if (pos) {
      void upsertPaperTradeToDb(pos, this.sandboxStrategyId, 'sandbox');
    }
    return pos;
  }

  public async resetSandbox(): Promise<PaperTradeSnapshot> {
    this.sandboxTrader.resetAll();
    for (const key of Array.from(this.dbCooldownUntilMs.keys())) {
      if (key.startsWith('sandbox:')) {
        this.dbCooldownUntilMs.delete(key);
      }
    }
    await deletePaperTradesByKind('sandbox');
    return this.getSandboxSnapshotWithBenchmark();
  }

  public getStandardSummary(): StrategySummarySnapshot {
    const snap = this.standardTrader.getSnapshot();
    return {
      kind: 'standard',
      name: 'Standard Benchmark TP20/SL10',
      version: this.standardVersion,
      config: snap.config,
      stats: snap.stats,
      positionsCount: snap.positions.length,
      recentPositions: snap.positions.slice(0, 15),
    };
  }

  public getSandboxSnapshotWithBenchmark(): PaperTradeSnapshot {
    const sbx = this.sandboxTrader.getSnapshot();
    return {
      ...sbx,
      strategyKind: 'sandbox',
      strategyVersion: this.sandboxVersion,
      standard: this.getStandardSummary(),
    };
  }
}

import fs from 'node:fs';
import path from 'node:path';
import type {
  CoordinatedClusterPair,
  MultiCallSignal,
  SignalTier,
} from '../src/shared/types.ts';

export interface CaseEventInput {
  ca: string;
  token: string;
  account: string;
  tsMs: number;
}

interface PersistedState {
  byCa: Record<string, CaseEventInput[]>;
  pairTightCas: Record<string, string[]>;
  alertedCa: string[];
}

function isSyntheticFeedAccount(account: string): boolean {
  const lower = account.toLowerCase();
  return (
    lower.startsWith('rd_') ||
    lower === 'fomotrending' ||
    lower === 'fomotrader' ||
    lower === 'webradar'
  );
}

function normalizeMultiCallSourceKey(account: string): string {
  const lower = account.toLowerCase();
  if (lower === 'fomotrending' || lower === 'fomotrader') return '__channel_fomo__';
  if (lower.startsWith('rd_')) return '__channel_reddit__';
  if (lower === 'webradar') return '__channel_webradar__';
  return account;
}

export class RollingCAIndex {
  private readonly windowMs: number;
  private readonly tightMs: number;
  private readonly wideMs: number;
  private readonly minDistinctForAlert: number;
  private readonly clusterMinCooccur: number;
  private readonly persistPath: string | null;

  private byCa = new Map<string, CaseEventInput[]>();
  private pairTightCas = new Map<string, Set<string>>();
  private alertedCa = new Set<string>();
  private latestSignals = new Map<string, MultiCallSignal>();

  constructor(options?: {
    windowMinutes?: number;
    tightMinutes?: number;
    wideMinutes?: number;
    minDistinctForAlert?: number;
    clusterMinCooccur?: number;
    persistPath?: string | null;
  }) {
    this.windowMs = (options?.windowMinutes ?? 90) * 60_000;
    this.tightMs = (options?.tightMinutes ?? 5) * 60_000;
    this.wideMs = (options?.wideMinutes ?? 15) * 60_000;
    this.minDistinctForAlert = options?.minDistinctForAlert ?? 2;
    this.clusterMinCooccur = options?.clusterMinCooccur ?? 3;
    this.persistPath = options?.persistPath ?? null;

    if (this.persistPath && fs.existsSync(this.persistPath)) {
      this.load();
    }
  }

  public reset(): void {
    this.byCa.clear();
    this.pairTightCas.clear();
    this.alertedCa.clear();
    this.latestSignals.clear();
    if (this.persistPath) {
      this.save();
    }
  }

  public addCase(event: CaseEventInput, skipPersist = false): MultiCallSignal {
    const ca = event.ca;
    const cutoff = event.tsMs - this.windowMs;
    const existing = (this.byCa.get(ca) ?? []).filter((e) => e.tsMs >= cutoff);

    // Avoid exact duplicate event timestamp+account
    if (!existing.some((e) => e.account === event.account && e.tsMs === event.tsMs)) {
      existing.push(event);
    }
    existing.sort((a, b) => a.tsMs - b.tsMs);
    this.byCa.set(ca, existing);

    const distinctAccounts = Array.from(new Set(existing.map((e) => e.account))).sort();
    const spreadMs =
      existing.length > 1
        ? existing[existing.length - 1].tsMs - existing[0].tsMs
        : 0;

    const realAccounts = distinctAccounts.filter((acc) => !isSyntheticFeedAccount(acc));
    if (spreadMs <= this.tightMs && realAccounts.length >= 2) {
      for (let i = 0; i < realAccounts.length; i++) {
        for (let j = i + 1; j < realAccounts.length; j++) {
          const key = `${realAccounts[i]}|${realAccounts[j]}`;
          let cas = this.pairTightCas.get(key);
          if (!cas) {
            cas = new Set<string>();
            this.pairTightCas.set(key, cas);
          }
          cas.add(ca);
        }
      }
    }

    const effective = this.collapseClusters(distinctAccounts);
    const effectiveChannels = new Set(effective.map(normalizeMultiCallSourceKey));
    const tier = this.classify(spreadMs, distinctAccounts.length);

    let isMultiCallAlert = false;
    if (
      effectiveChannels.size >= this.minDistinctForAlert &&
      tier !== 'co_blast' &&
      !this.alertedCa.has(ca)
    ) {
      isMultiCallAlert = true;
      this.alertedCa.add(ca);
    }

    const signal: MultiCallSignal = {
      tier,
      rawDistinctAccounts: distinctAccounts,
      effectiveIndependentSources: effective,
      spreadMinutes: Number((spreadMs / 60_000).toFixed(1)),
      isMultiCallAlert,
    };

    this.latestSignals.set(ca, signal);

    if (this.persistPath && !skipPersist) {
      this.save();
    }

    return signal;
  }

  public getSignal(ca: string, fallbackAccounts: string[] = []): MultiCallSignal {
    const stored = this.latestSignals.get(ca);
    if (stored) return stored;

    const distinct = Array.from(new Set(fallbackAccounts)).sort();
    return {
      tier: 'single_account',
      rawDistinctAccounts: distinct,
      effectiveIndependentSources: distinct,
      spreadMinutes: 0,
      isMultiCallAlert: false,
    };
  }

  public getCoordinatedClusters(): CoordinatedClusterPair[] {
    const pairs: CoordinatedClusterPair[] = [];
    for (const [key, cas] of this.pairTightCas.entries()) {
      const [a, b] = key.split('|');
      if (!a || !b) continue;
      if (cas.size >= 2) {
        pairs.push({
          accounts: [a, b],
          coOccurCaCount: cas.size,
          collapsed: cas.size >= this.clusterMinCooccur,
          cas: Array.from(cas),
        });
      }
    }
    return pairs.sort((a, b) => b.coOccurCaCount - a.coOccurCaCount);
  }

  public getClusteredPeersFor(handle: string): string[] {
    const peers = new Set<string>();
    for (const [key, cas] of this.pairTightCas.entries()) {
      if (cas.size < this.clusterMinCooccur) continue;
      const [a, b] = key.split('|');
      if (a === handle && b) peers.add(b);
      else if (b === handle && a) peers.add(a);
    }
    return Array.from(peers).sort();
  }

  public flushPersist(): void {
    if (this.persistPath) this.save();
  }

  public pruneStale(nowMs = Date.now()): number {
    const cutoff = nowMs - this.windowMs;
    let removed = 0;

    for (const [ca, events] of this.byCa.entries()) {
      const fresh = events.filter((e) => e.tsMs >= cutoff);
      if (fresh.length === 0) {
        this.byCa.delete(ca);
        this.latestSignals.delete(ca);
        removed += 1;
      } else if (fresh.length !== events.length) {
        this.byCa.set(ca, fresh);
      }
    }

    while (this.alertedCa.size > 1000) {
      const oldest = this.alertedCa.values().next().value;
      if (!oldest) break;
      this.alertedCa.delete(oldest);
    }

    if (this.pairTightCas.size > 1500) {
      const entries = Array.from(this.pairTightCas.entries()).sort(
        (a, b) => b[1].size - a[1].size
      );
      this.pairTightCas = new Map(entries.slice(0, 1200));
    }

    if (removed > 0 && this.persistPath) {
      this.save();
    }
    return removed;
  }

  private classify(spreadMs: number, nAccounts: number): SignalTier {
    if (nAccounts < 2) return 'single_account';
    if (spreadMs <= this.tightMs) return 'co_blast';
    if (spreadMs >= this.wideMs) return 'independent_confirmation';
    return 'borderline';
  }

  private collapseClusters(distinctAccounts: string[]): string[] {
    const parent = new Map<string, string>();
    for (const a of distinctAccounts) parent.set(a, a);

    const find = (a: string): string => {
      let cur = a;
      while (parent.get(cur) !== cur) {
        const p = parent.get(cur) ?? cur;
        parent.set(cur, parent.get(p) ?? p);
        cur = p;
      }
      return cur;
    };

    const union = (a: string, b: string) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    };

    for (let i = 0; i < distinctAccounts.length; i++) {
      for (let j = i + 1; j < distinctAccounts.length; j++) {
        const a = distinctAccounts[i];
        const b = distinctAccounts[j];
        const key = a < b ? `${a}|${b}` : `${b}|${a}`;
        const cas = this.pairTightCas.get(key);
        if (cas && cas.size >= this.clusterMinCooccur) {
          union(a, b);
        }
      }
    }

    return Array.from(new Set(distinctAccounts.map((a) => find(a)))).sort();
  }

  private save(): void {
    if (!this.persistPath) return;
    const dir = path.dirname(this.persistPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const payload: PersistedState = {
      byCa: Object.fromEntries(this.byCa.entries()),
      pairTightCas: Object.fromEntries(
        Array.from(this.pairTightCas.entries()).map(([k, v]) => [k, Array.from(v).sort()])
      ),
      alertedCa: Array.from(this.alertedCa).sort(),
    };
    const tmp = `${this.persistPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf-8');
    fs.renameSync(tmp, this.persistPath);
  }

  private load(): void {
    if (!this.persistPath) return;
    try {
      const raw = fs.readFileSync(this.persistPath, 'utf-8');
      const data = JSON.parse(raw) as PersistedState;
      this.byCa = new Map(Object.entries(data.byCa ?? {}));
      this.pairTightCas = new Map(
        Object.entries(data.pairTightCas ?? {}).map(([k, v]) => [k, new Set(v)])
      );
      this.alertedCa = new Set(data.alertedCa ?? []);

      // Reconstruct latestSignals from loaded events
      for (const [ca, events] of this.byCa.entries()) {
        const sorted = [...events].sort((a, b) => a.tsMs - b.tsMs);
        const distinct = Array.from(new Set(sorted.map((e) => e.account))).sort();
        const spreadMs =
          sorted.length > 1 ? sorted[sorted.length - 1].tsMs - sorted[0].tsMs : 0;
        const effective = this.collapseClusters(distinct);
        const tier = this.classify(spreadMs, distinct.length);
        this.latestSignals.set(ca, {
          tier,
          rawDistinctAccounts: distinct,
          effectiveIndependentSources: effective,
          spreadMinutes: Number((spreadMs / 60_000).toFixed(1)),
          isMultiCallAlert: this.alertedCa.has(ca),
        });
      }
    } catch {
      // Ignore corrupt state file and rebuild cleanly
    }
  }
}

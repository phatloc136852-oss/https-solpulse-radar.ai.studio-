import type { User } from 'firebase/auth';
import { BellRing, ExternalLink, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CaiModuleView } from './components/CaiModuleView';
import { CriteriaBar } from './components/CriteriaBar';
import { DataSourcesView } from './components/DataSourcesView';
import { KolDirectory } from './components/KolDirectory';
import { ObserverView } from './components/ObserverView';
import { PushAlertCenter } from './components/PushAlertCenter';
import { PaperTradingView } from './components/PaperTradingView';
import { RadarTable } from './components/RadarTable';
import { TokenInspector } from './components/TokenInspector';
import { TopBar, type NavTab } from './components/TopBar';
import type {
  CaiConfig,
  CaiSnapshot,
  CoordinatedClusterPair,
  FilterCriteria,
  KolHunterSource,
  KolProfile,
  MonitoredToken,
  PaperTradeConfig,
  PaperTradeSnapshot,
  PushAlertEvent,
  RadarSnapshot,
  WsServerMessage,
} from './shared/types';
import {
  DEFAULT_CAI_CONFIG,
  DEFAULT_FILTER_CRITERIA,
  DEFAULT_PAPER_TRADE_CONFIG,
} from './shared/types';
import {
  clearCaiCallsInCloud,
  clearPaperTradesInCloud,
  type CloudCaiSyncState,
  type CloudTradeSyncState,
  loadCloudState,
  saveCaiBrainToCloud,
  saveCaiConfigToCloud,
  savePaperConfigToCloud,
  saveRadarCriteriaToCloud,
  signInWithGoogle,
  signOutFirebase,
  subscribeAuth,
  syncCaiCallsToCloud,
  syncHunterSourcesToCloud,
  syncPaperPositionsToCloud,
  testFirestoreConnection,
  upsertUserProfile,
} from './utils/firebase';
import {
  formatAge,
  formatUsd,
  getDebotAppUrl,
  getDebotLinkProps,
  playAlertChime,
  triggerBrowserPush,
} from './utils/format';

export default function App() {
  const [activeTab, setActiveTab] = useState<NavTab>('radar');
  const [tokens, setTokens] = useState<MonitoredToken[]>([]);
  const [kols, setKols] = useState<KolProfile[]>([]);
  const [clusters, setClusters] = useState<CoordinatedClusterPair[]>([]);
  const [alerts, setAlerts] = useState<PushAlertEvent[]>([]);
  const [hunterSources, setHunterSources] = useState<KolHunterSource[]>([]);
  const [paperTrading, setPaperTrading] = useState<PaperTradeSnapshot>({
    config: DEFAULT_PAPER_TRADE_CONFIG,
    positions: [],
    stats: {
      totalTrades: 0,
      openTrades: 0,
      closedTrades: 0,
      tpHits: 0,
      slHits: 0,
      timeouts: 0,
      manualClosed: 0,
      winRatePct: null,
      realizedPnlSol: 0,
      unrealizedPnlSol: 0,
      totalPnlSol: 0,
      profitFactor: null,
      avgPeakPct: null,
      avgDrawdownPct: null,
    },
  });
  const [caiSnapshot, setCaiSnapshot] = useState<CaiSnapshot>({
    config: DEFAULT_CAI_CONFIG,
    modelVersion: 0,
    trainedAt: null,
    trainedTradesCount: 0,
    baselineWinRatePct: null,
    learnedPatterns: [],
    backtest: {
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
    },
    calls: [],
    liveCandidates: [],
  });
  const [criteria, setCriteria] = useState<FilterCriteria>(DEFAULT_FILTER_CRITERIA);
  const [sourceTitle, setSourceTitle] = useState('Săn tự động Real-time (DexScreener · GeckoTerminal · X)');
  const [isScanning, setIsScanning] = useState(false);
  const [isHunting, setIsHunting] = useState(false);
  const [lastScanAt, setLastScanAt] = useState<string | null>(null);
  const [nextScanAt, setNextScanAt] = useState<string | null>(null);
  const [lastHuntAt, setLastHuntAt] = useState<string | null>(null);
  const [secondsToNext, setSecondsToNext] = useState(15);
  const [wsConnected, setWsConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [selectedMint, setSelectedMint] = useState<string | null>(null);
  const [toastAlerts, setToastAlerts] = useState<PushAlertEvent[]>([]);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [pushPermission, setPushPermission] = useState<NotificationPermission | 'unsupported'>(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
    return Notification.permission;
  });
  const [cloudUser, setCloudUser] = useState<User | null>(null);
  const [cloudSyncing, setCloudSyncing] = useState(false);
  const [cloudError, setCloudError] = useState<string | null>(null);

  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const criteriaRef = useRef(criteria);
  criteriaRef.current = criteria;
  const paperPositionsRef = useRef(paperTrading.positions);
  paperPositionsRef.current = paperTrading.positions;
  const caiCallsRef = useRef(caiSnapshot.calls);
  caiCallsRef.current = caiSnapshot.calls;

  const cloudHydratedUidRef = useRef<string | null>(null);
  const caiCloudDisabledRef = useRef(false);
  const caiBrainCloudDisabledRef = useRef(false);
  const tradeSyncMapRef = useRef<Map<string, CloudTradeSyncState>>(new Map());
  const caiCallSyncMapRef = useRef<Map<string, CloudCaiSyncState>>(new Map());
  const sourceSyncMapRef = useRef<Map<string, string>>(new Map());
  const lastConfigHashRef = useRef('');
  const lastCaiConfigHashRef = useRef('');
  const lastCaiBrainHashRef = useRef('');
  const lastCriteriaHashRef = useRef('');
  const lastStatusHashRef = useRef('');
  const lastCaiStatusHashRef = useRef('');

  const pushToast = useCallback((alert: PushAlertEvent) => {
    setToastAlerts((prev) => {
      if (prev.some((a) => a.id === alert.id)) return prev;
      return [alert, ...prev].slice(0, 4);
    });
    if (soundEnabledRef.current) {
      playAlertChime();
    }
    triggerBrowserPush(alert);
    setTimeout(() => {
      setToastAlerts((prev) => prev.filter((a) => a.id !== alert.id));
    }, 12_000);
  }, []);

  const applySnapshot = useCallback((snap: RadarSnapshot) => {
    setTokens(snap.tokens);
    setKols(snap.kols);
    setClusters(snap.clusters ?? []);
    setAlerts(snap.alerts);
    setHunterSources(snap.hunterSources ?? []);
    if (snap.paperTrading) setPaperTrading(snap.paperTrading);
    if (snap.cai) setCaiSnapshot(snap.cai);
    setCriteria(snap.criteria);
    setIsScanning(snap.isScanning);
    setIsHunting(Boolean(snap.isHunting));
    setLastScanAt(snap.lastScanAt);
    setNextScanAt(snap.nextScanAt);
    setLastHuntAt(snap.lastHuntAt ?? null);
    setSourceTitle(snap.sourceTitle);
    setLoading(false);
  }, []);

  // Initial HTTP fetch + WebSocket real-time subscription with auto-reconnect
  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;

    const loadInitial = async () => {
      try {
        const res = await fetch('/api/radar');
        if (!res.ok) return;
        const data = (await res.json()) as RadarSnapshot;
        if (!cancelled) applySnapshot(data);
      } catch {
        // WebSocket will deliver snapshot once connected
      }
    };

    const connectWs = () => {
      if (cancelled) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);

      ws.onopen = () => {
        if (!cancelled) setWsConnected(true);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as WsServerMessage;
          if (msg.type === 'snapshot') {
            applySnapshot(msg.payload);
          } else if (msg.type === 'tokens:updated') {
            setTokens(msg.payload.tokens);
            if (msg.payload.clusters) setClusters(msg.payload.clusters);
            setLastScanAt(msg.payload.lastScanAt);
            setNextScanAt(msg.payload.nextScanAt);
            setIsScanning(msg.payload.isScanning);
            setLoading(false);
          } else if (msg.type === 'kols:updated') {
            setKols(msg.payload.kols);
            if (msg.payload.clusters) setClusters(msg.payload.clusters);
          } else if (msg.type === 'hunter:updated') {
            setHunterSources(msg.payload.hunterSources);
            setIsHunting(msg.payload.isHunting);
            setLastHuntAt(msg.payload.lastHuntAt);
          } else if (msg.type === 'paper:updated') {
            setPaperTrading(msg.payload);
          } else if (msg.type === 'cai:updated') {
            setCaiSnapshot(msg.payload);
          } else if (msg.type === 'cai:called') {
            const ev = msg.payload;
            pushToast({
              id: ev.id,
              mint: ev.mint,
              symbol: ev.symbol,
              name: ev.name,
              triggeredAt: ev.calledAt,
              alertKind: 'five_gates',
              mc: ev.entryMc,
              ageMinutes: ev.entryAgeMinutes,
              holders: ev.entryHolders,
              caller: ev.caller,
              callerFollowers: null,
              interactions: ev.interactions,
              tweetUrl: ev.tweetUrl,
              debotUrl: ev.debotUrl,
              dexUrl: ev.dexUrl,
              reason: `Module CAI (${ev.score}/100 · TP ~${ev.winProbPct}%): ${ev.matchedReasons[0] ?? 'Đạt chuẩn CAI'}`,
            });
          } else if (msg.type === 'criteria:updated') {
            setCriteria(msg.payload.criteria);
          } else if (msg.type === 'scan:status') {
            setIsScanning(msg.payload.isScanning);
            setLastScanAt(msg.payload.lastScanAt);
            setNextScanAt(msg.payload.nextScanAt);
          } else if (msg.type === 'alert:triggered') {
            setAlerts((prev) => {
              if (prev.some((a) => a.id === msg.payload.id)) return prev;
              return [msg.payload, ...prev].slice(0, 100);
            });
            pushToast(msg.payload);
          }
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onclose = () => {
        if (cancelled) return;
        setWsConnected(false);
        reconnectTimer = window.setTimeout(connectWs, 2500);
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    void loadInitial();
    connectWs();

    return () => {
      cancelled = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [applySnapshot, pushToast]);

  // Countdown timer to next live scan
  useEffect(() => {
    const tick = () => {
      if (!nextScanAt) {
        setSecondsToNext(15);
        return;
      }
      const diff = Math.max(0, Math.ceil((Date.parse(nextScanAt) - Date.now()) / 1000));
      setSecondsToNext(diff);
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [nextScanAt]);

  // Firebase Auth listener + initial Cloud Hydration
  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeAuth((user) => {
      if (!active) return;

      if (!user) {
        cloudHydratedUidRef.current = null;
        caiCloudDisabledRef.current = false;
        caiBrainCloudDisabledRef.current = false;
        tradeSyncMapRef.current.clear();
        caiCallSyncMapRef.current.clear();
        sourceSyncMapRef.current.clear();
        lastConfigHashRef.current = '';
        lastCaiConfigHashRef.current = '';
        lastCaiBrainHashRef.current = '';
        lastCriteriaHashRef.current = '';
        lastStatusHashRef.current = '';
        lastCaiStatusHashRef.current = '';
        setCloudUser(null);
        setCloudSyncing(false);
        return;
      }

      if (!user.emailVerified) {
        setCloudUser(null);
        setCloudError('Tài khoản Google chưa xác minh email để đồng bộ Firestore.');
        return;
      }

      setCloudUser(user);
      setCloudSyncing(true);
      setCloudError(null);

      void (async () => {
        try {
          await testFirestoreConnection();
          await upsertUserProfile(user);
          const cloud = await loadCloudState(user.uid);
          if (!active) return;

          tradeSyncMapRef.current = cloud.tradeSyncMap;
          caiCallSyncMapRef.current = cloud.caiCallSyncMap;
          sourceSyncMapRef.current = cloud.sourceSyncMap;

          const hydrateRes = await fetch('/api/paper-trading/hydrate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              config: cloud.paperConfig,
              positions: cloud.paperPositions,
            }),
          });
          if (hydrateRes.ok && active) {
            const data = (await hydrateRes.json()) as { paperTrading?: PaperTradeSnapshot };
            if (data.paperTrading) {
              setPaperTrading(data.paperTrading);
              if (cloud.paperConfig) {
                lastConfigHashRef.current = JSON.stringify(data.paperTrading.config);
              }
            }
          }

          caiCloudDisabledRef.current = cloud.caiRulesMissing;
          caiBrainCloudDisabledRef.current = cloud.caiBrainRulesMissing;
          if (!cloud.caiRulesMissing) {
            const caiHydrateRes = await fetch('/api/cai/hydrate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                config: cloud.caiConfig,
                calls: cloud.caiCalls,
                memory: cloud.caiBrain,
              }),
            });
            if (caiHydrateRes.ok && active) {
              const caiData = (await caiHydrateRes.json()) as { cai?: CaiSnapshot };
              if (caiData.cai) {
                setCaiSnapshot(caiData.cai);
                if (cloud.caiConfig) {
                  lastCaiConfigHashRef.current = JSON.stringify(caiData.cai.config);
                }
                if (cloud.caiBrain) {
                  lastCaiBrainHashRef.current = JSON.stringify(cloud.caiBrain);
                }
              }
            }
            if (cloud.caiBrainRulesMissing && active) {
              setCloudError(
                'Firestore chưa cập nhật Rules mới cho Bộ nhớ dài hạn CAI (caiBrain). Vào Firebase Console → Firestore → Rules dán firestore.rules mới rồi Publish.'
              );
            }
          } else if (active) {
            setCloudError(
              'Firestore (solp-685f5) chưa cập nhật Rules mới cho Sổ Kèo CAI. Anh vào Firebase Console → Firestore Database → Rules dán bản firestore.rules mới rồi bấm Publish.'
            );
          }

          if (cloud.radarCriteria) {
            const isLegacyDefaultMc =
              cloud.radarCriteria.mcMin === 35_000 && cloud.radarCriteria.mcMax === 250_000;
            const mergedCriteria: FilterCriteria = {
              ...DEFAULT_FILTER_CRITERIA,
              ...criteriaRef.current,
              ...cloud.radarCriteria,
              ...(isLegacyDefaultMc ? { mcMin: 70_000, mcMax: 170_000 } : {}),
            };
            lastCriteriaHashRef.current = JSON.stringify({
              mcMin: mergedCriteria.mcMin,
              mcMax: mergedCriteria.mcMax,
              ageMinMinutes: mergedCriteria.ageMinMinutes,
              ageMaxMinutes: mergedCriteria.ageMaxMinutes,
              minHolders: mergedCriteria.minHolders,
              minInteractions: mergedCriteria.minInteractions,
              minFollowers: mergedCriteria.minFollowers,
              excludeBots: mergedCriteria.excludeBots,
            });
            if (isLegacyDefaultMc) {
              void saveRadarCriteriaToCloud(user.uid, mergedCriteria);
            }
            await fetch('/api/criteria', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(mergedCriteria),
            });
          }

          if (cloud.hunterSources.length > 0) {
            const srcRes = await fetch('/api/hunter/sources/hydrate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ sources: cloud.hunterSources }),
            });
            if (srcRes.ok && active) {
              const srcData = (await srcRes.json()) as { hunterSources?: KolHunterSource[] };
              if (srcData.hunterSources) setHunterSources(srcData.hunterSources);
            }
          }

          if (active) {
            cloudHydratedUidRef.current = user.uid;
          }
        } catch (err) {
          if (active) {
            const msg = err instanceof Error ? err.message : '';
            if (msg.includes('permission-denied') || msg.includes('insufficient permissions')) {
              setCloudError(
                'Firestore chưa có Rules truy cập. Anh vào Firestore Database → Rules dán bộ luật bảo mật rồi bấm Publish.'
              );
            } else {
              setCloudError(
                'Không thể đồng bộ Firestore. Kiểm tra quyền truy cập hoặc domain Firebase.'
              );
            }
          }
        } finally {
          if (active) setCloudSyncing(false);
        }
      })();
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // Sync Paper Trading Config to Firestore
  useEffect(() => {
    if (!cloudUser || cloudHydratedUidRef.current !== cloudUser.uid || loading) return;
    const hash = JSON.stringify(paperTrading.config);
    if (hash === lastConfigHashRef.current) return;

    const timer = window.setTimeout(() => {
      void savePaperConfigToCloud(cloudUser.uid, paperTrading.config)
        .then(() => {
          lastConfigHashRef.current = hash;
        })
        .catch(() => {
          setCloudError('Lỗi lưu cấu hình Kiểm thử lên Firestore.');
        });
    }, 500);
    return () => window.clearTimeout(timer);
  }, [cloudUser, loading, paperTrading.config]);

  // Sync Radar Filter Criteria to Firestore
  useEffect(() => {
    if (!cloudUser || cloudHydratedUidRef.current !== cloudUser.uid || loading) return;
    const hash = JSON.stringify({
      mcMin: criteria.mcMin,
      mcMax: criteria.mcMax,
      ageMinMinutes: criteria.ageMinMinutes,
      ageMaxMinutes: criteria.ageMaxMinutes,
      minHolders: criteria.minHolders,
      minInteractions: criteria.minInteractions,
      minFollowers: criteria.minFollowers,
      excludeBots: criteria.excludeBots,
    });
    if (hash === lastCriteriaHashRef.current) return;

    const timer = window.setTimeout(() => {
      void saveRadarCriteriaToCloud(cloudUser.uid, criteria)
        .then(() => {
          lastCriteriaHashRef.current = hash;
        })
        .catch(() => {
          setCloudError('Lỗi lưu bộ lọc Radar lên Firestore.');
        });
    }, 600);
    return () => window.clearTimeout(timer);
  }, [cloudUser, loading, criteria]);

  // Sync Custom Hunter Sources to Firestore
  useEffect(() => {
    if (!cloudUser || cloudHydratedUidRef.current !== cloudUser.uid || loading) return;
    const timer = window.setTimeout(() => {
      void syncHunterSourcesToCloud(cloudUser.uid, hunterSources, sourceSyncMapRef.current).catch(
        () => {
          setCloudError('Lỗi lưu nguồn săn KOL lên Firestore.');
        }
      );
    }, 600);
    return () => window.clearTimeout(timer);
  }, [cloudUser, loading, hunterSources]);

  // Sync Paper Trading Positions to Firestore (immediate on open/close, debounced on live ticks)
  useEffect(() => {
    if (!cloudUser || cloudHydratedUidRef.current !== cloudUser.uid || loading) return;
    const statusHash = paperTrading.positions
      .slice(0, 200)
      .map((p) => `${p.id}:${p.status}`)
      .join('|');
    const stateChanged = statusHash !== lastStatusHashRef.current;
    const delayMs = stateChanged ? 350 : 15_000;

    const timer = window.setTimeout(() => {
      void syncPaperPositionsToCloud(
        cloudUser.uid,
        paperPositionsRef.current,
        tradeSyncMapRef.current
      )
        .then(() => {
          lastStatusHashRef.current = statusHash;
          setCloudError((prev) =>
            prev && prev.startsWith('Lỗi đồng bộ lệnh Kiểm thử') ? null : prev
          );
        })
        .catch((err) => {
          let detail = '';
          if (err instanceof Error) {
            try {
              const parsed = JSON.parse(err.message) as { error?: string };
              detail = parsed.error ? ` (${parsed.error})` : '';
            } catch {
              detail = err.message ? ` (${err.message.slice(0, 90)})` : '';
            }
          }
          setCloudError(`Lỗi đồng bộ lệnh Kiểm thử lên Firestore${detail}.`);
        });
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [cloudUser, loading, paperTrading.positions]);

  // Sync CAI Config to Firestore
  useEffect(() => {
    if (
      !cloudUser ||
      cloudHydratedUidRef.current !== cloudUser.uid ||
      caiCloudDisabledRef.current ||
      loading
    ) {
      return;
    }
    const hash = JSON.stringify(caiSnapshot.config);
    if (hash === lastCaiConfigHashRef.current) return;

    const timer = window.setTimeout(() => {
      void saveCaiConfigToCloud(cloudUser.uid, caiSnapshot.config)
        .then(() => {
          lastCaiConfigHashRef.current = hash;
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : '';
          if (msg.includes('permission-denied') || msg.includes('insufficient permissions')) {
            setCloudError(
              'Firestore chưa có quyền lưu cấu hình CAI mới (autoCalibrate/preTradeGate). Vui lòng Publish bản firestore.rules mới.'
            );
          } else {
            setCloudError('Lỗi lưu cấu hình module CAI lên Firestore.');
          }
        });
    }, 500);
    return () => window.clearTimeout(timer);
  }, [cloudUser, loading, caiSnapshot.config]);

  // Sync CAI Long-Term Memory (caiBrain) to Firestore
  useEffect(() => {
    if (
      !cloudUser ||
      cloudHydratedUidRef.current !== cloudUser.uid ||
      caiCloudDisabledRef.current ||
      caiBrainCloudDisabledRef.current ||
      loading ||
      !caiSnapshot.memory
    ) {
      return;
    }
    const mem = caiSnapshot.memory;
    const hash = JSON.stringify(mem);
    if (hash === lastCaiBrainHashRef.current) return;

    const timer = window.setTimeout(() => {
      void saveCaiBrainToCloud(cloudUser.uid, mem)
        .then(() => {
          lastCaiBrainHashRef.current = hash;
          setCloudError((prev) =>
            prev && prev.includes('caiBrain') ? null : prev
          );
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : '';
          if (msg.includes('permission-denied') || msg.includes('insufficient permissions')) {
            caiBrainCloudDisabledRef.current = true;
            setCloudError(
              'Firestore chưa cập nhật Rules mới cho Bộ nhớ dài hạn CAI (caiBrain). Vào Firebase Console → Firestore → Rules dán firestore.rules mới rồi Publish.'
            );
          } else {
            setCloudError('Lỗi đồng bộ Bộ nhớ dài hạn CAI lên Firestore.');
          }
        });
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [cloudUser, loading, caiSnapshot.memory]);

  // Sync Sổ Kèo CAI Đã Gọi (caiCalls) to Firestore
  useEffect(() => {
    if (
      !cloudUser ||
      cloudHydratedUidRef.current !== cloudUser.uid ||
      caiCloudDisabledRef.current ||
      loading
    ) {
      return;
    }
    const statusHash = caiSnapshot.calls
      .slice(0, 200)
      .map((c) => `${c.id}:${c.outcomeStatus}`)
      .join('|');
    const stateChanged = statusHash !== lastCaiStatusHashRef.current;
    const delayMs = stateChanged ? 400 : 15_000;

    const timer = window.setTimeout(() => {
      void syncCaiCallsToCloud(
        cloudUser.uid,
        caiCallsRef.current,
        caiCallSyncMapRef.current
      )
        .then(() => {
          lastCaiStatusHashRef.current = statusHash;
          setCloudError((prev) =>
            prev && prev.startsWith('Lỗi đồng bộ Sổ Kèo CAI') ? null : prev
          );
        })
        .catch((err) => {
          let detail = '';
          if (err instanceof Error) {
            try {
              const parsed = JSON.parse(err.message) as { error?: string };
              detail = parsed.error ? ` (${parsed.error})` : '';
            } catch {
              detail = err.message ? ` (${err.message.slice(0, 90)})` : '';
            }
          }
          setCloudError(`Lỗi đồng bộ Sổ Kèo CAI lên Firestore${detail}.`);
        });
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [cloudUser, loading, caiSnapshot.calls]);

  const handleRequestPush = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      setPushPermission('unsupported');
      return;
    }
    if (Notification.permission === 'granted') {
      setPushPermission('granted');
      return;
    }
    const result = await Notification.requestPermission();
    setPushPermission(result);
  };

  const handleSignInGoogle = async () => {
    setCloudError(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('popup-closed-by-user')) return;
      if (msg.includes('unauthorized-domain')) {
        setCloudError(
          'Tên miền hiện tại chưa được cấp phép trong Firebase Auth (Authorized Domains).'
        );
        return;
      }
      if (msg.includes('popup-blocked')) {
        setCloudError('Trình duyệt đang chặn cửa sổ đăng nhập Google.');
        return;
      }
      setCloudError('Đăng nhập Google không thành công. Vui lòng thử lại.');
    }
  };

  const handleSignOutGoogle = async () => {
    setCloudError(null);
    await signOutFirebase();
  };

  const handleTestPush = () => {
    const sample: PushAlertEvent = {
      id: `test-${Date.now()}`,
      mint: tokens[0]?.mint || '5rThazb6kbFztehvCtaminYPoVFf6eN9sQxHnZYwpump',
      symbol: tokens[0]?.symbol || 'SOLMEME',
      name: tokens[0]?.name || 'Thử nghiệm thông báo',
      triggeredAt: new Date().toISOString(),
      alertKind: 'five_gates',
      mc: 84500,
      ageMinutes: 540,
      holders: 612,
      caller: 'Gutta_sol',
      callerFollowers: 7886,
      interactions: 18,
      tweetUrl: 'https://x.com/Gutta_sol',
      debotUrl: `https://debot.ai/token/solana/${tokens[0]?.mint || '5rThazb6kbFztehvCtaminYPoVFf6eN9sQxHnZYwpump'}`,
      dexUrl: `https://dexscreener.com/solana/${tokens[0]?.mint || '5rThazb6kbFztehvCtaminYPoVFf6eN9sQxHnZYwpump'}`,
      reason: 'Kiểm tra hệ thống thông báo đẩy real-time',
    };
    pushToast(sample);
  };

  const handleUpdateCriteria = async (next: FilterCriteria) => {
    await fetch('/api/criteria', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next),
    });
  };

  const handleApplyCriteriaPatch = async (patch: Partial<FilterCriteria>) => {
    await handleUpdateCriteria({
      ...criteriaRef.current,
      ...patch,
    });
  };

  const handleTriggerScan = async () => {
    await fetch('/api/scan', { method: 'POST' });
  };

  const handleDiscoverTrending = async () => {
    await fetch('/api/hunter/run', { method: 'POST' });
  };

  const handleHunterRun = async () => {
    const res = await fetch('/api/hunter/run', { method: 'POST' });
    if (!res.ok) return;
    const data = (await res.json()) as {
      addedKols: number;
      addedTokens: number;
      addedCalls: number;
      hunterSources?: KolHunterSource[];
    };
    if (data.hunterSources) setHunterSources(data.hunterSources);
    return {
      addedKols: data.addedKols ?? 0,
      addedTokens: data.addedTokens ?? 0,
      addedCalls: data.addedCalls ?? 0,
    };
  };

  const handleAddHunterSource = async (
    kind: 'telegram_channel' | 'dex_keyword_search',
    target: string
  ): Promise<{ ok: boolean; msg: string }> => {
    try {
      const res = await fetch('/api/hunter/sources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, target }),
      });
      const data = (await res.json()) as {
        error?: string;
        addedKols?: number;
        addedTokens?: number;
        hunterSources?: KolHunterSource[];
      };
      if (!res.ok) {
        return { ok: false, msg: data.error || 'Không thể kết nối nguồn săn mới.' };
      }
      if (data.hunterSources) setHunterSources(data.hunterSources);
      return {
        ok: true,
        msg: `Đã kết nối và quét ngay: +${data.addedKols ?? 0} KOL mới, +${data.addedTokens ?? 0} CA mới.`,
      };
    } catch {
      return { ok: false, msg: 'Lỗi kết nối tới server.' };
    }
  };

  const handleToggleHunterSource = async (id: string) => {
    const res = await fetch(`/api/hunter/sources/${encodeURIComponent(id)}/toggle`, {
      method: 'POST',
    });
    if (res.ok) {
      const data = (await res.json()) as { hunterSources?: KolHunterSource[] };
      if (data.hunterSources) setHunterSources(data.hunterSources);
    }
  };

  const handleDeleteHunterSource = async (id: string) => {
    const res = await fetch(`/api/hunter/sources/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      const data = (await res.json()) as { hunterSources?: KolHunterSource[] };
      if (data.hunterSources) setHunterSources(data.hunterSources);
    }
  };

  const handleAddWatchlistKol = async (
    handle: string
  ): Promise<{ ok: boolean; msg: string }> => {
    try {
      const res = await fetch('/api/hunter/watchlist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ handle }),
      });
      const data = (await res.json()) as {
        error?: string;
        kol?: KolProfile;
      };
      if (!res.ok) {
        return { ok: false, msg: data.error || 'Không thể kiểm tra tài khoản X này.' };
      }
      const flw = data.kol?.followers !== null && data.kol?.followers !== undefined
        ? `${data.kol.followers.toLocaleString('en-US')} followers`
        : 'đã lưu theo dõi';
      return {
        ok: true,
        msg: `Đã thẩm định @${data.kol?.handle ?? handle} (${flw} · Bot ${data.kol?.botScore ?? 0}/100).`,
      };
    } catch {
      return { ok: false, msg: 'Lỗi kết nối tới server.' };
    }
  };

  const handleOverrideKol = async (handle: string, override: 'trusted' | 'bot' | null) => {
    await fetch(`/api/kols/${encodeURIComponent(handle)}/override`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ override }),
    });
  };

  const handleUpdatePaperConfig = async (patch: Partial<PaperTradeConfig>) => {
    const res = await fetch('/api/paper-trading/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (res.ok) {
      const data = (await res.json()) as { paperTrading?: PaperTradeSnapshot };
      if (data.paperTrading) setPaperTrading(data.paperTrading);
    }
  };

  const handleSeedPaperTrades = async (): Promise<{ opened: number }> => {
    const res = await fetch('/api/paper-trading/seed', { method: 'POST' });
    if (!res.ok) return { opened: 0 };
    const data = (await res.json()) as { opened?: number; paperTrading?: PaperTradeSnapshot };
    if (data.paperTrading) setPaperTrading(data.paperTrading);
    return { opened: data.opened ?? 0 };
  };

  const handleClosePaperPosition = async (id: string) => {
    const res = await fetch(`/api/paper-trading/positions/${encodeURIComponent(id)}/close`, {
      method: 'POST',
    });
    if (res.ok) {
      const data = (await res.json()) as { paperTrading?: PaperTradeSnapshot };
      if (data.paperTrading) setPaperTrading(data.paperTrading);
    }
  };

  const handleResetPaperTrades = async () => {
    const existingIds = paperPositionsRef.current.map((p) => p.id);
    const res = await fetch('/api/paper-trading/reset', { method: 'POST' });
    if (res.ok) {
      const data = (await res.json()) as { paperTrading?: PaperTradeSnapshot };
      if (data.paperTrading) setPaperTrading(data.paperTrading);
      if (cloudUser && cloudHydratedUidRef.current === cloudUser.uid) {
        tradeSyncMapRef.current.clear();
        lastStatusHashRef.current = '';
        await clearPaperTradesInCloud(cloudUser.uid, existingIds).catch(() => {
          setCloudError('Đã xóa trên máy chủ nhưng chưa xóa hết bản sao trên Firestore.');
        });
      }
    }
  };

  const handleRetrainCai = async () => {
    const res = await fetch('/api/cai/retrain', { method: 'POST' });
    if (res.ok) {
      const data = (await res.json()) as { cai?: CaiSnapshot };
      if (data.cai) setCaiSnapshot(data.cai);
    }
  };

  const handleUpdateCaiConfig = async (
    patch: Partial<CaiConfig>
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch('/api/cai/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return {
          ok: false,
          error: text ? `Máy chủ trả lỗi (${res.status}).` : `Không lưu được cấu hình (${res.status}).`,
        };
      }
      const data = (await res.json()) as { cai?: CaiSnapshot };
      if (data.cai) setCaiSnapshot(data.cai);
      return { ok: true };
    } catch {
      return { ok: false, error: 'Lỗi kết nối tới máy chủ.' };
    }
  };

  const handleCloseCaiCall = async (
    id: string
  ): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch(`/api/cai/calls/${encodeURIComponent(id)}/close`, {
        method: 'POST',
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        return {
          ok: false,
          error: data?.error || `Không đóng được lệnh (${res.status}).`,
        };
      }
      const data = (await res.json()) as { cai?: CaiSnapshot };
      if (data.cai) setCaiSnapshot(data.cai);
      return { ok: true };
    } catch {
      return { ok: false, error: 'Lỗi kết nối tới máy chủ.' };
    }
  };

  const handleResetCaiCalls = async () => {
    const existingIds = caiCallsRef.current.map((c) => c.id);
    const res = await fetch('/api/cai/reset', { method: 'POST' });
    if (res.ok) {
      const data = (await res.json()) as { cai?: CaiSnapshot };
      if (data.cai) setCaiSnapshot(data.cai);
      if (
        cloudUser &&
        cloudHydratedUidRef.current === cloudUser.uid &&
        !caiCloudDisabledRef.current
      ) {
        caiCallSyncMapRef.current.clear();
        lastCaiStatusHashRef.current = '';
        await clearCaiCallsInCloud(cloudUser.uid, existingIds).catch(() => {
          setCloudError('Đã xóa trên máy chủ nhưng chưa xóa hết Sổ Kèo CAI trên Firestore.');
        });
      }
    }
  };

  const selectedToken = useMemo(
    () => tokens.find((t) => t.mint === selectedMint) ?? null,
    [tokens, selectedMint]
  );

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col">
      <TopBar
        activeTab={activeTab}
        onChangeTab={setActiveTab}
        pushPermission={pushPermission}
        soundEnabled={soundEnabled}
        alertCount={alerts.length}
        caiCallCount={caiSnapshot.calls.length}
        paperOpenCount={paperTrading.stats.openTrades}
        cloudUser={cloudUser}
        cloudSyncing={cloudSyncing}
        onTogglePush={() => void handleRequestPush()}
        onSignInGoogle={() => void handleSignInGoogle()}
        onSignOutGoogle={() => void handleSignOutGoogle()}
      />

      {cloudError && (
        <div className="border-b border-rose-500/30 bg-rose-950/40 px-6 py-2 text-xs text-rose-200">
          <div className="w-full flex items-center justify-between gap-4">
            <span>{cloudError}</span>
            <button
              type="button"
              onClick={() => setCloudError(null)}
              className="text-rose-300 hover:text-white"
              aria-label="Đóng thông báo lỗi"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      <CriteriaBar
        criteria={criteria}
        isScanning={isScanning}
        isHunting={isHunting}
        wsConnected={wsConnected}
        lastScanAt={lastScanAt}
        secondsToNext={secondsToNext}
        onUpdateCriteria={handleUpdateCriteria}
        onTriggerScan={handleTriggerScan}
        onDiscoverTrending={handleDiscoverTrending}
      />

      <main className="w-full flex-1 px-4 sm:px-6 py-6">
        {loading ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              {[0, 1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="h-24 rounded-lg border border-white/10 bg-[#111723] animate-pulse"
                />
              ))}
            </div>
            <div className="h-96 rounded-lg border border-white/10 bg-[#111723] animate-pulse" />
          </div>
        ) : activeTab === 'radar' ? (
          <RadarTable
            tokens={tokens}
            kols={kols}
            criteria={criteria}
            selectedMint={selectedMint}
            onSelectToken={setSelectedMint}
          />
        ) : activeTab === 'cai' ? (
          <CaiModuleView
            snapshot={caiSnapshot}
            onRetrain={handleRetrainCai}
            onUpdateConfig={handleUpdateCaiConfig}
            onCloseCall={handleCloseCaiCall}
            onResetCalls={handleResetCaiCalls}
            onSelectToken={(mint) => setSelectedMint(mint)}
          />
        ) : activeTab === 'kols' ? (
          <KolDirectory kols={kols} clusters={clusters} onOverrideKol={handleOverrideKol} />
        ) : activeTab === 'paper' ? (
          <PaperTradingView
            snapshot={paperTrading}
            tokens={tokens}
            onUpdateConfig={handleUpdatePaperConfig}
            onSeedMatched={handleSeedPaperTrades}
            onClosePosition={handleClosePaperPosition}
            onReset={handleResetPaperTrades}
            onSelectToken={(mint) => setSelectedMint(mint)}
          />
        ) : activeTab === 'alerts' ? (
          <PushAlertCenter
            alerts={alerts}
            pushPermission={pushPermission}
            soundEnabled={soundEnabled}
            onRequestPush={() => void handleRequestPush()}
            onToggleSound={() => setSoundEnabled((s) => !s)}
            onTestPush={handleTestPush}
            onSelectToken={(mint) => {
              setSelectedMint(mint);
              setActiveTab('radar');
            }}
          />
          ) : activeTab === 'sources' ? (
          <DataSourcesView
            sourceTitle={sourceTitle}
            tokenCount={tokens.length}
            hunterSources={hunterSources}
            isHunting={isHunting}
            lastHuntAt={lastHuntAt}
            onHunterRun={handleHunterRun}
            onAddHunterSource={handleAddHunterSource}
            onToggleHunterSource={handleToggleHunterSource}
            onDeleteHunterSource={handleDeleteHunterSource}
            onAddWatchlistKol={handleAddWatchlistKol}
            onRefreshDone={() => setActiveTab('radar')}
          />
        ) : (
          <ObserverView
            criteria={criteria}
            paperConfig={paperTrading.config}
            onApplyCriteriaPatch={handleApplyCriteriaPatch}
            onApplyPaperConfigPatch={handleUpdatePaperConfig}
          />
        )}
      </main>

      {/* Slide-over Token Inspector */}
      <TokenInspector
        token={selectedToken}
        kols={kols}
        criteria={criteria}
        onClose={() => setSelectedMint(null)}
        onOverrideKol={handleOverrideKol}
      />

      {/* Live Push Alert Toast Stack */}
      {toastAlerts.length > 0 && (
        <div className="fixed bottom-5 right-5 z-50 flex w-full max-w-sm flex-col gap-2.5 px-4 sm:px-0">
          {toastAlerts.map((alert) => (
            <div
              key={alert.id}
              className="rounded-lg border border-emerald-500/40 bg-[#111723] p-4 shadow-2xl"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2 text-emerald-400">
                  <BellRing className="h-4 w-4 shrink-0" />
                  <span className="font-display text-sm font-bold">
                    Kèo đạt chuẩn: ${alert.symbol}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setToastAlerts((prev) => prev.filter((a) => a.id !== alert.id))
                  }
                  className="text-slate-400 hover:text-slate-100"
                  aria-label="Đóng thông báo"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs font-mono-tabular text-slate-300">
                <a
                  href={getDebotAppUrl(alert.mint)}
                  {...getDebotLinkProps()}
                  className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-400 hover:text-emerald-300 underline decoration-dotted"
                  title="Mở CA trong app Debot.ai trên iPhone"
                >
                  <span>CA: {alert.mint.slice(0, 4)}...{alert.mint.slice(-4)}</span>
                  <ExternalLink className="h-2.5 w-2.5" />
                </a>
                <span className="text-slate-600">·</span>
                <span>MC {formatUsd(alert.mc)}</span>
                <span className="text-slate-600">·</span>
                <span>Tuổi {formatAge(alert.ageMinutes)}</span>
              </div>
              <p className="mt-0.5 text-xs text-slate-400">
                @{alert.caller} · {alert.interactions} tương tác X
              </p>
              <div className="mt-2.5 flex items-center gap-2.5 text-xs">
                <a
                  href={getDebotAppUrl(alert.mint)}
                  {...getDebotLinkProps()}
                  className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 font-medium text-emerald-300 hover:bg-emerald-500/20 shadow-sm"
                  title="Mở trong app Debot.ai (iPhone)"
                >
                  <span>Mở Debot</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedMint(alert.mint);
                    setActiveTab('radar');
                  }}
                  className="rounded border border-white/10 px-2 py-1 text-slate-300 hover:text-white hover:bg-white/5"
                >
                  Chi tiết
                </button>
                {alert.tweetUrl && (
                  <a
                    href={alert.tweetUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-white/10 px-2 py-1 text-slate-400 hover:text-slate-200 hover:bg-white/5"
                  >
                    <span>Bài X</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

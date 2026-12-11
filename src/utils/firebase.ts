import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type Auth,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';
const firebaseConfig = {
  apiKey: 'AIzaSyBiGXtfsNIxvtSy_oIH45OZZsiJGL3biuw',
  authDomain: 'solp-685f5.firebaseapp.com',
  projectId: 'solp-685f5',
  storageBucket: 'solp-685f5.firebasestorage.app',
  messagingSenderId: '873356221201',
  appId: '1:873356221201:web:4bf40081569e48c7830ab0',
  measurementId: 'G-RLVGWF2C88',
};
import type {
  CaiCallEvent,
  CaiConfig,
  CaiLessonEntry,
  CaiLongTermMemory,
  CaiPreTradeRejectLog,
  FilterCriteria,
  KolHunterSource,
  PaperTradeConfig,
  PaperTradePosition,
} from '../shared/types';

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: Array<{
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }>;
  };
}

const app: FirebaseApp = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const auth: Auth = getAuth(app);
export const db: Firestore = getFirestore(app);

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData.map((provider) => ({
          providerId: provider.providerId,
          displayName: provider.displayName,
          email: provider.email,
          photoUrl: provider.photoURL,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Vui lòng kiểm tra cấu hình Firebase hoặc kết nối mạng.');
    }
    return false;
  }
}

export function subscribeAuth(callback: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, callback);
}

export async function signInWithGoogle(): Promise<User> {
  const cred = await signInWithPopup(auth, googleProvider);
  return cred.user;
}

export async function signOutFirebase(): Promise<void> {
  await signOut(auth);
}

export async function upsertUserProfile(user: User): Promise<void> {
  if (!user.emailVerified) return;
  const path = `users/${user.uid}`;
  const ref = doc(db, 'users', user.uid);
  const email = (user.email || '').slice(0, 254);
  const displayName = (user.displayName || email.split('@')[0] || 'Operator').slice(0, 120);

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        uid: user.uid,
        email,
        displayName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        email,
        displayName,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export interface CloudTradeSyncState {
  status: PaperTradePosition['status'];
  hash: string;
}

export interface CloudCaiSyncState {
  status: CaiCallEvent['outcomeStatus'];
  hash: string;
}

export interface LoadedCloudState {
  paperConfig: Partial<PaperTradeConfig> | null;
  paperPositions: PaperTradePosition[];
  tradeSyncMap: Map<string, CloudTradeSyncState>;
  radarCriteria: Partial<FilterCriteria> | null;
  hunterSources: Array<{
    id: string;
    kind: 'telegram_channel' | 'dex_keyword_search';
    label: string;
    target: string;
    enabled: boolean;
  }>;
  sourceSyncMap: Map<string, string>;
  caiConfig: Partial<CaiConfig> | null;
  caiCalls: CaiCallEvent[];
  caiCallSyncMap: Map<string, CloudCaiSyncState>;
  caiRulesMissing: boolean;
  caiBrain: CaiLongTermMemory | null;
  caiBrainRulesMissing: boolean;
}

const SOLANA_MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const VALID_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function sanitizeTradeId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return cleaned || `pt_${Date.now()}`;
}

export function hashPaperPosition(pos: PaperTradePosition): string {
  return JSON.stringify([
    pos.status,
    pos.currentPriceUsd,
    pos.currentMc,
    pos.currentChangePct,
    pos.netPnlPct,
    pos.netPnlSol,
    pos.maxPeakPct,
    pos.maxDrawdownPct,
    pos.closedAt,
    pos.exitPriceUsd,
    pos.exitMc,
    pos.closeReason,
  ]);
}

function hashHunterSource(s: {
  id: string;
  label: string;
  enabled: boolean;
}): string {
  return JSON.stringify([s.id, s.label, s.enabled]);
}

export function hashCaiCall(ev: CaiCallEvent): string {
  return JSON.stringify([
    ev.outcomeStatus,
    ev.currentPriceUsd,
    ev.currentMc,
    ev.currentChangePct,
    ev.netPnlSol,
  ]);
}

export async function loadCloudState(uid: string): Promise<LoadedCloudState> {
  const tradeSyncMap = new Map<string, CloudTradeSyncState>();
  const sourceSyncMap = new Map<string, string>();
  const caiCallSyncMap = new Map<string, CloudCaiSyncState>();
  let paperConfig: Partial<PaperTradeConfig> | null = null;
  let radarCriteria: Partial<FilterCriteria> | null = null;
  let caiConfig: Partial<CaiConfig> | null = null;
  const paperPositions: PaperTradePosition[] = [];
  const hunterSources: LoadedCloudState['hunterSources'] = [];
  const caiCalls: CaiCallEvent[] = [];
  let caiRulesMissing = false;
  let caiBrain: CaiLongTermMemory | null = null;
  let caiBrainRulesMissing = false;

  try {
    const configSnap = await getDoc(doc(db, 'users', uid, 'paperConfig', 'default'));
    if (configSnap.exists()) {
      const d = configSnap.data();
      paperConfig = {
        enabled: typeof d.enabled === 'boolean' ? d.enabled : undefined,
        buyAmountSol: typeof d.buyAmountSol === 'number' ? d.buyAmountSol : undefined,
        takeProfitPct: typeof d.takeProfitPct === 'number' ? d.takeProfitPct : undefined,
        stopLossPct: typeof d.stopLossPct === 'number' ? d.stopLossPct : undefined,
        slippageFeePct: typeof d.slippageFeePct === 'number' ? d.slippageFeePct : undefined,
        triggerMode:
          d.triggerMode === 'five_gates' || d.triggerMode === 'all_alerts'
            ? d.triggerMode
            : undefined,
        maxHoldHours: typeof d.maxHoldHours === 'number' ? d.maxHoldHours : undefined,
      };
    }

    const criteriaSnap = await getDoc(doc(db, 'users', uid, 'radarCriteria', 'default'));
    if (criteriaSnap.exists()) {
      const d = criteriaSnap.data();
      radarCriteria = {
        mcMin: typeof d.mcMin === 'number' ? d.mcMin : undefined,
        mcMax: typeof d.mcMax === 'number' ? d.mcMax : undefined,
        ageMinMinutes: typeof d.ageMinMinutes === 'number' ? d.ageMinMinutes : undefined,
        ageMaxMinutes: typeof d.ageMaxMinutes === 'number' ? d.ageMaxMinutes : undefined,
        minHolders: typeof d.minHolders === 'number' ? d.minHolders : undefined,
        minInteractions: typeof d.minInteractions === 'number' ? d.minInteractions : undefined,
        minFollowers: typeof d.minFollowers === 'number' ? d.minFollowers : undefined,
        excludeBots: typeof d.excludeBots === 'boolean' ? d.excludeBots : undefined,
      };
    }

    const tradesQuery = query(
      collection(db, 'users', uid, 'paperTrades'),
      where('ownerId', '==', uid),
      limit(200)
    );
    const tradesSnap = await getDocs(tradesQuery);
    for (const docSnap of tradesSnap.docs) {
      const d = docSnap.data();
      if (
        typeof d.id !== 'string' ||
        typeof d.mint !== 'string' ||
        typeof d.entryPriceUsd !== 'number' ||
        d.entryPriceUsd <= 0
      ) {
        continue;
      }
      const pos: PaperTradePosition = {
        id: d.id,
        mint: d.mint,
        symbol: String(d.symbol || ''),
        name: String(d.name || ''),
        imageUrl: typeof d.imageUrl === 'string' ? d.imageUrl : null,
        dexUrl: String(d.dexUrl || ''),
        alertId: String(d.alertId || ''),
        alertKind: d.alertKind === 'multi_call' ? 'multi_call' : 'five_gates',
        caller: String(d.caller || 'unknown'),
        callerFollowers: typeof d.callerFollowers === 'number' ? d.callerFollowers : null,
        interactions: typeof d.interactions === 'number' ? d.interactions : 0,
        status:
          d.status === 'tp_hit' ||
          d.status === 'sl_hit' ||
          d.status === 'timeout' ||
          d.status === 'manual_closed'
            ? d.status
            : 'open',
        openedAt: String(d.openedAt || new Date().toISOString()),
        closedAt: typeof d.closedAt === 'string' ? d.closedAt : null,
        amountSol: typeof d.amountSol === 'number' ? d.amountSol : 1,
        entryPriceUsd: d.entryPriceUsd,
        entryMc: typeof d.entryMc === 'number' ? d.entryMc : 0,
        entryLp: typeof d.entryLp === 'number' ? d.entryLp : null,
        entryHolders: typeof d.entryHolders === 'number' ? d.entryHolders : 0,
        entryAgeMinutes: typeof d.entryAgeMinutes === 'number' ? d.entryAgeMinutes : 0,
        entryPriceChange5m:
          typeof d.entryPriceChange5m === 'number' ? d.entryPriceChange5m : null,
        entryBuySellRatio:
          typeof d.entryBuySellRatio === 'number' ? d.entryBuySellRatio : null,
        gmgnKolCount: typeof d.gmgnKolCount === 'number' ? d.gmgnKolCount : null,
        gmgnSmartMoneyCount: typeof d.gmgnSmartMoneyCount === 'number' ? d.gmgnSmartMoneyCount : null,
        gmgnBundlerRate: typeof d.gmgnBundlerRate === 'number' ? d.gmgnBundlerRate : null,
        currentPriceUsd:
          typeof d.currentPriceUsd === 'number' && d.currentPriceUsd > 0
            ? d.currentPriceUsd
            : d.entryPriceUsd,
        currentMc: typeof d.currentMc === 'number' ? d.currentMc : 0,
        exitPriceUsd: typeof d.exitPriceUsd === 'number' ? d.exitPriceUsd : null,
        exitMc: typeof d.exitMc === 'number' ? d.exitMc : null,
        currentChangePct: typeof d.currentChangePct === 'number' ? d.currentChangePct : 0,
        netPnlPct: typeof d.netPnlPct === 'number' ? d.netPnlPct : 0,
        netPnlSol: typeof d.netPnlSol === 'number' ? d.netPnlSol : 0,
        maxPeakPct: typeof d.maxPeakPct === 'number' ? d.maxPeakPct : 0,
        maxDrawdownPct: typeof d.maxDrawdownPct === 'number' ? d.maxDrawdownPct : 0,
        lastCheckedAt: String(d.lastCheckedAt || d.openedAt || new Date().toISOString()),
        closeReason: typeof d.closeReason === 'string' ? d.closeReason : null,
      };
      paperPositions.push(pos);
      tradeSyncMap.set(sanitizeTradeId(pos.id), {
        status: pos.status,
        hash: hashPaperPosition(pos),
      });
    }

    const sourcesQuery = query(
      collection(db, 'users', uid, 'hunterSources'),
      where('ownerId', '==', uid),
      limit(100)
    );
    const sourcesSnap = await getDocs(sourcesQuery);
    for (const docSnap of sourcesSnap.docs) {
      const d = docSnap.data();
      if (d.kind !== 'telegram_channel' && d.kind !== 'dex_keyword_search') continue;
      if (typeof d.id !== 'string' || typeof d.target !== 'string') continue;
      const item = {
        id: d.id,
        kind: d.kind as 'telegram_channel' | 'dex_keyword_search',
        label: String(d.label || d.target).slice(0, 120),
        target: d.target.slice(0, 120),
        enabled: typeof d.enabled === 'boolean' ? d.enabled : true,
      };
      hunterSources.push(item);
      sourceSyncMap.set(sanitizeTradeId(item.id), hashHunterSource(item));
    }

    try {
      const caiConfigSnap = await getDoc(doc(db, 'users', uid, 'caiConfig', 'default'));
      if (caiConfigSnap.exists()) {
        const d = caiConfigSnap.data();
        caiConfig = {
          enabled: typeof d.enabled === 'boolean' ? d.enabled : undefined,
          minScore: typeof d.minScore === 'number' ? d.minScore : undefined,
          autoRetrainOnClose:
            typeof d.autoRetrainOnClose === 'boolean' ? d.autoRetrainOnClose : undefined,
          autoCalibrateOnRetrain:
            typeof d.autoCalibrateOnRetrain === 'boolean'
              ? d.autoCalibrateOnRetrain
              : undefined,
          preTradeAiGate:
            typeof d.preTradeAiGate === 'boolean' ? d.preTradeAiGate : undefined,
        };
      }

      const caiCallsQuery = query(
        collection(db, 'users', uid, 'caiCalls'),
        where('ownerId', '==', uid),
        limit(200)
      );
      const caiCallsSnap = await getDocs(caiCallsQuery);
      for (const docSnap of caiCallsSnap.docs) {
        const d = docSnap.data();
        if (
          typeof d.id !== 'string' ||
          typeof d.mint !== 'string' ||
          typeof d.entryPriceUsd !== 'number' ||
          d.entryPriceUsd <= 0
        ) {
          continue;
        }
        const ev: CaiCallEvent = {
          id: d.id,
          mint: d.mint,
          symbol: String(d.symbol || ''),
          name: String(d.name || ''),
          imageUrl: typeof d.imageUrl === 'string' ? d.imageUrl : null,
          dexUrl: String(d.dexUrl || `https://dexscreener.com/solana/${d.mint}`),
          debotUrl: `https://debot.ai/token/solana/${d.mint}`,
          tweetUrl: typeof d.tweetUrl === 'string' ? d.tweetUrl : '',
          caller: String(d.caller || 'unknown'),
          interactions: typeof d.interactions === 'number' ? d.interactions : 0,
          calledAt: String(d.calledAt || new Date().toISOString()),
          entryPriceUsd: d.entryPriceUsd,
          entryMc: typeof d.entryMc === 'number' ? d.entryMc : 0,
          entryLp: typeof d.entryLp === 'number' ? d.entryLp : null,
          entryHolders: typeof d.entryHolders === 'number' ? d.entryHolders : 0,
          entryAgeMinutes: typeof d.entryAgeMinutes === 'number' ? d.entryAgeMinutes : 0,
          entryPriceChange5m:
            typeof d.entryPriceChange5m === 'number' ? d.entryPriceChange5m : null,
          entryBuySellRatio:
            typeof d.entryBuySellRatio === 'number' ? d.entryBuySellRatio : null,
          gmgnSmartMoneyCount:
            typeof d.gmgnSmartMoneyCount === 'number' ? d.gmgnSmartMoneyCount : null,
          gmgnKolCount: typeof d.gmgnKolCount === 'number' ? d.gmgnKolCount : null,
          gmgnBundlerRate: typeof d.gmgnBundlerRate === 'number' ? d.gmgnBundlerRate : null,
          score: typeof d.score === 'number' ? d.score : 50,
          winProbPct: typeof d.winProbPct === 'number' ? d.winProbPct : 35,
          matchedReasons: Array.isArray(d.matchedReasons)
            ? d.matchedReasons.filter((x): x is string => typeof x === 'string').slice(0, 10)
            : [],
          riskFlags: Array.isArray(d.riskFlags)
            ? d.riskFlags.filter((x): x is string => typeof x === 'string').slice(0, 10)
            : [],
          currentPriceUsd:
            typeof d.currentPriceUsd === 'number' && d.currentPriceUsd > 0
              ? d.currentPriceUsd
              : d.entryPriceUsd,
          currentMc: typeof d.currentMc === 'number' ? d.currentMc : 0,
          currentChangePct: typeof d.currentChangePct === 'number' ? d.currentChangePct : 0,
          outcomeStatus:
            d.outcomeStatus === 'tp_hit' ||
            d.outcomeStatus === 'sl_hit' ||
            d.outcomeStatus === 'timeout' ||
            d.outcomeStatus === 'manual_closed'
              ? d.outcomeStatus
              : 'open',
          netPnlSol: typeof d.netPnlSol === 'number' ? d.netPnlSol : 0,
        };
        caiCalls.push(ev);
        caiCallSyncMap.set(sanitizeTradeId(ev.id), {
          status: ev.outcomeStatus,
          hash: hashCaiCall(ev),
        });
      }
    } catch (caiErr) {
      const msg = caiErr instanceof Error ? caiErr.message : String(caiErr);
      if (msg.includes('permission-denied') || msg.includes('insufficient permissions')) {
        caiRulesMissing = true;
      } else {
        handleFirestoreError(caiErr, OperationType.GET, `users/${uid}/caiCalls`);
      }
    }

    if (!caiRulesMissing) {
      try {
        const brainSnap = await getDoc(doc(db, 'users', uid, 'caiBrain', 'default'));
        if (brainSnap.exists()) {
          const b = brainSnap.data();
          const rawMults =
            b.dimensionMultipliers && typeof b.dimensionMultipliers === 'object'
              ? (b.dimensionMultipliers as Record<string, unknown>)
              : {};
          const dimensionMultipliers: Record<string, number> = {};
          for (const key of ALLOWED_MULTIPLIER_KEYS) {
            const val = rawMults[key];
            if (typeof val === 'number' && Number.isFinite(val)) {
              dimensionMultipliers[key] = clampNum(val, 0.5, 1.6, 1);
            }
          }
          const aiLessons: CaiLessonEntry[] = Array.isArray(b.aiLessons)
            ? b.aiLessons
                .filter(
                  (item): item is Record<string, unknown> =>
                    Boolean(item) && typeof item === 'object'
                )
                .slice(0, 12)
                .map((item) => ({
                  id: String(item.id || '').slice(0, 80),
                  createdAt: String(item.createdAt || new Date().toISOString()).slice(0, 64),
                  modelVersion:
                    typeof item.modelVersion === 'number' ? item.modelVersion : 0,
                  summary: String(item.summary || '').slice(0, 220),
                  adjustmentNote: String(item.adjustmentNote || '').slice(0, 200),
                }))
                .filter((item) => item.id.length > 0 && item.summary.length > 0)
            : [];
          const preTradeRejectLogs: CaiPreTradeRejectLog[] = Array.isArray(
            b.preTradeRejectLogs
          )
            ? b.preTradeRejectLogs
                .filter(
                  (item): item is Record<string, unknown> =>
                    Boolean(item) && typeof item === 'object'
                )
                .slice(0, 15)
                .map((item) => ({
                  id: String(item.id || '').slice(0, 80),
                  mint: String(item.mint || '').slice(0, 64),
                  symbol: String(item.symbol || '').slice(0, 32),
                  score: typeof item.score === 'number' ? item.score : 0,
                  reason: String(item.reason || '').slice(0, 200),
                  decidedAt: String(item.decidedAt || new Date().toISOString()).slice(0, 64),
                }))
                .filter((item) => item.id.length > 0 && item.reason.length > 0)
            : [];
          const rawStats =
            b.preTradeGateStats && typeof b.preTradeGateStats === 'object'
              ? (b.preTradeGateStats as Record<string, unknown>)
              : {};
          caiBrain = {
            modelVersion: typeof b.modelVersion === 'number' ? b.modelVersion : 0,
            trainedAt: typeof b.trainedAt === 'string' ? b.trainedAt : null,
            trainedTradesCount:
              typeof b.trainedTradesCount === 'number' ? b.trainedTradesCount : 0,
            regimeCutoffIso:
              typeof b.regimeCutoffIso === 'string' && b.regimeCutoffIso
                ? b.regimeCutoffIso
                : new Date().toISOString(),
            dimensionMultipliers,
            aiBlockedCombos: Array.isArray(b.aiBlockedCombos)
              ? b.aiBlockedCombos
                  .filter((x): x is string => typeof x === 'string')
                  .slice(0, 10)
              : [],
            aiLessons,
            lastAutoCalibratedMinScore:
              typeof b.lastAutoCalibratedMinScore === 'number'
                ? b.lastAutoCalibratedMinScore
                : null,
            lastBreakEvenWinPct:
              typeof b.lastBreakEvenWinPct === 'number' ? b.lastBreakEvenWinPct : 52,
            lastAiLearnAt: typeof b.lastAiLearnAt === 'string' ? b.lastAiLearnAt : null,
            lastAiLearnError:
              typeof b.lastAiLearnError === 'string' ? b.lastAiLearnError : null,
            preTradeGateStats: {
              checked: typeof rawStats.checked === 'number' ? rawStats.checked : 0,
              approved: typeof rawStats.approved === 'number' ? rawStats.approved : 0,
              rejected: typeof rawStats.rejected === 'number' ? rawStats.rejected : 0,
              fallback: typeof rawStats.fallback === 'number' ? rawStats.fallback : 0,
            },
            preTradeRejectLogs,
          };
        }
      } catch (brainErr) {
        const msg = brainErr instanceof Error ? brainErr.message : String(brainErr);
        if (msg.includes('permission-denied') || msg.includes('insufficient permissions')) {
          caiBrainRulesMissing = true;
        } else {
          handleFirestoreError(brainErr, OperationType.GET, `users/${uid}/caiBrain/default`);
        }
      }
    } else {
      caiBrainRulesMissing = true;
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${uid}`);
  }

  return {
    paperConfig,
    paperPositions,
    tradeSyncMap,
    radarCriteria,
    hunterSources,
    sourceSyncMap,
    caiConfig,
    caiCalls,
    caiCallSyncMap,
    caiRulesMissing,
    caiBrain,
    caiBrainRulesMissing,
  };
}

const ALLOWED_MULTIPLIER_KEYS = [
  'mcBucket',
  'smartMoneyBucket',
  'bundlerBucket',
  'gmgnKolBucket',
  'holdersBucket',
  'lpRatioBucket',
  'momentum5mBucket',
  'buyPressureBucket',
  'interactionsBucket',
  'ageBucket',
] as const;

function clampNum(val: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, val));
}

export async function savePaperConfigToCloud(
  uid: string,
  cfg: PaperTradeConfig
): Promise<void> {
  const path = `users/${uid}/paperConfig/default`;
  const ref = doc(db, 'users', uid, 'paperConfig', 'default');
  const payload = {
    ownerId: uid,
    enabled: Boolean(cfg.enabled),
    buyAmountSol: clampNum(cfg.buyAmountSol, 0.05, 100, 1),
    takeProfitPct: clampNum(cfg.takeProfitPct, 1, 1000, 20),
    stopLossPct: clampNum(cfg.stopLossPct, 1, 95, 10),
    slippageFeePct: clampNum(cfg.slippageFeePct, 0, 20, 0),
    triggerMode: cfg.triggerMode === 'all_alerts' ? 'all_alerts' : 'five_gates',
    maxHoldHours: clampNum(Math.round(cfg.maxHoldHours), 1, 168, 24),
    updatedAt: serverTimestamp(),
  };

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, payload);
    } else {
      await updateDoc(ref, {
        enabled: payload.enabled,
        buyAmountSol: payload.buyAmountSol,
        takeProfitPct: payload.takeProfitPct,
        stopLossPct: payload.stopLossPct,
        slippageFeePct: payload.slippageFeePct,
        triggerMode: payload.triggerMode,
        maxHoldHours: payload.maxHoldHours,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function saveRadarCriteriaToCloud(
  uid: string,
  crit: FilterCriteria
): Promise<void> {
  const path = `users/${uid}/radarCriteria/default`;
  const ref = doc(db, 'users', uid, 'radarCriteria', 'default');
  const mcMin = clampNum(crit.mcMin, 0, 100_000_000, 70_000);
  const mcMax = clampNum(crit.mcMax, mcMin, 1_000_000_000, Math.max(mcMin, 170_000));
  const ageMinMinutes = clampNum(crit.ageMinMinutes, 0, 100_000, 360);
  const ageMaxMinutes = clampNum(
    crit.ageMaxMinutes,
    ageMinMinutes,
    500_000,
    Math.max(ageMinMinutes, 10_080)
  );
  const payload = {
    ownerId: uid,
    mcMin,
    mcMax,
    ageMinMinutes,
    ageMaxMinutes,
    minHolders: clampNum(crit.minHolders, 0, 1_000_000, 420),
    minInteractions: clampNum(crit.minInteractions, 0, 1_000_000, 3),
    minFollowers: clampNum(crit.minFollowers, 0, 100_000_000, 1000),
    excludeBots: Boolean(crit.excludeBots),
    updatedAt: serverTimestamp(),
  };

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, payload);
    } else {
      await updateDoc(ref, {
        mcMin: payload.mcMin,
        mcMax: payload.mcMax,
        ageMinMinutes: payload.ageMinMinutes,
        ageMaxMinutes: payload.ageMaxMinutes,
        minHolders: payload.minHolders,
        minInteractions: payload.minInteractions,
        minFollowers: payload.minFollowers,
        excludeBots: payload.excludeBots,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

let paperSyncChain: Promise<void> = Promise.resolve();

export async function syncPaperPositionsToCloud(
  uid: string,
  positions: PaperTradePosition[],
  tradeSyncMap: Map<string, CloudTradeSyncState>
): Promise<void> {
  const run = async () => {
    const recent = positions.slice(0, 200);
    const candidates: Array<{
      pos: PaperTradePosition;
      docId: string;
      nextHash: string;
      prev: CloudTradeSyncState | undefined;
    }> = [];

    for (const pos of recent) {
      if (!SOLANA_MINT_RE.test(pos.mint)) continue;
      if (!(pos.entryPriceUsd > 0) || !(pos.currentPriceUsd > 0)) continue;
      const docId = sanitizeTradeId(pos.id);
      if (!VALID_ID_RE.test(docId)) continue;
      const nextHash = hashPaperPosition(pos);
      const prev = tradeSyncMap.get(docId);
      // Terminal state lock: closed trades in cloud cannot be mutated
      if (prev && prev.status !== 'open') continue;
      if (prev && prev.hash === nextHash) continue;
      candidates.push({ pos, docId, nextHash, prev });
    }

    if (candidates.length === 0) return;

    // Resolve existence for trades not yet cached in tradeSyncMap in parallel
    const uncached = candidates.filter((c) => !c.prev);
    const existenceMap = new Map<string, { exists: boolean; status?: PaperTradePosition['status'] }>();
    if (uncached.length > 0) {
      await Promise.all(
        uncached.map(async (c) => {
          const ref = doc(db, 'users', uid, 'paperTrades', c.docId);
          try {
            const snap = await getDoc(ref);
            if (snap.exists()) {
              existenceMap.set(c.docId, {
                exists: true,
                status: String(snap.data().status || 'open') as PaperTradePosition['status'],
              });
            } else {
              existenceMap.set(c.docId, { exists: false });
            }
          } catch (err) {
            handleFirestoreError(err, OperationType.GET, `users/${uid}/paperTrades/${c.docId}`);
          }
        })
      );
    }

    const writes: Array<{
      docId: string;
      status: PaperTradePosition['status'];
      nextHash: string;
      mode: 'create' | 'update';
      data: Record<string, unknown>;
    }> = [];

    for (const c of candidates) {
      const { pos, docId, nextHash, prev } = c;
      let existsOpen = prev?.status === 'open';
      if (!prev) {
        const info = existenceMap.get(docId);
        if (info?.exists) {
          const existingStatus = info.status ?? 'open';
          if (existingStatus !== 'open') {
            tradeSyncMap.set(docId, { status: existingStatus, hash: nextHash });
            continue;
          }
          existsOpen = true;
        }
      }

      if (!existsOpen) {
        writes.push({
          docId,
          status: pos.status,
          nextHash,
          mode: 'create',
          data: {
            ownerId: uid,
            id: docId,
            mint: pos.mint,
            symbol: (pos.symbol || 'UNKNOWN').slice(0, 32),
            name: (pos.name || pos.symbol || 'Unknown Token').slice(0, 160),
            imageUrl: pos.imageUrl ? pos.imageUrl.slice(0, 1000) : null,
            dexUrl: (pos.dexUrl || `https://dexscreener.com/solana/${pos.mint}`).slice(0, 512),
            alertId: (pos.alertId || docId).slice(0, 160),
            alertKind: pos.alertKind === 'multi_call' ? 'multi_call' : 'five_gates',
            caller: (pos.caller || 'unknown').slice(0, 256),
            callerFollowers: typeof pos.callerFollowers === 'number' ? pos.callerFollowers : null,
            interactions: Math.max(0, Number(pos.interactions) || 0),
            status: pos.status,
            openedAt: (pos.openedAt || new Date().toISOString()).slice(0, 64),
            closedAt: pos.closedAt ? pos.closedAt.slice(0, 64) : null,
            amountSol: clampNum(pos.amountSol, 0.05, 100, 1),
            entryPriceUsd: pos.entryPriceUsd,
            entryMc: Math.max(0, Number(pos.entryMc) || 0),
            entryLp: typeof pos.entryLp === 'number' ? pos.entryLp : null,
            entryHolders: Math.max(0, Number(pos.entryHolders) || 0),
            entryAgeMinutes: Math.max(0, Number(pos.entryAgeMinutes) || 0),
            entryPriceChange5m:
              typeof pos.entryPriceChange5m === 'number' && Number.isFinite(pos.entryPriceChange5m)
                ? pos.entryPriceChange5m
                : null,
            entryBuySellRatio:
              typeof pos.entryBuySellRatio === 'number' && Number.isFinite(pos.entryBuySellRatio)
                ? pos.entryBuySellRatio
                : null,
            gmgnKolCount: typeof pos.gmgnKolCount === 'number' ? pos.gmgnKolCount : null,
            gmgnSmartMoneyCount:
              typeof pos.gmgnSmartMoneyCount === 'number' ? pos.gmgnSmartMoneyCount : null,
            gmgnBundlerRate: typeof pos.gmgnBundlerRate === 'number' ? pos.gmgnBundlerRate : null,
            currentPriceUsd: pos.currentPriceUsd,
            currentMc: Math.max(0, Number(pos.currentMc) || 0),
            exitPriceUsd: typeof pos.exitPriceUsd === 'number' ? pos.exitPriceUsd : null,
            exitMc: typeof pos.exitMc === 'number' ? pos.exitMc : null,
            currentChangePct: Number(pos.currentChangePct) || 0,
            netPnlPct: Number(pos.netPnlPct) || 0,
            netPnlSol: Number(pos.netPnlSol) || 0,
            maxPeakPct: Number(pos.maxPeakPct) || 0,
            maxDrawdownPct: Number(pos.maxDrawdownPct) || 0,
            lastCheckedAt: (pos.lastCheckedAt || new Date().toISOString()).slice(0, 64),
            closeReason: pos.closeReason ? pos.closeReason.slice(0, 200) : null,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
        });
      } else if (pos.status === 'open') {
        writes.push({
          docId,
          status: pos.status,
          nextHash,
          mode: 'update',
          data: {
            currentPriceUsd: pos.currentPriceUsd,
            currentMc: Math.max(0, Number(pos.currentMc) || 0),
            currentChangePct: Number(pos.currentChangePct) || 0,
            netPnlPct: Number(pos.netPnlPct) || 0,
            netPnlSol: Number(pos.netPnlSol) || 0,
            maxPeakPct: Number(pos.maxPeakPct) || 0,
            maxDrawdownPct: Number(pos.maxDrawdownPct) || 0,
            lastCheckedAt: (pos.lastCheckedAt || new Date().toISOString()).slice(0, 64),
            updatedAt: serverTimestamp(),
          },
        });
      } else {
        writes.push({
          docId,
          status: pos.status,
          nextHash,
          mode: 'update',
          data: {
            status: pos.status,
            closedAt: (pos.closedAt || new Date().toISOString()).slice(0, 64),
            currentPriceUsd: pos.currentPriceUsd,
            currentMc: Math.max(0, Number(pos.currentMc) || 0),
            exitPriceUsd:
              typeof pos.exitPriceUsd === 'number' ? pos.exitPriceUsd : pos.currentPriceUsd,
            exitMc:
              typeof pos.exitMc === 'number' ? pos.exitMc : Math.max(0, Number(pos.currentMc) || 0),
            currentChangePct: Number(pos.currentChangePct) || 0,
            netPnlPct: Number(pos.netPnlPct) || 0,
            netPnlSol: Number(pos.netPnlSol) || 0,
            maxPeakPct: Number(pos.maxPeakPct) || 0,
            maxDrawdownPct: Number(pos.maxDrawdownPct) || 0,
            lastCheckedAt: (pos.lastCheckedAt || new Date().toISOString()).slice(0, 64),
            closeReason: pos.closeReason ? pos.closeReason.slice(0, 200) : null,
            updatedAt: serverTimestamp(),
          },
        });
      }
    }

    for (let i = 0; i < writes.length; i += 200) {
      const chunk = writes.slice(i, i + 200);
      const batch = writeBatch(db);
      for (const w of chunk) {
        const ref = doc(db, 'users', uid, 'paperTrades', w.docId);
        if (w.mode === 'create') {
          batch.set(ref, w.data);
        } else {
          batch.update(ref, w.data);
        }
      }
      try {
        await batch.commit();
        for (const w of chunk) {
          tradeSyncMap.set(w.docId, { status: w.status, hash: w.nextHash });
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${uid}/paperTrades`);
      }
    }
  };

  const next = paperSyncChain.then(run, run);
  paperSyncChain = next.catch(() => {});
  return next;
}

export async function clearPaperTradesInCloud(
  uid: string,
  knownIds: string[] = []
): Promise<void> {
  const path = `users/${uid}/paperTrades`;
  try {
    const idsToDelete = new Set(knownIds.map((id) => sanitizeTradeId(id)));
    const q = query(
      collection(db, 'users', uid, 'paperTrades'),
      where('ownerId', '==', uid),
      limit(250)
    );
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      idsToDelete.add(d.id);
    }

    const list = Array.from(idsToDelete).filter((id) => VALID_ID_RE.test(id));
    for (let i = 0; i < list.length; i += 400) {
      const batch = writeBatch(db);
      for (const id of list.slice(i, i + 400)) {
        batch.delete(doc(db, 'users', uid, 'paperTrades', id));
      }
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function syncHunterSourcesToCloud(
  uid: string,
  sources: KolHunterSource[],
  sourceSyncMap: Map<string, string>
): Promise<void> {
  const custom = sources.filter(
    (s) =>
      !s.builtIn &&
      (s.kind === 'telegram_channel' || s.kind === 'dex_keyword_search') &&
      Boolean(s.target.trim())
  );

  const activeIds = new Set<string>();
  for (const s of custom) {
    const docId = sanitizeTradeId(s.id);
    if (!VALID_ID_RE.test(docId)) continue;
    activeIds.add(docId);

    const normalized = {
      id: docId,
      kind: s.kind as 'telegram_channel' | 'dex_keyword_search',
      label: (s.label || s.target).slice(0, 120),
      target: s.target.slice(0, 120),
      enabled: Boolean(s.enabled),
    };
    const nextHash = hashHunterSource(normalized);
    if (sourceSyncMap.get(docId) === nextHash) continue;

    const ref = doc(db, 'users', uid, 'hunterSources', docId);
    const path = `users/${uid}/hunterSources/${docId}`;
    try {
      const prevKnown = sourceSyncMap.has(docId);
      const exists = prevKnown ? true : (await getDoc(ref)).exists();
      if (!exists) {
        await setDoc(ref, {
          ownerId: uid,
          id: normalized.id,
          kind: normalized.kind,
          label: normalized.label,
          target: normalized.target,
          enabled: normalized.enabled,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(ref, {
          label: normalized.label,
          enabled: normalized.enabled,
          updatedAt: serverTimestamp(),
        });
      }
      sourceSyncMap.set(docId, nextHash);
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, path);
    }
  }

  for (const existingId of Array.from(sourceSyncMap.keys())) {
    if (!activeIds.has(existingId)) {
      try {
        await deleteDoc(doc(db, 'users', uid, 'hunterSources', existingId));
        sourceSyncMap.delete(existingId);
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.DELETE,
          `users/${uid}/hunterSources/${existingId}`
        );
      }
    }
  }
}

export async function saveCaiConfigToCloud(
  uid: string,
  cfg: CaiConfig
): Promise<void> {
  const path = `users/${uid}/caiConfig/default`;
  const ref = doc(db, 'users', uid, 'caiConfig', 'default');
  const payload = {
    ownerId: uid,
    enabled: Boolean(cfg.enabled),
    minScore: clampNum(Math.round(cfg.minScore), 40, 85, 52),
    autoRetrainOnClose: Boolean(cfg.autoRetrainOnClose),
    autoCalibrateOnRetrain: cfg.autoCalibrateOnRetrain !== false,
    preTradeAiGate: cfg.preTradeAiGate !== false,
    updatedAt: serverTimestamp(),
  };

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, payload);
    } else {
      await updateDoc(ref, {
        enabled: payload.enabled,
        minScore: payload.minScore,
        autoRetrainOnClose: payload.autoRetrainOnClose,
        autoCalibrateOnRetrain: payload.autoCalibrateOnRetrain,
        preTradeAiGate: payload.preTradeAiGate,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function saveCaiBrainToCloud(
  uid: string,
  memory: CaiLongTermMemory
): Promise<void> {
  const path = `users/${uid}/caiBrain/default`;
  const ref = doc(db, 'users', uid, 'caiBrain', 'default');

  const dimensionMultipliers: Record<string, number> = {};
  for (const key of ALLOWED_MULTIPLIER_KEYS) {
    const raw = memory.dimensionMultipliers?.[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      dimensionMultipliers[key] = Number(clampNum(raw, 0.5, 1.6, 1).toFixed(2));
    }
  }

  const aiBlockedCombos = (memory.aiBlockedCombos || [])
    .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    .slice(0, 10)
    .map((x) => x.slice(0, 120));

  const aiLessons = (memory.aiLessons || [])
    .filter((l) => Boolean(l?.id) && Boolean(l?.summary))
    .slice(0, 12)
    .map((l) => ({
      id: String(l.id).slice(0, 80),
      createdAt: String(l.createdAt || new Date().toISOString()).slice(0, 64),
      modelVersion: Math.max(0, Number(l.modelVersion) || 0),
      summary: String(l.summary).slice(0, 220),
      adjustmentNote: String(l.adjustmentNote || '').slice(0, 200),
    }));

  const preTradeRejectLogs = (memory.preTradeRejectLogs || [])
    .filter((r) => Boolean(r?.id) && Boolean(r?.reason))
    .slice(0, 15)
    .map((r) => ({
      id: String(r.id).slice(0, 80),
      mint: String(r.mint || '').slice(0, 64),
      symbol: String(r.symbol || '').slice(0, 32),
      score: clampNum(Number(r.score) || 0, 0, 100, 0),
      reason: String(r.reason).slice(0, 200),
      decidedAt: String(r.decidedAt || new Date().toISOString()).slice(0, 64),
    }));

  const fields = {
    modelVersion: Math.max(0, Math.round(Number(memory.modelVersion) || 0)),
    trainedAt: memory.trainedAt ? String(memory.trainedAt).slice(0, 64) : null,
    trainedTradesCount: Math.max(0, Math.round(Number(memory.trainedTradesCount) || 0)),
    regimeCutoffIso: (memory.regimeCutoffIso || new Date().toISOString()).slice(0, 64),
    dimensionMultipliers,
    aiBlockedCombos,
    aiLessons,
    lastAutoCalibratedMinScore:
      typeof memory.lastAutoCalibratedMinScore === 'number' &&
      Number.isFinite(memory.lastAutoCalibratedMinScore)
        ? clampNum(Math.round(memory.lastAutoCalibratedMinScore), 40, 85, 52)
        : null,
    lastBreakEvenWinPct: clampNum(Math.round(memory.lastBreakEvenWinPct || 52), 5, 95, 52),
    lastAiLearnAt: memory.lastAiLearnAt ? String(memory.lastAiLearnAt).slice(0, 64) : null,
    lastAiLearnError: memory.lastAiLearnError
      ? String(memory.lastAiLearnError).slice(0, 200)
      : null,
    preTradeGateStats: {
      checked: Math.max(0, Math.round(Number(memory.preTradeGateStats?.checked) || 0)),
      approved: Math.max(0, Math.round(Number(memory.preTradeGateStats?.approved) || 0)),
      rejected: Math.max(0, Math.round(Number(memory.preTradeGateStats?.rejected) || 0)),
      fallback: Math.max(0, Math.round(Number(memory.preTradeGateStats?.fallback) || 0)),
    },
    preTradeRejectLogs,
    updatedAt: serverTimestamp(),
  };

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        ...fields,
      });
    } else {
      await updateDoc(ref, fields);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

let caiSyncChain: Promise<void> = Promise.resolve();

export async function syncCaiCallsToCloud(
  uid: string,
  calls: CaiCallEvent[],
  caiCallSyncMap: Map<string, CloudCaiSyncState>
): Promise<void> {
  const run = async () => {
    const recent = calls.slice(0, 200);
    const candidates: Array<{
      ev: CaiCallEvent;
      docId: string;
      nextHash: string;
      prev: CloudCaiSyncState | undefined;
    }> = [];

    for (const ev of recent) {
      if (!SOLANA_MINT_RE.test(ev.mint)) continue;
      if (!(ev.entryPriceUsd > 0) || !(ev.currentPriceUsd > 0)) continue;
      const docId = sanitizeTradeId(ev.id);
      if (!VALID_ID_RE.test(docId)) continue;
      const nextHash = hashCaiCall(ev);
      const prev = caiCallSyncMap.get(docId);
      // Terminal state lock: closed CAI calls in cloud cannot be mutated
      if (prev && prev.status !== 'open') continue;
      if (prev && prev.hash === nextHash) continue;
      candidates.push({ ev, docId, nextHash, prev });
    }

    if (candidates.length === 0) return;

    const uncached = candidates.filter((c) => !c.prev);
    const existenceMap = new Map<
      string,
      { exists: boolean; status?: CaiCallEvent['outcomeStatus'] }
    >();
    if (uncached.length > 0) {
      await Promise.all(
        uncached.map(async (c) => {
          const ref = doc(db, 'users', uid, 'caiCalls', c.docId);
          try {
            const snap = await getDoc(ref);
            if (snap.exists()) {
              existenceMap.set(c.docId, {
                exists: true,
                status: String(snap.data().outcomeStatus || 'open') as CaiCallEvent['outcomeStatus'],
              });
            } else {
              existenceMap.set(c.docId, { exists: false });
            }
          } catch (err) {
            handleFirestoreError(err, OperationType.GET, `users/${uid}/caiCalls/${c.docId}`);
          }
        })
      );
    }

    const writes: Array<{
      docId: string;
      status: CaiCallEvent['outcomeStatus'];
      nextHash: string;
      mode: 'create' | 'update';
      data: Record<string, unknown>;
    }> = [];

    for (const c of candidates) {
      const { ev, docId, nextHash, prev } = c;
      let existsOpen = prev?.status === 'open';
      if (!prev) {
        const info = existenceMap.get(docId);
        if (info?.exists) {
          const existingStatus = info.status ?? 'open';
          if (existingStatus !== 'open') {
            caiCallSyncMap.set(docId, { status: existingStatus, hash: nextHash });
            continue;
          }
          existsOpen = true;
        }
      }

      const currentPriceUsd = ev.currentPriceUsd > 0 ? ev.currentPriceUsd : ev.entryPriceUsd;
      const currentMc = Math.max(0, Number(ev.currentMc) || 0);
      const currentChangePct = Number(ev.currentChangePct) || 0;
      const netPnlSol = Number(ev.netPnlSol) || 0;

      if (!existsOpen) {
        writes.push({
          docId,
          status: ev.outcomeStatus,
          nextHash,
          mode: 'create',
          data: {
            ownerId: uid,
            id: docId,
            mint: ev.mint,
            symbol: (ev.symbol || 'UNKNOWN').slice(0, 32),
            name: (ev.name || ev.symbol || 'Unknown Token').slice(0, 160),
            imageUrl: ev.imageUrl ? ev.imageUrl.slice(0, 1000) : null,
            dexUrl: (ev.dexUrl || `https://dexscreener.com/solana/${ev.mint}`).slice(0, 512),
            debotUrl: `https://debot.ai/token/solana/${ev.mint}`.slice(0, 512),
            tweetUrl: (ev.tweetUrl || '').slice(0, 512),
            caller: (ev.caller || 'unknown').slice(0, 256),
            interactions: Math.max(0, Number(ev.interactions) || 0),
            calledAt: (ev.calledAt || new Date().toISOString()).slice(0, 64),
            entryPriceUsd: ev.entryPriceUsd,
            entryMc: Math.max(0, Number(ev.entryMc) || 0),
            entryLp: typeof ev.entryLp === 'number' ? ev.entryLp : null,
            entryHolders: Math.max(0, Number(ev.entryHolders) || 0),
            entryAgeMinutes: Math.max(0, Number(ev.entryAgeMinutes) || 0),
            entryPriceChange5m:
              typeof ev.entryPriceChange5m === 'number' && Number.isFinite(ev.entryPriceChange5m)
                ? ev.entryPriceChange5m
                : null,
            entryBuySellRatio:
              typeof ev.entryBuySellRatio === 'number' && Number.isFinite(ev.entryBuySellRatio)
                ? ev.entryBuySellRatio
                : null,
            gmgnSmartMoneyCount:
              typeof ev.gmgnSmartMoneyCount === 'number' ? ev.gmgnSmartMoneyCount : null,
            gmgnKolCount: typeof ev.gmgnKolCount === 'number' ? ev.gmgnKolCount : null,
            gmgnBundlerRate: typeof ev.gmgnBundlerRate === 'number' ? ev.gmgnBundlerRate : null,
            score: clampNum(ev.score, 0, 100, 50),
            winProbPct: clampNum(ev.winProbPct, 0, 100, 35),
            matchedReasons: (ev.matchedReasons || [])
              .slice(0, 10)
              .map((r) => String(r).slice(0, 200)),
            riskFlags: (ev.riskFlags || []).slice(0, 10).map((r) => String(r).slice(0, 200)),
            currentPriceUsd,
            currentMc,
            currentChangePct,
            outcomeStatus: ev.outcomeStatus,
            netPnlSol,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
        });
      } else if (ev.outcomeStatus === 'open') {
        writes.push({
          docId,
          status: ev.outcomeStatus,
          nextHash,
          mode: 'update',
          data: {
            currentPriceUsd,
            currentMc,
            currentChangePct,
            netPnlSol,
            updatedAt: serverTimestamp(),
          },
        });
      } else {
        writes.push({
          docId,
          status: ev.outcomeStatus,
          nextHash,
          mode: 'update',
          data: {
            outcomeStatus: ev.outcomeStatus,
            currentPriceUsd,
            currentMc,
            currentChangePct,
            netPnlSol,
            updatedAt: serverTimestamp(),
          },
        });
      }
    }

    for (let i = 0; i < writes.length; i += 200) {
      const chunk = writes.slice(i, i + 200);
      const batch = writeBatch(db);
      for (const w of chunk) {
        const ref = doc(db, 'users', uid, 'caiCalls', w.docId);
        if (w.mode === 'create') {
          batch.set(ref, w.data);
        } else {
          batch.update(ref, w.data);
        }
      }
      try {
        await batch.commit();
        for (const w of chunk) {
          caiCallSyncMap.set(w.docId, { status: w.status, hash: w.nextHash });
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `users/${uid}/caiCalls`);
      }
    }
  };

  const next = caiSyncChain.then(run, run);
  caiSyncChain = next.catch(() => {});
  return next;
}

export async function clearCaiCallsInCloud(
  uid: string,
  knownIds: string[] = []
): Promise<void> {
  const path = `users/${uid}/caiCalls`;
  try {
    const idsToDelete = new Set(knownIds.map((id) => sanitizeTradeId(id)));
    const q = query(
      collection(db, 'users', uid, 'caiCalls'),
      where('ownerId', '==', uid),
      limit(250)
    );
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      idsToDelete.add(d.id);
    }

    const list = Array.from(idsToDelete).filter((id) => VALID_ID_RE.test(id));
    for (let i = 0; i < list.length; i += 400) {
      const batch = writeBatch(db);
      for (const id of list.slice(i, i + 400)) {
        batch.delete(doc(db, 'users', uid, 'caiCalls', id));
      }
      await batch.commit();
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

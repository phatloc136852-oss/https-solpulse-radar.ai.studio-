export interface FilterCriteria {
  mcMin: number;
  mcMax: number;
  ageMinMinutes: number;
  ageMaxMinutes: number;
  minHolders: number;
  maxTop10Pct: number;
  minSmartMoney: number;
  minGmgnKol: number;
  minInteractions: number;
  minViews: number;
  minFollowers: number;
  excludeBots: boolean;
}

export const DEFAULT_FILTER_CRITERIA: FilterCriteria = {
  mcMin: 100000,
  mcMax: 170000,
  ageMinMinutes: 360, // 6 hours
  ageMaxMinutes: 10080, // 7 days
  minHolders: 420,
  maxTop10Pct: 25,
  minSmartMoney: 25,
  minGmgnKol: 5,
  minInteractions: 3, // likes + retweets + replies
  minViews: 50,
  minFollowers: 1000,
  excludeBots: true,
};

export type BotVerdict = 'human_kol' | 'suspect' | 'bot';

export type SignalTier =
  | 'single_account'
  | 'co_blast'
  | 'borderline'
  | 'independent_confirmation';

export interface MultiCallSignal {
  tier: SignalTier;
  rawDistinctAccounts: string[];
  effectiveIndependentSources: string[];
  spreadMinutes: number;
  isMultiCallAlert: boolean;
}

export interface CoordinatedClusterPair {
  accounts: [string, string];
  coOccurCaCount: number;
  collapsed: boolean;
  cas: string[];
}

export type DiscoverySourceKind =
  | 'log_file'
  | 'dex_x_feed'
  | 'gecko_solana_feed'
  | 'gmgn_kol_feed'
  | 'gmgn_smart_rank'
  | 'telegram_channel'
  | 'x_search_api'
  | 'reddit_feed'
  | 'fomo_feed'
  | 'larpcheck_feed'
  | 'socialscan_trending'
  | 'manual';

export type HunterSourceKind =
  | 'dex_x_feed'
  | 'dex_keyword_search'
  | 'gecko_solana_feed'
  | 'gmgn_kol_feed'
  | 'gmgn_smart_rank'
  | 'telegram_channel'
  | 'x_search_api'
  | 'apify_x_sniper'
  | 'reddit_feed'
  | 'fomo_feed'
  | 'larpcheck_feed'
  | 'socialscan_trending';

export interface KolHunterSource {
  id: string;
  kind: HunterSourceKind;
  label: string;
  target: string;
  builtIn: boolean;
  enabled: boolean;
  status: 'active' | 'idle' | 'error' | 'needs_key';
  lastRunAt: string | null;
  lastError: string | null;
  discoveredKolsCount: number;
  discoveredCasCount: number;
  consecutiveErrors?: number;
  circuitOpenUntil?: string | null;
}

export interface FomoKolVerification {
  status: 'verified' | 'not_found';
  fomoHandle?: string | null;
  solWallet?: string | null;
  evmWallet?: string | null;
  pnlUsd?: number | null;
  volumeUsd?: number | null;
  avgHoldSeconds?: number | null;
  resolvedAt: string;
  boughtMints?: Record<string, { at: string; text?: string | null }>;
  checkedMintsAt?: Record<string, number>;
}

export interface TokenFomoVerification {
  handle: string;
  verdict: 'self_bought' | 'no_buy_found' | 'no_fomo_profile';
  solWallet?: string | null;
  checkedAt: string;
  detail: string;
}

export type LarpcheckVerdict =
  | 'REAL'
  | 'LIKELY REAL'
  | 'PARTLY REAL'
  | 'UNCLEAR'
  | 'LIKELY LARP'
  | 'LARP'
  | 'SCAM'
  | 'UNCHECKED';

export type LarpcheckTier = 'clean' | 'caution' | 'danger' | 'unchecked';

export interface TokenLarpcheckStamp {
  id?: string | null;
  word: string;
  score: number | null;
  line: string | null;
}

export interface TokenLarpcheckVerification {
  checked: boolean;
  verdict: LarpcheckVerdict;
  score: number | null;
  coinWord?: string | null;
  coinScore?: number | null;
  insiderPct?: number | null;
  total: number | null;
  tier?: LarpcheckTier;
  headline: string | null;
  call: string | null;
  stamps: TokenLarpcheckStamp[];
  url: string | null;
  freshUntil: string | null;
  checkedAt: string;
}

export type SocialScanCandleStructure =
  | 'sideway_tight'
  | 'sideway_wide'
  | 'breakout_up'
  | 'dumping'
  | 'insufficient';

export interface SocialScanOhlcvSummary {
  timeframe: '5m';
  candlesCount: number;
  rangePct: number | null;
  boxPositionPct: number | null;
  efficiencyRatio: number | null;
  priceChangePct: number | null;
  volumeRatio: number | null;
  structure: SocialScanCandleStructure;
}

export interface SocialScanNotableWallet {
  wallet: string;
  flags: string[];
  buyCount: number;
  sellCount: number;
  netVolumeUsd: number;
  realizedPnlUsd?: number | null;
  unrealizedPnlUsd?: number | null;
  pnlPct?: number | null;
  label?: string | null;
}

export interface SocialScanTradesSummary {
  sampleSize: number;
  buyCount: number;
  sellCount: number;
  buyVolumeUsd: number;
  sellVolumeUsd: number;
  smartBuyCount: number;
  smartSellCount: number;
  notableWallets: SocialScanNotableWallet[];
}

export interface SocialScanHolderBreakdown {
  bundlerPct: number | null;
  insiderPct: number | null;
  devPct: number | null;
  freshWalletPct: number | null;
  sniperPct?: number | null;
  phishingPct?: number | null;
  fomoPct: number | null;
  fomoCount?: number | null;
  proTraderPct: number | null;
  proTraderCount?: number | null;
  lpBurntPct: number | null;
  rugPct: number | null;
}

export interface TokenSocialScanEnrichment {
  fetchedAt: string;
  ohlcv: SocialScanOhlcvSummary | null;
  trades: SocialScanTradesSummary | null;
  holders: SocialScanHolderBreakdown | null;
  trendingRank?: number | null;
  trendingWindow?: string | null;
}

export interface SocialScanBudgetStatus {
  configured: boolean;
  dailyBudget: number;
  creditsUsedToday: number;
  creditsRemainingServer: number | null;
  lastCreditCost: number | null;
  rateLimitRemaining: number | null;
  blockedReason: string | null;
  utcDayKey: string;
  lastUpdatedAt: string | null;
}

export interface KolProfile {
  handle: string;
  name: string;
  avatarUrl: string | null;
  followers: number | null;
  following: number | null;
  tweetsCount: number | null;
  joinedAt: string | null;
  verified: boolean;
  description: string;
  callsInLog: number;
  uniqueTokensCalled: number;
  avgCallIntervalMinutes: number | null;
  clusteredWith: string[];
  botScore: number; // 0-100 (higher = more likely automated bot)
  botReasons: string[];
  verdict: BotVerdict;
  manualOverride: 'trusted' | 'bot' | null;
  lastCheckedAt: string | null;
  discoveredVia: DiscoverySourceKind;
  discoveredAt: string | null;
  trackedCallsWithMc: number;
  winningCalls: number;
  x2Calls: number;
  winRatePct: number | null;
  avgMultiplier: number | null;
  bestMultiplier: number | null;
  bestSymbol: string | null;
  fomo?: FomoKolVerification | null;
}

export interface XCallPost {
  tweetId: string;
  tweetUrl: string;
  handle: string;
  calledAt: string;
  mcAtCall: number | null;
  text: string | null;
  likes: number | null;
  retweets: number | null;
  replies: number | null;
  bookmarks: number | null;
  views: number | null;
  totalInteractions: number | null;
  delayMinutes: number | null;
  logVerdict: string;
  logScore: number | null;
  engagementLoaded: boolean;
}

export type OverallStatus = 'matched' | 'partial' | 'rejected' | 'pending';

export interface GateCheckResult {
  mcPass: boolean | null;
  agePass: boolean | null;
  holdersPass: boolean | null;
  nonBotPass: boolean | null;
  engagementPass: boolean | null;
  overallStatus: OverallStatus;
  failReasons: string[];
  passCount: number;
  totalGates: number;
}

export interface MonitoredToken {
  mint: string;
  symbol: string;
  name: string;
  imageUrl: string | null;
  dexUrl: string;
  debotUrl: string;
  dexId: string | null;
  priceUsd: number | null;
  priceChange5m: number | null;
  priceChange1h: number | null;
  priceChange24h: number | null;
  volume24h: number | null;
  buys24h: number | null;
  sells24h: number | null;
  buys5m?: number | null;
  sells5m?: number | null;
  buys1h?: number | null;
  sells1h?: number | null;
  liveMc: number | null;
  liveLp: number | null;
  pairCreatedAt: number | null;
  liveAgeMinutes: number | null;
  holders: number | null;
  holdersSource: 'rugcheck' | 'geckoterminal' | 'gmgn' | 'socialscan' | null;
  top10Pct: number | null;
  lpLockedPct: number | null;
  rugScore: number | null;
  gmgnSmartDegenCount?: number | null;
  gmgnRenownedCount?: number | null;
  gmgnRugRatio?: number | null;
  gmgnBundlerRate?: number | null;
  logMc: number | null;
  logLp: number | null;
  logAgeMinutes: number | null;
  websiteUrl?: string | null;
  websiteLore?: string | null;
  calls: XCallPost[];
  bestCaller: string;
  totalCallCount: number;
  uniqueCallerCount: number;
  signal: MultiCallSignal;
  source:
    | 'log_file'
    | 'manual'
    | 'dex_discovery'
    | 'hunter_dex'
    | 'hunter_gmgn'
    | 'hunter_tg'
    | 'hunter_x'
    | 'hunter_reddit'
    | 'hunter_fomo'
    | 'hunter_larpcheck'
    | 'hunter_socialscan';
  fomoVerification?: TokenFomoVerification | null;
  larpcheck?: TokenLarpcheckVerification | null;
  socialscan?: TokenSocialScanEnrichment | null;
  lastUpdatedAt: string | null;
  gates: GateCheckResult;
}

export interface PushAlertEvent {
  id: string;
  mint: string;
  symbol: string;
  name: string;
  triggeredAt: string;
  alertKind: 'five_gates' | 'multi_call';
  mc: number;
  ageMinutes: number;
  holders: number;
  caller: string;
  callerFollowers: number | null;
  interactions: number;
  signalTier?: SignalTier;
  independentSources?: number;
  spreadMinutes?: number;
  tweetUrl: string;
  debotUrl: string;
  dexUrl: string;
  reason: string;
}

export interface PaperTradeConfig {
  enabled: boolean;
  buyAmountSol: number;
  takeProfitPct: number;
  stopLossPct: number;
  slippageFeePct: number;
  triggerMode: 'five_gates' | 'all_alerts';
  maxHoldHours: number;
}

export const DEFAULT_PAPER_TRADE_CONFIG: PaperTradeConfig = {
  enabled: true,
  buyAmountSol: 1,
  takeProfitPct: 20,
  stopLossPct: 10,
  slippageFeePct: 2,
  triggerMode: 'five_gates',
  maxHoldHours: 24,
};

export const DEFAULT_STANDARD_PAPER_CONFIG: PaperTradeConfig = {
  enabled: true,
  buyAmountSol: 1,
  takeProfitPct: 20,
  stopLossPct: 10,
  slippageFeePct: 2,
  triggerMode: 'five_gates',
  maxHoldHours: 24,
};

export type PaperTradeStatus = 'open' | 'tp_hit' | 'sl_hit' | 'timeout' | 'manual_closed';

export interface PaperTradePosition {
  id: string;
  mint: string;
  symbol: string;
  name: string;
  imageUrl: string | null;
  dexUrl: string;
  alertId: string;
  alertKind: 'five_gates' | 'multi_call';
  caller: string;
  callerFollowers: number | null;
  interactions: number;
  status: PaperTradeStatus;
  openedAt: string;
  closedAt: string | null;
  amountSol: number;
  entryPriceUsd: number;
  entryMc: number;
  entryLp: number | null;
  entryHolders: number;
  entryAgeMinutes: number;
  entryPriceChange5m?: number | null;
  entryBuySellRatio?: number | null;
  gmgnKolCount: number | null;
  gmgnSmartMoneyCount: number | null;
  gmgnBundlerRate: number | null;
  currentPriceUsd: number;
  currentMc: number;
  exitPriceUsd: number | null;
  exitMc: number | null;
  currentChangePct: number;
  netPnlPct: number;
  netPnlSol: number;
  maxPeakPct: number;
  maxDrawdownPct: number;
  lastCheckedAt: string;
  closeReason: string | null;
  strategyKind?: 'standard' | 'sandbox';
  entrySlippagePct?: number;
  poolAddress?: string | null;
}

export interface PaperTradeStats {
  totalTrades: number;
  openTrades: number;
  closedTrades: number;
  tpHits: number;
  slHits: number;
  timeouts: number;
  manualClosed: number;
  winRatePct: number | null;
  realizedPnlSol: number;
  unrealizedPnlSol: number;
  totalPnlSol: number;
  profitFactor: number | null;
  avgPeakPct: number | null;
  avgDrawdownPct: number | null;
}

export interface StrategySummarySnapshot {
  kind: 'standard' | 'sandbox';
  name: string;
  version: number;
  config: PaperTradeConfig;
  stats: PaperTradeStats;
  positionsCount: number;
  recentPositions?: PaperTradePosition[];
}

export interface PaperTradeSnapshot {
  config: PaperTradeConfig;
  positions: PaperTradePosition[];
  stats: PaperTradeStats;
  strategyKind?: 'standard' | 'sandbox';
  strategyVersion?: number;
  standard?: StrategySummarySnapshot;
}

export interface SupabaseRuntimeStatus {
  configured: boolean;
  connected: boolean;
  schemaReady: boolean;
  urlHost: string | null;
  storageMode: 'supabase' | 'local_fallback';
  isolatedPreview?: boolean;
  lastError: string | null;
  missingTables: string[];
  checkedAt: string;
}

export interface RadarSnapshot {
  tokens: MonitoredToken[];
  kols: KolProfile[];
  clusters: CoordinatedClusterPair[];
  alerts: PushAlertEvent[];
  hunterSources: KolHunterSource[];
  paperTrading: PaperTradeSnapshot;
  supabaseStatus?: SupabaseRuntimeStatus;
  criteria: FilterCriteria;
  isScanning: boolean;
  isHunting: boolean;
  lastScanAt: string | null;
  nextScanAt: string | null;
  lastHuntAt: string | null;
  scanCycleCount: number;
  sourceTitle: string;
}

export type WsServerMessage =
  | { type: 'snapshot'; payload: RadarSnapshot }
  | {
      type: 'tokens:updated';
      payload: {
        tokens: MonitoredToken[];
        clusters: CoordinatedClusterPair[];
        lastScanAt: string;
        nextScanAt: string;
        scanCycleCount: number;
        isScanning: boolean;
      };
    }
  | { type: 'kols:updated'; payload: { kols: KolProfile[]; clusters: CoordinatedClusterPair[] } }
  | {
      type: 'hunter:updated';
      payload: {
        hunterSources: KolHunterSource[];
        isHunting: boolean;
        lastHuntAt: string | null;
      };
    }
  | { type: 'paper:updated'; payload: PaperTradeSnapshot }
  | { type: 'criteria:updated'; payload: { criteria: FilterCriteria } }
  | { type: 'alert:triggered'; payload: PushAlertEvent }
  | { type: 'supabase:status'; payload: SupabaseRuntimeStatus }
  | {
      type: 'scan:status';
      payload: { isScanning: boolean; lastScanAt: string | null; nextScanAt: string | null };
    };

export type AuditCheckStatus = 'pass' | 'warn' | 'fail';

export interface ObserverAuditCheck {
  id: string;
  label: string;
  status: AuditCheckStatus;
  detail: string;
}

export interface ObserverCohortRow {
  label: string;
  total: number;
  openCount: number;
  closedCount: number;
  tpCount: number;
  slCount: number;
  timeoutCount: number;
  winRatePct: number | null;
  realizedPnlSol: number;
  avgPeakPct: number | null;
  avgDrawdownPct: number | null;
}

export interface ObserverCohortDimension {
  key: 'mc' | 'age' | 'holders' | 'interactions' | 'kol' | 'gmgn';
  title: string;
  rows: ObserverCohortRow[];
}

export interface ObserverRecommendation {
  id: string;
  priority: 'high' | 'medium' | 'info';
  title: string;
  evidence: string;
  actionLabel?: string;
  criteriaPatch?: Partial<FilterCriteria>;
  paperConfigPatch?: Partial<PaperTradeConfig>;
}

export interface SlFailureForensics {
  totalSl: number;
  instantDumpCount: number;
  mildBounceCount: number;
  nearMissCount: number;
  instantDumpPct: number;
  nearMissPct: number;
}

export interface HoldDurationForensics {
  medianTpMinutes: number | null;
  medianSlMinutes: number | null;
  fastWrPct: number | null;
  midWrPct: number | null;
  slowWrPct: number | null;
}

export interface FreshVsRepeatForensics {
  freshTotal: number;
  freshTp: number;
  freshSl: number;
  freshWinRatePct: number | null;
  freshPnlSol: number;
  repeatTotal: number;
  repeatTp: number;
  repeatSl: number;
  repeatWinRatePct: number | null;
  repeatPnlSol: number;
}

export interface TpSensitivityRow {
  tpPct: number;
  slPct: number;
  estWins: number;
  estLosses: number;
  estWinRatePct: number;
  estPnlSol: number;
}

export interface MultiFactorCombo {
  key: string;
  label: string;
  kind: 'win_combo' | 'loss_combo';
  total: number;
  tpCount: number;
  slCount: number;
  winRatePct: number;
  pnlSol: number;
}

export interface DeepQuantForensics {
  slBreakdown: SlFailureForensics;
  holdDuration: HoldDurationForensics;
  freshVsRepeat: FreshVsRepeatForensics;
  tpSensitivity: TpSensitivityRow[];
  winningCombos: MultiFactorCombo[];
  losingCombos: MultiFactorCombo[];
  diagnosticSummary: string;
}

export interface GateFunnelStat {
  gateKey: 'mc' | 'age' | 'holders' | 'non_bot' | 'engagement';
  label: string;
  ruleText: string;
  passCount: number;
  failCount: number;
  pendingCount: number;
  passRatePct: number | null;
}

export interface PipelineStageMetric {
  id: string;
  order: number;
  name: string;
  modulePath: string;
  cadence: string;
  summary: string;
  inputCount: number;
  outputCount: number;
  health: 'active' | 'bottleneck' | 'degraded';
  note: string;
}

export interface SourceFlowMetric {
  id: string;
  label: string;
  kind: KolHunterSource['kind'];
  status: KolHunterSource['status'];
  enabled: boolean;
  discoveredKolsCount: number;
  discoveredCasCount: number;
  monitoredTokensNow: number;
  matchedTokensNow: number;
}

export interface SystemArchitectureSnapshot {
  generatedAt: string;
  stages: PipelineStageMetric[];
  tokenFunnel: {
    totalMonitored: number;
    matched: number;
    partial: number;
    pending: number;
    rejected: number;
    gmgnHydratedCount: number;
    gmgnCoveragePct: number;
    engagementLoadedCount: number;
    engagementCoveragePct: number;
    gates: GateFunnelStat[];
    topFailReasons: Array<{ reason: string; count: number }>;
  };
  kolAndClusterGraph: {
    totalKols: number;
    humanKols: number;
    suspectKols: number;
    botKols: number;
    manualTrusted: number;
    manualBots: number;
    totalClusterPairs: number;
    collapsedClusterPairs: number;
    signalTiers: {
      independentConfirmation: number;
      borderline: number;
      coBlast: number;
      singleAccount: number;
    };
  };
  sources: SourceFlowMetric[];
  persistenceAndEnv: {
    gmgnApiKeyConfigured: boolean;
    xSearchApiConfigured: boolean;
    webhookConfigured: boolean;
    localFiles: Array<{ name: string; exists: boolean; sizeKb: number }>;
    structuralRisks: string[];
  };
}

export interface ObserverReport {
  generatedAt: string;
  uptimeSec: number;
  analysisSource?: 'standard' | 'sandbox';
  analysisSourceLabel?: string;
  analyzedPaperConfig?: PaperTradeConfig;
  standardClosedCount?: number;
  sandboxClosedCount?: number;
  overallHealth: 'healthy' | 'attention' | 'degraded';
  complianceScore: number;
  sampleReadiness: {
    closedTrades: number;
    targetMin: number;
    ready: boolean;
    message: string;
  };
  auditChecks: ObserverAuditCheck[];
  cohorts: ObserverCohortDimension[];
  recommendations: ObserverRecommendation[];
  forensics?: DeepQuantForensics;
  architecture?: SystemArchitectureSnapshot;
}


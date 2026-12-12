import fs from 'node:fs';
import path from 'node:path';
import type {
  CaiSnapshot,
  CoordinatedClusterPair,
  FilterCriteria,
  GateFunnelStat,
  KolHunterSource,
  KolProfile,
  MonitoredToken,
  PaperTradeSnapshot,
  PipelineStageMetric,
  SourceFlowMetric,
  SystemArchitectureSnapshot,
} from '../src/shared/types.ts';
import { hasGmgnApiKey } from './gmgn.ts';

export interface ArchitectureInspectionInput {
  tokens: MonitoredToken[];
  kols: KolProfile[];
  clusters: CoordinatedClusterPair[];
  hunterSources: KolHunterSource[];
  criteria: FilterCriteria;
  paper: PaperTradeSnapshot;
  cai?: CaiSnapshot;
  webhookConfigured: boolean;
  dataDir: string;
}

function formatUsdShort(val: number): string {
  if (val >= 1_000_000) return `$${(val / 1_000_000).toFixed(1)}M`;
  if (val >= 1_000) return `$${Math.round(val / 1_000)}K`;
  return `$${val}`;
}

function formatAgeShort(mins: number): string {
  if (mins < 60) return `${Math.round(mins)}p`;
  if (mins < 1440) return `${Math.round(mins / 60)}h`;
  return `${Math.round(mins / 1440)}d`;
}

function normalizeFailCategory(reason: string): string {
  if (reason.startsWith('MC ') && reason.includes('<')) return 'MC thấp hơn sàn lọc';
  if (reason.startsWith('MC ') && reason.includes('>')) return 'MC vượt trần lọc';
  if (reason.startsWith('Tuổi ') && reason.includes('<')) return 'Coin quá non (< tuổi tối thiểu)';
  if (reason.startsWith('Tuổi ') && reason.includes('>')) return 'Coin quá cũ (> tuổi tối đa)';
  if (reason.startsWith('Holders ')) return 'Holders thấp hơn ngưỡng tối thiểu';
  if (reason.startsWith('Nguồn gọi là bot')) return 'Caller là Bot hoặc chưa đủ Followers';
  if (reason.startsWith('Tương tác bài X')) return 'Bài X dưới ngưỡng tương tác / lượt xem';
  return reason;
}

function matchTokenSourceToHunterKind(
  source: MonitoredToken['source'],
  kind: KolHunterSource['kind']
): boolean {
  if (source === 'hunter_gmgn') return kind === 'gmgn_smart_rank' || kind === 'gmgn_kol_feed';
  if (source === 'hunter_dex' || source === 'dex_discovery') {
    return kind === 'dex_x_feed' || kind === 'dex_keyword_search' || kind === 'gecko_solana_feed';
  }
  if (source === 'hunter_tg') return kind === 'telegram_channel';
  if (source === 'hunter_x') return kind === 'x_search_api';
  return false;
}

export function buildSystemArchitectureSnapshot(
  input: ArchitectureInspectionInput
): SystemArchitectureSnapshot {
  const {
    tokens,
    kols,
    clusters,
    hunterSources,
    criteria,
    paper,
    cai,
    webhookConfigured,
    dataDir,
  } = input;

  // 1. Token 5-Gate Funnel Telemetry
  const totalMonitored = tokens.length;
  let matched = 0;
  let partial = 0;
  let pending = 0;
  let rejected = 0;
  let gmgnHydratedCount = 0;
  let engagementLoadedCount = 0;
  let tokensWithNumericTweetCount = 0;
  let profileOnlyPendingCount = 0;

  let mcPass = 0;
  let mcFail = 0;
  let mcPending = 0;
  let agePass = 0;
  let ageFail = 0;
  let agePending = 0;
  let holdersPass = 0;
  let holdersFail = 0;
  let holdersPending = 0;
  let nonBotPass = 0;
  let nonBotFail = 0;
  let nonBotPending = 0;
  let engagementPass = 0;
  let engagementFail = 0;
  let engagementPending = 0;

  let independentConfirmation = 0;
  let borderline = 0;
  let coBlast = 0;
  let singleAccount = 0;

  const failReasonCounts = new Map<string, number>();

  for (const tok of tokens) {
    if (tok.gates.overallStatus === 'matched') matched += 1;
    else if (tok.gates.overallStatus === 'partial') partial += 1;
    else if (tok.gates.overallStatus === 'pending') pending += 1;
    else rejected += 1;

    if (tok.gmgnSmartDegenCount !== null && tok.gmgnSmartDegenCount !== undefined) {
      gmgnHydratedCount += 1;
    }
    const hasNumericTweet = tok.calls.some((c) => /^\d+$/.test(c.tweetId));
    if (hasNumericTweet) {
      tokensWithNumericTweetCount += 1;
    }
    if (tok.calls.some((c) => /^\d+$/.test(c.tweetId) && c.engagementLoaded)) {
      engagementLoadedCount += 1;
    }
    if (tok.gates.engagementPass === null && !hasNumericTweet) {
      profileOnlyPendingCount += 1;
    }

    if (tok.gates.mcPass === true) mcPass += 1;
    else if (tok.gates.mcPass === false) mcFail += 1;
    else mcPending += 1;

    if (tok.gates.agePass === true) agePass += 1;
    else if (tok.gates.agePass === false) ageFail += 1;
    else agePending += 1;

    if (tok.gates.holdersPass === true) holdersPass += 1;
    else if (tok.gates.holdersPass === false) holdersFail += 1;
    else holdersPending += 1;

    if (tok.gates.nonBotPass === true) nonBotPass += 1;
    else if (tok.gates.nonBotPass === false) nonBotFail += 1;
    else nonBotPending += 1;

    if (tok.gates.engagementPass === true) engagementPass += 1;
    else if (tok.gates.engagementPass === false) engagementFail += 1;
    else engagementPending += 1;

    for (const r of tok.gates.failReasons) {
      const cat = normalizeFailCategory(r);
      failReasonCounts.set(cat, (failReasonCounts.get(cat) ?? 0) + 1);
    }

    if (tok.signal.tier === 'independent_confirmation') independentConfirmation += 1;
    else if (tok.signal.tier === 'borderline') borderline += 1;
    else if (tok.signal.tier === 'co_blast') coBlast += 1;
    else singleAccount += 1;
  }

  const gates: GateFunnelStat[] = [
    {
      gateKey: 'mc',
      label: 'Cổng 1 · Vốn hóa (MC)',
      ruleText: `${formatUsdShort(criteria.mcMin)} – ${formatUsdShort(criteria.mcMax)}`,
      passCount: mcPass,
      failCount: mcFail,
      pendingCount: mcPending,
      passRatePct: mcPass + mcFail > 0 ? Math.round((mcPass / (mcPass + mcFail)) * 100) : null,
    },
    {
      gateKey: 'age',
      label: 'Cổng 2 · Tuổi coin',
      ruleText: `${formatAgeShort(criteria.ageMinMinutes)} – ${formatAgeShort(criteria.ageMaxMinutes)}`,
      passCount: agePass,
      failCount: ageFail,
      pendingCount: agePending,
      passRatePct: agePass + ageFail > 0 ? Math.round((agePass / (agePass + ageFail)) * 100) : null,
    },
    {
      gateKey: 'holders',
      label: 'Cổng 3 · Holders',
      ruleText: `≥ ${criteria.minHolders.toLocaleString('en-US')}`,
      passCount: holdersPass,
      failCount: holdersFail,
      pendingCount: holdersPending,
      passRatePct:
        holdersPass + holdersFail > 0
          ? Math.round((holdersPass / (holdersPass + holdersFail)) * 100)
          : null,
    },
    {
      gateKey: 'non_bot',
      label: 'Cổng 4 · KOL sạch (Non-Bot)',
      ruleText: `Bot < 60đ · ≥ ${criteria.minFollowers.toLocaleString('en-US')} flw`,
      passCount: nonBotPass,
      failCount: nonBotFail,
      pendingCount: nonBotPending,
      passRatePct:
        nonBotPass + nonBotFail > 0
          ? Math.round((nonBotPass / (nonBotPass + nonBotFail)) * 100)
          : null,
    },
    {
      gateKey: 'engagement',
      label: 'Cổng 5 · Tương tác bài X',
      ruleText: `≥ ${criteria.minInteractions} tương tác · ≥ ${criteria.minViews} views`,
      passCount: engagementPass,
      failCount: engagementFail,
      pendingCount: engagementPending,
      passRatePct:
        engagementPass + engagementFail > 0
          ? Math.round((engagementPass / (engagementPass + engagementFail)) * 100)
          : null,
    },
  ];

  const topFailReasons = Array.from(failReasonCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([reason, count]) => ({ reason, count }));

  // 2. KOL & Union-Find Cluster Graph
  const humanKols = kols.filter((k) => k.verdict === 'human_kol').length;
  const suspectKols = kols.filter((k) => k.verdict === 'suspect').length;
  const botKols = kols.filter((k) => k.verdict === 'bot').length;
  const manualTrusted = kols.filter((k) => k.manualOverride === 'trusted').length;
  const manualBots = kols.filter((k) => k.manualOverride === 'bot').length;
  const collapsedClusterPairs = clusters.filter((c) => c.collapsed).length;

  // 3. Sources Attribution
  const enabledSources = hunterSources.filter((s) => s.enabled);
  const errorSources = enabledSources.filter((s) => s.status === 'error');
  const totalDiscoveredCas = hunterSources.reduce((s, h) => s + h.discoveredCasCount, 0);

  const sources: SourceFlowMetric[] = hunterSources.map((s) => {
    const matchingToks = tokens.filter((t) => matchTokenSourceToHunterKind(t.source, s.kind));
    return {
      id: s.id,
      label: s.label,
      kind: s.kind,
      status: s.status,
      enabled: s.enabled,
      discoveredKolsCount: s.discoveredKolsCount,
      discoveredCasCount: s.discoveredCasCount,
      monitoredTokensNow: matchingToks.length,
      matchedTokensNow: matchingToks.filter((t) => t.gates.overallStatus === 'matched').length,
    };
  });

  // 4. Env & Persistence Footprint + Structural Risk Audit
  const gmgnApiKeyConfigured = hasGmgnApiKey();
  const geminiApiKeyConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
  const xSearchApiConfigured = Boolean(
    process.env.MONID_API_KEY?.trim() ||
      process.env.APIFY_API_TOKEN?.trim() ||
      process.env.TWITTERAPI_IO_KEY?.trim() ||
      process.env.X_BEARER_TOKEN?.trim()
  );

  const trackedFiles = [
    'paper_trades.json',
    'cai_state.json',
    'live_ca_index_state.json',
    'hunter_sources.json',
  ];
  const localFiles = trackedFiles.map((name) => {
    const p = path.join(dataDir, name);
    try {
      if (fs.existsSync(p)) {
        const stat = fs.statSync(p);
        return { name, exists: true, sizeKb: Number((stat.size / 1024).toFixed(1)) };
      }
    } catch {
      // Ignore stat error
    }
    return { name, exists: false, sizeKb: 0 };
  });

  const gmgnCoveragePct =
    totalMonitored > 0 ? Math.round((gmgnHydratedCount / totalMonitored) * 100) : 0;
  const engagementCoveragePct =
    totalMonitored > 0 ? Math.round((engagementLoadedCount / totalMonitored) * 100) : 0;
  const numericTweetHydrationPct =
    tokensWithNumericTweetCount > 0
      ? Math.round((engagementLoadedCount / tokensWithNumericTweetCount) * 100)
      : 100;

  const structuralRisks: string[] = [];

  if (!gmgnApiKeyConfigured) {
    structuralRisks.push(
      'Thiếu GMGN_API_KEY nên 2 nguồn săn GMGN đang tắt và CAI bị thiếu 3 biến đầu vào quan trọng (Smart Money, Bundler %, KOL GMGN).'
    );
  } else if (totalMonitored >= 8 && gmgnCoveragePct < 45) {
    structuralRisks.push(
      `Độ phủ dữ liệu GMGN trên các CA đang theo dõi mới đạt ${gmgnCoveragePct}% (do server giới hạn 2 lookup GMGN mới / chu kỳ 15s và cache 5 phút), có thể làm một số kèo vào CAI thiếu chỉ số Bundler/Smart Money lúc mở.`
    );
  }

  if (tokensWithNumericTweetCount >= 3 && numericTweetHydrationPct < 75) {
    structuralRisks.push(
      `FxTwitter/VxTwitter mới tải được ${engagementLoadedCount}/${tokensWithNumericTweetCount} CA có link bài đăng X (/status/) (${numericTweetHydrationPct}%). Kiểm tra tốc độ mạng hoặc giới hạn truy vấn.`
    );
  }

  if (totalMonitored >= 5 && profileOnlyPendingCount >= Math.ceil(totalMonitored * 0.35)) {
    const statusReadPctText =
      tokensWithNumericTweetCount > 0
        ? `các link /status/ hiện đã tải ${numericTweetHydrationPct}% (${engagementLoadedCount}/${tokensWithNumericTweetCount})`
        : 'hiện chưa có link /status/ nào';
    const xKeyHint = !xSearchApiConfigured
      ? ' Có thể gắn APIFY_API_TOKEN (hoặc TWITTERAPI_IO_KEY) để săn trực tiếp bài đăng /status/ theo CA.'
      : '';
    structuralRisks.push(
      `Cổng 5 đang có ${profileOnlyPendingCount}/${totalMonitored} CA chờ vì nguồn săn (GMGN / DexScreener) chỉ gắn link trang cá nhân X (x.com/handle) mà chưa có link bài đăng /status/<id> để FxTwitter/VxTwitter đọc tương tác (${statusReadPctText}).${xKeyHint}`
    );
  }

  if (totalMonitored >= 5 && holdersPending >= Math.ceil(totalMonitored * 0.35)) {
    structuralRisks.push(
      `Cổng 3 (Holders) đang có ${holdersPending}/${totalMonitored} CA chờ dữ liệu on-chain (GeckoTerminal / RugCheck / GMGN).`
    );
  }

  if (kols.length >= 10 && botKols / kols.length >= 0.35) {
    structuralRisks.push(
      `Tỷ lệ tài khoản Bot trong mạng lưới KOL đang cao (${botKols}/${kols.length} · ${Math.round((botKols / kols.length) * 100)}%) — chứng tỏ nguồn săn public đang lẫn nhiều relay/bot và bộ lọc Anti-Bot đang phải gánh lọc.`
    );
  }

  if (process.env.RENDER) {
    structuralRisks.push(
      'Đang chạy trên Render: Paper Trading và Sổ Kèo CAI Đã Gọi đã đồng bộ Firebase Firestore; riêng dữ liệu tạm .data/live_ca_index_state.json lưu cục bộ và mô hình CAI tự học lại tức thời từ lịch sử Paper Trading đã khôi phục.'
    );
  }

  if (!geminiApiKeyConfigured) {
    structuralRisks.push(
      'Chưa cấu hình GEMINI_API_KEY trên máy chủ nên các phân tích định lượng chạy cục bộ 100%, chưa bật lớp tổng hợp ngôn ngữ tự nhiên bằng Gemini.'
    );
  }

  // 5. Build 6-Layer Pipeline Stage Map
  const caiPickedLive = cai?.liveCandidates.filter((c) => c.evaluation.verdict === 'cai_call').length ?? 0;

  const stages: PipelineStageMetric[] = [
    {
      id: 'layer_1_hunter',
      order: 1,
      name: 'Săn KOL & CA đa nguồn',
      modulePath: 'server/hunter.ts',
      cadence: '30 giây / vòng (GMGN 2p · Apify 30p)',
      summary: 'Quét GMGN (2p/vòng chống 429), DexScreener, GeckoTerminal, Telegram & Apify (30p/vòng kèm bắn tỉa bài /status/ cho kèo 4/5); chỉ nhận CA đúng khung MC.',
      inputCount: enabledSources.length,
      outputCount: totalDiscoveredCas,
      health: errorSources.length > 0 ? 'degraded' : enabledSources.length === 0 ? 'bottleneck' : 'active',
      note: `${enabledSources.length}/${hunterSources.length} nguồn đang bật · ${errorSources.length} lỗi`,
    },
    {
      id: 'layer_2_antibot_cluster',
      order: 2,
      name: 'Chống thao túng & Gom cụm Union-Find',
      modulePath: 'server/rollingIndex.ts · evaluator.ts',
      cadence: 'Tức thời khi nhận call',
      summary: 'Cửa sổ trượt 90p phân loại Co-blast ≤5p vs Độc lập ≥15p, gộp cụm ≥3 lần co-blast và chấm điểm Bot 0–100.',
      inputCount: kols.length,
      outputCount: humanKols,
      health: botKols > humanKols && kols.length >= 10 ? 'bottleneck' : 'active',
      note: `${humanKols} KOL thật · ${suspectKols} nghi ngờ · ${botKols} bot · ${collapsedClusterPairs} cụm co-blast`,
    },
    {
      id: 'layer_3_radar_gates',
      order: 3,
      name: 'Hydrate & 5 Cổng lọc Radar',
      modulePath: 'server.ts · liveFetcher.ts · gmgn.ts',
      cadence: '15 giây / vòng',
      summary: 'Cập nhật giá/MC DexScreener, xóa CA vượt khung MC, lấy Holders/Risk/GMGN/FxTwitter rồi chấm 5 cổng độc lập.',
      inputCount: totalMonitored,
      outputCount: matched,
      health:
        totalMonitored > 0 && pending > totalMonitored * 0.45
          ? 'bottleneck'
          : 'active',
      note: `${matched} đạt 5/5 · ${partial} gần đạt · ${pending} chờ dữ liệu · ${rejected} loại`,
    },
    {
      id: 'layer_4_paper_trader',
      order: 4,
      name: 'Kiểm thử Paper Trading & Backfill OHLCV',
      modulePath: 'server/paperTrader.ts',
      cadence: '5 giây / vòng',
      summary: `Mở lệnh theo chế độ ${paper.config.triggerMode === 'five_gates' ? '5/5 Radar' : 'All Alerts'}, Smart Re-entry (1h TP / 6h SL mở khóa sớm sau 60p), check đỉnh/đáy nến GeckoTerminal.`,
      inputCount: paper.stats.totalTrades,
      outputCount: paper.stats.closedTrades,
      health: paper.config.enabled ? 'active' : 'bottleneck',
      note: `${paper.stats.openTrades} đang mở · ${paper.stats.closedTrades} đã đóng (${paper.stats.tpHits} TP / ${paper.stats.slHits} SL)`,
    },
    {
      id: 'layer_5_cai_brain',
      order: 5,
      name: 'Bộ não CAI Tự học 2D & Tinh chọn Kèo',
      modulePath: 'server/caiEngine.ts · forensics.ts',
      cadence: 'Real-time + tự học khi đóng lệnh',
      summary: `Empirical Bayes 7 chiều 1D + Top 2 tổ hợp 2D, lọc hậu 5 cổng ở ngưỡng ≥ ${cai?.config.minScore ?? 52} điểm.`,
      inputCount: matched,
      outputCount: caiPickedLive,
      health: cai?.config.enabled ? 'active' : 'bottleneck',
      note: `v${cai?.modelVersion ?? 0} (${cai?.trainedTradesCount ?? 0} lệnh học) · ${caiPickedLive}/${matched} kèo 5/5 được CAI chọn`,
    },
    {
      id: 'layer_6_observer_storage',
      order: 6,
      name: 'Cố vấn AI, WebSocket & Lưu trữ Lai',
      modulePath: 'server/observer.ts · src/utils/firebase.ts',
      cadence: 'Real-time /ws + Firestore sync',
      summary: 'Đẩy snapshot qua WebSocket /ws, lưu đĩa .data/*.json và đồng bộ Paper Trading + Criteria lên Firestore.',
      inputCount: localFiles.filter((f) => f.exists).length,
      outputCount: localFiles.length,
      health: structuralRisks.length >= 3 ? 'bottleneck' : 'active',
      note: `${localFiles.filter((f) => f.exists).length}/${localFiles.length} file .data · Gemini ${geminiApiKeyConfigured ? 'Bật' : 'Chưa gắn key'}`,
    },
  ];

  return {
    generatedAt: new Date().toISOString(),
    stages,
    tokenFunnel: {
      totalMonitored,
      matched,
      partial,
      pending,
      rejected,
      gmgnHydratedCount,
      gmgnCoveragePct,
      engagementLoadedCount,
      engagementCoveragePct,
      gates,
      topFailReasons,
    },
    kolAndClusterGraph: {
      totalKols: kols.length,
      humanKols,
      suspectKols,
      botKols,
      manualTrusted,
      manualBots,
      totalClusterPairs: clusters.length,
      collapsedClusterPairs,
      signalTiers: {
        independentConfirmation,
        borderline,
        coBlast,
        singleAccount,
      },
    },
    sources,
    persistenceAndEnv: {
      gmgnApiKeyConfigured,
      geminiApiKeyConfigured,
      xSearchApiConfigured,
      webhookConfigured,
      localFiles,
      structuralRisks,
    },
  };
}

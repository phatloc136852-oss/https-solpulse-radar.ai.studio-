import fs from 'node:fs';
import path from 'node:path';
import type {
  CoordinatedClusterPair,
  FilterCriteria,
  GateFunnelStat,
  KolHunterSource,
  KolProfile,
  MonitoredToken,
  PaperTradeSnapshot,
  PipelineStageMetric,
  SourceFlowMetric,
  SupabaseRuntimeStatus,
  SystemArchitectureSnapshot,
} from '../src/shared/types.ts';
import { hasGmgnApiKey } from './gmgn.ts';
import { getMonidQuotaStats } from './monid.ts';

export interface ArchitectureInspectionInput {
  tokens: MonitoredToken[];
  kols: KolProfile[];
  clusters: CoordinatedClusterPair[];
  hunterSources: KolHunterSource[];
  criteria: FilterCriteria;
  paper: PaperTradeSnapshot;
  supabaseStatus?: SupabaseRuntimeStatus;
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
  if (source === 'hunter_x') return kind === 'x_search_api' || kind === 'apify_x_sniper';
  if (source === 'hunter_reddit') return kind === 'reddit_feed';
  if (source === 'hunter_fomo') return kind === 'fomo_feed';
  if (source === 'hunter_larpcheck') return kind === 'larpcheck_feed';
  if (source === 'hunter_socialscan') return kind === 'socialscan_trending';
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
    supabaseStatus,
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
  let gmgnEligibleCount = 0;
  let gmgnEligibleHydratedCount = 0;
  let gmgnEligibleBundlerMissingCount = 0;
  let engagementLoadedCount = 0;
  let tokensWithNumericTweetCount = 0;
  let profileOnlyPendingCount = 0;
  const priorityMcMin = criteria.mcMin >= 100_000 ? 85_000 : criteria.mcMin;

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

    const hasGmgnSm =
      tok.gmgnSmartDegenCount !== null && tok.gmgnSmartDegenCount !== undefined;
    if (hasGmgnSm) {
      gmgnHydratedCount += 1;
    }
    const isGmgnEligible =
      tok.source === 'manual' ||
      (tok.liveMc !== null && tok.liveMc >= priorityMcMin && tok.liveMc <= criteria.mcMax * 1.15);
    if (isGmgnEligible) {
      gmgnEligibleCount += 1;
      if (hasGmgnSm) gmgnEligibleHydratedCount += 1;
      const hasBundler =
        (typeof tok.gmgnBundlerRate === 'number' && Number.isFinite(tok.gmgnBundlerRate)) ||
        (typeof tok.socialscan?.holders?.bundlerPct === 'number' &&
          Number.isFinite(tok.socialscan.holders.bundlerPct));
      if (!hasBundler) gmgnEligibleBundlerMissingCount += 1;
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
      label: 'Cổng 3 · Holders & GMGN',
      ruleText: `≥ ${criteria.minHolders.toLocaleString('en-US')} H · Top10 ≤ ${criteria.maxTop10Pct ?? 25}% · SM ≥ ${criteria.minSmartMoney ?? 0} · gKOL ≥ ${criteria.minGmgnKol ?? 0}`,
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
  const xSearchApiConfigured = Boolean(
    process.env.MONID_API_KEY?.trim() ||
      process.env.APIFY_API_TOKEN?.trim() ||
      process.env.TWITTERAPI_IO_KEY?.trim() ||
      process.env.X_BEARER_TOKEN?.trim()
  );

  const trackedFiles = [
    'paper_trades_standard.json',
    'paper_trades_sandbox.json',
    'live_ca_index_state.json',
    'hunter_sources.json',
    'monid_budget.json',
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
    gmgnEligibleCount > 0
      ? Math.round((gmgnEligibleHydratedCount / gmgnEligibleCount) * 100)
      : totalMonitored > 0
        ? Math.round((gmgnHydratedCount / totalMonitored) * 100)
        : 0;
  const engagementCoveragePct =
    totalMonitored > 0 ? Math.round((engagementLoadedCount / totalMonitored) * 100) : 0;
  const numericTweetHydrationPct =
    tokensWithNumericTweetCount > 0
      ? Math.round((engagementLoadedCount / tokensWithNumericTweetCount) * 100)
      : 100;

  const structuralRisks: string[] = [];

  if (!gmgnApiKeyConfigured) {
    structuralRisks.push(
      'Thiếu GMGN_API_KEY nên 2 nguồn săn GMGN đang tắt và Cổng 3 thiếu chỉ số Smart Money / Bundler % / KOL GMGN.'
    );
  } else if (gmgnEligibleCount >= 5 && gmgnCoveragePct < 45) {
    const bundlerHint =
      gmgnEligibleBundlerMissingCount > 0
        ? `Bundler (chưa có cả GMGN lẫn SocialScan: ${gmgnEligibleBundlerMissingCount}/${gmgnEligibleCount}) / Smart Money`
        : 'Smart Money / gKOL (Bundler đã được SocialScan bù dự phòng)';
    structuralRisks.push(
      `Độ phủ GMGN trong vùng MC ưu tiên đạt ${gmgnCoveragePct}% (${gmgnEligibleHydratedCount}/${gmgnEligibleCount} CA; server giới hạn 3 lookup GMGN mới / chu kỳ 30s và cache 8 phút để né lỗi 429), có thể làm một số kèo vào kiểm thử thiếu ${bundlerHint} lúc mở.`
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
      ? ' Có thể gắn MONID_API_KEY (hoặc APIFY_API_TOKEN) để săn trực tiếp bài đăng /status/ theo CA.'
      : '';
    structuralRisks.push(
      `Cổng 5 đang có ${profileOnlyPendingCount}/${totalMonitored} CA chờ vì nguồn săn (GMGN / DexScreener) chỉ gắn link trang cá nhân X (x.com/handle) mà chưa có link bài đăng /status/<id> để FxTwitter/VxTwitter đọc tương tác (${statusReadPctText}).${xKeyHint}`
    );
  }

  if (totalMonitored >= 5 && holdersPending >= Math.ceil(totalMonitored * 0.35)) {
    structuralRisks.push(
      `Cổng 3 (Holders & GMGN) đang có ${holdersPending}/${totalMonitored} CA chờ dữ liệu on-chain (GeckoTerminal / RugCheck / GMGN).`
    );
  }

  const monidQuota = getMonidQuotaStats();
  if (monidQuota.hasKey && (monidQuota.dailyExhausted || monidQuota.inCooldown || monidQuota.error429Today > 0)) {
    const monidStateNote = monidQuota.dailyExhausted
      ? 'đã chạm trần ngày, tự mở lại khi sang ngày UTC mới'
      : monidQuota.inCooldown
        ? `đang tạm nghỉ ${monidQuota.cooldownRemainingSec}s do HTTP 429`
        : `đã ghi nhận ${monidQuota.error429Today} lần 429 hôm nay`;
    structuralRisks.push(
      `Monid SFT X Search (${monidQuota.callsToday}/${monidQuota.dailyBudget}/ngày · ${monidQuota.callsInHour}/${monidQuota.hourlyBudget}/h · 429: ${monidQuota.error429Today}) ${monidStateNote}.`
    );
  }

  if (kols.length >= 10 && botKols / kols.length >= 0.35) {
    structuralRisks.push(
      `Tỷ lệ tài khoản Bot trong mạng lưới KOL đang cao (${botKols}/${kols.length} · ${Math.round((botKols / kols.length) * 100)}%) — chứng tỏ nguồn săn public đang lẫn nhiều relay/bot và bộ lọc Anti-Bot đang phải gánh lọc.`
    );
  }

  if (!supabaseStatus?.schemaReady) {
    structuralRisks.push(
      supabaseStatus?.configured
        ? `Supabase đang gắn URL (${supabaseStatus.urlHost ?? 'Postgres'}) nhưng chưa đủ bảng: ${supabaseStatus.lastError ?? 'Chạy sql/schema.sql trong Supabase SQL Editor'}. Hiện đang dự phòng lưu cục bộ .data/*.json.`
        : 'Chưa cấu hình SUPABASE_URL & SUPABASE_SERVICE_ROLE_KEY nên SV2 đang chạy chế độ tạm (.data/*.json) và sẽ mất dữ liệu khi container restart.'
    );
  }

  // 5. Build 5-Layer Pipeline Stage Map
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
      modulePath: 'server/ingest/pipeline.ts · liveFetcher.ts · gmgn.ts',
      cadence: '30 giây / vòng',
      summary: 'Cập nhật giá/MC DexScreener, xóa CA vượt khung MC, lấy Holders/Risk/GMGN/FxTwitter rồi chấm 5 cổng độc lập & chống trùng alert 30p.',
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
      name: 'Dual-Strategy Engine (Standard + Sandbox)',
      modulePath: 'server/engine/strategyManager.ts · paperTrader.ts',
      cadence: '5 giây / vòng + checkpoint 3p',
      summary: `Chạy song song Standard Benchmark (TP20/SL10 cố định) & Sandbox (${paper.config.triggerMode === 'five_gates' ? '5/5 Radar' : 'All Alerts'}), kèm chốt chặn an toàn (chống xả, LP mỏng, Bundler >25%).`,
      inputCount: paper.stats.totalTrades,
      outputCount: paper.stats.closedTrades,
      health: paper.config.enabled ? 'active' : 'bottleneck',
      note: `Sandbox ${paper.stats.openTrades} mở (${paper.stats.tpHits} TP / ${paper.stats.slHits} SL) · Benchmark ${paper.standard?.stats.closedTrades ?? 0} đã đóng`,
    },
    {
      id: 'layer_5_observer_storage',
      order: 5,
      name: 'WsGateway, Supabase Postgres & Chẩn đoán Định lượng',
      modulePath: 'server/api/wsGateway.ts · db/repository.ts · forensics.ts',
      cadence: 'Real-time /ws?since= + Supabase DB',
      summary: 'Đẩy delta/catch-up qua WsGateway, lưu bền vững 9 bảng Supabase (hoặc .data/*.json dự phòng), phân tích MFE/MAE & tổ hợp 2D thuần toán học.',
      inputCount: localFiles.filter((f) => f.exists).length,
      outputCount: localFiles.length,
      health: !supabaseStatus?.schemaReady ? 'bottleneck' : 'active',
      note: `${supabaseStatus?.schemaReady ? 'Supabase Postgres OK' : 'Chế độ tạm .data'} · Định lượng 100%`,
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
      xSearchApiConfigured,
      webhookConfigured,
      localFiles,
      structuralRisks,
    },
  };
}

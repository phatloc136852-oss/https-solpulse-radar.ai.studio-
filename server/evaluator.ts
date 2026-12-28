import type {
  BotVerdict,
  FilterCriteria,
  GateCheckResult,
  KolProfile,
  MonitoredToken,
} from '../src/shared/types.ts';

function formatShortUsd(val: number): string {
  if (val >= 1_000_000) return `$${(val / 1_000_000).toFixed(2)}M`;
  if (val >= 1_000) return `$${(val / 1_000).toFixed(1)}K`;
  return `$${val.toFixed(0)}`;
}

export function formatShortAge(minutes: number): string {
  if (minutes < 60) return `${Math.round(minutes)}p`;
  if (minutes < 1440) return `${(minutes / 60).toFixed(1)}h`;
  return `${(minutes / 1440).toFixed(1)}d`;
}

export function evaluateKolBotScore(
  profile: KolProfile,
  minFollowers: number
): KolProfile {
  if (profile.manualOverride === 'trusted') {
    return {
      ...profile,
      botScore: 5,
      verdict: 'human_kol',
      botReasons: ['Đã xác minh thủ công là KOL thật'],
    };
  }
  if (profile.manualOverride === 'bot') {
    return {
      ...profile,
      botScore: 100,
      verdict: 'bot',
      botReasons: ['Đã đánh dấu thủ công là tài khoản Bot'],
    };
  }

  let score = 15;
  const reasons: string[] = [];

  // 1. Cadence / spam frequency from call log
  if (profile.callsInLog >= 30) {
    score += 45;
    reasons.push(`Spam tần suất cao (${profile.callsInLog} bài trong 1 lượt quét)`);
  } else if (profile.callsInLog >= 15) {
    score += 22;
    reasons.push(`Tần suất gọi cao (${profile.callsInLog} bài)`);
  }

  if (profile.avgCallIntervalMinutes !== null && profile.avgCallIntervalMinutes < 5 && profile.callsInLog >= 5) {
    score += 20;
    reasons.push(`Nhịp đăng tự động (${profile.avgCallIntervalMinutes.toFixed(1)}p/bài)`);
  }

  if (profile.clusteredWith.length > 0) {
    score += 18;
    const peers = profile.clusteredWith.slice(0, 3).map((p) => `@${p}`).join(', ');
    reasons.push(`Hay co-blast cùng khung ≤5p với ${peers}`);
  }

  // 2. Handle & bio heuristics
  const handleLower = profile.handle.toLowerCase();
  const bioLower = profile.description.toLowerCase();
  if (/(relay|bot|alert|scanner|signalbot|monitor|tracker)/i.test(handleLower)) {
    score += 30;
    reasons.push('Tên tài khoản mang dấu hiệu bot/relay');
  }
  if (/(automated|bot|relay|mirror|aggregator)/i.test(bioLower)) {
    score += 25;
    reasons.push('Bio mô tả tài khoản tự động');
  }

  // 3. Follower & KOL scale check (must have a verified X profile with real followers to be human_kol)
  if (profile.followers === null || !Number.isFinite(profile.followers)) {
    score += 25;
    reasons.push('Chưa xác minh được hồ sơ X / không có dữ liệu followers');
  } else if (profile.followers <= 0) {
    score += 45;
    reasons.push('Tài khoản X có 0 người theo dõi');
  } else {
    if (profile.followers < 300) {
      score += 35;
      reasons.push(`Ít người theo dõi (${profile.followers})`);
    } else if (profile.followers < minFollowers) {
      score += 22;
      reasons.push(`Chưa đạt ngưỡng KOL (${profile.followers} < ${minFollowers})`);
    } else if (profile.followers >= 10000) {
      score -= 15;
    } else if (profile.followers >= 3000) {
      score -= 8;
    }

    if (profile.following !== null && profile.following > 1500 && profile.followers < profile.following * 0.6) {
      score += 18;
      reasons.push('Tỷ lệ Following/Follower bất thường');
    }
  }

  // 4. Account age
  if (profile.joinedAt) {
    const joinedMs = Date.parse(profile.joinedAt);
    if (Number.isFinite(joinedMs)) {
      const accountAgeDays = (Date.now() - joinedMs) / 86_400_000;
      if (accountAgeDays < 45) {
        score += 18;
        reasons.push(`Tài khoản mới tạo (${Math.round(accountAgeDays)} ngày)`);
      }
    }
  }

  if (profile.verified) {
    score -= 5;
  }

  const bounded = Math.max(0, Math.min(100, Math.round(score)));
  let verdict: BotVerdict = 'human_kol';
  if (bounded >= 60) {
    verdict = 'bot';
  } else if (bounded >= 35) {
    verdict = 'suspect';
  }

  const requiredFollowers = Math.max(300, minFollowers);
  if (
    verdict === 'human_kol' &&
    (profile.followers === null || !Number.isFinite(profile.followers) || profile.followers < requiredFollowers)
  ) {
    verdict = 'suspect';
    if (!reasons.some((r) => r.includes('ngưỡng') || r.includes('hồ sơ X'))) {
      reasons.push(
        profile.followers === null
          ? 'Chưa có hồ sơ X / followers xác minh'
          : `Chưa đạt ngưỡng KOL (${profile.followers} < ${requiredFollowers})`
      );
    }
  }

  if (reasons.length === 0) {
    reasons.push(
      profile.followers !== null
        ? `Hoạt động tự nhiên · ${profile.followers.toLocaleString('en-US')} followers`
        : 'Chưa xác minh được hồ sơ X'
    );
  }

  return {
    ...profile,
    botScore: bounded,
    verdict,
    botReasons: reasons,
  };
}

export interface ArchivedCallRoi {
  mint: string;
  symbol: string;
  mcAtCall: number;
  lastLiveMc: number;
}

export function computeKolPerformance(
  profile: KolProfile,
  tokens: Iterable<MonitoredToken>,
  archivedByHandle?: Map<string, Map<string, ArchivedCallRoi>>
): KolProfile {
  let callsTotal = 0;
  const uniqueTokens = new Set<string>();
  let trackedCallsWithMc = 0;
  let winningCalls = 0;
  let x2Calls = 0;
  let multSum = 0;
  let bestMultiplier: number | null = null;
  let bestSymbol: string | null = null;

  const seenMints = new Set<string>();

  for (const tok of tokens) {
    const matchingCalls = tok.calls.filter(
      (c) => c.handle.toLowerCase() === profile.handle.toLowerCase()
    );
    if (matchingCalls.length === 0) continue;

    seenMints.add(tok.mint);
    uniqueTokens.add(tok.mint);
    callsTotal += matchingCalls.length;

    // Best/earliest valid call MC for this KOL on this token (>= $500 excludes placeholder/missing log values)
    let bestCallMc: number | null = null;
    for (const c of matchingCalls) {
      const entryMc = c.mcAtCall ?? tok.logMc;
      if (entryMc !== null && entryMc >= 500) {
        if (bestCallMc === null || entryMc < bestCallMc) {
          bestCallMc = entryMc;
        }
      }
    }

    if (bestCallMc !== null && bestCallMc >= 500 && tok.liveMc !== null && tok.liveMc > 0) {
      const mult = tok.liveMc / bestCallMc;
      if (Number.isFinite(mult) && mult > 0) {
        trackedCallsWithMc += 1;
        multSum += mult;
        if (mult >= 1.25) winningCalls += 1;
        if (mult >= 2.0) x2Calls += 1;
        if (bestMultiplier === null || mult > bestMultiplier) {
          bestMultiplier = Number(mult.toFixed(2));
          bestSymbol = tok.symbol;
        }
      }
    }
  }

  const archived = archivedByHandle?.get(profile.handle.toLowerCase());
  if (archived) {
    for (const [mint, rec] of archived.entries()) {
      if (seenMints.has(mint)) continue;
      uniqueTokens.add(mint);
      callsTotal += 1;
      if (rec.mcAtCall >= 500 && rec.lastLiveMc > 0) {
        const mult = rec.lastLiveMc / rec.mcAtCall;
        if (Number.isFinite(mult) && mult > 0) {
          trackedCallsWithMc += 1;
          multSum += mult;
          if (mult >= 1.25) winningCalls += 1;
          if (mult >= 2.0) x2Calls += 1;
          if (bestMultiplier === null || mult > bestMultiplier) {
            bestMultiplier = Number(mult.toFixed(2));
            bestSymbol = rec.symbol;
          }
        }
      }
    }
  }

  return {
    ...profile,
    callsInLog: Math.max(profile.callsInLog, callsTotal),
    uniqueTokensCalled: Math.max(profile.uniqueTokensCalled, uniqueTokens.size),
    trackedCallsWithMc,
    winningCalls,
    x2Calls,
    winRatePct:
      trackedCallsWithMc > 0 ? Math.round((winningCalls / trackedCallsWithMc) * 100) : null,
    avgMultiplier:
      trackedCallsWithMc > 0 ? Number((multSum / trackedCallsWithMc).toFixed(2)) : null,
    bestMultiplier,
    bestSymbol,
  };
}

export function evaluateTokenGates(
  token: MonitoredToken,
  kolMap: Map<string, KolProfile>,
  criteria: FilterCriteria,
  requireGmgnOnChain = false
): MonitoredToken {
  const failReasons: string[] = [];

  // Recompute liveAgeMinutes if pairCreatedAt is available
  let liveAgeMinutes = token.liveAgeMinutes;
  if (token.pairCreatedAt !== null) {
    liveAgeMinutes = Math.max(0, (Date.now() - token.pairCreatedAt) / 60_000);
  }

  // Gate 1: Market Cap ($100K - $170K)
  let mcPass: boolean | null = null;
  if (token.liveMc !== null) {
    mcPass = token.liveMc >= criteria.mcMin && token.liveMc <= criteria.mcMax;
    if (!mcPass) {
      if (token.liveMc < criteria.mcMin) {
        failReasons.push(`MC ${formatShortUsd(token.liveMc)} < ${formatShortUsd(criteria.mcMin)}`);
      } else {
        failReasons.push(`MC ${formatShortUsd(token.liveMc)} > ${formatShortUsd(criteria.mcMax)}`);
      }
    }
  }

  // Gate 2: Age (6h - 7 days)
  let agePass: boolean | null = null;
  if (liveAgeMinutes !== null) {
    agePass = liveAgeMinutes >= criteria.ageMinMinutes && liveAgeMinutes <= criteria.ageMaxMinutes;
    if (!agePass) {
      if (liveAgeMinutes < criteria.ageMinMinutes) {
        failReasons.push(`Tuổi ${formatShortAge(liveAgeMinutes)} < ${formatShortAge(criteria.ageMinMinutes)}`);
      } else {
        failReasons.push(`Tuổi ${formatShortAge(liveAgeMinutes)} > ${formatShortAge(criteria.ageMaxMinutes)}`);
      }
    }
  }

  // Gate 3: Holders + Top 10 <= maxTop10Pct + GMGN Smart Money & KOL counts
  let holdersPass: boolean | null = null;
  const maxTop10 = Math.max(1, Math.min(100, criteria.maxTop10Pct ?? 25));
  const minSm = Math.max(0, criteria.minSmartMoney ?? 0);
  const minGKol = Math.max(0, criteria.minGmgnKol ?? 0);
  const smCount = token.gmgnSmartDegenCount ?? null;
  const gKolCount = token.gmgnRenownedCount ?? null;
  const gate3Fails: string[] = [];

  if (token.holders !== null && token.holders < criteria.minHolders) {
    gate3Fails.push(`Holders ${token.holders} < ${criteria.minHolders}`);
  }
  if (token.top10Pct !== null && token.top10Pct > maxTop10) {
    gate3Fails.push(`Top 10 ${token.top10Pct}% > ${maxTop10}%`);
  }
  if (minSm > 0 && smCount !== null && smCount < minSm) {
    gate3Fails.push(`Smart Money ${smCount} < ${minSm}`);
  }
  if (minGKol > 0 && gKolCount !== null && gKolCount < minGKol) {
    gate3Fails.push(`KOL GMGN ${gKolCount} < ${minGKol}`);
  }

  if (gate3Fails.length > 0) {
    holdersPass = false;
    failReasons.push(...gate3Fails);
  } else if (token.holders === null || token.top10Pct === null) {
    holdersPass = null;
  } else if (
    requireGmgnOnChain &&
    ((minSm > 0 && smCount === null) || (minGKol > 0 && gKolCount === null))
  ) {
    holdersPass = null;
  } else {
    holdersPass = true;
  }

  // Gate 4: Non-Bot X Caller (and meets minFollowers if profile loaded)
  let nonBotPass: boolean | null = null;
  const cleanSym = token.symbol.replace(/[^a-z0-9]/gi, '').toLowerCase();
  const isProjectPlaceholderCall = (call: MonitoredToken['calls'][number]): boolean => {
    if (
      call.logVerdict === 'token_social_profile' ||
      call.logVerdict === 'reddit_post' ||
      call.logVerdict === 'fomo_trending' ||
      call.logVerdict === 'larpcheck_feed' ||
      call.logVerdict === 'socialscan_trending'
    ) {
      return true;
    }
    if (/^\d+$/.test(call.tweetId)) return false;
    const lower = call.handle.replace(/^@/, '').trim().toLowerCase();
    if (
      lower.startsWith('rd_') ||
      lower === 'fomotrending' ||
      lower === 'larpcheckfeed' ||
      lower === 'webradar'
    ) {
      return true;
    }
    const cleanHandle = lower.replace(/[^a-z0-9]/g, '');
    if (cleanSym.length >= 3 && cleanHandle.includes(cleanSym)) return true;
    return /(?:_onsol|onsol|official|token|coin|memesol|solana)$/i.test(lower);
  };

  const kolCandidateCalls = token.calls.filter((c) => !isProjectPlaceholderCall(c));
  const nonBotCalls = kolCandidateCalls.filter((call) => {
    const kol = kolMap.get(call.handle);
    if (!kol) return true;
    if (criteria.excludeBots && kol.verdict === 'bot') return false;
    if (kol.manualOverride !== 'trusted' && kol.followers !== null && kol.followers < criteria.minFollowers) {
      return false;
    }
    return true;
  });

  if (token.calls.length === 0 || kolCandidateCalls.length === 0) {
    nonBotPass = null;
  } else {
    const anyKolLoaded = kolCandidateCalls.some((c) => kolMap.has(c.handle));
    if (!anyKolLoaded) {
      nonBotPass = null;
    } else if (nonBotCalls.length > 0) {
      nonBotPass = true;
    } else {
      nonBotPass = false;
      const callersDesc = [...new Set(kolCandidateCalls.map((c) => `@${c.handle}`))].slice(0, 2).join(', ');
      failReasons.push(`Nguồn gọi là bot hoặc chưa đạt KOL (${callersDesc})`);
    }
  }

  // Gate 5: X Post Engagement on non-bot call posts (only numeric /status/<tweetId> calls carry post metrics)
  let engagementPass: boolean | null = null;
  const candidateCallsForEngagement = nonBotCalls.length > 0 ? nonBotCalls : token.calls;
  const numericCallsForEngagement = candidateCallsForEngagement.filter((c) =>
    /^\d+$/.test(c.tweetId)
  );

  if (numericCallsForEngagement.length === 0) {
    engagementPass = null;
  } else {
    const loadedCalls = numericCallsForEngagement.filter((c) => c.engagementLoaded);
    if (loadedCalls.length === 0) {
      engagementPass = null;
    } else {
      const passingEngagement = loadedCalls.some((c) => {
        const interactions = c.totalInteractions ?? 0;
        const viewsOk = c.views === null ? true : c.views >= criteria.minViews;
        return interactions >= criteria.minInteractions && viewsOk;
      });
      if (passingEngagement) {
        engagementPass = true;
      } else {
        // If there are still unloaded numeric tweet calls, stay pending; otherwise fail
        const hasPendingNumericCalls = numericCallsForEngagement.some(
          (c) => !c.engagementLoaded
        );
        if (hasPendingNumericCalls) {
          engagementPass = null;
        } else {
          engagementPass = false;
          const bestInt = Math.max(...loadedCalls.map((c) => c.totalInteractions ?? 0));
          failReasons.push(`Tương tác bài X thấp (${bestInt} < ${criteria.minInteractions})`);
        }
      }
    }
  }

  const checks = [mcPass, agePass, holdersPass, nonBotPass, engagementPass];
  const passCount = checks.filter((v) => v === true).length;
  const failCount = checks.filter((v) => v === false).length;
  const nullCount = checks.filter((v) => v === null).length;

  let overallStatus: GateCheckResult['overallStatus'] = 'rejected';
  if (passCount === 5) {
    overallStatus = 'matched';
  } else if (failCount === 0 && nullCount > 0) {
    overallStatus = 'pending';
  } else if (failCount === 1 && passCount >= 3) {
    overallStatus = 'partial';
  } else {
    overallStatus = 'rejected';
  }

  // Pick best caller (prioritize real non-bot X KOL over synthetic feed placeholders)
  let bestCaller = token.bestCaller;
  if (token.calls.length > 0) {
    const sorted = [...token.calls].sort((a, b) => {
      const aPlaceholder = isProjectPlaceholderCall(a) ? 1 : 0;
      const bPlaceholder = isProjectPlaceholderCall(b) ? 1 : 0;
      if (aPlaceholder !== bPlaceholder) return aPlaceholder - bPlaceholder;
      const ka = kolMap.get(a.handle);
      const kb = kolMap.get(b.handle);
      const aBot = ka?.verdict === 'bot' ? 1 : 0;
      const bBot = kb?.verdict === 'bot' ? 1 : 0;
      if (aBot !== bBot) return aBot - bBot;
      const aInt = a.totalInteractions ?? -1;
      const bInt = b.totalInteractions ?? -1;
      if (aInt !== bInt) return bInt - aInt;
      return (kb?.followers ?? 0) - (ka?.followers ?? 0);
    });
    bestCaller = sorted[0].handle;
  }

  return {
    ...token,
    liveAgeMinutes,
    bestCaller,
    gates: {
      mcPass,
      agePass,
      holdersPass,
      nonBotPass,
      engagementPass,
      overallStatus,
      failReasons,
      passCount,
      totalGates: 5,
    },
  };
}

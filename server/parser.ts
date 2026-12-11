import type { MonitoredToken, XCallPost } from '../src/shared/types.ts';

function parseMoneyValue(raw: string): number | null {
  const cleaned = raw.trim().replace(/\$/g, '').replace(/,/g, '');
  if (!cleaned) return null;
  const isK = cleaned.endsWith('K') || cleaned.endsWith('k');
  const isM = cleaned.endsWith('M') || cleaned.endsWith('m');
  const numPart = isK || isM ? cleaned.slice(0, -1) : cleaned;
  const val = Number.parseFloat(numPart);
  if (!Number.isFinite(val)) return null;
  if (isK) return val * 1000;
  if (isM) return val * 1_000_000;
  return val;
}

function parseAgeMinutes(raw: string): number | null {
  const match = raw.match(/([\d.]+)\s*p/i);
  if (!match) return null;
  const val = Number.parseFloat(match[1]);
  return Number.isFinite(val) ? val : null;
}

export interface ParsedCallLog {
  title: string;
  tokens: MonitoredToken[];
  chronologicalEvents: Array<{ ca: string; token: string; account: string; tsMs: number }>;
  rawCallCountByHandle: Record<string, { callCount: number; timestamps: number[]; mints: Set<string> }>;
}

export function parseXCallMarkdown(markdown: string): ParsedCallLog {
  const lines = markdown.split(/\r?\n/);
  let title = 'Case bot Xca bắt được';

  const titleMatch = markdown.match(/^title:\s*"(.+?)"/m);
  if (titleMatch) {
    title = titleMatch[1];
  }

  const tokenMap = new Map<string, MonitoredToken>();
  const seenCallKeys = new Map<string, XCallPost>();
  const rawCallCountByHandle: Record<string, { callCount: number; timestamps: number[]; mints: Set<string> }> = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // Example:
    // - **[candidate 66.7]** · Nasdanq · @Dex_creator1 · 2026-12-06T16:34:23Z — MC $276.1K, LP $14.5K, tuổi mint 17.9p, delay 9.7p
    const headerMatch = line.match(
      /^-\s+\*\*\[(\w+)\s+([\d.]+)\]\*\*\s+·\s+(.+?)\s+·\s+@([A-Za-z0-9_]+)\s+·\s+(\d{4}-\d{2}-\d{2}T[\d:]+Z)\s+—\s+(.+)$/
    );
    if (!headerMatch) continue;

    const [, logVerdict, scoreStr, symbolRaw, handle, calledAt, metricsStr] = headerMatch;
    const logScore = Number.parseFloat(scoreStr);
    const symbol = symbolRaw.trim();

    let tweetUrl = '';
    let mint = '';
    let debotUrl = '';

    for (let j = i + 1; j <= Math.min(i + 4, lines.length - 1); j++) {
      const sub = lines[j].trim();
      if (sub.startsWith('- **[') || sub.startsWith('## ')) break;
      const xMatch = sub.match(/bài X:\s*(https:\/\/x\.com\/[^\s]+)/i);
      if (xMatch) tweetUrl = xMatch[1].trim();
      const debotMatch = sub.match(/token Debot:\s*(https:\/\/(?:app\.)?debot\.ai\/token\/solana\/([A-Za-z0-9]+))/i);
      if (debotMatch) {
        mint = debotMatch[2].trim();
        debotUrl = `https://debot.ai/token/solana/${mint}`;
      }
    }

    if (!mint || !tweetUrl) continue;

    const tweetIdMatch = tweetUrl.match(/status\/(\d+)/);
    const tweetId = tweetIdMatch ? tweetIdMatch[1] : `${handle}-${calledAt}`;

    const mcMatch = metricsStr.match(/MC\s+(\$?-?[\d.,]+[KMkm]?)/i);
    const lpMatch = metricsStr.match(/LP\s+(\$?-?[\d.,]+[KMkm]?)/i);
    const ageMatch = metricsStr.match(/tuổi mint\s+([\d.]+p)/i);
    const delayMatch = metricsStr.match(/delay\s+([\d.]+p)/i);

    const parsedMc = mcMatch ? parseMoneyValue(mcMatch[1]) : null;
    const parsedLp = lpMatch ? parseMoneyValue(lpMatch[1]) : null;
    const parsedAge = ageMatch ? parseAgeMinutes(ageMatch[1]) : null;
    const parsedDelay = delayMatch ? parseAgeMinutes(delayMatch[1]) : null;

    if (!rawCallCountByHandle[handle]) {
      rawCallCountByHandle[handle] = { callCount: 0, timestamps: [], mints: new Set() };
    }
    const ts = Date.parse(calledAt);
    if (Number.isFinite(ts)) {
      rawCallCountByHandle[handle].timestamps.push(ts);
    }
    rawCallCountByHandle[handle].mints.add(mint);

    const callKey = `${mint}:${tweetId}`;
    const existingCall = seenCallKeys.get(callKey);
    if (!existingCall) {
      rawCallCountByHandle[handle].callCount += 1;
      const callPost: XCallPost = {
        tweetId,
        tweetUrl,
        handle,
        calledAt,
        mcAtCall: parsedMc !== null && parsedMc > 0 ? parsedMc : null,
        text: null,
        likes: null,
        retweets: null,
        replies: null,
        bookmarks: null,
        views: null,
        totalInteractions: null,
        delayMinutes: parsedDelay,
        logVerdict,
        logScore: Number.isFinite(logScore) ? logScore : null,
        engagementLoaded: false,
      };
      seenCallKeys.set(callKey, callPost);
    } else {
      if (parsedMc !== null && parsedMc > 0 && existingCall.mcAtCall === null) {
        existingCall.mcAtCall = parsedMc;
      }
      if (logVerdict === 'candidate' && existingCall.logVerdict !== 'candidate') {
        existingCall.logVerdict = logVerdict;
        existingCall.logScore = Number.isFinite(logScore) ? logScore : existingCall.logScore;
      }
    }

    let token = tokenMap.get(mint);
    if (!token) {
      token = {
        mint,
        symbol,
        name: symbol,
        imageUrl: null,
        dexUrl: `https://dexscreener.com/solana/${mint}`,
        debotUrl: debotUrl || `https://debot.ai/token/solana/${mint}`,
        dexId: null,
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
        logMc: parsedMc && parsedMc > 0 ? parsedMc : null,
        logLp: parsedLp && parsedLp > 0 ? parsedLp : null,
        logAgeMinutes: parsedAge,
        calls: [],
        bestCaller: handle,
        totalCallCount: 0,
        uniqueCallerCount: 0,
        signal: {
          tier: 'single_account',
          rawDistinctAccounts: [handle],
          effectiveIndependentSources: [handle],
          spreadMinutes: 0,
          isMultiCallAlert: false,
        },
        source: 'log_file',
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
      tokenMap.set(mint, token);
    } else {
      if (parsedMc !== null && parsedMc > 0 && (token.logMc === null || parsedMc > token.logMc)) {
        token.logMc = parsedMc;
      }
      if (parsedLp !== null && parsedLp > 0 && (token.logLp === null || parsedLp > token.logLp)) {
        token.logLp = parsedLp;
      }
      if (parsedAge !== null && (token.logAgeMinutes === null || parsedAge > token.logAgeMinutes)) {
        token.logAgeMinutes = parsedAge;
      }
    }
  }

  for (const [callKey, callPost] of seenCallKeys.entries()) {
    const mint = callKey.split(':')[0];
    const token = tokenMap.get(mint);
    if (!token) continue;
    token.calls.push(callPost);
  }

  const chronologicalEvents: Array<{ ca: string; token: string; account: string; tsMs: number }> = [];
  for (const token of tokenMap.values()) {
    for (const call of token.calls) {
      const tsMs = Date.parse(call.calledAt);
      if (Number.isFinite(tsMs)) {
        chronologicalEvents.push({
          ca: token.mint,
          token: token.symbol,
          account: call.handle,
          tsMs,
        });
      }
    }
    token.calls.sort((a, b) => Date.parse(b.calledAt) - Date.parse(a.calledAt));
    token.totalCallCount = token.calls.length;
    const callers = new Set(token.calls.map((c) => c.handle));
    token.uniqueCallerCount = callers.size;
    token.bestCaller = token.calls[0]?.handle || '';
  }
  chronologicalEvents.sort((a, b) => a.tsMs - b.tsMs);

  return {
    title,
    tokens: Array.from(tokenMap.values()),
    chronologicalEvents,
    rawCallCountByHandle,
  };
}

import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  CaiEvaluation,
  CaiLongTermMemory,
  CaiSnapshot,
  MonitoredToken,
  PaperTradePosition,
} from '../src/shared/types.ts';
import { CAI_DIMENSIONS, type GeminiBrainPatch } from './caiEngine.ts';
import { computeTokenBuySellRatio } from './liveFetcher.ts';

const FREE_MODELS = ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const;

export function hasGeminiApiKey(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function isTransientGeminiError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    msg.includes('503') ||
    msg.includes('429') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('quota')
  );
}

export async function runGeminiBrainReflection(
  cai: CaiSnapshot,
  positions: PaperTradePosition[]
): Promise<{ ok: true; patch: GeminiBrainPatch; model: string } | { ok: false; error: string }> {
  const ai = getGeminiClient();
  if (!ai) {
    return { ok: false, error: 'Chưa cấu hình GEMINI_API_KEY trên máy chủ.' };
  }

  const memory = cai.memory;
  const recentPaper = positions
    .filter((p) => p.status === 'tp_hit' || p.status === 'sl_hit')
    .slice(0, 20)
    .map((p) => ({
      sym: p.symbol,
      status: p.status,
      mc: p.entryMc,
      lp: p.entryLp,
      ageH: Number((p.entryAgeMinutes / 60).toFixed(1)),
      p5m: p.entryPriceChange5m ?? null,
      bsr: p.entryBuySellRatio ?? null,
      sm: p.gmgnSmartMoneyCount,
      gKol: p.gmgnKolCount,
      bnd: p.gmgnBundlerRate,
      inter: p.interactions,
      mfe: p.maxPeakPct,
      mae: p.maxDrawdownPct,
      pnl: p.netPnlSol,
    }));

  const recentCaiCalls = cai.calls.slice(0, 15).map((c) => ({
    sym: c.symbol,
    score: c.score,
    winProb: c.winProbPct,
    status: c.outcomeStatus,
    mc: c.entryMc,
    p5m: c.entryPriceChange5m ?? null,
    pnl: c.netPnlSol,
    risks: c.riskFlags,
  }));

  const losingCombos = (cai.forensics?.losingCombos || []).map((c) => ({
    key: c.key,
    label: c.label,
    wr: c.winRatePct,
    tp: c.tpCount,
    sl: c.slCount,
    pnl: c.pnlSol,
  }));

  const context = {
    modelVersion: cai.modelVersion,
    trainedTradesCount: cai.trainedTradesCount,
    baselineWinRatePct: cai.baselineWinRatePct,
    breakEvenWinRatePct: cai.breakEvenWinRatePct ?? 52,
    currentMinScore: cai.config.minScore,
    backtest: cai.backtest,
    slBreakdown: cai.forensics?.slBreakdown,
    freshVsRepeat: cai.forensics?.freshVsRepeat,
    losingCombos,
    winningCombos: cai.forensics?.winningCombos?.slice(0, 5),
    availableDimensions: CAI_DIMENSIONS.map((d) => ({
      id: d.id,
      title: d.title,
      baseWeight: d.weight,
      currentMultiplier: memory?.dimensionMultipliers?.[d.id] ?? 1.0,
    })),
    existingLessons: (memory?.aiLessons || []).slice(0, 5).map((l) => ({
      v: l.modelVersion,
      summary: l.summary,
      adj: l.adjustmentNote,
    })),
    recentPaper,
    recentCaiCalls,
  };

  const prompt = `Bạn là bộ não chiến lược tự học của Module CAI trên Solana.
Hãy đọc kết quả gần nhất (gồm cả Paper Trading lẫn Sổ Kèo CAI Đã Gọi), đối chiếu với bài học cũ (existingLessons), rồi xuất bản cập nhật JSON để tự nạp vào não CAI:
1) Đề xuất recommendedMinScore (50–68) hợp lý so với hòa vốn thực (${context.breakEvenWinRatePct}% WR) và backtest — TUYỆT ĐỐI không đẩy ngưỡng cao tới mức backtest.caiPickedCount = 0 (tự khóa chết không gọi nổi kèo mới).
2) Điều chỉnh multiplier cho tối đa 4 chiều trong availableDimensions (chỉ dùng đúng dimensionId hợp lệ). Lưu ý: không giảm các tín hiệu on-chain cốt lõi (gmgnKolBucket, smartMoneyBucket, bundlerBucket, mcBucket) xuống dưới 0.85 — chỉ giảm dưới 0.85 với tín hiệu nhiễu như tuổi/tương tác/áp lực 24h.
3) Chọn tối đa 3 trapComboKeysToPenalize từ danh sách losingCombos (chỉ chọn đúng chuỗi 'key' có thật trong losingCombos nếu WR rất thấp).
4) Viết lessonSummary (tiếng Việt ngắn gọn <= 180 ký tự) đúc kết bài học mới rút ra để ghi vào bộ nhớ dài hạn.

Dữ liệu:
${JSON.stringify(context)}`;

  let lastErr = '';
  for (let i = 0; i < FREE_MODELS.length; i += 1) {
    const model = FREE_MODELS[i];
    try {
      const res = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          systemInstruction:
            'Chỉ trả về JSON hợp lệ đúng schema. Tuyệt đối không bịa dimensionId hay combo key không có trong input.',
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              lessonSummary: {
                type: Type.STRING,
                description: 'Short Vietnamese lesson learned summary (<= 180 chars).',
              },
              recommendedMinScore: {
                type: Type.INTEGER,
                description: 'Recommended CAI minScore between 48 and 72.',
              },
              dimensionAdjustments: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    dimensionId: { type: Type.STRING },
                    multiplier: { type: Type.NUMBER },
                    reason: { type: Type.STRING },
                  },
                  required: ['dimensionId', 'multiplier'],
                },
              },
              trapComboKeysToPenalize: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
            },
            required: ['lessonSummary', 'recommendedMinScore', 'dimensionAdjustments', 'trapComboKeysToPenalize'],
          },
        },
      });

      const raw = (res.text ?? '').trim();
      if (!raw) {
        lastErr = 'Gemini trả về phản hồi rỗng.';
        continue;
      }
      const parsed = JSON.parse(raw) as GeminiBrainPatch;
      return { ok: true, patch: parsed, model };
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      if (isTransientGeminiError(lastErr) && i < FREE_MODELS.length - 1) {
        await new Promise((r) => setTimeout(r, 700));
        continue;
      }
      break;
    }
  }

  return {
    ok: false,
    error: isTransientGeminiError(lastErr)
      ? 'Gemini Free tạm bận / chạm giới hạn phút (429/503), giữ nguyên trọng số toán học.'
      : lastErr || 'Lỗi gọi Gemini tự học.',
  };
}

export async function evaluatePreTradeWithGemini(
  token: MonitoredToken,
  evaluation: CaiEvaluation,
  memory: CaiLongTermMemory
): Promise<{
  approved: boolean;
  note: string;
  confidence: number;
  riskTags: string[];
  gateSource: 'gemini_free' | 'fallback';
  isFallback?: boolean;
}> {
  const ai = getGeminiClient();
  if (!ai) {
    return {
      approved: true,
      note: 'Fallback toán học (chưa có GEMINI_API_KEY)',
      confidence: Number((evaluation.winProbPct / 100).toFixed(2)),
      riskTags: evaluation.riskFlags.slice(0, 4),
      gateSource: 'fallback',
      isFallback: true,
    };
  }

  const bestCall = token.calls.find((c) => c.handle === token.bestCaller) || token.calls[0];
  const lpRatioPct =
    token.liveMc && token.liveMc > 0 && token.liveLp
      ? Number(((token.liveLp / token.liveMc) * 100).toFixed(1))
      : null;
  const buySellRatio = computeTokenBuySellRatio(token);

  const payload = {
    symbol: token.symbol,
    mcUsd: token.liveMc,
    lpUsd: token.liveLp,
    lpRatioPct,
    holders: token.holders,
    ageHours:
      token.liveAgeMinutes !== null ? Number((token.liveAgeMinutes / 60).toFixed(1)) : null,
    priceChange5m: token.priceChange5m,
    priceChange1h: token.priceChange1h,
    buySellRatio24h: buySellRatio,
    gmgnSmartMoney: token.gmgnSmartDegenCount ?? null,
    gmgnKol: token.gmgnRenownedCount ?? null,
    gmgnBundlerPct:
      typeof token.gmgnBundlerRate === 'number'
        ? Number((token.gmgnBundlerRate * 100).toFixed(1))
        : null,
    caller: token.bestCaller,
    interactions: bestCall?.totalInteractions ?? 0,
    views: bestCall?.views ?? null,
    tweetText: (bestCall?.text || '').slice(0, 420),
    signalTier: token.signal.tier,
    caiScore: evaluation.score,
    winProbPct: evaluation.winProbPct,
    breakEvenWinPct: memory.lastBreakEvenWinPct,
    matchedReasons: evaluation.matchedReasons,
    riskFlags: evaluation.riskFlags,
    pastLessons: memory.aiLessons.slice(0, 4).map((l) => l.summary),
  };

  const prompt = `Kiểm tra nhanh Cổng Duyệt Cuối trước khi CAI mở lệnh mua giả lập trên Solana:
Hãy đọc tweetText, động lượng 5m, thanh khoản LP/MC, Bundler và bài học cũ (pastLessons).
- Chỉ trả approve=false nếu phát hiện bẫy rõ ràng: tweet rác/bot/shill airdrop lừa đảo, đang xả mạnh (5m < -7%) kèm LP mỏng (< 12% MC) hoặc Bundler cao (> 20%), hoặc trùng cảnh báo rủi ro nặng trong pastLessons.
- Nếu tweet có ngữ cảnh bình thường/thật và dữ liệu cân đối, hãy trả approve=true để không bỏ lỡ sóng.
- confidence là độ tự tin từ 0.0 đến 1.0.
- riskTags là mảng 0-3 nhãn rủi ro ngắn (ví dụ: ["low_lp", "high_bundler", "bot_shill"]).
- confidenceNote viết bằng tiếng Việt thật ngắn gọn (tối đa 120 ký tự).

Dữ liệu kèo:
${JSON.stringify(payload)}`;

  for (let i = 0; i < FREE_MODELS.length; i += 1) {
    const model = FREE_MODELS[i];
    try {
      const res = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          systemInstruction:
            'Bạn là Cổng Duyệt Cuối kỷ luật cho Module CAI. Trả về JSON chính xác theo schema.',
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              approve: { type: Type.BOOLEAN },
              confidence: { type: Type.NUMBER },
              riskTags: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              confidenceNote: { type: Type.STRING },
            },
            required: ['approve', 'confidenceNote'],
          },
        },
      });

      const raw = (res.text ?? '').trim();
      if (!raw) continue;
      const parsed = JSON.parse(raw) as {
        approve?: boolean;
        confidence?: number;
        riskTags?: string[];
        confidenceNote?: string;
      };
      const conf =
        typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
          ? Math.max(0.05, Math.min(0.99, Number(parsed.confidence.toFixed(2))))
          : Number((evaluation.winProbPct / 100).toFixed(2));
      const riskTags = Array.isArray(parsed.riskTags)
        ? parsed.riskTags.slice(0, 4).map((t) => String(t).slice(0, 40))
        : [];
      return {
        approved: parsed.approve !== false,
        note: String(
          parsed.confidenceNote ||
            (parsed.approve !== false
              ? 'Ngữ cảnh X & dòng tiền ổn'
              : 'AI phát hiện rủi ro xả/spam')
        ).slice(0, 140),
        confidence: conf,
        riskTags,
        gateSource: 'gemini_free',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isTransientGeminiError(msg) && i < FREE_MODELS.length - 1) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      return {
        approved: true,
        note: 'Fallback toán học (Gemini tạm bận)',
        confidence: Number((evaluation.winProbPct / 100).toFixed(2)),
        riskTags: evaluation.riskFlags.slice(0, 4),
        gateSource: 'fallback',
        isFallback: true,
      };
    }
  }

  return {
    approved: true,
    note: 'Fallback toán học',
    confidence: Number((evaluation.winProbPct / 100).toFixed(2)),
    riskTags: evaluation.riskFlags.slice(0, 4),
    gateSource: 'fallback',
    isFallback: true,
  };
}

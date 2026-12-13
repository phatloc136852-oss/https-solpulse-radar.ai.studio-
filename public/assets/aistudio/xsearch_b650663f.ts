import type { NormalizedSignal } from '../types';

// X API v2 /tweets/search/recent — cần Bearer token (App-only auth), nằm
// trong gói trả phí (Basic trở lên) để đủ quota cho polling liên tục.
// Đối chiếu lại rate limit hiện tại trước khi set poll_interval_ms.
const CA_REGEX = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;

interface Tweet {
  id: string;
  text: string;
  author_id: string;
  created_at: string;
}

export function makeXSearchPoller(bearerToken: string, query: string) {
  let sinceId: string | undefined;

  return async function pollXSearch(): Promise<NormalizedSignal[]> {
    const params = new URLSearchParams({
      query,
      'tweet.fields': 'created_at,author_id',
      max_results: '50',
    });
    if (sinceId) params.set('since_id', sinceId);

    const res = await fetch(`https://api.twitter.com/2/tweets/search/recent?${params}`, {
      headers: { Authorization: `Bearer ${bearerToken}` },
    });
    if (!res.ok) throw new Error(`X search ${res.status}`);
    const json = (await res.json()) as { data?: Tweet[]; meta?: { newest_id?: string } };
    if (json.meta?.newest_id) sinceId = json.meta.newest_id;

    const signals: NormalizedSignal[] = [];
    for (const tweet of json.data ?? []) {
      const mints = tweet.text.match(CA_REGEX) ?? [];
      for (const mint of mints) {
        signals.push({
          source: 'x_search',
          sourceEventId: `x_search:${tweet.id}:${mint}`,
          mint,
          chain: 'solana',
          detectedAt: tweet.created_at,
          kind: 'social_call',
          handle: tweet.author_id, // resolve username riêng qua /users lookup nếu cần hiển thị
          tweetId: tweet.id,
          rawText: tweet.text,
          raw: tweet,
        });
      }
    }
    return signals;
  };
}

import type { FxAuthorData } from './liveFetcher.ts';

const MONID_API_BASE = 'https://api.monid.ai';
const TIMEOUT_MS = 10_000;

export function hasMonidApiKey(): boolean {
  return Boolean(process.env.MONID_API_KEY?.trim());
}

export function getMonidApiKey(): string {
  return process.env.MONID_API_KEY?.trim() || '';
}

export interface MonidTweetItem {
  id?: string;
  tweetId?: string;
  text?: string;
  full_text?: string;
  createdAt?: string;
  created_at?: string;
  likes?: number;
  likeCount?: number;
  retweets?: number;
  retweetCount?: number;
  replies?: number;
  replyCount?: number;
  views?: number | null;
  viewCount?: number | null;
  author?: {
    username?: string;
    userName?: string;
    screen_name?: string;
    name?: string;
    followers?: number;
    following?: number;
    avatarUrl?: string;
    profilePicture?: string;
    description?: string;
    joined?: string;
    verified?: boolean;
    isBlueVerified?: boolean;
  };
  username?: string;
  url?: string;
}

export interface MonidProfileResult {
  username?: string;
  name?: string;
  followers?: number;
  following?: number;
  avatarUrl?: string;
  description?: string;
  joinedAt?: string;
  verified?: boolean;
  tweetsCount?: number;
}

export interface MonidReplyItem {
  id?: string;
  text?: string;
  username?: string;
  createdAt?: string;
  likes?: number;
}

async function callMonidEndpoint<T>(
  endpoint: string,
  input: Record<string, unknown>
): Promise<T | null> {
  const key = getMonidApiKey();
  if (!key) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  // Method 1: Monid v1 run broker standard payload
  try {
    const res = await fetch(`${MONID_API_BASE}/v1/run`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        endpoint,
        input,
      }),
      signal: controller.signal,
    });

    if (res.ok) {
      clearTimeout(timer);
      const json = (await res.json()) as Record<string, unknown>;
      // Monid responses usually wrap the output in `output`, `data`, or return root
      const output = (json.output ?? json.data ?? json.result ?? json) as T;
      return output;
    }
  } catch {
    // try fallback direct endpoint below
  }

  // Method 2: Fallback direct endpoint call e.g. /free/x/search
  try {
    const directUrl = `${MONID_API_BASE}${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;
    const directRes = await fetch(directUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
      signal: controller.signal,
    });

    if (directRes.ok) {
      clearTimeout(timer);
      const json = (await directRes.json()) as Record<string, unknown>;
      const output = (json.output ?? json.data ?? json.result ?? json) as T;
      return output;
    }
  } catch {
    // Ignore and return null
  } finally {
    clearTimeout(timer);
  }

  return null;
}

export async function searchXWithMonid(
  query: string,
  limit = 15
): Promise<MonidTweetItem[]> {
  if (!hasMonidApiKey()) return [];

  const raw = await callMonidEndpoint<unknown>('/free/x/search', {
    query,
    limit,
    search: query,
  });

  if (!raw) return [];

  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.tweets)) list = obj.tweets;
    else if (Array.isArray(obj.items)) list = obj.items;
    else if (Array.isArray(obj.results)) list = obj.results;
    else if (Array.isArray(obj.data)) list = obj.data;
  }

  return list
    .filter((item): item is MonidTweetItem => Boolean(item && typeof item === 'object'))
    .map((item) => {
      const tweetId = String(item.id || item.tweetId || '').trim();
      const text = String(item.text || item.full_text || '').trim();
      const author = item.author || {};
      const username = String(
        author.username ||
          author.userName ||
          author.screen_name ||
          item.username ||
          ''
      ).replace(/^@/, '');

      return {
        id: tweetId,
        tweetId,
        text,
        createdAt: item.createdAt || item.created_at || new Date().toISOString(),
        likes: item.likes ?? item.likeCount ?? 0,
        retweets: item.retweets ?? item.retweetCount ?? 0,
        replies: item.replies ?? item.replyCount ?? 0,
        views: item.views ?? item.viewCount ?? null,
        url: item.url || (username && tweetId ? `https://x.com/${username}/status/${tweetId}` : ''),
        author: {
          username,
          name: author.name || username,
          followers: author.followers,
          following: author.following,
          avatarUrl: author.avatarUrl || author.profilePicture,
          description: author.description,
          joined: author.joined,
          verified: Boolean(author.verified || author.isBlueVerified),
        },
      };
    });
}

export async function fetchProfileWithMonid(
  username: string
): Promise<MonidProfileResult | null> {
  if (!hasMonidApiKey()) return null;
  const cleanHandle = username.replace(/^@/, '').trim();
  if (!cleanHandle) return null;

  const raw = await callMonidEndpoint<Record<string, unknown>>('/free/x/profile', {
    username: cleanHandle,
    handle: cleanHandle,
  });

  if (!raw) return null;

  const u = (raw.user ?? raw.profile ?? raw.author ?? raw) as Record<string, unknown>;
  const parsedUsername = String(u.username || u.screen_name || u.userName || cleanHandle);

  return {
    username: parsedUsername,
    name: typeof u.name === 'string' ? u.name : parsedUsername,
    followers: typeof u.followers === 'number' ? u.followers : (typeof u.follower_count === 'number' ? u.follower_count : null) ?? undefined,
    following: typeof u.following === 'number' ? u.following : (typeof u.following_count === 'number' ? u.following_count : null) ?? undefined,
    avatarUrl: typeof u.avatarUrl === 'string' ? u.avatarUrl : (typeof u.profilePicture === 'string' ? u.profilePicture : undefined),
    description: typeof u.description === 'string' ? u.description : (typeof u.bio === 'string' ? u.bio : undefined),
    joinedAt: typeof u.joinedAt === 'string' ? u.joinedAt : (typeof u.joined === 'string' ? u.joined : undefined),
    verified: Boolean(u.verified || u.isBlueVerified),
    tweetsCount: typeof u.tweetsCount === 'number' ? u.tweetsCount : (typeof u.tweet_count === 'number' ? u.tweet_count : undefined),
  };
}

export async function fetchRepliesWithMonid(
  tweetIdOrUrl: string
): Promise<MonidReplyItem[]> {
  if (!hasMonidApiKey()) return [];

  const raw = await callMonidEndpoint<unknown>('/free/x/replies', {
    tweet_id: tweetIdOrUrl,
    id: tweetIdOrUrl,
    url: tweetIdOrUrl,
  });

  if (!raw) return [];

  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.replies)) list = obj.replies;
    else if (Array.isArray(obj.items)) list = obj.items;
    else if (Array.isArray(obj.data)) list = obj.data;
  }

  return list
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
    .map((r) => ({
      id: String(r.id || ''),
      text: String(r.text || r.body || ''),
      username: String(r.username || r.author || '').replace(/^@/, ''),
      createdAt: typeof r.createdAt === 'string' ? r.createdAt : undefined,
      likes: typeof r.likes === 'number' ? r.likes : undefined,
    }));
}

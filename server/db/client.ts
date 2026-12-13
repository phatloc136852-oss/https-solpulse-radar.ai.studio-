import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseRuntimeStatus } from '../../src/shared/types.ts';

const REQUIRED_TABLES = [
  'raw_events',
  'hunter_sources',
  'tokens',
  'kols',
  'token_calls',
  'alerts',
  'strategies',
  'paper_trades',
  'cai_decisions',
  'cai_memory',
  'app_settings',
] as const;

let cachedClient: SupabaseClient | null = null;
let cachedEnvSignature = '';

let currentStatus: SupabaseRuntimeStatus = {
  configured: false,
  connected: false,
  schemaReady: false,
  urlHost: null,
  storageMode: 'local_fallback',
  isolatedPreview: false,
  lastError: null,
  missingTables: [],
  checkedAt: new Date().toISOString(),
};

export function isProductionRuntime(): boolean {
  return (
    process.env.RENDER === 'true' ||
    Boolean(process.env.RENDER_SERVICE_ID) ||
    process.env.NODE_ENV === 'production'
  );
}

function refreshSupabaseEnvFromDotEnv(): void {
  try {
    const envPath = path.join(process.cwd(), '.env');
    if (!fs.existsSync(envPath)) return;
    const parsed = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
    if (parsed.SUPABASE_URL?.trim()) {
      process.env.SUPABASE_URL = parsed.SUPABASE_URL.trim();
    }
    if (parsed.SUPABASE_SERVICE_ROLE_KEY?.trim()) {
      process.env.SUPABASE_SERVICE_ROLE_KEY = parsed.SUPABASE_SERVICE_ROLE_KEY.trim();
    }
    if (parsed.SUPABASE_DEV_URL?.trim()) {
      process.env.SUPABASE_DEV_URL = parsed.SUPABASE_DEV_URL.trim();
    }
    if (parsed.SUPABASE_DEV_SERVICE_ROLE_KEY?.trim()) {
      process.env.SUPABASE_DEV_SERVICE_ROLE_KEY = parsed.SUPABASE_DEV_SERVICE_ROLE_KEY.trim();
    }
    if (parsed.ALLOW_DEV_SUPABASE?.trim()) {
      process.env.ALLOW_DEV_SUPABASE = parsed.ALLOW_DEV_SUPABASE.trim();
    }
  } catch {
    // Ignore .env read errors in hosted environments without .env file
  }
}

function normalizeEnvValue(raw: string | undefined): string {
  if (!raw) return '';
  let val = raw.trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  const eqMatch = val.match(/^(?:NEXT_PUBLIC_)?SUPABASE_[A-Z_]+=(.+)$/);
  if (eqMatch && eqMatch[1]) {
    val = eqMatch[1].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }
  }
  return val;
}

function getNormalizedSupabaseCreds(): {
  url: string;
  key: string;
  isolatedPreview: boolean;
} {
  const isProd = isProductionRuntime();
  const allowDevShared = normalizeEnvValue(process.env.ALLOW_DEV_SUPABASE) === 'true';

  if (!isProd && !allowDevShared) {
    let devUrl = normalizeEnvValue(process.env.SUPABASE_DEV_URL);
    const devKey = normalizeEnvValue(process.env.SUPABASE_DEV_SERVICE_ROLE_KEY);
    if (devUrl && !devUrl.includes('://') && /^[a-z0-9-]+\.supabase\.co/i.test(devUrl)) {
      devUrl = `https://${devUrl}`;
    }
    if (devUrl && devKey && devUrl.startsWith('https://')) {
      return { url: devUrl, key: devKey, isolatedPreview: false };
    }
    return { url: '', key: '', isolatedPreview: true };
  }

  let url = normalizeEnvValue(process.env.SUPABASE_URL);
  const key = normalizeEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (url && !url.includes('://') && /^[a-z0-9-]+\.supabase\.co/i.test(url)) {
    url = `https://${url}`;
  }
  return { url, key, isolatedPreview: false };
}

function parseSupabaseHost(url: string): string | null {
  try {
    const u = new URL(url);
    return u.hostname;
  } catch {
    return null;
  }
}

export function isSupabaseConfigured(): boolean {
  const { url, key } = getNormalizedSupabaseCreds();
  return Boolean(url && key && url.startsWith('https://'));
}

export function getSupabaseClient(): SupabaseClient | null {
  const { url, key } = getNormalizedSupabaseCreds();
  if (!url || !key || !url.startsWith('https://')) {
    cachedClient = null;
    cachedEnvSignature = '';
    return null;
  }
  const sig = `${url}|${key.slice(0, 16)}`;
  if (!cachedClient || cachedEnvSignature !== sig) {
    cachedClient = createClient(url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
    cachedEnvSignature = sig;
  }
  return cachedClient;
}

export function getSupabaseStatus(): SupabaseRuntimeStatus {
  return { ...currentStatus, missingTables: [...currentStatus.missingTables] };
}

export async function verifySupabaseConnectionAndSchema(): Promise<SupabaseRuntimeStatus> {
  refreshSupabaseEnvFromDotEnv();
  const { url, key, isolatedPreview } = getNormalizedSupabaseCreds();
  const nowIso = new Date().toISOString();

  if (isolatedPreview) {
    cachedClient = null;
    cachedEnvSignature = '';
    currentStatus = {
      configured: false,
      connected: false,
      schemaReady: false,
      urlHost: null,
      storageMode: 'local_fallback',
      isolatedPreview: true,
      lastError: null,
      missingTables: [],
      checkedAt: nowIso,
    };
    return getSupabaseStatus();
  }

  if (!url || !key) {
    currentStatus = {
      configured: false,
      connected: false,
      schemaReady: false,
      urlHost: null,
      storageMode: 'local_fallback',
      isolatedPreview: false,
      lastError: null,
      missingTables: [],
      checkedAt: nowIso,
    };
    return getSupabaseStatus();
  }

  const host = parseSupabaseHost(url);
  if (!url.startsWith('https://') || !host) {
    const swapped =
      (url.startsWith('sb_secret_') || url.startsWith('sb_publishable_') || url.startsWith('eyJ')) &&
      key.startsWith('https://');
    currentStatus = {
      configured: true,
      connected: false,
      schemaReady: false,
      urlHost: host,
      storageMode: 'local_fallback',
      isolatedPreview: false,
      lastError: swapped
        ? 'Anh đang dán ngược 2 biến: SUPABASE_URL phải là link https://...supabase.co, còn SUPABASE_SERVICE_ROLE_KEY là chuỗi sb_secret_...'
        : 'SUPABASE_URL không hợp lệ (phải là link https://....supabase.co, không kèm tên biến hoặc dấu ngoặc).',
      missingTables: [],
      checkedAt: nowIso,
    };
    return getSupabaseStatus();
  }

  const client = getSupabaseClient();
  if (!client) {
    currentStatus = {
      configured: false,
      connected: false,
      schemaReady: false,
      urlHost: host,
      storageMode: 'local_fallback',
      isolatedPreview: false,
      lastError: 'Không khởi tạo được Supabase client.',
      missingTables: [],
      checkedAt: nowIso,
    };
    return getSupabaseStatus();
  }

  const missingTables: string[] = [];
  let connectionError: string | null = null;

  try {
    const checks = await Promise.all(
      REQUIRED_TABLES.map(async (table) => {
        const { error } = await client.from(table).select('*', { head: true, count: 'exact' });
        return { table, error };
      })
    );

    for (const c of checks) {
      if (c.error) {
        const msg = c.error.message || '';
        const code = (c.error as { code?: string }).code || '';
        if (
          code === '42P01' ||
          code === 'PGRST205' ||
          msg.includes('does not exist') ||
          msg.includes('schema cache')
        ) {
          missingTables.push(c.table);
        } else if (!connectionError) {
          connectionError = msg || `Lỗi kết nối bảng ${c.table}`;
        }
      }
    }

    const connected = connectionError === null;
    const schemaReady = connected && missingTables.length === 0;

    currentStatus = {
      configured: true,
      connected,
      schemaReady,
      urlHost: host,
      storageMode: schemaReady ? 'supabase' : 'local_fallback',
      isolatedPreview: false,
      lastError: connectionError
        ? connectionError
        : missingTables.length > 0
          ? `Thiếu ${missingTables.length} bảng trong Supabase (${missingTables.slice(0, 3).join(', ')}...). Hãy chạy file sql/schema.sql trong SQL Editor.`
          : null,
      missingTables,
      checkedAt: nowIso,
    };
  } catch (err) {
    currentStatus = {
      configured: true,
      connected: false,
      schemaReady: false,
      urlHost: host,
      storageMode: 'local_fallback',
      isolatedPreview: false,
      lastError: err instanceof Error ? err.message : String(err),
      missingTables: [],
      checkedAt: nowIso,
    };
  }

  return getSupabaseStatus();
}

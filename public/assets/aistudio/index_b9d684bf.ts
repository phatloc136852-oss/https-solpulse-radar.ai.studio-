import 'dotenv/config';
import { startIngestion, type SourceDefinition } from './ingest';
import { startApiServer } from './api';
import { pollDexScreener } from './ingest/dexscreener';
import { pollGeckoTerminalNewPools } from './ingest/geckoterminal';
import { makeGmgnPoller } from './ingest/gmgn';
import { makeTelegramPoller } from './ingest/telegram';
import { makeXSearchPoller } from './ingest/xsearch';
import { getActiveStrategy, createStrategyVersion } from './db/queries';
import { DEFAULT_STANDARD_PARAMS, DEFAULT_SANDBOX_PARAMS } from './engine/strategies';

async function ensureDefaultStrategies(): Promise<void> {
  if (!(await getActiveStrategy('default', 'standard'))) {
    await createStrategyVersion('default', 'standard', DEFAULT_STANDARD_PARAMS);
  }
  if (!(await getActiveStrategy('default', 'sandbox'))) {
    await createStrategyVersion('default', 'sandbox', DEFAULT_SANDBOX_PARAMS);
  }
}

function buildSources(): SourceDefinition[] {
  const sources: SourceDefinition[] = [
    { name: 'dexscreener', pollIntervalMs: 8_000, poll: () => pollDexScreener({ searchQuery: 'pump' }) },
    { name: 'geckoterminal', pollIntervalMs: 15_000, poll: pollGeckoTerminalNewPools },
  ];

  if (process.env.GMGN_ENABLED === 'true') {
    sources.push({
      name: 'gmgn',
      pollIntervalMs: 10_000,
      // TODO: thay fetchImpl bằng request thật đến GMGN (xem ghi chú trong gmgn.ts)
      poll: makeGmgnPoller(async () => []),
    });
  }

  if (process.env.TELEGRAM_BOT_TOKEN) {
    const chatIds = (process.env.TELEGRAM_CHAT_IDS ?? '')
      .split(',')
      .filter(Boolean)
      .map(Number);
    sources.push({
      name: 'telegram',
      pollIntervalMs: 3_000,
      poll: makeTelegramPoller(process.env.TELEGRAM_BOT_TOKEN, chatIds),
    });
  }

  if (process.env.X_BEARER_TOKEN) {
    sources.push({
      name: 'x_search',
      pollIntervalMs: 20_000, // tôn trọng rate-limit gói X API đang dùng
      poll: makeXSearchPoller(process.env.X_BEARER_TOKEN, process.env.X_SEARCH_QUERY ?? 'solana CA'),
    });
  }

  return sources;
}

async function main(): Promise<void> {
  await ensureDefaultStrategies();
  startIngestion(buildSources());
  startApiServer(Number(process.env.PORT ?? 8787));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('[fatal] không khởi động được SV2:', err);
  process.exit(1);
});

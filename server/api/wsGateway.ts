import crypto from 'node:crypto';
import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { PushAlertEvent, RadarSnapshot, WsServerMessage } from '../../src/shared/types.ts';

function computeTokensStructuralDigest(
  payload: Extract<WsServerMessage, { type: 'tokens:updated' }>['payload']
): string {
  const structural = payload.tokens.map((t) => ({
    m: t.mint,
    g: t.gates.overallStatus,
    p: t.gates.passCount,
    h: t.holders,
    t10: t.top10Pct ?? null,
    sm: t.gmgnSmartDegenCount ?? null,
    gk: t.gmgnRenownedCount ?? null,
    c: t.totalCallCount,
    s: t.signal.tier,
  }));
  return crypto
    .createHash('sha1')
    .update(
      JSON.stringify({
        structural,
        clusters: payload.clusters ?? [],
      })
    )
    .digest('hex');
}

function computeTokensPayloadDigest(
  payload: Extract<WsServerMessage, { type: 'tokens:updated' }>['payload']
): string {
  const normalizedTokens = payload.tokens.map((t) => ({
    ...t,
    lastUpdatedAt: '',
    liveAgeMinutes:
      typeof t.liveAgeMinutes === 'number' ? Math.round(t.liveAgeMinutes) : t.liveAgeMinutes,
  }));
  return crypto
    .createHash('sha1')
    .update(
      JSON.stringify({
        tokens: normalizedTokens,
        clusters: payload.clusters ?? [],
        isScanning: payload.isScanning,
      })
    )
    .digest('hex');
}

export class WsGateway {
  private wss: WebSocketServer;
  private lastHashByType = new Map<string, string>();
  private lastStructuralTokensHash = '';
  private lastFullTokensBroadcastAtMs = 0;
  private static readonly PRICE_ONLY_WS_INTERVAL_MS = 60_000;

  constructor(options: {
    getSnapshot: () => RadarSnapshot;
    getAlertsSince: (sinceIso: string) => PushAlertEvent[];
  }) {
    this.wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: {
        zlibDeflateOptions: { chunkSize: 1024, memLevel: 7, level: 6 },
        zlibInflateOptions: { chunkSize: 10 * 1024 },
        clientNoContextTakeover: true,
        serverNoContextTakeover: true,
        serverMaxWindowBits: 10,
        concurrencyLimit: 10,
        threshold: 1024,
      },
    });

    this.wss.on('connection', (ws, req) => {
      let noSnapshot = false;
      let since: string | null = null;

      try {
        const url = new URL(req.url || '/ws', 'http://localhost');
        noSnapshot = url.searchParams.get('noSnapshot') === '1';
        since = url.searchParams.get('since');
      } catch {
        // Ignore invalid query string
      }

      if (!noSnapshot) {
        const snapshotMsg: WsServerMessage = {
          type: 'snapshot',
          payload: options.getSnapshot(),
        };
        ws.send(JSON.stringify(snapshotMsg));
      }

      if (since) {
        const missed = options.getAlertsSince(since);
        for (const alert of missed.slice(0, 20)) {
          ws.send(JSON.stringify({ type: 'alert:triggered', payload: alert } satisfies WsServerMessage));
        }
      }
    });
  }

  public handleUpgrade(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  public broadcast(message: WsServerMessage): void {
    let hasOpenClient = false;
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        hasOpenClient = true;
        break;
      }
    }
    if (!hasOpenClient) {
      this.lastHashByType.clear();
      this.lastStructuralTokensHash = '';
      this.lastFullTokensBroadcastAtMs = 0;
      return;
    }

    let outbound: WsServerMessage = message;

    if (message.type === 'tokens:updated') {
      const nowMs = Date.now();
      const structuralDigest = computeTokensStructuralDigest(message.payload);
      const fullDigest = computeTokensPayloadDigest(message.payload);
      const structuralChanged = structuralDigest !== this.lastStructuralTokensHash;
      const fullChanged = fullDigest !== this.lastHashByType.get('tokens:updated');

      const shouldSendFull =
        structuralChanged ||
        (fullChanged && nowMs - this.lastFullTokensBroadcastAtMs >= WsGateway.PRICE_ONLY_WS_INTERVAL_MS);

      if (!shouldSendFull) {
        outbound = {
          type: 'scan:status',
          payload: {
            isScanning: message.payload.isScanning,
            lastScanAt: message.payload.lastScanAt,
            nextScanAt: message.payload.nextScanAt,
          },
        };
      } else {
        this.lastStructuralTokensHash = structuralDigest;
        this.lastHashByType.set('tokens:updated', fullDigest);
        this.lastFullTokensBroadcastAtMs = nowMs;
      }
    } else if (
      message.type === 'kols:updated' ||
      message.type === 'paper:updated' ||
      message.type === 'hunter:updated' ||
      message.type === 'scan:status'
    ) {
      const digest = crypto
        .createHash('sha1')
        .update(JSON.stringify(message.payload))
        .digest('hex');
      if (this.lastHashByType.get(message.type) === digest) {
        return;
      }
      this.lastHashByType.set(message.type, digest);
    }

    const serialized = JSON.stringify(outbound);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }
}

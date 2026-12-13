import type http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { PushAlertEvent, RadarSnapshot, WsServerMessage } from '../../src/shared/types.ts';

export class WsGateway {
  private wss: WebSocketServer;

  constructor(options: {
    getSnapshot: () => RadarSnapshot;
    getAlertsSince: (sinceIso: string) => PushAlertEvent[];
  }) {
    this.wss = new WebSocketServer({ noServer: true });

    this.wss.on('connection', (ws, req) => {
      const snapshotMsg: WsServerMessage = {
        type: 'snapshot',
        payload: options.getSnapshot(),
      };
      ws.send(JSON.stringify(snapshotMsg));

      try {
        const url = new URL(req.url || '/ws', 'http://localhost');
        const since = url.searchParams.get('since');
        if (since) {
          const missed = options.getAlertsSince(since);
          for (const alert of missed.slice(0, 20)) {
            ws.send(JSON.stringify({ type: 'alert:triggered', payload: alert } satisfies WsServerMessage));
          }
        }
      } catch {
        // Ignore invalid query string
      }
    });
  }

  public handleUpgrade(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  public broadcast(message: WsServerMessage): void {
    const serialized = JSON.stringify(message);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(serialized);
      }
    }
  }
}

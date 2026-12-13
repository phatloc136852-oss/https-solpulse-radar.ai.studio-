import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { supabase } from '../db/client';
import { createStrategyVersion, getActiveStrategy } from '../db/queries';
import { validateStrategyParams } from '../engine/strategies';
import { radarBus, recentEvents } from '../events';

const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? '';

export function startApiServer(port: number): void {
  const app = express();
  app.use(express.json());

  // -----------------------------------------------------------
  // REST — chỉ đọc; mọi ghi dữ liệu quan trọng đi qua pipeline, không
  // qua route (trừ chỉnh strategy Sandbox, xem bên dưới).
  // -----------------------------------------------------------
  app.get('/health', (_req, res) => res.json({ ok: true, now: new Date().toISOString() }));

  app.get('/alerts', async (req, res) => {
    const limit = Number(req.query.limit ?? 50);
    const { data, error } = await supabase
      .from('alerts')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  });

  app.get('/tokens/:mint', async (req, res) => {
    const { data, error } = await supabase.from('tokens').select('*').eq('mint', req.params.mint).single();
    if (error) return res.status(404).json({ error: 'Không tìm thấy token' });
    res.json(data);
  });

  app.get('/trades', async (req, res) => {
    const status = (req.query.status as string) ?? 'open';
    const { data, error } = await supabase
      .from('paper_trades')
      .select('*')
      .eq('status', status)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  });

  // Chỉ cho phép tạo version MỚI cho strategy Sandbox qua API — Standard
  // phải qua quy trình riêng (xem engine/strategies.ts) để không làm nhiễu CAI.
  app.post('/strategies/sandbox/:name', async (req, res) => {
    const errors = validateStrategyParams(req.body);
    if (errors.length) return res.status(400).json({ errors });
    const strategy = await createStrategyVersion(req.params.name, 'sandbox', req.body);
    res.json(strategy);
  });

  app.get('/strategies/:name/:kind', async (req, res) => {
    const kind = req.params.kind as 'standard' | 'sandbox';
    const strategy = await getActiveStrategy(req.params.name, kind);
    if (!strategy) return res.status(404).json({ error: 'Chưa có strategy active' });
    res.json(strategy);
  });

  // -----------------------------------------------------------
  // Webhook — nhận lệnh từ Telegram/Discord bot (vd "/pause gmgn").
  // Luôn xác thực secret token qua header để tránh giả mạo gọi vào hệ thống.
  // -----------------------------------------------------------
  app.post('/webhook/:channel', (req, res) => {
    if (!WEBHOOK_SECRET || req.header('x-webhook-secret') !== WEBHOOK_SECRET) {
      return res.status(401).json({ error: 'Thiếu hoặc sai x-webhook-secret' });
    }
    // TODO: parse lệnh theo định dạng bot cụ thể (Telegram update / Discord interaction)
    res.json({ ok: true });
  });

  const httpServer = createServer(app);

  // -----------------------------------------------------------
  // WebSocket — broadcast delta realtime + catch-up khi reconnect.
  // Client kết nối: wss://host?since=<timestamp_ms>
  // -----------------------------------------------------------
  const wss = new WebSocketServer({ server: httpServer });

  wss.on('connection', (ws: WebSocket, req) => {
    const url = new URL(req.url ?? '', 'http://localhost');
    const since = Number(url.searchParams.get('since') ?? 0);

    if (since > 0) {
      const missed = recentEvents.filter((e) => e.at > since);
      for (const { event } of missed) ws.send(JSON.stringify(event));
    }

    const onEvent = (event: unknown) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
    };
    radarBus.on('event', onEvent);
    ws.on('close', () => radarBus.off('event', onEvent));
  });

  httpServer.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`[api] đang chạy ở cổng ${port}`);
  });
}

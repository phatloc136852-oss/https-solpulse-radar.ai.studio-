/**
 * SolPulse Radar - Cloudflare Worker for Smart Money & Bot Wallet Tracking
 * Receives Webhooks from Helius/Shyft, filters transactions, and forwards valid alerts to Render backend.
 */

export interface Env {
  BACKEND_WEBHOOK_URL: string; // e.g. https://your-render-app.onrender.com/api/webhook/wallets
  RENDER_API_SECRET?: string;
}

// Top tracking wallets (5 Bot + 20 Smart Money)
const TRACKED_WALLETS = new Set<string>([
  // Example Bot wallets (including DNio5ket...)
  "DNio5ketGczp2dsB3jJCm3XNsRETaAM87q3YVMPA5F9z",
  "E8B7Edi7khrojzqFgW4iJJ2Lii2jvv9B9kivkwpPfHeq",
  "BtHnhjh8Ta2vGZkrL76AmXMur1ADo3tpRo2kQMe2BCSU",
  // Add other smart money / bot wallets here up to 25
]);

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: { waitUntil: (promise: Promise<unknown>) => void }
  ): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    try {
      const payload = await request.json() as any;
      
      // Helius or Shyft webhook payload parsing
      // Usually an array of transaction objects
      const txs = Array.isArray(payload) ? payload : [payload];
      const validEvents = [];

      for (const tx of txs) {
        // Basic filter: ensure success and non-empty account data
        if (tx.err && tx.err !== null) continue;

        // Check if any tracked wallet is involved in accountData or tokenTransfers
        const accountData = tx.accountData || [];
        const tokenTransfers = tx.tokenTransfers || [];
        const nativeTransfers = tx.nativeTransfers || [];

        let matchedWallet = "";
        for (const acc of accountData) {
          if (TRACKED_WALLETS.has(acc.account)) {
            matchedWallet = acc.account;
            break;
          }
        }

        if (!matchedWallet) {
          // Check transfers
          for (const t of [...tokenTransfers, ...nativeTransfers]) {
            if (TRACKED_WALLETS.has(t.fromUserAccount) || TRACKED_WALLETS.has(t.toUserAccount)) {
              matchedWallet = TRACKED_WALLETS.has(t.fromUserAccount) ? t.fromUserAccount : t.toUserAccount;
              break;
            }
          }
        }

        if (!matchedWallet) continue;

        // Extract minted token if present in tokenTransfers
        const buyTransfer = tokenTransfers.find((t: any) => t.toUserAccount === matchedWallet || t.mint);
        if (!buyTransfer || !buyTransfer.mint) continue;

        // Filter out WSOL or USDC mints
        const mint = buyTransfer.mint;
        if (mint === "So11111111111111111111111111111111111111112" || mint === "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v") {
          continue;
        }

        validEvents.push({
          wallet: matchedWallet,
          mint: mint,
          signature: tx.signature,
          timestamp: tx.timestamp || Math.floor(Date.now() / 1000),
          raw: tx
        });
      }

      if (validEvents.length > 0 && env.BACKEND_WEBHOOK_URL) {
        // Forward filtered events to Render backend asynchronously
        ctx.waitUntil(
          fetch(env.BACKEND_WEBHOOK_URL, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(env.RENDER_API_SECRET ? { "x-api-secret": env.RENDER_API_SECRET } : {}),
            },
            body: JSON.stringify({ events: validEvents }),
          }).catch(() => {})
        );
      }

      return new Response(JSON.stringify({ ok: true, processed: validEvents.length }), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    } catch (err: any) {
      return new Response(JSON.stringify({ ok: false, error: err.message }), {
        headers: { "content-type": "application/json" },
        status: 500,
      });
    }
  },
};

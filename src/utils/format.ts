import type { PushAlertEvent } from '../shared/types';

export function formatUsd(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

export function formatPriceUsd(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  if (val >= 1) return `$${val.toFixed(2)}`;
  if (val >= 0.01) return `$${val.toFixed(4)}`;
  return `$${val.toFixed(7)}`;
}

export function formatAge(minutes: number | null): string {
  if (minutes === null || !Number.isFinite(minutes)) return '—';
  if (minutes < 60) return `${Math.round(minutes)}p`;
  if (minutes < 1440) return `${(minutes / 60).toFixed(1)}h`;
  return `${(minutes / 1440).toFixed(1)}d`;
}

export function formatTimeAgo(iso: string | null): string {
  if (!iso) return '—';
  const diffSec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 60) return `${diffSec}s trước`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}p trước`;
  return `${Math.floor(diffSec / 3600)}h trước`;
}

export function shortenMint(mint: string): string {
  if (mint.length <= 10) return mint;
  return `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

export function getDebotAppUrl(mint: string): string {
  return `https://debot.ai/token/solana/${mint}`;
}

export function getDebotLinkProps(): { target?: '_blank'; rel?: 'noopener noreferrer' } {
  if (typeof window === 'undefined') {
    return { target: '_blank', rel: 'noopener noreferrer' };
  }
  let inIframe = false;
  try {
    inIframe = window.self !== window.top;
  } catch {
    inIframe = true;
  }
  const isMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '');
  // On mobile Safari/Chrome/PWA outside iframes, omitting target="_blank" allows
  // iOS Universal Links (https://debot.ai/token/solana/...) to launch the installed DeBot app directly.
  if (isMobile && !inIframe) {
    return {};
  }
  return { target: '_blank', rel: 'noopener noreferrer' };
}

export function playAlertChime(): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const gain = ctx.createGain();

    osc1.type = 'sine';
    osc2.type = 'sine';
    osc1.frequency.setValueAtTime(880, now);
    osc2.frequency.setValueAtTime(1318.5, now + 0.09);

    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.35);

    osc1.connect(gain);
    osc2.connect(gain);
    gain.connect(ctx.destination);

    osc1.start(now);
    osc2.start(now + 0.09);
    osc1.stop(now + 0.35);
    osc2.stop(now + 0.35);
  } catch {
    // Ignore autoplay restrictions before user interaction
  }
}

export function triggerBrowserPush(alert: PushAlertEvent): void {
  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;

  try {
    const notification = new Notification(`Đạt điều kiện: $${alert.symbol}`, {
      body: `MC ${formatUsd(alert.mc)} · Tuổi ${formatAge(alert.ageMinutes)} · ${alert.holders} holders · @${alert.caller} (${alert.interactions} tương tác)`,
      tag: `solpulse-${alert.mint}`,
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch {
    // Some embedded contexts restrict Notification constructor
  }
}

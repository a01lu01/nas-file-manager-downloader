import type { GallerySummary, TaskCounts, TaskSummary } from '../types';

export type RateUnit = 'MB/s' | 'Mbps' | 'KB/s';

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return idx === 0
    ? `${Math.round(value)} B`
    : `${value.toFixed(value >= 100 ? 1 : 2)} ${units[idx]}`;
}

export function formatSpeedBytesPerSec(bpsBytes: number | null | undefined): string {
  if (bpsBytes === null || bpsBytes === undefined || !Number.isFinite(bpsBytes) || bpsBytes < 0) {
    return '—';
  }
  if (bpsBytes === 0) return '0 B/s';
  if (bpsBytes >= 1024 * 1024) {
    return `${(bpsBytes / (1024 * 1024)).toFixed(2)} MiB/s`;
  }
  if (bpsBytes >= 1024) {
    return `${(bpsBytes / 1024).toFixed(1)} KiB/s`;
  }
  return `${Math.round(bpsBytes)} B/s`;
}

/**
 * Format bit/s limit into human-readable MB/s (and Mbps) text.
 * Backend stores bit/s where 8,000,000 bps = 1 MB/s = 8 Mbps.
 */
export function formatLimitBps(bps: number, unlimitedLabel: string): string {
  if (!Number.isFinite(bps) || bps <= 0) return unlimitedLabel;
  const mbPerSec = bps / 8_000_000;
  if (mbPerSec >= 1) {
    return `${bpsToInput(bps, 'MB/s')} MB/s (${bpsToInput(bps, 'Mbps')} Mbps)`;
  }
  return `${bpsToInput(bps, 'KB/s')} KB/s (${trimDecimal(bps / 1000, 3)} kbps)`;
}

export function trimDecimal(n: number, digits = 2): string {
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(digits).replace(/\.?0+$/, '');
}

export function bpsToInput(bps: number, unit: RateUnit): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0';
  // One bit/s is exactly 0.000000125 MB/s. Round-trip every integer up to 10^12.
  if (unit === 'MB/s') return trimDecimal(bps / 8_000_000, 9);
  if (unit === 'Mbps') return trimDecimal(bps / 1_000_000, 6);
  return trimDecimal(bps / 8_000, 6);
}

export function parseRateInput(
  raw: string,
  unit: RateUnit
): { ok: true; bps: number } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '0') return { ok: true, bps: 0 };
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return { ok: false };
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return { ok: false };
  const factor = unit === 'MB/s' ? 8_000_000 : unit === 'Mbps' ? 1_000_000 : 8_000;
  const bps = Math.round(num * factor);
  if (!Number.isSafeInteger(bps) || (num > 0 && bps === 0) || bps > 1e12) return { ok: false };
  return { ok: true, bps };
}

export function formatTimestamp(unixSec: number | null | undefined, locale: string): string {
  if (!unixSec || !Number.isFinite(unixSec)) return '—';
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(unixSec * 1000));
  } catch {
    return new Date(unixSec * 1000).toISOString();
  }
}

export function formatShortTime(unixSec: number | null | undefined, locale: string): string {
  if (!unixSec || !Number.isFinite(unixSec)) return '—';
  try {
    return new Intl.DateTimeFormat(locale, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(unixSec * 1000));
  } catch {
    return new Date(unixSec * 1000).toISOString();
  }
}

export function formatCountdown(targetUnixSec: number, nowSec: number): string {
  const diff = Math.max(0, Math.ceil(targetUnixSec - nowSec));
  const hours = Math.floor(diff / 3600);
  const mins = Math.floor((diff % 3600) / 60);
  const secs = diff % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function taskDisplayTitle(task: TaskSummary): string {
  if (task.channel === 'files') return task.filename || task.source_host;
  if (task.kind === 'account' && task.handle) {
    return `@${task.handle}`;
  }
  if (task.paths.length > 0) {
    const first = task.paths[0];
    const parts = first.split('/').filter(Boolean);
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }
  if (task.url) {
    try {
      const u = new URL(task.url);
      return `${u.hostname.replace(/^www\./, '')}${u.pathname}`;
    } catch {
      return task.url;
    }
  }
  if (task.handle) return `@${task.handle}`;
  return `${task.site} · ${task.id.slice(0, 8)}`;
}

export function summarizeCounts(counts: TaskCounts) {
  const saved = counts.published ?? 0;
  const verified = counts.verified ?? 0;
  const existing = counts.skipped ?? 0;
  const failed = counts.failed ?? 0;
  const total = Object.values(counts).reduce<number>((sum, n) => sum + (n ?? 0), 0);
  return { saved, verified, existing, failed, total };
}

export function taskProgress(task: Pick<GallerySummary, 'counts' | 'expected_items'>) {
  const { saved, existing, verified, failed } = summarizeCounts(task.counts);
  const downloaded = saved + verified;
  const processed = downloaded + existing;
  const n = task.expected_items;
  const expected = n != null && Number.isSafeInteger(n) && n > 0 ? n : null;
  // Rounding to the nearest percent can show 100% while files are still missing.
  const pct =
    expected === null ? null : Math.min(100, Math.max(0, Math.floor((100 * processed) / expected)));
  return { saved, existing, failed, downloaded, expected, pct };
}

export function generateRequestKey(prefix = 'web'): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : Math.random().toString(36).slice(2, 14);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

export function isAuthPauseReason(reason: string | null | undefined): boolean {
  return (
    reason === 'credential_required' ||
    reason === 'credential_invalid' ||
    reason === 'credential_changed' ||
    reason === 'credential_unavailable'
  );
}

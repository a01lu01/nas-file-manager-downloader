import type { SiteInfo, SiteKey, TaskKind } from '../types';

const MAX_SITE_COOKIE_BYTES = 512 * 1024;
const MAX_RAW_IMPORT_BYTES = 16 * 1024 * 1024;
const PATH_RE = /^\/[!-~]*$/;
const NAME_RE = /^[\w.-]+$/;
// Matches backend: RFC 6265 cookie-octet + quotes + '=' (0x3D), rejecting ';' (0x3B), whitespace, and CTLs.
const VALUE_RE = /^[!-:<-~]*$/;
const EXPIRY_NUM_RE = /^(?:-1|[0-9]{1,15}(?:\.[0-9]{1,9})?)$/;

const strings = (items: unknown): items is string[] =>
  Array.isArray(items) && items.every((item) => typeof item === 'string' && item.length > 0);

export function validSites(sites: SiteInfo[]): boolean {
  return Array.isArray(sites) && sites.length > 0 && sites.every((site) =>
    typeof site?.key === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(site.key) &&
    typeof site.label === 'string' && !!site.label.trim() &&
    typeof site.default_visible === 'boolean' &&
    strings(site.kinds) && site.kinds.length > 0 &&
    site.kinds.every((k) => ['project', 'album', 'post', 'account'].includes(k)) &&
    strings(site.media) && site.media.length > 0 &&
    site.media.every((m) => ['photo', 'animated_gif', 'video'].includes(m)) &&
    strings(site.examples) && site.examples.every((example) => example.startsWith('https://')) &&
    strings(site.cookie_domains) &&
    site.cookie_domains.every((domain) => /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain)) &&
    strings(site.cookie_required) &&
    site.cookie_required.every((kind) => site.cookie_domains.length && site.kinds.includes(kind))
  ) && new Set(sites.map((s) => s.key)).size === sites.length;
}

export function siteName(sites: readonly SiteInfo[], key: SiteKey) {
  return sites.find((site) => site.key === key)?.label ?? key;
}

export function visibleSites(
  sites: readonly SiteInfo[],
  keep: readonly SiteKey[] = [],
  counts?: Record<SiteKey, number>,
) {
  return sites.filter((s) => s.default_visible || keep.includes(s.key) || (counts?.[s.key] ?? 0) > 0);
}

export function optionalCookie(site: SiteInfo | undefined, kind: TaskKind | undefined) {
  return !!site?.cookie_domains.length && !!kind &&
    site.kinds.includes(kind) && !site.cookie_required.includes(kind);
}

// Resolve the entire file before upload. Never keep or return names or values.
// Even expired rows must belong to the same site, just like the server's parser.
export async function detectCookieSite(file: File, sites: readonly SiteInfo[], expected?: SiteKey) {
  if (file.size > MAX_SITE_COOKIE_BYTES) return { error: 'file_too_large' } as const;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    return { error: 'invalid_cookie_file' } as const;
  }
  const domains = new Set<string>();
  for (const line of text.split(/[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]/)) {
    if (!line || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    const fields = line.replace(/^#HttpOnly_/, '').split('\t');
    if (fields.length !== 7 || !fields[0] ||
        fields[1] !== (fields[0].startsWith('.') ? 'TRUE' : 'FALSE')) {
      return { error: 'invalid_cookie_file' } as const;
    }
    domains.add(fields[0].toLowerCase().replace(/^\./, ''));
  }
  if (!domains.size) return { error: 'invalid_cookie_file' } as const;
  const matches = sites.filter((s) =>
    (!expected || s.key === expected) && [...domains].every((d) => s.cookie_domains.includes(d))
  );
  if (!matches.length) return { error: 'unrelated_domain' } as const;
  if (matches.length > 1) return { error: 'ambiguous_cookie_site' } as const;
  return { site: matches[0].key } as const;
}

interface ParsedCookieRow {
  host: string;
  includeSubdomains: boolean;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  expiry: number;
  name: string;
  value: string;
}

export interface SiteCookieMatch {
  site: SiteKey;
  entries: number;
  file: File;
  oversized: boolean;
}

export type ExtractCookieResult =
  | {
      matches: SiteCookieMatch[];
      ignoredCount: number;
      expiredCount: number;
      error?: undefined;
    }
  | {
      error:
        | 'file_too_large'
        | 'invalid_cookie_encoding'
        | 'invalid_cookie_structure'
        | 'invalid_cookie_chars'
        | 'no_supported_site_cookies'
        | 'cookie_expired';
      matches?: undefined;
    };

function parseExpiry(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return 0;
  if (typeof raw === 'boolean') return null;
  let value: number;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    if (raw === -1) return 0;
    if (raw < 0) return null;
    value = Math.trunc(raw);
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '-1') return 0;
    if (!EXPIRY_NUM_RE.test(trimmed)) return null;
    value = Math.trunc(Number(trimmed));
  } else {
    return null;
  }
  if (!Number.isFinite(value) || value < 0 || value >= 1e15) return null;
  if (value >= 1e12) value = Math.floor(value / 1000);
  return value;
}

function parseRowsFromJson(text: string): { rows?: ParsedCookieRow[]; error?: 'invalid_cookie_structure' } {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { error: 'invalid_cookie_structure' };
  }
  if (!Array.isArray(data) || !data.length) return { error: 'invalid_cookie_structure' };
  const rows: ParsedCookieRow[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: 'invalid_cookie_structure' };
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.domain !== 'string' || !obj.domain.trim()) {
      return { error: 'invalid_cookie_structure' };
    }
    if (typeof obj.name !== 'string' || typeof obj.value !== 'string') {
      return { error: 'invalid_cookie_structure' };
    }
    const path = obj.path === undefined ? '/' : obj.path;
    if (typeof path !== 'string') return { error: 'invalid_cookie_structure' };
    const hostOnly = obj.hostOnly;
    if (hostOnly !== undefined && typeof hostOnly !== 'boolean') {
      return { error: 'invalid_cookie_structure' };
    }
    const includeSubdomains =
      hostOnly === undefined ? obj.domain.trim().startsWith('.') : !hostOnly;
    const secure = Boolean(obj.secure);
    const httpOnly = Boolean(obj.httpOnly);
    const session = obj.session;
    if (session !== undefined && typeof session !== 'boolean') {
      return { error: 'invalid_cookie_structure' };
    }
    let expiry: number | null;
    if (session === true) {
      expiry = 0;
    } else if ('expirationDate' in obj) {
      expiry = parseExpiry(obj.expirationDate);
    } else if ('expires' in obj) {
      expiry = parseExpiry(obj.expires);
    } else {
      expiry = 0;
    }
    if (expiry === null) return { error: 'invalid_cookie_structure' };
    rows.push({
      host: obj.domain.trim().toLowerCase().replace(/^\./, ''),
      includeSubdomains,
      path,
      secure,
      httpOnly,
      expiry,
      name: obj.name,
      value: obj.value,
    });
  }
  return { rows };
}

function parseRowsFromNetscape(text: string): { rows?: ParsedCookieRow[]; error?: 'invalid_cookie_structure' } {
  const rows: ParsedCookieRow[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine;
    if (!line || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    const httpOnly = line.startsWith('#HttpOnly_');
    const parts = (httpOnly ? line.slice('#HttpOnly_'.length) : line).split('\t');
    if (parts.length !== 7 || !parts[0]) return { error: 'invalid_cookie_structure' };
    const [domain, sub, path, secureRaw, expiryRaw, name, value] = parts;
    const subUpper = sub.toUpperCase();
    const secureUpper = secureRaw.toUpperCase();
    if (
      (subUpper !== 'TRUE' && subUpper !== 'FALSE') ||
      (secureUpper !== 'TRUE' && secureUpper !== 'FALSE')
    ) {
      return { error: 'invalid_cookie_structure' };
    }
    const expiry = parseExpiry(expiryRaw);
    if (expiry === null) return { error: 'invalid_cookie_structure' };
    rows.push({
      host: domain.trim().toLowerCase().replace(/^\./, ''),
      includeSubdomains: subUpper === 'TRUE',
      path,
      secure: secureUpper === 'TRUE',
      httpOnly,
      expiry,
      name,
      value,
    });
  }
  if (!rows.length) return { error: 'invalid_cookie_structure' };
  return { rows };
}

function serializeNetscape(rows: ParsedCookieRow[]): string {
  const lines = ['# Netscape HTTP Cookie File'];
  for (const r of rows) {
    const domain = r.includeSubdomains ? '.' + r.host : r.host;
    const prefix = r.httpOnly ? '#HttpOnly_' : '';
    lines.push(
      [
        prefix + domain,
        r.includeSubdomains ? 'TRUE' : 'FALSE',
        r.path,
        r.secure ? 'TRUE' : 'FALSE',
        String(r.expiry),
        r.name,
        r.value,
      ].join('\t')
    );
  }
  return lines.join('\n') + '\n';
}

/**
 * Parse a single-site or full-browser Cookie file (Netscape .txt or browser JSON array)
 * locally in the browser, discard all unrelated domains, and split into per-site Netscape files.
 */
export async function extractSiteCookies(
  file: File,
  sites: readonly SiteInfo[],
  expected?: SiteKey,
  asOfSec = Math.floor(Date.now() / 1000)
): Promise<ExtractCookieResult> {
  if (file.size > MAX_RAW_IMPORT_BYTES) return { error: 'file_too_large' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
  } catch {
    return { error: 'invalid_cookie_encoding' };
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const trimmed = text.trimStart();
  const parsed = trimmed.startsWith('[')
    ? parseRowsFromJson(trimmed)
    : parseRowsFromNetscape(text);
  if (parsed.error || !parsed.rows) {
    return { error: parsed.error ?? 'invalid_cookie_structure' };
  }

  const targetSites = sites.filter(
    (s) => s.cookie_domains.length > 0 && (!expected || s.key === expected)
  );
  const buckets = new Map<SiteKey, ParsedCookieRow[]>();
  let ignoredCount = 0;
  let expiredCount = 0;
  let matchedAnyDomain = false;

  for (const row of parsed.rows) {
    const matchedSites = targetSites.filter((s) => s.cookie_domains.includes(row.host));
    if (!matchedSites.length) {
      ignoredCount += 1;
      continue;
    }
    matchedAnyDomain = true;
    if (!PATH_RE.test(row.path) || !NAME_RE.test(row.name) || !VALUE_RE.test(row.value)) {
      return { error: 'invalid_cookie_chars' };
    }
    if (row.expiry > 0 && row.expiry <= asOfSec) {
      expiredCount += 1;
      continue;
    }
    for (const site of matchedSites) {
      const list = buckets.get(site.key) ?? [];
      list.push(row);
      buckets.set(site.key, list);
    }
  }

  if (!matchedAnyDomain) {
    return { error: 'no_supported_site_cookies' };
  }

  const matches: SiteCookieMatch[] = [];
  for (const site of targetSites) {
    const rows = buckets.get(site.key);
    if (!rows || !rows.length) continue;
    const serialized = serializeNetscape(rows);
    const outFile = new File([serialized], `${site.key}-cookies.txt`, { type: 'text/plain' });
    matches.push({
      site: site.key,
      entries: rows.length,
      file: outFile,
      oversized: outFile.size > MAX_SITE_COOKIE_BYTES,
    });
  }

  if (!matches.length) {
    return { error: 'cookie_expired' };
  }

  return { matches, ignoredCount, expiredCount };
}

import type { SiteInfo, SiteKey, TaskKind } from '../types';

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

export function visibleSites(sites: readonly SiteInfo[], showAll = false, keep: SiteKey[] = []) {
  return sites.filter((s) => showAll || s.default_visible || keep.includes(s.key));
}

export function optionalCookie(site: SiteInfo | undefined, kind: TaskKind | undefined) {
  return !!site?.cookie_domains.length && !!kind &&
    site.kinds.includes(kind) && !site.cookie_required.includes(kind);
}

// Resolve the entire file before upload. Never keep or return names or values.
// Even expired rows must belong to the same site, just like the server's parser.
export async function detectCookieSite(file: File, sites: readonly SiteInfo[], expected?: SiteKey) {
  if (file.size > 512 * 1024) return { error: 'file_too_large' } as const;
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

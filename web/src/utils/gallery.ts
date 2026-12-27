import type {
  AuthMode, MediaKind, OutputFormat, SiteKey, SubmitRowResult, TaskEntryInput, TaskKind,
} from '../types';
import { type DateRange, emptyRange, rangeIssue } from './dateRange.ts';
import { generateRequestKey } from './format.ts';

export interface DraftRow extends DateRange {
  row: number;
  rawUrl: string;
  requestKey: string;
  kind?: TaskKind;
  site?: SiteKey;
  resolved: SubmitRowResult;
  dirty: boolean;
  auth: AuthMode;
  mode: 'all' | 'range';
  media: MediaKind[];
  targetSubdir: string;
  outputFormat: OutputFormat;
  selectedAccount: boolean;
}

export function parseLinks(text: string) {
  return text.split(/\r?\n/).map((url, i) => ({ rawUrl: url.trim(), row: i + 1 }))
    .filter((line) => line.rawUrl);
}

type Link = Pick<DraftRow, 'rawUrl' | 'row'>;

// Returning to paste mode must not silently reset an account range to a full scan.
// Match each occurrence only once, even when the input contains identical URLs.
export function matchDrafts(lines: Link[], previous: DraftRow[]): (Link | DraftRow)[] {
  const remaining = previous.slice();
  return lines.map((line) => {
    const i = remaining.findIndex((draft) => draft.rawUrl === line.rawUrl);
    if (i < 0) return line;
    const [draft] = remaining.splice(i, 1);
    return draft.kind ? { ...draft, row: line.row } : line;
  });
}

export function createDraft(
  line: Link,
  result: SubmitRowResult,
  defaultTarget: string,
  defaultFormat: OutputFormat
): DraftRow {
  return {
    ...line,
    requestKey: generateRequestKey('gallery'),
    kind: result.kind,
    site: result.site,
    resolved: result,
    dirty: false,
    auth: result.auth ?? 'public',
    mode: 'all',
    ...emptyRange(),
    media: result.media ?? ['photo'],
    targetSubdir: result.target ?? defaultTarget,
    outputFormat: result.output ?? defaultFormat,
    selectedAccount: result.kind === 'account' && !result.error,
  };
}

type Options = Pick<DraftRow, 'auth' | 'mode' | keyof DateRange | 'media' | 'targetSubdir' | 'outputFormat'>;

export function editDraft(row: DraftRow, patch: Partial<Options>, bulk = false): DraftRow {
  // A rejected duplicate must stay excluded when other rows change.
  if (bulk && row.resolved.error) return row;
  return { ...row, ...patch, dirty: true };
}

export function entryFor(row: DraftRow): TaskEntryInput {
  const entry = {
    request_key: row.requestKey,
    url: row.rawUrl,
    target_subdir: row.targetSubdir.trim(),
  };
  if (row.kind !== 'account') {
    return { ...entry, auth: row.auth, output_format: row.outputFormat };
  }
  return {
    ...entry,
    auth: row.auth,
    mode: row.mode,
    timezone: row.timezone,
    media: row.media,
    ...(row.mode === 'range' ? { start: row.start.trim(), end: row.end.trim() } : {}),
  };
}

export function draftRangeIssue(row: DraftRow) {
  return row.kind === 'account' && row.mode === 'range' ? rangeIssue(row) : null;
}

export function ready(row: DraftRow) {
  return Boolean(row.kind && !row.dirty && !draftRangeIssue(row) && !row.resolved.error && row.resolved.status);
}

export async function preflight(
  rows: (DraftRow | Link)[],
  resolve: (entries: TaskEntryInput[]) => Promise<{ results: SubmitRowResult[] }>,
  defaultTarget = '',
  defaultFormat: OutputFormat = 'folder'
): Promise<DraftRow[]> {
  // An incomplete range keeps its place and request key, but has no preflight result.
  const candidates = rows.filter((row) =>
    !('resolved' in row) || (row.dirty ? draftRangeIssue(row) !== 'incomplete' : ready(row))
  );
  const entries = candidates.map((row) =>
    'resolved' in row ? entryFor(row) : { url: row.rawUrl }
  );
  const { results } = entries.length ? await resolve(entries) : { results: [] };
  const checks = new Map(candidates.map((row, i) => [row, results[i]]));
  return rows.map((row) => {
    if (!('resolved' in row)) {
      return createDraft(row, checks.get(row)!, defaultTarget, defaultFormat);
    }
    const resolved = checks.get(row);
    return resolved ? { ...row, dirty: false, resolved } : row;
  });
}

export function approvalChanged(before: DraftRow[], after: DraftRow[]) {
  return after.some((r, i) => {
    const prev = before[i].resolved;
    // A user may correct one invalid row and submit before the debounce fires.
    // That exception must never suppress a change to another row or a pause reason.
    if (before[i].dirty && prev.error && r.resolved.status === 'pending' && !r.resolved.error) {
      return false;
    }
    return r.resolved.error !== prev.error || r.resolved.reason !== prev.reason ||
      r.resolved.status !== prev.status;
  });
}

export function mergeReceipt(rows: DraftRow[], results: SubmitRowResult[]) {
  let index = 0;
  return rows.map((row) => {
    const result = ready(row) ? results[index++] : row.resolved;
    return { draft: row, rawUrl: row.rawUrl, result: { ...result, row: row.row } };
  });
}

export function accountRange(account_id: number, start: string, end: string, timezone: string): TaskEntryInput {
  return {
    account_id,
    mode: 'range',
    start: start.trim(),
    end: end.trim(),
    timezone,
    request_key: generateRequestKey('rng-' + account_id),
  };
}

export function accountUpdates(ids: number[]): TaskEntryInput[] {
  return ids.map((account_id) => ({
    account_id,
    mode: 'incremental',
    request_key: generateRequestKey('inc-' + account_id),
  }));
}

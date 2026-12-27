import type {
  AccountSource,
  AuthStatus,
  BatchActionResponse,
  CookieCheckResult,
  CookieImportResult,
  SettingsData,
  ChannelImpact,
  ChannelFilter,
  FileInput,
  FileResult,
  TaskSummary,
  SiteCredentialSummary,
  SiteInfo,
  SiteKey,
  SubmitResponse,
  SystemStatus,
  TaskAction,
  TaskDetail,
  TaskEntryInput,
  TaskEventLog,
  TaskListResponse,
  TaskStatus,
} from '../types';
import { validSites } from '../utils/sites.ts';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

type UnauthorizedHandler = () => void;
let onUnauthorized: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  onUnauthorized = handler;
}

interface RequestOptions<T> {
  accept: (data: T) => boolean;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  rawBody?: BodyInit;
  contentType?: string | null;
  signal?: AbortSignal;
  suppressUnauthorized?: boolean;
}

async function request<T>(path: string, opts: RequestOptions<T>): Promise<T> {
  const method = opts.method ?? 'GET';
  const headers: Record<string, string> = {};
  if (method !== 'GET') {
    headers['X-NFM-Request'] = '1';
  }
  let body: BodyInit | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
    if (opts.contentType) {
      headers['Content-Type'] = opts.contentType;
    }
  } else if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }

  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timeout = setTimeout(cancel, 30000);
  opts.signal?.addEventListener('abort', cancel, { once: true });
  try {
    opts.signal?.throwIfAborted();
    const res = await fetch(`/api${path}`, {
      method,
      headers,
      body,
      credentials: 'same-origin',
      redirect: 'error',
      signal: controller.signal,
    });
    const json = res.headers.get('content-type')?.split(';')[0].trim() === 'application/json';
    const data = json ? await res.json().catch(() => null) : null;
    opts.signal?.throwIfAborted();
    if (controller.signal.aborted) throw new ApiError(0, 'network_error');
    if (!res.ok) {
      const code = typeof data?.error === 'string' ? data.error : `http_${res.status}`;
      if (res.status === 401 && code === 'unauthorized' && !opts.suppressUnauthorized) {
        onUnauthorized?.();
      }
      throw new ApiError(res.status, code);
    }
    if (!data || typeof data !== 'object' || !opts.accept(data)) {
      throw new ApiError(res.status, 'invalid_response');
    }
    return data as T;
  } catch (err) {
    opts.signal?.throwIfAborted();
    if (err instanceof ApiError) throw err;
    throw new ApiError(0, 'network_error');
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', cancel);
  }
}

function validSettings(data: SettingsData) {
  const f = data.channels?.files;
  if (
    data.revision !== undefined &&
    !(
      Number.isSafeInteger(data.revision) &&
      data.revision >= 0 &&
      typeof f?.enabled === 'boolean' &&
      typeof f.allow_http === 'boolean' &&
      Number.isSafeInteger(f.concurrency) &&
      f.concurrency >= 1 &&
      f.concurrency <= 3 &&
      typeof f.default_target_subdir === 'string' &&
      Number.isSafeInteger(f.download_limit_bps) &&
      f.download_limit_bps >= 0
    )
  )
    return false;
  return (
    typeof data.channels?.gallery?.enabled === 'boolean' &&
    typeof data.default_target_subdir === 'string' &&
    ['folder', 'zip', 'cbz'].includes(data.output_format) &&
    [
      data.download_limit_bps,
      data.channels.gallery.download_limit_bps,
      data.min_free_bytes,
      data.max_auto_retries,
      data.cooldown_network_minutes,
      data.request_interval_ms,
      data.item_interval_ms,
    ].every((n) => Number.isSafeInteger(n) && n >= 0)
  );
}

function validSystem(data: SystemStatus) {
  return (
    validSites(data.sites) &&
    typeof data.channels?.gallery?.enabled === 'boolean' &&
    typeof data.paused === 'boolean' &&
    typeof data.version === 'string' &&
    !!data.cooldowns &&
    Number.isFinite(data.bytes_per_second)
  );
}

function validStatus(status: unknown): status is TaskStatus {
  return (
    typeof status === 'string' &&
    ['pending', 'running', 'cooling_down', 'paused', 'completed', 'failed', 'cancelled'].includes(
      status
    )
  );
}

function validSubmission(data: SubmitResponse, length: number, sites?: readonly SiteInfo[]) {
  if (!Array.isArray(data.results) || data.results.length !== length) return false;
  return data.results.every((row, i) => {
    if (row?.row !== i + 1) return false;
    if (row.error !== undefined)
      return typeof row.error === 'string' && !!row.error && !row.task_id;
    if (!validStatus(row.status)) return false;
    if (!sites) {
      return (
        typeof row.task_id === 'string' &&
        !!row.task_id &&
        typeof row.batch_id === 'string' &&
        !!row.batch_id
      );
    }
    const site = sites.find((s) => s.key === row.site);
    if (!site || !row.kind || !site.kinds.includes(row.kind)) return false;
    const validAuth =
      row.auth === 'cookie'
        ? site.cookie_domains.length > 0
        : row.auth === 'public' && !site.cookie_required.includes(row.kind);
    return (
      validAuth &&
      (row.status === 'pending' || row.status === 'paused') &&
      typeof row.target === 'string' &&
      (row.output === 'folder' || row.output === 'zip' || row.output === 'cbz') &&
      Array.isArray(row.media) &&
      row.media.length > 0 &&
      row.media.every((kind) => site.media.includes(kind))
    );
  });
}

function validBatch(data: BatchActionResponse, ids: string[]) {
  return (
    Array.isArray(data.results) &&
    data.results.length === ids.length &&
    data.results.every(
      (r, i) =>
        r?.id === ids[i] &&
        (r.error === undefined ? validStatus(r.status) : typeof r.error === 'string' && !!r.error)
    )
  );
}

export interface WaitingSnapshot {
  ids: string[];
  token: string;
}

function validTask(task: TaskSummary) {
  if (!task?.id || !validStatus(task.status) || !task.counts || !Array.isArray(task.paths))
    return false;
  if (task.channel === 'gallery')
    return (
      task.engine === 'gallery-dl' && typeof task.site === 'string' && Array.isArray(task.media)
    );
  return (
    task.channel === 'files' &&
    task.kind === 'file' &&
    task.engine === 'http-stream' &&
    typeof task.source_host === 'string' &&
    !('url' in task) &&
    typeof task.plaintext === 'boolean' &&
    ['unknown', 'supported', 'unsupported'].includes(task.resume_support) &&
    ['pending', 'matched', 'calculated', 'mismatch'].includes(task.verification) &&
    [task.sha256, task.expected_sha256].every(
      (hash) => hash === null || (typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash))
    ) &&
    Number.isSafeInteger(task.file_revision) &&
    task.file_revision >= 0 &&
    Number.isSafeInteger(task.checkpoint_bytes) &&
    task.checkpoint_bytes >= 0 &&
    task.checkpoint_bytes <= task.written_bytes &&
    Number.isSafeInteger(task.written_bytes) &&
    task.written_bytes >= 0 &&
    (task.total_bytes === null ||
      (Number.isSafeInteger(task.total_bytes) && task.total_bytes >= task.written_bytes))
  );
}

export interface TaskQueryParams {
  channel?: ChannelFilter;
  engine?: 'gallery-dl' | 'http-stream';
  batch_id?: string;
  account_id?: number;
  site?: SiteKey;
  status?: TaskStatus | TaskStatus[];
  keyword?: string;
  since?: number;
  until?: number;
  offset?: number;
  limit?: number;
}

export const api = {
  authStatus(signal?: AbortSignal) {
    return request<AuthStatus>('/auth/status', {
      signal,
      suppressUnauthorized: true,
      accept: (data) => typeof data.authenticated === 'boolean' && typeof data.version === 'string',
    });
  },

  login(password: string) {
    return request<{ authenticated: boolean }>('/auth/login', {
      method: 'POST',
      body: { password },
      accept: (data) => data.authenticated === true,
      suppressUnauthorized: true,
    });
  },

  async logout() {
    try {
      await request<{ authenticated: boolean }>('/auth/logout', {
        method: 'POST',
        suppressUnauthorized: true,
        accept: (data) => data.authenticated === false,
      });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401 && err.code === 'unauthorized'))
        throw err;
    }
  },

  systemStatus(signal?: AbortSignal) {
    return request<SystemStatus>('/system/status', { signal, accept: validSystem });
  },

  systemPause(scope: 'global' | 'gallery' | 'files', paused: boolean) {
    return request<SystemStatus>('/system/pause', {
      method: 'POST',
      body: { scope, paused },
      accept: validSystem,
    });
  },

  getSettings(signal?: AbortSignal) {
    return request<SettingsData>('/settings', { signal, accept: validSettings });
  },

  channelImpact() {
    return request<ChannelImpact>('/settings/channel-impact', {
      accept: (data) =>
        Number.isSafeInteger(data.revision) &&
        (['gallery', 'files'] as const).every((key) => {
          const v = data.channels?.[key];
          return Number.isSafeInteger(v?.count) && v.count >= 0 && /^[a-f0-9]{64}$/.test(v.token);
        }),
    });
  },

  fileBatch(items: FileInput[], preview: boolean, signal?: AbortSignal) {
    return request<{ batch_id: string | null; results: FileResult[] }>(
      preview ? '/resolve' : '/tasks',
      {
        signal,
        method: 'POST',
        body: { items },
        accept: (data) =>
          Array.isArray(data.results) &&
          data.results.length === items.length &&
          data.results.every(
            (row, i) =>
              row?.row === i + 1 &&
              !('url' in row) &&
              (row.error !== undefined
                ? typeof row.error === 'string' && !row.task_id
                : preview
                  ? row.channel === 'files' &&
                    typeof row.source_host === 'string' &&
                    typeof row.target === 'string' &&
                    (row.status === 'pending' || row.status === 'paused')
                  : !!row.task_id && !!row.batch_id && validStatus(row.status))
          ),
      }
    );
  },

  restartFile(id: string, revision: number, url?: string) {
    return request<{ id: string; file_revision: number }>(
      '/tasks/' + encodeURIComponent(id) + '/restart-file',
      {
        method: 'POST',
        body: { confirm: true, file_revision: revision, url },
        accept: (data) => data.id === id && data.file_revision === revision + 1,
      }
    );
  },

  galleryImpact() {
    return request<{ count: number }>('/settings/gallery-impact', {
      accept: (data) => Number.isSafeInteger(data.count) && data.count >= 0,
    });
  },

  putSettings(settings: SettingsData, confirmCount?: number) {
    const query = confirmCount === undefined ? '' : '?confirm_count=' + confirmCount;
    return request<SettingsData>('/settings' + query, {
      accept: validSettings,
      method: 'PUT',
      body: settings,
    });
  },

  resolve(items: TaskEntryInput[], sites: readonly SiteInfo[], signal?: AbortSignal) {
    return request<SubmitResponse>('/resolve', {
      signal,
      accept: (data) => validSubmission(data, items.length, sites ?? []),
      method: 'POST',
      body: { items },
    });
  },

  submitTasks(items: TaskEntryInput[]) {
    return request<SubmitResponse>('/tasks', {
      accept: (data) => validSubmission(data, items.length),
      method: 'POST',
      body: { items },
    });
  },

  listTasks(params: TaskQueryParams = {}, signal?: AbortSignal) {
    const search = new URLSearchParams();
    if (params.channel) search.set('channel', params.channel);
    if (params.engine) search.set('engine', params.engine);
    if (params.batch_id) search.set('batch_id', params.batch_id);
    if (params.account_id !== undefined) search.set('account_id', String(params.account_id));
    if (params.site) search.set('site', params.site);
    if (params.status) {
      const value = Array.isArray(params.status) ? params.status.join(',') : params.status;
      if (value) search.set('status', value);
    }
    if (params.keyword) search.set('keyword', params.keyword);
    if (params.since !== undefined) search.set('since', String(params.since));
    if (params.until !== undefined) search.set('until', String(params.until));
    if (params.offset !== undefined) search.set('offset', String(params.offset));
    if (params.limit !== undefined) search.set('limit', String(params.limit));
    const qs = search.toString();
    return request<TaskListResponse>(`/tasks${qs ? `?${qs}` : ''}`, {
      signal,
      accept: (data) =>
        Number.isInteger(data.total) &&
        !!data.status_counts &&
        Array.isArray(data.items) &&
        data.items.every(validTask),
    });
  },

  getTask(id: string, offset = 0, limit = 100, signal?: AbortSignal) {
    return request<TaskDetail>(`/tasks/${encodeURIComponent(id)}?offset=${offset}&limit=${limit}`, {
      signal,
      accept: (data) =>
        data.id === id && Array.isArray(data.items) && !!data.counts && validTask(data),
    });
  },

  getTaskLogs(id: string, opts: { offset?: number; tail?: number } = {}, signal?: AbortSignal) {
    const search = new URLSearchParams();
    if (opts.tail !== undefined) search.set('tail', String(opts.tail));
    if (opts.offset !== undefined) search.set('offset', String(opts.offset));
    const qs = search.toString();
    return request<TaskEventLog[]>(`/tasks/${encodeURIComponent(id)}/logs${qs ? `?${qs}` : ''}`, {
      signal,
      accept: Array.isArray,
    });
  },

  taskAction(id: string, action: TaskAction) {
    return request<{ id: string; status: TaskStatus }>(
      `/tasks/${encodeURIComponent(id)}/${action}`,
      { method: 'POST', accept: (data) => data.id === id && validStatus(data.status) }
    );
  },

  batchAction(action: TaskAction, ids: string[]) {
    return request<BatchActionResponse>('/tasks/batch', {
      method: 'POST',
      body: { action, ids, confirm_count: ids.length },
      accept: (data) => validBatch(data, ids),
    });
  },

  deleteTask(id: string) {
    return request<{ deleted: boolean }>(`/tasks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      accept: (data) => data.deleted === true,
    });
  },

  listAccounts(signal?: AbortSignal) {
    return request<AccountSource[]>('/gallery/accounts', {
      signal,
      accept: (data) =>
        Array.isArray(data) &&
        data.every((a) => Number.isInteger(a?.id) && Array.isArray(a.media) && !!a.latest_counts),
    });
  },

  resetAccount(id: number) {
    return request<{ reset: boolean }>(`/gallery/accounts/${id}/reset`, {
      method: 'POST',
      body: { confirm: true },
      accept: (data) => data.reset === true,
    });
  },

  listCookies(signal?: AbortSignal) {
    return request<SiteCredentialSummary[]>('/cookies', {
      signal,
      accept: (data) =>
        Array.isArray(data) &&
        data.every(
          (item) =>
            !!item?.site && Number.isInteger(item.waiting_auth) && Number.isInteger(item.affected)
        ),
    });
  },

  waiting(site: SiteKey) {
    return request<WaitingSnapshot>(`/cookies/${encodeURIComponent(site)}/waiting`, {
      accept: (data) =>
        !!data.token &&
        Array.isArray(data.ids) &&
        data.ids.every((id) => typeof id === 'string') &&
        new Set(data.ids).size === data.ids.length,
    });
  },

  resumeWaiting(site: SiteKey, ids: string[], token: string) {
    return request<BatchActionResponse & { token: string }>(
      `/cookies/${encodeURIComponent(site)}/resume`,
      {
        method: 'POST',
        body: { ids, token },
        accept: (data) => !!data.token && validBatch(data, ids),
      }
    );
  },

  importCookie(site: SiteKey, file: File, confirmCount?: number) {
    const form = new FormData();
    form.append('file', file);
    const qs = new URLSearchParams({ site });
    if (confirmCount !== undefined) {
      qs.set('confirm_count', String(confirmCount));
    }
    return request<CookieImportResult>(`/cookies/import?${qs.toString()}`, {
      method: 'POST',
      rawBody: form,
      contentType: null,
      accept: (data) => data.site === site && data.imported === true,
    });
  },

  checkCookie(site: SiteKey) {
    return request<CookieCheckResult>(`/cookies/${encodeURIComponent(site)}/check`, {
      accept: (data) => typeof data.invalid === 'boolean' && Number.isInteger(data.valid_entries),
      method: 'POST',
    });
  },

  deleteCookie(site: SiteKey, confirmCount: number) {
    return request<CookieImportResult>(
      `/cookies/${encodeURIComponent(site)}?confirm_count=${confirmCount}`,
      {
        method: 'DELETE',
        accept: (data) => data.site === site && data.imported === false,
      }
    );
  },
};

export async function saveSettings(
  payload: SettingsData,
  previouslyEnabled: boolean,
  confirmed?: number
) {
  let count = confirmed;
  if (previouslyEnabled && !payload.channels.gallery.enabled && count === undefined) {
    const impact = await api.galleryImpact();
    if (impact.count > 0) return { confirmation: impact.count } as const;
    count = 0;
  }
  const saved = await api.putSettings(payload, count);
  return { saved } as const;
}

export async function restoreWaiting(site: SiteKey, snapshot: WaitingSnapshot) {
  const results: BatchActionResponse['results'] = [];
  let token = snapshot.token;
  try {
    for (let i = 0; i < snapshot.ids.length; i += 100) {
      const batch = await api.resumeWaiting(site, snapshot.ids.slice(i, i + 100), token);
      results.push(...batch.results);
      token = batch.token;
    }
    return { results, error: null };
  } catch (err) {
    // Only report acknowledged batches. Refresh and confirm again for the remainder.
    return { results, error: err instanceof ApiError ? err.code : 'network_error' };
  }
}

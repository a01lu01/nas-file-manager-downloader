import type {
  AccountSource,
  AuthStatus,
  BatchActionResponse,
  CookieCheckResult,
  CookieImportResult,
  SettingsData,
  SiteCredentialSummary,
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

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  rawBody?: BodyInit;
  contentType?: string | null;
  signal?: AbortSignal;
  suppressUnauthorized?: boolean;
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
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

  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers,
      body,
      credentials: 'same-origin',
      signal: opts.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ApiError(0, 'network_error');
  }

  let data: unknown = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const code =
      data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
        ? data.error
        : `http_${res.status}`;
    if (res.status === 401 && !opts.suppressUnauthorized && onUnauthorized) {
      onUnauthorized();
    }
    throw new ApiError(res.status, code);
  }

  return data as T;
}

export interface TaskQueryParams {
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
    return request<AuthStatus>('/auth/status', { signal, suppressUnauthorized: true });
  },

  login(password: string) {
    return request<{ authenticated: boolean }>('/auth/login', {
      method: 'POST',
      body: { password },
      suppressUnauthorized: true,
    });
  },

  logout() {
    return request<{ authenticated: boolean }>('/auth/logout', { method: 'POST' });
  },

  systemStatus(signal?: AbortSignal) {
    return request<SystemStatus>('/system/status', { signal });
  },

  systemPause(scope: 'global' | 'gallery', paused: boolean) {
    return request<SystemStatus>('/system/pause', {
      method: 'POST',
      body: { scope, paused },
    });
  },

  getSettings(signal?: AbortSignal) {
    return request<SettingsData>('/settings', { signal });
  },

  putSettings(settings: SettingsData) {
    return request<SettingsData>('/settings', {
      method: 'PUT',
      body: settings,
    });
  },

  resolve(items: TaskEntryInput[]) {
    return request<SubmitResponse>('/resolve', {
      method: 'POST',
      body: { items },
    });
  },

  submitTasks(items: TaskEntryInput[]) {
    return request<SubmitResponse>('/tasks', {
      method: 'POST',
      body: { items },
    });
  },

  listTasks(params: TaskQueryParams = {}, signal?: AbortSignal) {
    const search = new URLSearchParams();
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
    return request<TaskListResponse>(`/tasks${qs ? `?${qs}` : ''}`, { signal });
  },

  getTask(id: string, offset = 0, limit = 100, signal?: AbortSignal) {
    return request<TaskDetail>(`/tasks/${encodeURIComponent(id)}?offset=${offset}&limit=${limit}`, {
      signal,
    });
  },

  getTaskLogs(id: string, opts: { offset?: number; tail?: number } = {}, signal?: AbortSignal) {
    const search = new URLSearchParams();
    if (opts.tail !== undefined) search.set('tail', String(opts.tail));
    if (opts.offset !== undefined) search.set('offset', String(opts.offset));
    const qs = search.toString();
    return request<TaskEventLog[]>(`/tasks/${encodeURIComponent(id)}/logs${qs ? `?${qs}` : ''}`, {
      signal,
    });
  },

  taskAction(id: string, action: TaskAction) {
    return request<{ id: string; status: TaskStatus }>(
      `/tasks/${encodeURIComponent(id)}/${action}`,
      { method: 'POST' }
    );
  },

  batchAction(action: TaskAction, ids: string[]) {
    return request<BatchActionResponse>('/tasks/batch', {
      method: 'POST',
      body: { action, ids, confirm_count: ids.length },
    });
  },

  deleteTask(id: string) {
    return request<{ deleted: boolean }>(`/tasks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  listAccounts(signal?: AbortSignal) {
    return request<AccountSource[]>('/gallery/accounts', { signal });
  },

  resetAccount(id: number) {
    return request<{ reset: boolean }>(`/gallery/accounts/${id}/reset`, {
      method: 'POST',
      body: { confirm: true },
    });
  },

  listCookies(signal?: AbortSignal) {
    return request<SiteCredentialSummary[]>('/cookies', { signal });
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
    });
  },

  checkCookie(site: SiteKey) {
    return request<CookieCheckResult>(`/cookies/${site}/check`, {
      method: 'POST',
    });
  },

  deleteCookie(site: SiteKey, confirmCount: number) {
    return request<CookieImportResult>(`/cookies/${site}?confirm_count=${confirmCount}`, {
      method: 'DELETE',
    });
  },
};

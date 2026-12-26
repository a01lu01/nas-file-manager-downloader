import { useEffect, useMemo, useState } from 'react';
import {
  CalendarRange,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { api, ApiError } from '../api/client';
import { ConfirmModal } from '../components/ConfirmModal';
import {
  Empty,
  ErrorMessage,
  NoticeBanner,
  SiteBadge,
  StatusBadge,
} from '../components/Controls';
import { Modal } from '../components/Modal';
import { useI18n } from '../i18n';
import type {
  AccountSource,
  SiteKey,
  TaskEntryInput,
  TaskStatus,
  TaskSummary,
} from '../types';
import {
  formatShortTime,
  formatTimestamp,
  taskDisplayTitle,
} from '../utils/format';
import { useForegroundPolling, useLatestRequest } from '../utils/polling';
import { accountRange, accountUpdates } from '../utils/gallery';
import { boundedPage } from '../utils/requests';
import { TaskProgress } from '../components/TaskProgress';
import { useSites } from '../site-context';
import { visibleSites } from '../utils/sites';

type HistoryTab = 'tasks' | 'accounts';

interface HistoryPageProps {
  initialBatchId?: string | null;
  galleryEnabled: boolean;
  onClearInitialBatch: () => void;
  onOpenDetail: (taskId: string) => void;
}

const ALL_STATUSES: TaskStatus[] = [
  'running',
  'pending',
  'cooling_down',
  'paused',
  'completed',
  'failed',
  'cancelled',
];

const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Tokyo',
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
];

export function HistoryPage({
  initialBatchId,
  galleryEnabled,
  onClearInitialBatch,
  onOpenDetail,
}: HistoryPageProps) {
  const { lang, t, tCode } = useI18n();
  const [tab, setTab] = useState<HistoryTab>('tasks');

  // Task filters & pagination
  const [keyword, setKeyword] = useState('');
  const [batchId, setBatchId] = useState(initialBatchId ?? '');
  const sites = useSites();
  const [showAllSites, setShowAllSites] = useState(false);
  const [site, setSite] = useState<SiteKey>('');
  const [status, setStatus] = useState<TaskStatus | ''>('');
  const [sinceDate, setSinceDate] = useState('');
  const [untilDate, setUntilDate] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [accounts, setAccounts] = useState<AccountSource[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Task delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<TaskSummary | null>(null);

  // Account actions
  const [selectedAccounts, setSelectedAccounts] = useState<Set<number>>(new Set());
  const [updates, setUpdates] = useState<TaskEntryInput[] | null>(null);
  const [rangeRequest, setRangeRequest] = useState<TaskEntryInput | null>(null);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [retryIds, setRetryIds] = useState<string[] | null>(null);
  const [stale, setStale] = useState(false);
  const [resetTarget, setResetTarget] = useState<AccountSource | null>(null);
  const [rangeTarget, setRangeTarget] = useState<AccountSource | null>(null);
  const [rangeStart, setRangeStart] = useState('');
  const [rangeEnd, setRangeEnd] = useState('');
  const [rangeTz, setRangeTz] = useState('Asia/Shanghai');

  useEffect(() => {
    if (initialBatchId) {
      setBatchId(initialBatchId);
      setTab('tasks');
      setPage(1);
      onClearInitialBatch();
    }
  }, [initialBatchId, onClearInitialBatch]);

  const refresh = useLatestRequest(async (signal, silent: boolean = false) => {
    if (!silent) setLoading(true);
    try {
      if (tab === 'accounts') {
        const list = await api.listAccounts(signal);
        if (signal.aborted) return;
        setAccounts(list);
        const valid = new Set(list.map((a) => a.id));
        setSelectedAccounts((prev) => new Set([...prev].filter((id) => valid.has(id))));
      } else {
        const since = sinceDate ? new Date(sinceDate + 'T00:00:00') : null;
        const until = untilDate ? new Date(untilDate + 'T00:00:00') : null;
        if (until) until.setDate(until.getDate() + 1);
        const resp = await api.listTasks({
          keyword: keyword.trim() || undefined,
          batch_id: batchId.trim() || undefined,
          site: site || undefined,
          status: status || undefined,
          since: since ? since.getTime() / 1000 : undefined,
          until: until ? until.getTime() / 1000 : undefined,
          offset: (page - 1) * pageSize,
          limit: pageSize,
        }, signal);
        if (signal.aborted) return;
        setTasks(resp.items);
        setTotal(resp.total);
        setPage(boundedPage(page, resp.total, pageSize));
      }
      setStale(false);
    } catch (err) {
      if (signal.aborted) return;
      setStale(true);
      if (!silent) setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  });

  useEffect(() => {
    setTasks([]);
    void refresh();
  }, [tab, refresh, batchId, keyword, page, pageSize, sinceDate, site, status, untilDate]);

  useForegroundPolling(() => refresh(true), 30000, true);

  const failedIds = tasks.filter((task) => task.status === 'failed').map((task) => task.id);
  const retryFailed = async () => {
    if (busy || !retryIds?.length) return;
    setBusy(true);
    setError(null);
    try {
      const { results } = await api.batchAction('retry', retryIds);
      const failed = results.filter((r) => r.error);
      setNotice(t('queue.batchDone', { ok: results.length - failed.length, fail: failed.length }));
      if (failed.length) setError(failed.map((r) => r.id.slice(0, 12) + ' · ' + tCode(r.error)).join(' / '));
      await refresh(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setRetryIds(null);
      setBusy(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const startIdx = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const endIdx = Math.min(total, page * pageSize);

  const resetFilters = () => {
    setKeyword('');
    setBatchId('');
    setSite('');
    setStatus('');
    setSinceDate('');
    setUntilDate('');
    setPage(1);
  };

  const handleRetryTask = async (taskId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.taskAction(taskId, 'retry');
      await refresh(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteTask = async () => {
    if (!deleteTarget || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteTask(deleteTarget.id);
      setDeleteTarget(null);
      setNotice(t('history.deletedNotice'));
      await refresh(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const eligibleSelectedIds = useMemo(
    () =>
      accounts
        .filter((a) => selectedAccounts.has(a.id) && a.last_success_until !== null)
        .map((a) => a.id),
    [accounts, selectedAccounts]
  );

  const prepareUpdates = (ids: number[]) => {
    if (ids.length > 100) {
      setError(t('accounts.overLimit'));
      return;
    }
    setUpdates(accountUpdates(ids));
    setSubmissionError(null);
  };

  const handleCheckUpdates = async () => {
    if (!updates?.length || busy) return;
    setBusy(true);
    setError(null);
    setSubmissionError(null);
    try {
      const { results } = await api.submitTasks(updates);
      const failures = results.flatMap((row, i) => {
        if (!row.error) return [];
        const id = updates[i].account_id;
        const handle = accounts.find((a) => a.id === id)?.handle;
        return ['@' + (handle ?? id) + ' (#' + id + ') · ' + tCode(row.error)];
      });
      setNotice(t('accounts.updateSubmitted', { ok: results.length - failures.length, fail: failures.length }));
      if (failures.length) setError(failures.join(' / '));
      setUpdates(null);
      setSelectedAccounts(new Set());
      await refresh(true);
    } catch (err) {
      setSubmissionError((err instanceof ApiError ? tCode(err.code) : tCode('network_error')) +
        ' ' + t('common.unknownReceipt'));
    } finally {
      setBusy(false);
    }
  };

  const closeRange = () => {
    setRangeTarget(null);
    setRangeRequest(null);
    setSubmissionError(null);
  };

  const handleRangeSubmit = async () => {
    if (!rangeTarget || busy) return;
    if (!rangeStart.trim() || !rangeEnd.trim()) {
      setSubmissionError(tCode('invalid_range'));
      return;
    }
    const entry = rangeRequest ?? accountRange(rangeTarget.id, rangeStart, rangeEnd, rangeTz);
    setRangeRequest(entry);
    setBusy(true);
    setSubmissionError(null);
    setError(null);
    try {
      const { results: [row] } = await api.submitTasks([entry]);
      setRangeRequest(null);
      if (row.error) {
        setSubmissionError(tCode(row.error));
      } else {
        setNotice(t('accounts.updateSubmitted', { ok: 1, fail: 0 }));
        closeRange();
        await refresh(true);
      }
    } catch (err) {
      setSubmissionError((err instanceof ApiError ? tCode(err.code) : tCode('network_error')) +
        ' ' + t('common.unknownReceipt'));
    } finally {
      setBusy(false);
    }
  };

  const handleContinueUnfinished = async (acc: AccountSource) => {
    if (!acc.unfinished_task_id || busy) return;
    setBusy(true);
    setError(null);
    try {
      const detail = await api.getTask(acc.unfinished_task_id, 0, 1);
      if (detail.status === 'paused') {
        await api.taskAction(detail.id, 'resume');
        setNotice(t('accounts.continuedNotice', { handle: acc.handle }));
      } else if (detail.status === 'failed' || detail.status === 'cooling_down') {
        await api.taskAction(detail.id, 'retry');
        setNotice(t('accounts.continuedNotice', { handle: acc.handle }));
      } else {
        onOpenDetail(detail.id);
      }
      await refresh(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const handleResetAccount = async () => {
    if (!resetTarget || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.resetAccount(resetTarget.id);
      setNotice(t('accounts.resetDone', { handle: resetTarget.handle }));
      setResetTarget(null);
      await refresh(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="tasks-page">
      <div className="page-heading">
        <h1>{t('history.title')}</h1>
        <button
          type="button"
          className="button"
          onClick={() => void refresh()}
          disabled={loading}
        >
          <RefreshCw size={14} className={loading ? 'spin' : undefined} aria-hidden="true" />
          {t('common.refresh')}
        </button>
      </div>

      {stale ? <p className="task-error" role="status">{t('common.stale')}</p> : null}
      <ErrorMessage message={error} onDismiss={() => setError(null)} />
      <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />

      <div className="tasks-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'tasks'}
          className={`tasks-tab${tab === 'tasks' ? ' active' : ''}`}
          onClick={() => setTab('tasks')}
        >
          {t('history.tabTasks')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'accounts'}
          className={`tasks-tab${tab === 'accounts' ? ' active' : ''}`}
          onClick={() => setTab('accounts')}
        >
          {t('history.tabAccounts')}
          {tab === 'accounts' && !loading && !stale ? (
            <span className="tasks-tab-pill">{accounts.length}</span>
          ) : null}
        </button>
      </div>

      {tab === 'tasks' ? (
        <section className="tasks-card">
          <div className="tasks-toolbar">
            <label className="tasks-filter-field is-search">
              <span>{t('history.filterSearch')}</span>
              <div className="tasks-search-box">
                <Search size={14} aria-hidden="true" />
                <input
                  type="text"
                  value={keyword}
                  onChange={(e) => {
                    setKeyword(e.target.value);
                    setPage(1);
                  }}
                  placeholder={t('history.filterSearchPlaceholder')}
                />
                {keyword ? (
                  <button
                    type="button"
                    className="icon-button tasks-search-clear"
                    onClick={() => {
                      setKeyword('');
                      setPage(1);
                    }}
                    aria-label={t('common.clearSelection')}
                  >
                    <X size={13} />
                  </button>
                ) : null}
              </div>
            </label>

            <label className="tasks-filter-field">
              <span>{t('history.filterBatch')}</span>
              <input
                type="text"
                value={batchId}
                onChange={(e) => {
                  setBatchId(e.target.value);
                  setPage(1);
                }}
                placeholder={t('history.filterBatchPlaceholder')}
                style={{
                  height: 36,
                  padding: '5px 9px',
                  border: '1px solid var(--line)',
                  borderRadius: 7,
                  background: 'transparent',
                  color: 'inherit',
                }}
              />
            </label>

            <label className="tasks-filter-field">
              <span>{t('history.filterSite')}</span>
              <select
                value={site}
                onChange={(e) => {
                  setSite(e.target.value);
                  setPage(1);
                }}
              >
                <option value="">{t('common.all')}</option>
                {visibleSites(sites, showAllSites, [site]).map(({ key, label }) => (
                  <option key={key} value={key}>{label}</option>
                ))}
              </select>
            </label>
            {sites.some((s) => !s.default_visible) ? (
              <label className="add-check-label">
                <input type="checkbox" checked={showAllSites}
                  onChange={(e) => setShowAllSites(e.target.checked)} />
                {t('site.showAll')}
              </label>
            ) : null}

            <label className="tasks-filter-field">
              <span>{t('history.filterStatus')}</span>
              <select
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value as TaskStatus | '');
                  setPage(1);
                }}
              >
                <option value="">{t('common.all')}</option>
                {ALL_STATUSES.map((st) => (
                  <option key={st} value={st}>
                    {t(`status.${st}`)}
                  </option>
                ))}
              </select>
            </label>

            <label className="tasks-filter-field is-date">
              <span>{t('history.filterSince')}</span>
              <input
                type="date"
                value={sinceDate}
                onChange={(e) => {
                  setSinceDate(e.target.value);
                  setPage(1);
                }}
              />
            </label>

            <label className="tasks-filter-field is-date">
              <span>{t('history.filterUntil')}</span>
              <input
                type="date"
                value={untilDate}
                onChange={(e) => {
                  setUntilDate(e.target.value);
                  setPage(1);
                }}
              />
            </label>

            <div className="tasks-toolbar-actions">
              {failedIds.length > 0 ? (
                <button type="button" className="button" disabled={busy || !galleryEnabled || stale}
                  onClick={() => setRetryIds(failedIds)}>
                  {t('history.retryPage', { count: failedIds.length })}
                </button>
              ) : null}
              <button type="button" className="button" onClick={resetFilters}>
                {t('history.resetFilters')}
              </button>
            </div>
          </div>

          {tasks.length === 0 ? (
            <Empty title={t('history.emptyTasks')} />
          ) : (
            <div className="tasks-table-wrap">
              <table className="tasks-table">
                <thead>
                  <tr>
                    <th>{t('queue.colTarget')}</th>
                    <th>{t('queue.colStatus')}</th>
                    <th>{t('queue.colProgress')}</th>
                    <th>{t('queue.colSave')}</th>
                    <th>{t('queue.colTime')}</th>
                    <th className="tasks-col-center">{t('queue.colActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {tasks.map((task) => {
                    const isTerminal =
                      task.status === 'completed' ||
                      task.status === 'failed' ||
                      task.status === 'cancelled';
                    return (
                      <tr
                        key={task.id}
                        className={task.status === 'failed' ? 'is-attention-row' : undefined}
                      >
                        <td data-label={t('queue.colTarget')}>
                          <div className="tasks-path-cell">
                            <div className="tasks-tag-row">
                              <SiteBadge site={task.site} />
                              <span className="tasks-mini-tag">{t(`kind.${task.kind}`)}</span>
                              {task.kind === 'account' ? (
                                <span className="tasks-mini-tag">{t(`mode.${task.mode}`)}</span>
                              ) : null}
                            </div>
                            <div className="tasks-path-main">{taskDisplayTitle(task)}</div>
                            <div className="tasks-path-sub">
                              <code>{task.id.slice(0, 12)}</code>
                            </div>
                            {task.reason ? (
                              <div className="tasks-row-error">{tCode(task.reason)}</div>
                            ) : null}
                          </div>
                        </td>
                        <td data-label={t('queue.colStatus')}>
                          <StatusBadge status={task.status} />
                        </td>
                        <td data-label={t('queue.colProgress')}>
                          <TaskProgress task={task} />
                        </td>
                        <td data-label={t('queue.colSave')}>
                          <div className="tasks-path-sub">
                            <code>galleries/{task.target || ''}</code>
                          </div>
                          <span className="muted">{t(`format.${task.output}`)}</span>
                        </td>
                        <td data-label={t('queue.colTime')} className="tasks-time-cell">
                          {formatShortTime(task.created, lang)}
                        </td>
                        <td data-label={t('queue.colActions')} className="tasks-actions-cell">
                          <div className="dl-row-actions">
                            {task.status === 'failed' || task.status === 'cancelled' ? (
                              <button
                                type="button"
                                className="button"
                                disabled={busy || !galleryEnabled}
                                onClick={() => void handleRetryTask(task.id)}
                              >
                                <RotateCcw size={13} />
                                {t('queue.actionRetry')}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="button"
                              onClick={() => onOpenDetail(task.id)}
                            >
                              {t('queue.actionDetail')}
                            </button>
                            {isTerminal ? (
                              <button
                                type="button"
                                className="button danger-text"
                                disabled={busy}
                                onClick={() => {
                                  setError(null);
                                  setDeleteTarget(task);
                                }}
                              >
                                <Trash2 size={13} />
                                {t('queue.actionDelete')}
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="tasks-pagination">
            <div className="tasks-pagination-info">
              {t('history.paginationInfo', { start: startIdx, end: endIdx, total })}
            </div>
            <div className="tasks-pagination-controls">
              <label className="tasks-pagesize-label">
                <span>{t('history.pageSize')}</span>
                <select
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value));
                    setPage(1);
                  }}
                >
                  <option value={10}>10</option>
                  <option value={20}>20</option>
                  <option value={50}>50</option>
                </select>
              </label>
              <div className="tasks-page-buttons">
                <button
                  type="button"
                  className="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  {t('history.prevPage')}
                </button>
                <span className="tasks-page-indicator">
                  {page} / {totalPages}
                </span>
                <button
                  type="button"
                  className="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  {t('history.nextPage')}
                </button>
              </div>
            </div>
          </div>
        </section>
      ) : (
        <section className="tasks-card">
          {selectedAccounts.size > 0 ? (
            <div className="dl-batch-bar">
              <div className="dl-batch-bar-left">
                <strong>{t('common.selectedCount', { count: selectedAccounts.size })}</strong>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setSelectedAccounts(new Set())}
                >
                  {t('common.clearSelection')}
                </button>
              </div>
              <div className="dl-batch-bar-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={busy || !galleryEnabled || eligibleSelectedIds.length === 0}
                  onClick={() => prepareUpdates(eligibleSelectedIds)}
                >
                  <RefreshCw size={13} />
                  {t('accounts.batchCheckUpdates', { count: eligibleSelectedIds.length })}
                </button>
              </div>
            </div>
          ) : null}

          {loading && !accounts.length ? (
            <p className="muted">{t('common.loading')}</p>
          ) : accounts.length === 0 ? (
            <Empty title={t('accounts.empty')} hint={t('accounts.emptyHint')} />
          ) : (
            <div className="tasks-table-wrap">
              <table className="tasks-table">
                <thead>
                  <tr>
                    <th className="dl-checkbox-cell">
                      <input
                        type="checkbox"
                        checked={accounts.length > 0 && selectedAccounts.size === accounts.length}
                        onChange={() =>
                          setSelectedAccounts((prev) =>
                            prev.size === accounts.length
                              ? new Set()
                              : new Set(accounts.map((a) => a.id))
                          )
                        }
                        aria-label={t('common.selectAll')}
                      />
                    </th>
                    <th>{t('accounts.colAccount')}</th>
                    <th>{t('accounts.colTarget')}</th>
                    <th>{t('accounts.colLastCheck')}</th>
                    <th>{t('accounts.colLatestCounts')}</th>
                    <th>{t('accounts.colUnfinished')}</th>
                    <th className="tasks-col-center">{t('accounts.colActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((acc) => (
                    <tr key={acc.id}>
                      <td className="dl-checkbox-cell">
                        <input
                          type="checkbox"
                          checked={selectedAccounts.has(acc.id)}
                          onChange={() =>
                            setSelectedAccounts((prev) => {
                              const next = new Set(prev);
                              if (next.has(acc.id)) next.delete(acc.id);
                              else next.add(acc.id);
                              return next;
                            })
                          }
                          aria-label={`@${acc.handle}`}
                        />
                      </td>
                      <td data-label={t('accounts.colAccount')}>
                        <div className="tasks-path-main">@{acc.handle}</div>
                        <div className="tasks-path-sub">
                          <code>ID: {acc.author}</code>
                        </div>
                      </td>
                      <td data-label={t('accounts.colTarget')}>
                        <div className="tasks-path-sub">
                          <code>galleries/{acc.target || ''}</code>
                        </div>
                        <div className="tasks-tag-row" style={{ marginTop: 4 }}>
                          {acc.media.map((m) => (
                            <span key={m} className="tasks-mini-tag">
                              {t(`media.${m}`)}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td data-label={t('accounts.colLastCheck')} className="tasks-time-cell">
                        {acc.last_success_until
                          ? formatTimestamp(acc.last_success_until, lang)
                          : t('accounts.neverChecked')}
                      </td>
                      <td data-label={t('accounts.colLatestCounts')} className="tasks-num-cell">
                        {t('accounts.countsSummary', acc.latest_counts)}
                      </td>
                      <td data-label={t('accounts.colUnfinished')} className="tasks-num-cell">
                        {acc.unfinished}
                      </td>
                      <td data-label={t('accounts.colActions')} className="tasks-actions-cell">
                        <div className="dl-row-actions">
                          {acc.unfinished > 0 && acc.unfinished_task_id ? (
                            <button
                              type="button"
                              className="button"
                              disabled={busy || !galleryEnabled}
                              onClick={() => void handleContinueUnfinished(acc)}
                            >
                              <Play size={13} />
                              {t('accounts.actionContinue')}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="primary"
                            disabled={busy || !galleryEnabled}
                            onClick={() => {
                              if (acc.last_success_until === null) {
                                setError(t('accounts.needFullScan'));
                                return;
                              }
                              prepareUpdates([acc.id]);
                            }}
                          >
                            <RefreshCw size={13} />
                            {t('accounts.actionCheckUpdate')}
                          </button>
                          <button
                            type="button"
                            className="button"
                            disabled={busy || !galleryEnabled}
                            onClick={() => {
                              setSubmissionError(null);
                              setRangeTarget(acc);
                              setRangeStart('');
                              setRangeEnd('');
                            }}
                          >
                            <CalendarRange size={13} />
                            {t('accounts.actionRange')}
                          </button>
                          <button
                            type="button"
                            className="button danger-text"
                            disabled={busy || acc.unfinished > 0}
                            onClick={() => {
                              setError(null);
                              setResetTarget(acc);
                            }}
                          >
                            {t('accounts.actionReset')}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <ConfirmModal
        open={retryIds !== null}
        title={t('queue.batchRetry')}
        description={t('queue.batchConfirmDesc', {
          count: retryIds?.length ?? 0, action: t('queue.actionRetry'),
        })}
        busy={busy}
        onConfirm={() => void retryFailed()}
        onClose={() => setRetryIds(null)}
      />

      <ConfirmModal
        open={deleteTarget !== null}
        error={error}
        title={t('history.deleteConfirmTitle')}
        description={t('history.deleteConfirmDesc')}
        confirmLabel={t('common.delete')}
        danger
        busy={busy}
        onConfirm={() => void handleDeleteTask()}
        onClose={() => setDeleteTarget(null)}
      />

      <ConfirmModal
        open={updates !== null}
        error={submissionError}
        title={t('accounts.updateConfirmTitle')}
        description={t('accounts.updateConfirmDesc', { count: updates?.length ?? 0 })}
        busy={busy}
        onConfirm={() => void handleCheckUpdates()}
        onClose={() => { setUpdates(null); setSubmissionError(null); }}
      />

      <ConfirmModal
        open={resetTarget !== null}
        error={error}
        title={t('accounts.resetConfirmTitle')}
        description={t('accounts.resetConfirmDesc', { handle: resetTarget?.handle ?? '' })}
        confirmLabel={t('common.reset')}
        danger
        busy={busy}
        onConfirm={() => void handleResetAccount()}
        onClose={() => setResetTarget(null)}
      />

      <Modal
        open={rangeTarget !== null}
        title={t('accounts.rangeTitle', { handle: rangeTarget?.handle ?? '' })}
        description={t('accounts.rangeDesc')}
        onClose={() => !busy && closeRange()}
        footer={
          <>
            <button
              type="button"
              className="button"
              onClick={closeRange}
              disabled={busy}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => void handleRangeSubmit()}
              disabled={busy}
            >
              {rangeRequest && !busy ? t('common.retrySubmission') : t('accounts.rangeSubmit')}
            </button>
          </>
        }
      >
        <ErrorMessage message={submissionError} />
        <div className="settings-fields-grid" style={{ marginTop: 12 }}>
          <label className="settings-field">
            <span>{t('add.rowStart')}</span>
            <input
              type="text"
              disabled={busy || !!rangeRequest}
              value={rangeStart}
              onChange={(e) => setRangeStart(e.target.value)}
              placeholder="2026-08-01"
            />
          </label>
          <label className="settings-field">
            <span>{t('add.rowEnd')}</span>
            <input
              type="text"
              disabled={busy || !!rangeRequest}
              value={rangeEnd}
              onChange={(e) => setRangeEnd(e.target.value)}
              placeholder="2026-08-31"
            />
          </label>
          <label className="settings-field">
            <span>{t('add.rowTimezone')}</span>
            <select disabled={busy || !!rangeRequest}
              value={rangeTz} onChange={(e) => setRangeTz(e.target.value)}>
              {COMMON_TIMEZONES.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="muted" style={{ marginTop: 10 }}>
          {t('add.rangeHint')}
        </p>
      </Modal>
    </div>
  );
}

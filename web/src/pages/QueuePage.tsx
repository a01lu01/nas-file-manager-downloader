import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Clock,
  Download,
  HardDrive,
  KeyRound,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Settings,
  XCircle,
} from 'lucide-react';
import { SaveTarget, TaskSource, TaskTable } from '../components/TaskCells';
import { Tabs } from '../components/Tabs';
import { TaskProgress } from '../components/TaskProgress';
import { siteName, visibleSites } from '../utils/sites';
import { boundedPage } from '../utils/requests';
import { api, ApiError } from '../api/client';
import { ConfirmModal } from '../components/ConfirmModal';
import {
  Empty,
  ErrorMessage,
  NoticeBanner,
  RefreshButton,
  StatusBadge,
} from '../components/Controls';
import { useI18n } from '../i18n';
import type {
  ChannelFilter,
  StatusCounts,
  SystemStatus,
  TaskAction,
  TaskStatus,
  TaskSummary,
} from '../types';
import {
  formatBytes,
  formatCountdown,
  formatLimitBps,
  formatShortTime,
  formatSpeedBytesPerSec,
  isAuthPauseReason,
  taskDisplayTitle,
} from '../utils/format';
import { useForegroundPolling, useLatestRequest } from '../utils/polling';

type QueueFilter = 'all_active' | 'running' | 'pending' | 'cooling_down' | 'paused';

const ACTIVE_STATUSES: TaskStatus[] = ['running', 'pending', 'cooling_down', 'paused'];
const TERMINAL_STATUSES: TaskStatus[] = ['completed', 'failed', 'cancelled'];

interface QueuePageProps {
  systemStatus: SystemStatus | null;
  connected: boolean;
  lastUpdated: number | null;
  refreshTick: number;
  onSystemStatusChange: (
    status: SystemStatus | null,
    connected: boolean,
    updatedAt: number | null
  ) => void;
  onOpenAddModal: () => void;
  onOpenDetail: (taskId: string) => void;
  onGoHistory: () => void;
  onGoCredentials: () => void;
  onGoSettings: () => void;
}

export function QueuePage({
  systemStatus,
  connected,
  lastUpdated,
  refreshTick,
  onSystemStatusChange,
  onOpenAddModal,
  onOpenDetail,
  onGoHistory,
  onGoCredentials,
  onGoSettings,
}: QueuePageProps) {
  const { lang, t, tCode } = useI18n();
  const [channel, setChannel] = useState<ChannelFilter>('all');
  const [site, setSite] = useState('');
  const [filter, setFilter] = useState<QueueFilter>('all_active');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const pageSize = 100;
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [recent, setRecent] = useState<TaskSummary[]>([]);
  const [counts, setCounts] = useState<StatusCounts>({
    running: 0,
    pending: 0,
    cooling_down: 0,
    paused: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
  });
  const [loading, setLoading] = useState(true);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [controlBusy, setControlBusy] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batch, setBatch] = useState<{ action: TaskAction; ids: string[] } | null>(null);
  const pendingBatchAction = batch?.action;
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [nowSec, setNowSec] = useState(() => Date.now() / 1000);

  const fetchQueue = useLatestRequest(async (signal, silent: boolean = false) => {
    if (!silent) setLoading(true);
    try {
      const statusParam: TaskStatus[] = filter === 'all_active' ? ACTIVE_STATUSES : [filter];
      const [sys, activeResp, recentResp] = await Promise.all([
        api.systemStatus(signal),
        api.listTasks(
          {
            channel,
            site: site || undefined,
            status: statusParam,
            limit: pageSize,
            offset: (page - 1) * pageSize,
          },
          signal
        ),
        api.listTasks(
          { channel, site: site || undefined, status: TERMINAL_STATUSES, limit: 4, offset: 0 },
          signal
        ),
      ]);
      if (signal.aborted) return;
      const validPage = boundedPage(page, activeResp.total, pageSize);
      setTotal(activeResp.total);
      if (validPage !== page) setPage(validPage);
      const now = Date.now() / 1000;
      onSystemStatusChange(sys, true, now);
      setTasks(activeResp.items);
      setCounts(
        channel === 'all'
          ? activeResp.status_counts
          : (activeResp.channel_status_counts?.[channel] ?? activeResp.status_counts)
      );
      setRecent(recentResp.items);
      setSelectedIds((prev) => {
        if (prev.size === 0) return prev;
        const visible = new Set(activeResp.items.map((item) => item.id));
        const next = new Set<string>();
        for (const id of prev) {
          if (visible.has(id)) next.add(id);
        }
        return next;
      });
    } catch (err) {
      if (signal.aborted) return;
      onSystemStatusChange(systemStatus, false, lastUpdated);
      if (!silent) setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  });

  const changeFilter = (value: QueueFilter) => {
    setFilter(value);
    setPage(1);
  };

  useEffect(() => {
    setTasks([]);
    setSelectedIds(new Set());
    void fetchQueue(false);
  }, [fetchQueue, filter, channel, site, page, refreshTick]);

  const pollInterval = counts.running > 0 ? 2500 : 10000;
  useForegroundPolling(() => fetchQueue(true), pollInterval, true);

  // Live 1s countdown ticker when there are cooling tasks or active site cooldowns
  const hasCountdowns =
    counts.cooling_down > 0 ||
    Boolean(systemStatus && Object.keys(systemStatus.cooldowns).length > 0);
  useEffect(() => {
    if (!hasCountdowns) return;
    const id = window.setInterval(() => setNowSec(Date.now() / 1000), 1000);
    return () => window.clearInterval(id);
  }, [hasCountdowns]);

  const activeTotal = counts.running + counts.pending + counts.cooling_down + counts.paused;
  const galleryStatus = systemStatus?.channels.gallery;
  const galleryEnabled = galleryStatus?.enabled ?? false;

  const filesEnabled = !!systemStatus?.channels.files?.enabled;
  const anyEnabled = galleryEnabled || filesEnabled;
  const addLabel =
    galleryEnabled && filesEnabled
      ? t('file.addTask')
      : filesEnabled
        ? t('file.add')
        : t('queue.addGallery');
  const togglePauseScope = async (scope: 'global' | 'gallery' | 'files', paused: boolean) => {
    if (controlBusy) return;
    setControlBusy(true);
    setError(null);
    try {
      const updated = await api.systemPause(scope, paused);
      onSystemStatusChange(updated, true, Date.now() / 1000);
      await fetchQueue(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setControlBusy(false);
    }
  };

  const runTaskAction = async (id: string, action: TaskAction) => {
    if (busyIds[id]) return;
    setBusyIds((prev) => ({ ...prev, [id]: true }));
    setError(null);
    try {
      await api.taskAction(id, action);
      await fetchQueue(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusyIds((prev) => ({ ...prev, [id]: false }));
    }
  };

  const confirmBatch = (action: TaskAction) => {
    setError(null);
    setBatch({ action, ids: Array.from(selectedIds) });
  };

  const executeBatch = async () => {
    if (!batch || controlBusy) return;
    setControlBusy(true);
    setError(null);
    try {
      const resp = await api.batchAction(batch.action, batch.ids);
      const ok = resp.results.filter((r) => !r.error).length;
      const fail = resp.results.length - ok;
      const failed = resp.results.filter((r) => r.error);
      if (failed.length)
        setError(failed.map((r) => r.id.slice(0, 12) + ' · ' + tCode(r.error)).join(' / '));
      setNotice(t('queue.batchDone', { ok, fail }));
      setSelectedIds(new Set());
      setBatch(null);
      await fetchQueue(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setControlBusy(false);
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === tasks.length && tasks.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(tasks.map((item) => item.id)));
    }
  };

  const cooldownText = useMemo(() => {
    if (!systemStatus) return '';
    const entries = Object.entries(systemStatus.cooldowns).filter(([, until]) => until > nowSec);
    if (entries.length === 0) return '';
    return entries
      .map(
        ([site, until]) =>
          `${siteName(systemStatus.sites, site)} (${formatCountdown(until, nowSec)})`
      )
      .join(' · ');
  }, [systemStatus, nowSec]);

  const renderProgress = (task: TaskSummary) => <TaskProgress task={task} live={connected} />;

  const actionLabel = (action: TaskAction) => {
    if (action === 'pause') return t('queue.actionPause');
    if (action === 'resume') return t('queue.actionResume');
    if (action === 'retry') return t('queue.actionRetry');
    return t('queue.actionCancel');
  };

  return (
    <div className="tasks-page">
      <div className="page-heading">
        <h1>{t('queue.title')}</h1>
      </div>

      <ErrorMessage message={error} onDismiss={() => setError(null)} />
      <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />
      {!connected && lastUpdated ? (
        <p className="task-error" role="status">
          {t('common.stale')}
        </p>
      ) : null}

      {systemStatus && !anyEnabled ? (
        <div className="dl-banner dl-banner-warn" role="status">
          <div className="dl-banner-content">
            <AlertTriangle size={18} aria-hidden="true" />
            <div>
              <strong>{t('queue.channelDisabledTitle')}</strong>
              <span>{t('queue.channelDisabledDesc')}</span>
            </div>
          </div>
          <div className="dl-banner-actions">
            <button type="button" className="primary" onClick={onGoSettings}>
              <Settings size={14} aria-hidden="true" />
              {t('queue.goToSettings')}
            </button>
          </div>
        </div>
      ) : null}

      {systemStatus?.paused ? (
        <div className="dl-banner dl-banner-info">
          <div className="dl-banner-content">
            <Pause size={17} aria-hidden="true" />
            <span>{t('queue.pausedBannerGlobal')}</span>
          </div>
          <button
            type="button"
            className="button"
            onClick={() => void togglePauseScope('global', false)}
            disabled={controlBusy}
          >
            <Play size={14} aria-hidden="true" />
            {t('queue.globalResume')}
          </button>
        </div>
      ) : galleryStatus?.paused ? (
        <div className="dl-banner dl-banner-info">
          <div className="dl-banner-content">
            <Pause size={17} aria-hidden="true" />
            <span>{t('queue.pausedBannerGallery')}</span>
          </div>
          <button
            type="button"
            className="button"
            onClick={() => void togglePauseScope('gallery', false)}
            disabled={controlBusy}
          >
            <Play size={14} aria-hidden="true" />
            {t('queue.galleryResume')}
          </button>
        </div>
      ) : null}

      {cooldownText ? (
        <div className="dl-banner dl-banner-warn">
          <div className="dl-banner-content">
            <Clock size={17} aria-hidden="true" />
            <span>{t('queue.cooldownNotice', { details: cooldownText })}</span>
          </div>
        </div>
      ) : null}

      <section className="tasks-hero" aria-label={t('queue.heroTitle')}>
        <div className="tasks-hero-intro">
          <div className="tasks-hero-heading">
            <Download size={18} aria-hidden="true" />
            <h2>{t('queue.heroTitle')}</h2>
          </div>
          <p className="tasks-hero-desc">{t('queue.heroDesc')}</p>
          <div className="tasks-polling-meta">
            <span className="tasks-polling-pill">
              <span className={`tasks-polling-dot${connected ? ' is-live' : ''}`} />
              <span>
                {loading && !lastUpdated
                  ? t('common.loading')
                  : connected
                    ? t('queue.connected')
                    : t('queue.disconnected')}
              </span>
            </span>
            {lastUpdated ? (
              <span>{t('queue.lastUpdated', { time: formatShortTime(lastUpdated, lang) })}</span>
            ) : null}
          </div>
          <div className="dl-metrics-row">
            <span className="dl-metric-item">
              <span>{t('queue.speed')}</span>
              <strong>
                {connected ? formatSpeedBytesPerSec(systemStatus?.bytes_per_second) : '—'}
              </strong>
            </span>
            <span className="dl-metric-item">
              <span>{t('queue.effectiveLimit')}</span>
              <strong>
                {systemStatus
                  ? formatLimitBps(systemStatus.download_limit_bps, t('common.unlimited'))
                  : '—'}
              </strong>
            </span>
            <span className="dl-metric-item">
              <HardDrive size={13} aria-hidden="true" />
              <span>{t('queue.freeSpace')}</span>
              <strong>{formatBytes(systemStatus?.free_bytes)}</strong>
            </span>
          </div>
        </div>

        <div className="tasks-hero-actions">
          <button
            type="button"
            className="primary"
            onClick={onOpenAddModal}
            disabled={!anyEnabled}
            title={!anyEnabled ? t('queue.channelDisabledTitle') : undefined}
          >
            <Plus size={15} aria-hidden="true" />
            <span>{addLabel}</span>
          </button>
          {anyEnabled ? (
            <button
              type="button"
              className="button"
              onClick={() => void togglePauseScope('global', !systemStatus?.paused)}
              disabled={controlBusy}
            >
              {systemStatus?.paused ? <Play size={14} /> : <Pause size={14} />}
              <span>{systemStatus?.paused ? t('queue.globalResume') : t('queue.globalPause')}</span>
            </button>
          ) : null}
          <RefreshButton loading={loading} onClick={() => void fetchQueue(false)} />
        </div>
      </section>

      <div className="dl-channel-tools">
        <label className="tasks-filter-field">
          <span>{t('file.channel')}</span>
          <select
            value={channel}
            onChange={(e) => {
              setChannel(e.target.value as ChannelFilter);
              setSite('');
              setPage(1);
            }}
          >
            <option value="all">{t('common.all')}</option>
            <option value="gallery">{t('file.gallery')}</option>
            <option value="files">{t('file.files')}</option>
          </select>
        </label>
        {channel !== 'files' && (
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
              {visibleSites(systemStatus?.sites ?? [], [site], systemStatus?.site_counts).map(
                (s) => (
                  <option key={s.key} value={s.key}>
                    {s.label}
                  </option>
                )
              )}
            </select>
          </label>
        )}
        {(['gallery', 'files'] as const).map((key) => {
          const ch = systemStatus?.channels[key];
          return ch?.enabled ? (
            <button
              type="button"
              className="button"
              disabled={controlBusy}
              key={key}
              onClick={() => void togglePauseScope(key, !ch.paused)}
            >
              {ch.paused ? <Play size={14} /> : <Pause size={14} />}
              {t(
                key === 'files'
                  ? ch.paused
                    ? 'file.resume'
                    : 'file.pause'
                  : ch.paused
                    ? 'queue.galleryResume'
                    : 'queue.galleryPause'
              )}
              <span>
                {ch.running ?? 0}/{ch.concurrency ?? 1} ·{' '}
                {formatSpeedBytesPerSec(ch.bytes_per_second)}
              </span>
            </button>
          ) : null;
        })}
      </div>
      <Tabs<QueueFilter>
        label={t('queue.colStatus')}
        value={filter}
        onChange={changeFilter}
        items={[
          { id: 'all_active', label: t('queue.tabAllActive'), count: activeTotal },
          { id: 'running', label: t('queue.tabRunning'), count: counts.running },
          { id: 'pending', label: t('queue.tabPending'), count: counts.pending },
          { id: 'cooling_down', label: t('queue.tabCooling'), count: counts.cooling_down },
          {
            id: 'paused',
            label: t('queue.tabPaused'),
            count: counts.paused,
            attention: counts.paused > 0,
          },
        ]}
      >
        <section className="tasks-card">
          {selectedIds.size > 0 ? (
            <div className="dl-batch-bar">
              <div className="dl-batch-bar-left">
                <strong>{t('common.selectedCount', { count: selectedIds.size })}</strong>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setSelectedIds(new Set())}
                >
                  {t('common.clearSelection')}
                </button>
              </div>
              <div className="dl-batch-bar-actions">
                <button
                  type="button"
                  className="button"
                  onClick={() => confirmBatch('pause')}
                  disabled={controlBusy}
                >
                  <Pause size={13} />
                  {t('queue.batchPause')}
                </button>
                <button
                  type="button"
                  className="button"
                  onClick={() => confirmBatch('resume')}
                  disabled={controlBusy}
                >
                  <Play size={13} />
                  {t('queue.batchResume')}
                </button>
                <button
                  type="button"
                  className="button"
                  onClick={() => confirmBatch('retry')}
                  disabled={controlBusy}
                >
                  <RotateCcw size={13} />
                  {t('queue.batchRetry')}
                </button>
                <button
                  type="button"
                  className="danger"
                  onClick={() => confirmBatch('cancel')}
                  disabled={controlBusy}
                >
                  <XCircle size={13} />
                  {t('queue.batchCancel')}
                </button>
              </div>
            </div>
          ) : null}

          {loading && !tasks.length ? (
            <Empty loading title={t('common.loading')} />
          ) : tasks.length === 0 ? (
            <Empty
              title={filter === 'all_active' ? t('queue.emptyActive') : t('queue.emptyFiltered')}
              hint={filter === 'all_active' && anyEnabled ? t('queue.emptyActiveHint') : undefined}
              action={
                filter === 'all_active' && anyEnabled ? (
                  <button type="button" className="primary" onClick={onOpenAddModal}>
                    <Plus size={15} />
                    {addLabel}
                  </button>
                ) : undefined
              }
            />
          ) : (
            <TaskTable label={t('queue.heroTitle')}>
              <thead>
                <tr>
                  <th className="dl-checkbox-cell">
                    <label className="tasks-select-all">
                      <input
                        type="checkbox"
                        checked={tasks.length > 0 && selectedIds.size === tasks.length}
                        onChange={toggleSelectAll}
                        aria-label={t('common.selectAll')}
                      />
                      <span>{t('common.selectAll')}</span>
                    </label>
                  </th>
                  <th>{t('queue.colTarget')}</th>
                  <th>{t('queue.colStatus')}</th>
                  <th>{t('queue.colProgress')}</th>
                  <th>{t('queue.colSave')}</th>
                  <th>{t('queue.colTime')}</th>
                  <th className="tasks-actions-cell">{t('queue.colActions')}</th>
                </tr>
              </thead>
              <tbody>
                {tasks.map((task) => {
                  const isBusy = Boolean(busyIds[task.id]);
                  const phase = t(`phase.${task.phase}` as Parameters<typeof t>[0]);
                  const needsAuth = task.status === 'paused' && isAuthPauseReason(task.reason);
                  return (
                    <tr key={task.id} className={needsAuth ? 'is-attention-row' : undefined}>
                      <td className="dl-checkbox-cell">
                        <input
                          type="checkbox"
                          checked={selectedIds.has(task.id)}
                          onChange={() => toggleSelect(task.id)}
                          aria-label={taskDisplayTitle(task)}
                        />
                      </td>
                      <td data-label={t('queue.colTarget')}>
                        <TaskSource task={task} />
                      </td>
                      <td data-label={t('queue.colStatus')}>
                        <div className="tasks-status-cell">
                          <StatusBadge status={task.status} />
                          {phase !== t(`status.${task.status}`) && (
                            <span className="muted">{phase}</span>
                          )}
                          {task.status === 'cooling_down' && task.next_run > nowSec ? (
                            <span className="muted">
                              {t('queue.nextRetryAt', {
                                time: formatShortTime(task.next_run, lang),
                                countdown: formatCountdown(task.next_run, nowSec),
                              })}
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td data-label={t('queue.colProgress')}>{renderProgress(task)}</td>
                      <td data-label={t('queue.colSave')}>
                        <SaveTarget task={task} />
                      </td>
                      <td data-label={t('queue.colTime')} className="tasks-time-cell">
                        {formatShortTime(task.updated, lang)}
                      </td>
                      <td data-label={t('queue.colActions')} className="tasks-actions-cell">
                        <div className="dl-row-actions">
                          {needsAuth ? (
                            <button type="button" className="button" onClick={onGoCredentials}>
                              <KeyRound size={13} />
                              {t('queue.goCredentials')}
                            </button>
                          ) : null}
                          {task.status === 'running' ||
                          task.status === 'pending' ||
                          task.status === 'cooling_down' ? (
                            <button
                              type="button"
                              className="button"
                              disabled={isBusy}
                              onClick={() => void runTaskAction(task.id, 'pause')}
                            >
                              {t('queue.actionPause')}
                            </button>
                          ) : null}
                          {task.status === 'paused' ? (
                            <button
                              type="button"
                              className="button"
                              disabled={isBusy || !systemStatus?.channels[task.channel]?.enabled}
                              onClick={() => void runTaskAction(task.id, 'resume')}
                            >
                              {t('queue.actionResume')}
                            </button>
                          ) : null}
                          {task.status === 'cooling_down' ? (
                            <button
                              type="button"
                              className="button"
                              disabled={isBusy}
                              onClick={() => void runTaskAction(task.id, 'retry')}
                            >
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
                          <button
                            type="button"
                            className="button danger-text"
                            disabled={isBusy}
                            onClick={() => void runTaskAction(task.id, 'cancel')}
                          >
                            {t('queue.actionCancel')}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </TaskTable>
          )}
          {total > pageSize ? (
            <div className="tasks-pagination">
              <span>
                {t('history.paginationInfo', {
                  start: (page - 1) * pageSize + 1,
                  end: Math.min(total, page * pageSize),
                  total,
                })}
              </span>
              <div className="tasks-page-buttons">
                <button
                  type="button"
                  className="button"
                  disabled={loading || page === 1}
                  onClick={() => setPage(page - 1)}
                >
                  {t('history.prevPage')}
                </button>
                <span>
                  {page} / {Math.ceil(total / pageSize)}
                </span>
                <button
                  type="button"
                  className="button"
                  disabled={loading || page * pageSize >= total}
                  onClick={() => setPage(page + 1)}
                >
                  {t('history.nextPage')}
                </button>
              </div>
            </div>
          ) : null}
        </section>
      </Tabs>

      <div className="dl-section-header">
        <h2>{t('queue.recentTitle')}</h2>
        <button type="button" className="text-button" onClick={onGoHistory}>
          <span>{t('queue.viewAllHistory')}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      </div>

      <section className="tasks-card">
        {recent.length === 0 ? (
          <Empty
            compact
            loading={loading}
            title={t(loading ? 'common.loading' : 'queue.recentEmpty')}
          />
        ) : (
          <TaskTable label={t('queue.recentTitle')}>
            <thead>
              <tr>
                <th>{t('queue.colTarget')}</th>
                <th>{t('queue.colStatus')}</th>
                <th>{t('queue.colProgress')}</th>
                <th>{t('queue.colTime')}</th>
                <th className="tasks-actions-cell">{t('queue.colActions')}</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((task) => {
                const isBusy = Boolean(busyIds[task.id]);
                return (
                  <tr
                    key={task.id}
                    className={task.status === 'failed' ? 'is-attention-row' : undefined}
                  >
                    <td data-label={t('queue.colTarget')}>
                      <TaskSource task={task} />
                    </td>
                    <td data-label={t('queue.colStatus')}>
                      <StatusBadge status={task.status} />
                    </td>
                    <td data-label={t('queue.colProgress')}>{renderProgress(task)}</td>
                    <td data-label={t('queue.colTime')} className="tasks-time-cell">
                      {formatShortTime(task.updated, lang)}
                    </td>
                    <td data-label={t('queue.colActions')} className="tasks-actions-cell">
                      <div className="dl-row-actions">
                        {task.status === 'failed' || task.status === 'cancelled' ? (
                          <button
                            type="button"
                            className="button"
                            disabled={isBusy || !systemStatus?.channels[task.channel]?.enabled}
                            onClick={() => void runTaskAction(task.id, 'retry')}
                          >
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
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </TaskTable>
        )}
      </section>

      <ConfirmModal
        open={batch !== null}
        error={error}
        title={
          pendingBatchAction
            ? t('queue.batchConfirmTitle', { action: actionLabel(pendingBatchAction) })
            : ''
        }
        description={
          pendingBatchAction
            ? t('queue.batchConfirmDesc', {
                count: batch.ids.length,
                action: actionLabel(pendingBatchAction),
              })
            : ''
        }
        danger={pendingBatchAction === 'cancel'}
        busy={controlBusy}
        onConfirm={() => void executeBatch()}
        onClose={() => setBatch(null)}
      />
    </div>
  );
}

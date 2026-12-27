import { useI18n } from '../i18n';
import type { TaskSummary } from '../types';
import { formatSpeedBytesPerSec, taskDisplayTitle, taskProgress } from '../utils/format';

export function TaskProgress({ task, live = false }: { task: TaskSummary; live?: boolean }) {
  const { t } = useI18n();
  const { saved, existing, downloaded, expected, failed, pct } = taskProgress(task);
  const account = task.kind === 'account';
  const completed = task.status === 'completed';
  const running = task.status === 'running';
  const processed = downloaded + existing;
  const showBar =
    pct !== null
      ? !completed &&
        (running || task.status === 'paused' || task.status === 'cooling_down' || processed > 0)
      : live && running;

  let primaryText: string;
  let showExistingSuffix = existing > 0;

  if (account && completed && !saved && !failed) {
    primaryText = t('queue.progressNoNew', { existing });
    showExistingSuffix = false;
  } else if (expected !== null) {
    if (running && task.phase === 'packing') {
      primaryText = t('queue.progressPacking', { downloaded: processed, total: expected });
    } else if (running && task.phase === 'publishing') {
      primaryText = t('queue.progressPublishing', { downloaded: processed, total: expected });
    } else if (completed) {
      primaryText = t('queue.progressCompleted', { saved });
    } else {
      primaryText = t('queue.progressKnown', { downloaded: processed, total: expected });
    }
  } else if (account) {
    if (completed) {
      primaryText =
        task.pages > 0
          ? t('queue.progressAccountCompleted', { pages: task.pages, saved })
          : t('queue.progressCompleted', { saved });
    } else {
      primaryText =
        task.pages > 0
          ? t('queue.progressAccountRunning', { pages: task.pages, downloaded })
          : t('queue.progressDownloaded', { downloaded });
    }
  } else if (completed) {
    primaryText = t('queue.progressCompleted', { saved });
  } else if (running && task.phase === 'packing') {
    primaryText = t('phase.packing');
  } else if (running && task.phase === 'publishing') {
    primaryText = t('phase.publishing');
  } else {
    primaryText = t('queue.progressDownloaded', { downloaded });
  }

  const text =
    primaryText +
    (showExistingSuffix ? t('queue.progressExistingSuffix', { existing }) : '') +
    (failed > 0 ? t('queue.progressFailedSuffix', { failed }) : '');

  return (
    <div className="dl-progress-cell">
      <span className="dl-progress-text">{text}</span>
      {showBar && (
        <div className="dl-progress-bar-row">
          <div
            className={pct === null ? 'dl-progress-track is-indeterminate' : 'dl-progress-track'}
            role="progressbar"
            aria-label={`${t('queue.colProgress')} · ${taskDisplayTitle(task)}`}
            aria-valuenow={pct ?? undefined}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuetext={pct === null ? undefined : `${text} · ${pct}%`}
          >
            <div
              className="dl-progress-fill"
              style={pct === null ? undefined : { width: `${pct}%` }}
            />
          </div>
          {pct !== null && <span className="dl-progress-pct">{pct}%</span>}
        </div>
      )}
      {live && running && <span className="muted">{formatSpeedBytesPerSec(task.speed)}</span>}
    </div>
  );
}

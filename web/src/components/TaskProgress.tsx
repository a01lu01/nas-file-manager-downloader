import { useI18n } from '../i18n';
import type { TaskSummary } from '../types';
import { formatSpeedBytesPerSec, taskProgress } from '../utils/format';

export function TaskProgress({ task, live = false }: { task: TaskSummary; live?: boolean }) {
  const { t } = useI18n();
  const { saved, existing, downloaded, expected, failed, pct } = taskProgress(task);
  const account = task.kind === 'account';
  const completed = task.status === 'completed';
  const running = task.status === 'running';

  let primaryText: string;
  let showExistingSuffix = existing > 0;

  if (account && completed && !saved && !failed) {
    primaryText = t('queue.progressNoNew', { existing });
    showExistingSuffix = false;
  } else if (expected !== null) {
    if (running && task.phase === 'packing') {
      primaryText = t('queue.progressPacking', { downloaded, total: expected });
    } else if (running && task.phase === 'publishing') {
      primaryText = t('queue.progressPublishing', { downloaded, total: expected });
    } else if (completed) {
      primaryText = t('queue.progressCompleted', { saved });
    } else {
      primaryText = t('queue.progressKnown', { downloaded, total: expected });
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

  return (
    <div className="dl-progress-cell">
      <span className="dl-progress-text">
        {primaryText}
        {showExistingSuffix ? t('queue.progressExistingSuffix', { existing }) : null}
        {failed > 0 ? t('queue.progressFailedSuffix', { failed }) : null}
      </span>
      {live && running ? (
        <>
          {pct !== null ? (
            <div className="dl-progress-bar-row">
              <div
                className="dl-progress-track"
                role="progressbar"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={t('status.running')}
              >
                <div className="dl-progress-fill" style={{ width: `${pct}%` }} />
              </div>
              <span className="dl-progress-pct">{pct}%</span>
            </div>
          ) : (
            <div
              className="dl-progress-track is-indeterminate"
              role="progressbar"
              aria-label={t('status.running')}
            >
              <div className="dl-progress-fill" />
            </div>
          )}
          <span className="muted">{formatSpeedBytesPerSec(task.speed)}</span>
        </>
      ) : null}
    </div>
  );
}

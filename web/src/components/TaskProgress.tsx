import { useI18n } from '../i18n';
import type { TaskSummary } from '../types';
import { formatSpeedBytesPerSec, summarizeCounts } from '../utils/format';

export function TaskProgress({ task, live = false }: { task: TaskSummary; live?: boolean }) {
  const { t } = useI18n();
  const { saved, existing, verified, failed } = summarizeCounts(task.counts);
  const account = task.kind === 'account';
  const completed = task.status === 'completed';
  // Items are discovered as the extractor runs. Their current count is not the total.
  const text = account && completed && !saved && !failed
    ? t('queue.progressNoNew', { existing })
    : account
      ? t('queue.progressAccount', { pages: task.pages, saved, existing })
      : t('queue.progressSaved', { saved, existing });
  return (
    <div className="dl-progress-cell">
      <span className="dl-progress-text">
        {text}
        {verified > 0 && t('queue.progressVerified', { verified })}
        {failed > 0 && t('queue.progressFailedSuffix', { failed })}
      </span>
      {live && task.status === 'running' ? (
        <>
          <progress aria-label={t('status.running')} />
          <span className="muted">{formatSpeedBytesPerSec(task.speed)}</span>
        </>
      ) : null}
    </div>
  );
}

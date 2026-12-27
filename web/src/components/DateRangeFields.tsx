import { useId } from 'react';
import { useI18n } from '../i18n';
import { rangeIssue, TIMEZONES, todayIn, type DateRange } from '../utils/dateRange';

export function TimezoneField({
  value,
  onChange,
}: {
  value: string;
  onChange: (timezone: string) => void;
}) {
  const { t } = useI18n();
  return (
    <label className="add-inline-field">
      <span>{t('add.rowTimezone')}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {TIMEZONES.map((tz) => (
          <option key={tz} value={tz}>
            {tz}
          </option>
        ))}
      </select>
    </label>
  );
}

export function DateRangeFields({
  range,
  onChange,
}: {
  range: DateRange;
  onChange: (patch: Partial<DateRange>) => void;
}) {
  const { t } = useI18n();
  const hint = useId();
  const today = todayIn(range.timezone);
  const precise = range.precision === 'datetime-local';
  const max = precise ? today + 'T23:59' : today;
  const issue = rangeIssue(range, today);
  const invalid = issue === 'invalid' || issue === 'future';

  return (
    <div className="range-fields">
      <label className="add-check-label">
        <input
          type="checkbox"
          checked={precise}
          onChange={(event) =>
            onChange({
              precision: event.target.checked ? 'datetime-local' : 'date',
              // The inclusive end day cannot be reused as an exclusive end time.
              start: '',
              end: '',
            })
          }
        />
        {t('add.preciseTime')}
      </label>
      <div className="range-inputs">
        {(['start', 'end'] as const).map((key) => (
          <label key={key} className="add-inline-field">
            <span>{t(key === 'start' ? 'add.rowStart' : 'add.rowEnd')}</span>
            <input
              type={range.precision}
              value={range[key]}
              max={max}
              min={key === 'end' && range.start ? range.start : undefined}
              aria-describedby={hint}
              aria-invalid={invalid || undefined}
              onChange={(event) => onChange({ [key]: event.target.value })}
            />
          </label>
        ))}
      </div>
      <span id={hint} role="status" className={invalid ? 'tasks-row-error' : 'muted'}>
        {issue === 'incomplete'
          ? t('add.rangePending')
          : issue === 'invalid'
            ? t('code.invalid_range')
            : issue === 'future'
              ? t('add.rangeFuture')
              : t('add.rangeHint')}
      </span>
    </div>
  );
}

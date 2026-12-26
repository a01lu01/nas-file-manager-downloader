import type { ReactNode } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Globe,
  Inbox,
  Moon,
  Sun,
  X,
} from 'lucide-react';
import type { ThemeMode } from '../../lib/theme.mjs';
import { LANGUAGES, type Language, useI18n } from '../i18n';
import type { SiteKey, TaskStatus } from '../types';
import { useSites } from '../site-context';
import { siteName } from '../utils/sites';

export function LanguageSelect() {
  const { lang, setLang, t } = useI18n();
  return (
    <label className="lang-select-wrap" aria-label={t('common.language')}>
      <Globe size={14} aria-hidden="true" />
      <select
        className="lang-select"
        aria-label={t('common.language')}
        value={lang}
        onChange={(e) => setLang(e.target.value as Language)}
      >
        {LANGUAGES.map((item) => (
          <option key={item.id} value={item.id}>
            {item.label}
          </option>
        ))}
      </select>
    </label>
  );
}

interface ThemeToggleProps {
  theme: ThemeMode;
  onToggle: () => void;
}

export function ThemeToggle({ theme, onToggle }: ThemeToggleProps) {
  const { t } = useI18n();
  const isDark = theme === 'dark';
  return (
    <button
      type="button"
      className="theme-toggle"
      onClick={onToggle}
      aria-label={isDark ? t('common.themeSwitchToLight') : t('common.themeSwitchToDark')}
      title={isDark ? t('common.themeSwitchToLight') : t('common.themeSwitchToDark')}
    >
      {isDark ? <Sun size={14} aria-hidden="true" /> : <Moon size={14} aria-hidden="true" />}
      <span>{isDark ? t('common.themeLight') : t('common.themeDark')}</span>
    </button>
  );
}

interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label?: string;
  statusLabel?: string;
  id?: string;
}

export function Switch({ checked, onChange, disabled, label, statusLabel, id }: SwitchProps) {
  return (
    <span className="nfm-switch-wrap">
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        className={`nfm-switch${checked ? ' is-checked' : ''}`}
        onClick={() => {
          if (!disabled) onChange(!checked);
        }}
      >
        <span className="nfm-switch-thumb" aria-hidden="true" />
      </button>
      {statusLabel ? <span className="nfm-switch-status">{statusLabel}</span> : null}
    </span>
  );
}

export function StatusBadge({ status }: { status: TaskStatus }) {
  const { t } = useI18n();
  const cls =
    status === 'running'
      ? 'status status-running'
      : status === 'completed'
        ? 'status status-completed'
        : status === 'failed'
          ? 'status status-failed'
          : status === 'cooling_down'
            ? 'status status-cooling'
            : status === 'paused'
              ? 'status status-paused'
              : 'status';
  return <span className={cls}>{t(`status.${status}`)}</span>;
}

export function SiteBadge({ site }: { site: SiteKey }) {
  const sites = useSites();
  return <span className="tasks-mini-tag">{siteName(sites, site)}</span>;
}

export function Empty({
  title,
  hint,
  action,
}: {
  title: string;
  hint?: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty">
      <Inbox size={28} aria-hidden="true" />
      <p className="empty-title">{title}</p>
      {hint ? <p className="muted">{hint}</p> : null}
      {action ? <div className="empty-action">{action}</div> : null}
    </div>
  );
}

export function ErrorMessage({
  message,
  onDismiss,
}: {
  message: string | null | undefined;
  onDismiss?: () => void;
}) {
  const { t } = useI18n();
  if (!message) return null;
  return (
    <div className="error" role="alert">
      <AlertCircle size={16} aria-hidden="true" />
      <span className="error-body">{message}</span>
      {onDismiss ? (
        <button
          type="button"
          className="icon-button error-close"
          onClick={onDismiss}
          aria-label={t('common.close')}
        >
          <X size={14} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

export function NoticeBanner({
  message,
  onDismiss,
}: {
  message: string | null | undefined;
  onDismiss?: () => void;
}) {
  const { t } = useI18n();
  if (!message) return null;
  return (
    <div className="notice" role="status">
      <CheckCircle2 size={16} aria-hidden="true" />
      <span>{message}</span>
      {onDismiss ? (
        <button
          type="button"
          className="icon-button"
          onClick={onDismiss}
          aria-label={t('common.close')}
        >
          <X size={14} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

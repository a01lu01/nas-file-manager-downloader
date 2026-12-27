import { type ReactNode, useId } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Folder,
  LoaderCircle,
  RotateCw,
  type LucideIcon,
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
    <select
      className="language"
      aria-label={t('common.language')}
      value={lang}
      onChange={(e) => setLang(e.target.value as Language)}
    >
      {LANGUAGES.map((item) => (
        <option key={item.id} value={item.id} lang={item.id}>
          {item.label}
        </option>
      ))}
    </select>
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
      {isDark ? <Sun size={15} aria-hidden="true" /> : <Moon size={15} aria-hidden="true" />}
      <span>{isDark ? t('common.themeLight') : t('common.themeDark')}</span>
    </button>
  );
}

// Media Worker appearance selector, with native keyboard selection.
export function ThemeSelector({ theme, onToggle }: ThemeToggleProps) {
  const { t } = useI18n();
  const group = useId();
  return (
    <fieldset className="settings-field">
      <legend>{t('settings.themeLabel')}</legend>
      <div className="theme-segment">
        {(['light', 'dark'] as const).map((mode) => {
          const Icon = mode === 'dark' ? Moon : Sun;
          return (
            <label key={mode}>
              <input
                type="radio"
                name={group}
                value={mode}
                checked={theme === mode}
                onChange={onToggle}
              />
              <span>
                <Icon size={15} aria-hidden="true" />
                {mode === 'dark' ? t('common.themeDark') : t('common.themeLight')}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

// Adapted from NFM Server admin-ui, with h2 under each page title.
export function CardHeading({
  icon: Icon,
  title,
  description,
  badge,
  children,
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  badge?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="settings-card-header">
      <div className="settings-card-title">
        <Icon size={18} aria-hidden="true" />
        <div>
          <h2>
            {title}
            {badge}
          </h2>
          {description && <p className="settings-card-desc">{description}</p>}
        </div>
      </div>
      {children}
    </header>
  );
}

export function Switch({
  checked,
  onChange,
  disabled,
  label,
  statusLabel,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label: string;
  statusLabel: string;
}) {
  return (
    <label className="admin-option">
      <span className="settings-switch">
        <input
          type="checkbox"
          role="switch"
          checked={checked}
          aria-label={label}
          disabled={disabled}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span className="settings-switch-track" aria-hidden="true" />
      </span>
      {statusLabel}
    </label>
  );
}

export function RefreshButton({
  loading,
  disabled,
  onClick,
}: {
  loading: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="button"
      disabled={loading || disabled}
      aria-busy={loading}
      onClick={onClick}
    >
      <RotateCw size={15} className={loading ? 'spin' : undefined} aria-hidden="true" />
      {t('common.refresh')}
    </button>
  );
}

export function StatusBadge({ status }: { status: TaskStatus }) {
  const { t } = useI18n();
  const tone = status === 'cooling_down' ? 'cooling' : status;
  return <span className={`status status-${tone}`}>{t(`status.${status}`)}</span>;
}

export function SiteBadge({ site }: { site: SiteKey }) {
  const sites = useSites();
  return <span className="tasks-mini-tag">{siteName(sites, site)}</span>;
}

export function Empty({
  title,
  hint,
  action,
  loading = false,
  compact = false,
}: {
  title: string;
  hint?: string;
  action?: ReactNode;
  loading?: boolean;
  compact?: boolean;
}) {
  return (
    <div className={compact ? 'empty is-compact' : 'empty'}>
      {loading ? (
        <LoaderCircle className="spin" size={28} aria-hidden="true" />
      ) : (
        !compact && <Folder size={38} strokeWidth={1.4} aria-hidden="true" />
      )}
      <p className="empty-title" role="status">
        {title}
      </p>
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
      <AlertCircle size={18} aria-hidden="true" />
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

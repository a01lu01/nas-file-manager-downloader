import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { Gauge, Info, RefreshCw, Save } from 'lucide-react';
import { formatExactSizeInput, parseSizeInput } from '../../lib/size-input.mjs';
import type { ThemeMode } from '../../lib/theme.mjs';
import { api, ApiError, saveSettings } from '../api/client';
import { ConfirmModal } from '../components/ConfirmModal';
import {
  ErrorMessage,
  LanguageSelect,
  NoticeBanner,
  Switch,
  ThemeToggle,
} from '../components/Controls';
import { useLatestRequest } from '../utils/polling';
import { useI18n } from '../i18n';
import { visibleSites } from '../utils/sites';
import type { OutputFormat, SettingsData, SystemStatus } from '../types';
import {
  bpsToInput,
  formatLimitBps,
  parseRateInput,
  type RateUnit,
} from '../utils/format';

interface SettingsPageProps {
  systemStatus: SystemStatus | null;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onSettingsSaved: (settings: SettingsData, system: SystemStatus | null) => void;
}

export function SettingsPage({
  systemStatus,
  theme,
  onToggleTheme,
  onSettingsSaved,
}: SettingsPageProps) {
  const { t, tCode } = useI18n();
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [initialEnabled, setInitialEnabled] = useState(false);
  const [rateUnit, setRateUnit] = useState<RateUnit>('MB/s');

  // Form fields
  const [galleryEnabled, setGalleryEnabled] = useState(false);
  const [globalLimitInput, setGlobalLimitInput] = useState('0');
  const [galleryLimitInput, setGalleryLimitInput] = useState('0');
  const [defaultTarget, setDefaultTarget] = useState('');
  const [outputFormat, setOutputFormat] = useState<OutputFormat>('folder');
  const [requestIntervalMs, setRequestIntervalMs] = useState('1000');
  const [itemIntervalMs, setItemIntervalMs] = useState('1000');
  const [maxRetries, setMaxRetries] = useState('3');
  const [cooldownMinutes, setCooldownMinutes] = useState('5');
  const [minFreeInput, setMinFreeInput] = useState('512 MiB');

  // Disable confirmation
  const [disableConfirmCount, setDisableConfirmCount] = useState<number | null>(null);
  const [pendingPayload, setPendingPayload] = useState<SettingsData | null>(null);

  const applyFromData = useCallback((cfg: SettingsData, unit: RateUnit) => {
    setInitialEnabled(cfg.channels.gallery.enabled);
    setGalleryEnabled(cfg.channels.gallery.enabled);
    setGlobalLimitInput(bpsToInput(cfg.download_limit_bps, unit));
    setGalleryLimitInput(bpsToInput(cfg.channels.gallery.download_limit_bps, unit));
    setDefaultTarget(cfg.default_target_subdir ?? '');
    setOutputFormat(cfg.output_format);
    setRequestIntervalMs(String(cfg.request_interval_ms));
    setItemIntervalMs(String(cfg.item_interval_ms));
    setMaxRetries(String(cfg.max_auto_retries));
    setCooldownMinutes(String(cfg.cooldown_network_minutes));
    setMinFreeInput(formatExactSizeInput(cfg.min_free_bytes) || '0');
  }, []);

  const loadSettings = useLatestRequest(async (signal) => {
    setLoading(true);
    setLoaded(false);
    setError(null);
    try {
      const cfg = await api.getSettings(signal);
      if (signal.aborted) return;
      applyFromData(cfg, rateUnit);
      setLoaded(true);
    } catch (err) {
      if (!signal.aborted) setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  });

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const handleRateUnitChange = (nextUnit: RateUnit) => {
    const g = parseRateInput(globalLimitInput, rateUnit);
    const ch = parseRateInput(galleryLimitInput, rateUnit);
    if (!g.ok || !ch.ok) {
      setError(t('settings.validationRate'));
      return;
    }
    setRateUnit(nextUnit);
    setGlobalLimitInput(bpsToInput(g.bps, nextUnit));
    setGalleryLimitInput(bpsToInput(ch.bps, nextUnit));
  };

  const effectivePreview = useMemo(() => {
    const g = parseRateInput(globalLimitInput, rateUnit);
    const ch = parseRateInput(galleryLimitInput, rateUnit);
    if (!g.ok || !ch.ok) return null;
    const gb = g.bps;
    const cb = ch.bps;
    if (gb === 0 && cb === 0) {
      return {
        effective: t('common.unlimited'),
        reason: t('settings.effectiveReasonUnlimited'),
      };
    }
    if (gb > 0 && cb === 0) {
      return {
        effective: formatLimitBps(gb, t('common.unlimited')),
        reason: t('settings.effectiveReasonGlobal'),
      };
    }
    if (gb === 0 && cb > 0) {
      return {
        effective: formatLimitBps(cb, t('common.unlimited')),
        reason: t('settings.effectiveReasonGallery'),
      };
    }
    if (gb === cb) {
      return {
        effective: formatLimitBps(gb, t('common.unlimited')),
        reason: t('settings.effectiveReasonBoth'),
      };
    }
    if (gb < cb) {
      return {
        effective: formatLimitBps(gb, t('common.unlimited')),
        reason: t('settings.effectiveReasonGlobal'),
      };
    }
    return {
      effective: formatLimitBps(cb, t('common.unlimited')),
      reason: t('settings.effectiveReasonGallery'),
    };
  }, [galleryLimitInput, globalLimitInput, rateUnit, t]);

  const buildValidatedPayload = (): SettingsData | null => {
    const gRate = parseRateInput(globalLimitInput, rateUnit);
    const chRate = parseRateInput(galleryLimitInput, rateUnit);
    if (!gRate.ok || !chRate.ok) {
      setError(t('settings.validationRate'));
      return null;
    }

    const sizeParsed = parseSizeInput(minFreeInput, { allowZero: true });
    if (!sizeParsed.ok || sizeParsed.bytes === undefined) {
      setError(t('settings.validationSize'));
      return null;
    }

    const reqInt = Number(requestIntervalMs);
    const itemInt = Number(itemIntervalMs);
    const retries = Number(maxRetries);
    const cooldown = Number(cooldownMinutes);
    if (
      !Number.isInteger(reqInt) ||
      reqInt < 0 ||
      reqInt > 60000 ||
      !Number.isInteger(itemInt) ||
      itemInt < 0 ||
      itemInt > 60000 ||
      !Number.isInteger(retries) ||
      retries < 0 ||
      retries > 10 ||
      !Number.isInteger(cooldown) ||
      cooldown < 1 ||
      cooldown > 1440
    ) {
      setError(t('settings.validationInt'));
      return null;
    }

    return {
      channels: {
        gallery: {
          enabled: galleryEnabled,
          download_limit_bps: chRate.bps,
        },
        video: { enabled: false, download_limit_bps: 0 },
        files: { enabled: false, download_limit_bps: 0 },
        bt: { enabled: false, download_limit_bps: 0 },
      },
      download_limit_bps: gRate.bps,
      min_free_bytes: sizeParsed.bytes,
      max_auto_retries: retries,
      cooldown_network_minutes: cooldown,
      request_interval_ms: reqInt,
      item_interval_ms: itemInt,
      output_format: outputFormat,
      default_target_subdir: defaultTarget.trim(),
    };
  };

  const commitSave = async (payload: SettingsData, confirmed?: number) => {
    if (!loaded || loading || saving) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const result = await saveSettings(payload, initialEnabled, confirmed);
      if (result.confirmation !== undefined) {
        setPendingPayload(payload);
        setDisableConfirmCount(result.confirmation);
        return;
      }
      const { saved } = result;
      applyFromData(saved, rateUnit);
      setNotice(t('settings.savedNotice'));
      const sys = await api.systemStatus().catch(() => null);
      onSettingsSaved(saved, sys);
      if (!sys) setError(t('settings.statusUnavailable'));
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      if (confirmed !== undefined) {
        setDisableConfirmCount(null);
        setPendingPayload(null);
      }
      setSaving(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!loaded || saving || loading) return;
    const payload = buildValidatedPayload();
    if (payload) void commitSave(payload);
  };

  const disabled = saving || loading || !loaded;

  return (
    <div className="tasks-page">
      <div className="page-heading">
        <h1>{t('settings.title')}</h1>
        <button
          type="button"
          className="button"
          onClick={() => void loadSettings()}
          disabled={loading || saving}
        >
          <RefreshCw size={14} className={loading ? 'spin' : undefined} aria-hidden="true" />
          {t('common.refresh')}
        </button>
      </div>

      <ErrorMessage message={error} onDismiss={() => setError(null)} />
      <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />

      <form className="settings-grid" onSubmit={(e) => void handleSubmit(e)}>
        <div className="settings-column">
          <section className="settings-card">
            <div className="settings-card-head">
              <h2>{t('settings.channelsTitle')}</h2>
              <p className="muted">{t('settings.channelsDesc')}</p>
            </div>

            <div className="settings-toggle-row">
              <div className="settings-toggle-meta">
                <strong>{t('settings.galleryChannel')}</strong>
                <span className="muted">
                  {visibleSites(systemStatus?.sites ?? []).map((site) =>
                    site.label + ' (' + site.kinds.map((kind) => t(`kind.${kind}`)).join(' / ') + ')'
                  ).join(' · ')}
                </span>
              </div>
              <Switch
                checked={galleryEnabled}
                onChange={setGalleryEnabled}
                disabled={disabled}
                label={t('settings.galleryChannel')}
                statusLabel={galleryEnabled ? t('common.enabled') : t('common.disabled')}
              />
            </div>

            <p className="muted">{t('settings.futureChannels')}</p>
          </section>

          <section className="settings-card">
            <div className="settings-card-head">
              <h2>{t('settings.appearanceTitle')}</h2>
              <p className="muted">{t('settings.appearanceDesc')}</p>
            </div>

            <div className="settings-appearance-list">
              <div className="settings-toggle-row">
                <div className="settings-toggle-meta">
                  <strong>{t('common.language')}</strong>
                </div>
                <LanguageSelect />
              </div>
              <div className="settings-toggle-row">
                <div className="settings-toggle-meta">
                  <strong>{t('settings.themeLabel')}</strong>
                </div>
                <ThemeToggle theme={theme} onToggle={onToggleTheme} />
              </div>
            </div>
          </section>
        </div>

        <div className="settings-column">
          <section className="settings-card">
            <div className="settings-card-head">
              <h2>{t('settings.bandwidthTitle')}</h2>
              <p className="muted">{t('settings.bandwidthDesc')}</p>
            </div>

            <div className="settings-fields-grid">
              <label className="settings-field">
                <span>{t('settings.rateUnit')}</span>
                <select
                  value={rateUnit}
                  onChange={(e) => handleRateUnitChange(e.target.value as RateUnit)}
                  disabled={disabled}
                >
                  <option value="MB/s">MB/s</option>
                  <option value="Mbps">Mbps</option>
                  <option value="KB/s">KB/s</option>
                </select>
              </label>

              <label className="settings-field">
                <span>
                  {t('settings.globalLimit')} ({rateUnit})
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={globalLimitInput}
                  onChange={(e) => setGlobalLimitInput(e.target.value)}
                  disabled={disabled}
                />
              </label>

              <label className="settings-field">
                <span>
                  {t('settings.galleryLimit')} ({rateUnit})
                </span>
                <input
                  type="text"
                  inputMode="decimal"
                  value={galleryLimitInput}
                  onChange={(e) => setGalleryLimitInput(e.target.value)}
                  disabled={disabled}
                />
              </label>
            </div>

            {effectivePreview ? (
              <div className="dl-banner dl-banner-info">
                <div className="dl-banner-content">
                  <Gauge size={17} aria-hidden="true" />
                  <span>{t('settings.effectiveBanner', effectivePreview)}</span>
                </div>
              </div>
            ) : null}
          </section>

          <section className="settings-card">
            <div className="settings-card-head">
              <h2>{t('settings.defaultsTitle')}</h2>
            </div>

            <div className="settings-fields-grid">
              <label className="settings-field">
                <span>{t('settings.defaultTarget')}</span>
                <input
                  type="text"
                  value={defaultTarget}
                  onChange={(e) => setDefaultTarget(e.target.value)}
                  placeholder={t('settings.defaultTargetPlaceholder')}
                  disabled={disabled}
                />
              </label>

              <label className="settings-field">
                <span>{t('settings.defaultFormat')}</span>
                <select
                  value={outputFormat}
                  onChange={(e) => setOutputFormat(e.target.value as OutputFormat)}
                  disabled={disabled}
                >
                  <option value="folder">{t('format.folder')}</option>
                  <option value="cbz">{t('format.cbz')}</option>
                  <option value="zip">{t('format.zip')}</option>
                </select>
              </label>

              <label className="settings-field">
                <span>{t('settings.requestInterval')}</span>
                <input
                  type="number"
                  min={0}
                  max={60000}
                  step={1}
                  value={requestIntervalMs}
                  onChange={(e) => setRequestIntervalMs(e.target.value)}
                  disabled={disabled}
                />
              </label>

              <label className="settings-field">
                <span>{t('settings.itemInterval')}</span>
                <input
                  type="number"
                  min={0}
                  max={60000}
                  step={1}
                  value={itemIntervalMs}
                  onChange={(e) => setItemIntervalMs(e.target.value)}
                  disabled={disabled}
                />
              </label>

              <label className="settings-field">
                <span>{t('settings.maxRetries')}</span>
                <input
                  type="number"
                  min={0}
                  max={10}
                  value={maxRetries}
                  onChange={(e) => setMaxRetries(e.target.value)}
                  disabled={disabled}
                />
              </label>

              <label className="settings-field">
                <span>{t('settings.cooldownMinutes')}</span>
                <input
                  type="number"
                  min={1}
                  max={1440}
                  value={cooldownMinutes}
                  onChange={(e) => setCooldownMinutes(e.target.value)}
                  disabled={disabled}
                />
              </label>

              <label className="settings-field">
                <span>{t('settings.minFreeSpace')}</span>
                <input
                  type="text"
                  value={minFreeInput}
                  onChange={(e) => setMinFreeInput(e.target.value)}
                  disabled={disabled}
                />
                <span className="muted">{t('settings.minFreeSpaceHint')}</span>
              </label>
            </div>
          </section>
        </div>

        <div className="settings-save-bar settings-full">
          <button type="submit" className="primary" disabled={disabled}>
            <Save size={15} aria-hidden="true" />
            <span>{saving ? t('common.saving') : t('common.save')}</span>
          </button>
        </div>

        <section className="settings-card settings-full">
          <div className="settings-card-head">
            <h2>{t('settings.versionTitle')}</h2>
          </div>
          <div className="cred-meta-grid">
            <div className="cred-meta-item">
              <span>{t('settings.downloaderVersion')}</span>
              <strong>{systemStatus ? 'v' + systemStatus.version : t('common.unknown')}</strong>
            </div>
            <div className="cred-meta-item">
              <span>{t('settings.engineVersion')}</span>
              <strong>
                {systemStatus?.engine_versions?.['gallery-dl'] ?? t('common.unknown')}
              </strong>
            </div>
          </div>
          <div className="muted" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Info size={14} aria-hidden="true" />
            <span>{t('app.tagline')}</span>
          </div>
        </section>
      </form>

      <ConfirmModal
        open={disableConfirmCount !== null && pendingPayload !== null}
        title={t('settings.disableGalleryTitle')}
        description={t('settings.disableGalleryDesc', { count: disableConfirmCount ?? 0 })}
        danger
        busy={saving}
        onConfirm={() => {
          if (pendingPayload && disableConfirmCount !== null) void commitSave(pendingPayload, disableConfirmCount);
        }}
        onClose={() => {
          setDisableConfirmCount(null);
          setPendingPayload(null);
        }}
      />
    </div>
  );
}

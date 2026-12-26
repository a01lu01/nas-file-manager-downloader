import { type FormEvent, useState } from 'react';
import { ArrowRight, Loader2 } from 'lucide-react';
import type { ThemeMode } from '../../lib/theme.mjs';
import { api, ApiError } from '../api/client';
import { Brand } from '../components/Brand';
import { ErrorMessage, LanguageSelect, ThemeToggle } from '../components/Controls';
import { useI18n } from '../i18n';

interface LoginPageProps {
  version: string;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onAuthenticated: () => void;
}

export function LoginPage({
  version,
  theme,
  onToggleTheme,
  onAuthenticated,
}: LoginPageProps) {
  const { t, tCode } = useI18n();
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!password.trim()) {
      setError(t('login.emptyPassword'));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.login(password);
      setPassword('');
      onAuthenticated();
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="login-page">
      <form className="login-panel" onSubmit={(e) => void handleSubmit(e)}>
        <Brand version={version} />
        <h1>{t('login.title')}</h1>
        <p>{t('login.desc')}</p>

        <ErrorMessage message={error} onDismiss={() => setError(null)} />

        <label className="field">
          <span>{t('login.password')}</span>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={t('login.passwordPlaceholder')}
            autoComplete="current-password"
            autoFocus
            disabled={submitting}
          />
        </label>

        <button type="submit" className="primary sign-in" disabled={submitting}>
          {submitting ? <Loader2 size={16} className="spin" aria-hidden="true" /> : null}
          <span>{submitting ? t('login.submitting') : t('login.submit')}</span>
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </form>

      <div className="login-prefs">
        <LanguageSelect />
        <ThemeToggle theme={theme} onToggle={onToggleTheme} />
      </div>
    </div>
  );
}

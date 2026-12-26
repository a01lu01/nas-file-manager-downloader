import { createContext, useContext } from 'react';
import zhCN, { type MessageKey } from './zh-CN';
import zhHK from './zh-HK';
import en from './en';

export type Language = 'zh-CN' | 'zh-HK' | 'en';
export type { MessageKey };

export const LANG_STORAGE_KEY = 'nfm-downloader-lang';

export const LANGUAGES: ReadonlyArray<{ id: Language; label: string }> = [
  { id: 'zh-CN', label: '简体中文' },
  { id: 'zh-HK', label: '繁體中文（香港）' },
  { id: 'en', label: 'English' },
];

export const DICTIONARIES: Record<Language, Record<MessageKey, string>> = {
  'zh-CN': zhCN,
  'zh-HK': zhHK,
  en,
};

export function initialLanguage(): Language {
  try {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === 'zh-CN' || saved === 'zh-HK' || saved === 'en') return saved;
  } catch {
    // Ignore storage errors
  }
  if (typeof navigator !== 'undefined') {
    const list = navigator.languages?.length ? navigator.languages : [navigator.language];
    for (const raw of list) {
      const lower = (raw || '').toLowerCase();
      if (lower.startsWith('zh')) {
        if (lower.includes('hk') || lower.includes('tw') || lower.includes('mo') || lower.includes('hant')) {
          return 'zh-HK';
        }
        return 'zh-CN';
      }
      if (lower.startsWith('en')) return 'en';
    }
  }
  return 'zh-CN';
}

export function persistLanguage(lang: Language): void {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = lang;
  }
  try {
    localStorage.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    // Ignore storage errors
  }
}

export function translate(
  lang: Language,
  key: MessageKey,
  vars?: Record<string, string | number>
): string {
  const dict = DICTIONARIES[lang] ?? zhCN;
  let text = dict[key] ?? zhCN[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

export function translateCode(lang: Language, code: string | null | undefined): string {
  if (!code) return '';
  const key = `code.${code}` as MessageKey;
  if (Object.prototype.hasOwnProperty.call(zhCN, key)) {
    return translate(lang, key);
  }
  return code;
}

export interface I18nContextValue {
  lang: Language;
  setLang: (lang: Language) => void;
  t: (key: MessageKey, vars?: Record<string, string | number>) => string;
  tCode: (code: string | null | undefined) => string;
}

export const I18nContext = createContext<I18nContextValue>({
  lang: 'zh-CN',
  setLang: () => {},
  t: (key, vars) => translate('zh-CN', key, vars),
  tCode: (code) => translateCode('zh-CN', code),
});

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

/// <reference types="vite/client" />

declare module '*lib/theme.mjs' {
  export const THEME_STORAGE_KEY: string;
  export type ThemeMode = 'light' | 'dark';
  export function initialTheme(): ThemeMode;
  export function applyTheme(theme: ThemeMode): void;
}

declare module '*lib/size-input.mjs' {
  export const MAX_SAFE_BYTES: number;
  export const KiB: number;
  export const MiB: number;
  export const GiB: number;
  export const TiB: number;
  export const KB: number;
  export const MB: number;
  export const GB: number;
  export const TB: number;

  export interface SizeParseOk {
    ok: true;
    kind: 'inherit' | 'unlimited' | 'bytes';
    bytes: number | undefined;
    decimal: boolean;
    value?: number;
    unitLabel: string;
    approxMiB?: string;
  }

  export interface SizeParseErr {
    ok: false;
    error: 'invalid' | 'negative' | 'invalid_unit' | 'must_be_positive' | 'overflow';
  }

  export type SizeParseResult = SizeParseOk | SizeParseErr;

  export function formatBinaryApprox(value: number): string;
  export function formatPlainNumber(n: number): string;
  export function parseSizeInput(
    raw: string,
    opts?: { allowEmpty?: boolean; allowZero?: boolean }
  ): SizeParseResult;
  export function formatExactSizeInput(value: number | undefined): string;
  export function formatConfirmedSizeEcho(result: SizeParseOk): {
    primary: string;
    approx?: string;
  };
  export function formatSizeDisplay(value: number | undefined): {
    primary: string;
    approx?: string;
  };
}

declare module '*lib/pagination.mjs' {
  export interface PaginatedResult<T> {
    items: T[];
    page: number;
    totalPages: number;
    total: number;
    start: number;
    end: number;
  }
  export function paginateItems<T>(items: T[], page: number, pageSize: number): PaginatedResult<T>;
}

declare module '*lib/task-progress.mjs' {
  export function progressValue(value: number | null | undefined): number | null;
  export function progressPercent(value: number | null | undefined): string;
}

declare module '*lib/file-name-display.mjs' {
  export function nameGraphemes(name: string): string[];
  export function fitFileName(
    name: string,
    isDir: boolean,
    maxWidth: number,
    measure: (s: string) => number
  ): string;
}

export function progressValue(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null;
}

export function progressPercent(value) {
  const bounded = progressValue(value);
  return bounded === null ? '—' : `${Math.round(bounded)}%`;
}

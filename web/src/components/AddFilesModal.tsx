import { useState } from 'react';
import { api, ApiError } from '../api/client';
import type { FileInput, FileResult } from '../types';
import { useI18n } from '../i18n';
import { generateRequestKey } from '../utils/format';
import { parseLinks } from '../utils/gallery';
import { Modal } from './Modal';
import { ErrorMessage } from './Controls';

interface Props {
  onClose: () => void;
  onSubmitted: () => void;
  onViewBatch: (id: string) => void;
}
type Row = FileInput & { line: number };
export function AddFilesModal({ onClose, onSubmitted, onViewBatch }: Props) {
  const { t, tCode } = useI18n();
  const [text, setText] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [target, setTarget] = useState('');
  const [snapshot, setSnapshot] = useState<FileInput[] | null>(null);
  const [preview, setPreview] = useState<FileResult[]>([]);
  const [receipt, setReceipt] = useState<FileResult[] | null>(null);
  const [batch, setBatch] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const plain = rows.some((row) => /^http:/i.test(row.url));
  const locked = busy || uncertain || !!receipt;
  const parse = () => {
    const lines = parseLinks(text);
    if (!lines.length || lines.length > 100) {
      setError(t('file.paste'));
      return;
    }
    setRows(
      lines.map(({ rawUrl, row }) => ({
        line: row,
        channel: 'files',
        url: rawUrl,
        request_key: generateRequestKey('file'),
      }))
    );
    setError(null);
  };
  const edit = (index: number, patch: Partial<FileInput>) => {
    setRows(rows.map((row, i) => (index === i ? { ...row, ...patch } : row)));
    setSnapshot(null);
    setPreview([]);
  };
  const request = async () => {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      if (!snapshot) {
        const payload = rows.map(({ line: _, ...row }) => ({
          ...row,
          target_subdir: target.trim() || undefined,
        }));
        const result = await api.fileBatch(payload, true);
        setPreview(result.results);
        // Bind the folder shown at preflight even if defaults change in a different tab.
        setSnapshot(
          payload.map((entry, i) => ({
            ...entry,
            target_subdir: result.results[i].target ?? entry.target_subdir,
          }))
        );
      } else {
        const result = await api.fileBatch(snapshot, false);
        setReceipt(result.results);
        setBatch(result.batch_id);
        setUncertain(false);
        setText('');
        setSnapshot(null);
        setRows(rows.map((row) => ({ ...row, url: '' })));
        onSubmitted();
      }
    } catch (err) {
      if (
        snapshot &&
        (!(err instanceof ApiError) ||
          err.status === 0 ||
          err.status >= 500 ||
          err.code === 'invalid_response')
      ) {
        setUncertain(true);
        setError(t('file.unknown'));
      } else setError(tCode(err instanceof ApiError ? err.code : 'network_error'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      title={t('file.add')}
      busy={busy}
      wide
      onClose={onClose}
      footer={
        <>
          <button className="button" disabled={busy} onClick={onClose}>
            {t('common.close')}
          </button>
          {rows.length > 0 && !locked && (
            <button
              className="button"
              onClick={() => {
                setRows([]);
                setPreview([]);
                setSnapshot(null);
                setError(null);
              }}
            >
              {t('file.edit')}
            </button>
          )}
          {receipt ? (
            batch && (
              <button className="primary" onClick={() => onViewBatch(batch)}>
                {t('queue.viewAllHistory')}
              </button>
            )
          ) : (
            <button
              className="primary"
              disabled={busy || (!!snapshot && preview.every((r) => !!r.error))}
              onClick={() => (rows.length ? void request() : parse())}
            >
              {t(
                !rows.length
                  ? 'file.next'
                  : uncertain
                    ? 'file.replay'
                    : snapshot
                      ? 'file.submit'
                      : 'file.check'
              )}
            </button>
          )}
        </>
      }
    >
      <ErrorMessage message={error} />
      {!rows.length ? (
        <label className="settings-field">
          <span>{t('file.paste')}</span>
          <textarea
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            rows={7}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
      ) : (
        <>
          {!receipt && (
            <label className="settings-field">
              <span>{t('file.target')}</span>
              <input
                disabled={locked}
                value={target}
                onChange={(e) => {
                  setTarget(e.target.value);
                  setSnapshot(null);
                  setPreview([]);
                }}
              />
            </label>
          )}
          {plain && (
            <p className="task-error" role="status">
              {t('file.risk')}
            </p>
          )}
          {snapshot && (
            <p role="status">
              {t('file.ready', {
                count: preview.filter((r) => !r.error).length,
                total: preview.length,
              })}
            </p>
          )}
          {rows.map((row, i) => {
            const result = (receipt ?? preview)[i];
            let label = '';
            try {
              label = new URL(row.url).hostname;
            } catch {
              /* Never display a rejected source verbatim. */
            }
            return (
              <fieldset className="dl-file-row" disabled={locked} key={row.request_key}>
                <legend>
                  #{row.line} · {result?.source_host ?? label}
                </legend>
                {!receipt && (
                  <div className="settings-fields-grid">
                    <label className="settings-field">
                      <span>{t('file.name')}</span>
                      <input
                        value={row.filename ?? ''}
                        onChange={(e) => edit(i, { filename: e.target.value || undefined })}
                      />
                    </label>
                    <label className="settings-field">
                      <span>{t('file.digest')}</span>
                      <input
                        autoComplete="off"
                        spellCheck={false}
                        value={row.expected_sha256 ?? ''}
                        onChange={(e) =>
                          edit(i, { expected_sha256: e.target.value.trim() || undefined })
                        }
                      />
                    </label>
                  </div>
                )}
                {result &&
                  (result.error ? (
                    <p className="task-error">{tCode(result.error)}</p>
                  ) : (
                    <p>
                      {result.status && t(`status.${result.status}`)} ·{' '}
                      {result.task_id ?? 'files/' + result.target}
                    </p>
                  ))}
              </fieldset>
            );
          })}
        </>
      )}
    </Modal>
  );
}

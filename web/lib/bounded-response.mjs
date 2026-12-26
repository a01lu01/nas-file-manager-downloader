export class ResponseReadError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** Limit received bytes even when the server omits or misstates Content-Length. */
export async function boundedResponse(response, limit, signal, progress) {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    await response.body?.cancel();
    throw new RangeError('Invalid response limit');
  }
  if (!response.ok) { await response.body?.cancel(); throw new ResponseReadError('http'); }
  const lengthHeader = response.headers.get('content-length');
  const length = lengthHeader && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : undefined;
  if (length !== undefined && length > limit) { await response.body?.cancel(); throw new ResponseReadError('too_large'); }
  const reader = response.body?.getReader();
  if (!reader) throw new ResponseReadError('incomplete');
  const parts = [];
  let size = 0;
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const part = await reader.read();
      signal?.throwIfAborted();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) throw new ResponseReadError('too_large');
      parts.push(part.value); progress?.(size);
    }
    const encoded = response.headers.get('content-encoding');
    if ((!encoded || encoded === 'identity') && length !== undefined && size !== length) throw new ResponseReadError('incomplete');
    const output = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) { output.set(part, offset); offset += part.length; }
    return output.buffer;
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => undefined); reader.releaseLock();
  }
}

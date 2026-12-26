import { splitFileName } from './rename-protection.mjs';

const Segmenter = Intl.Segmenter;
const segmenter = Segmenter ? new Segmenter(undefined, { granularity: 'grapheme' }) : undefined;

export function nameGraphemes(value) {
  // A missing segmenter must not split a combining sequence/ZWJ emoji. The
  // conservative fallback keeps the whole segment (possibly just an ellipsis).
  return segmenter ? Array.from(segmenter.segment(value), entry => entry.segment) : value ? [value] : [];
}

/** Presentation only. Keep the original file name for all operations. */
export function fitFileName(name, isDirectory, width, measure) {
  if (!Number.isFinite(width) || width <= 0) return '';
  if (measure(name) <= width) return name;
  if (measure('…') > width) return '';
  const split = splitFileName(name, isDirectory);
  const preserveExtension = !!split.extension && measure(`…${split.extension}`) <= width;
  const suffix = preserveExtension ? split.extension : '';
  const parts = nameGraphemes(preserveExtension ? split.stem : name);
  const candidate = (count) => {
    const head = Math.ceil(count * 0.7), tail = count - head;
    return parts.slice(0, head).join('') + '…' + (tail ? parts.slice(-tail).join('') : '') + suffix;
  };
  let low = 0, high = Math.max(0, parts.length - 1);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (measure(candidate(mid)) <= width) low = mid; else high = mid - 1;
  }
  while (low > 0 && measure(candidate(low)) > width) low--;
  return candidate(low);
}

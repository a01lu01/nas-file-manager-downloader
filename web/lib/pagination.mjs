/**
 * 对任意数组进行安全分页并自动修正越界页码。
 */
export function paginateItems(items, page, pageSize) {
  const safeSize = Number.isSafeInteger(pageSize) && pageSize > 0 ? pageSize : 1;
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / safeSize));
  const safePage = Math.min(Math.max(1, Number.isSafeInteger(page) ? page : 1), totalPages);
  const offset = (safePage - 1) * safeSize;
  const sliced = items.slice(offset, offset + safeSize);
  return {
    items: sliced,
    page: safePage,
    totalPages,
    total,
    start: total === 0 ? 0 : offset + 1,
    end: offset + sliced.length,
  };
}

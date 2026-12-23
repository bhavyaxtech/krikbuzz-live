export function parseCursor(value) {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) ? cursor : null;
}

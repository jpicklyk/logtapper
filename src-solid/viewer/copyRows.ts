import type { DataSource } from '@viewport/DataSource';

/** Rows asked for in one read, and the most a copy will load from disk. */
const ROWS_PER_READ = 500;
export const MAX_ROWS_TO_LOAD = 100_000;

/**
 * Load the raw text of selected rows the viewer has not cached. The cache only
 * holds what was scrolled past, so a long shift-click selection usually has
 * gaps. Resolves with every row or rejects: a copy that quietly leaves lines
 * out looks the same as a complete one.
 *
 * `absolute[i]` is the file line `rows[i]` stood for when the copy was made.
 * Rows are matched on it, so a filter that changes mid-load fails the copy
 * instead of filling it with other lines.
 *
 * @param rows rendered row indices, ascending
 */
export async function loadRows(
  source: DataSource,
  rows: readonly number[],
  absolute: readonly number[],
): Promise<Map<number, string>> {
  if (rows.length > MAX_ROWS_TO_LOAD) {
    throw new Error(
      `${rows.length.toLocaleString()} of the selected lines still have to be loaded, ` +
      `and the limit is ${MAX_ROWS_TO_LOAD.toLocaleString()}. Select fewer lines.`,
    );
  }
  const loaded = new Map<number, string>();
  let pending = rows.map((row, i) => ({ row, line: absolute[i] }));
  while (pending.length > 0) {
    const first = pending[0].row;
    let length = 1;
    while (length < ROWS_PER_READ && pending[length]?.row === first + length) length++;

    const read = await source.getLines(first, length);
    const byLine = new Map(read.map((l) => [l.lineNum, l.raw]));
    const missed = pending.slice(0, length).filter(({ row, line }) => {
      const cached = source.getLine(row);
      const raw = byLine.get(line) ?? (cached?.lineNum === line ? cached.raw : undefined);
      if (raw === undefined) return true;
      loaded.set(row, raw);
      return false;
    });
    // A read can come back partial when a small cache evicts its own first
    // lines; asking again gets the rest. No progress at all is a failure.
    if (missed.length === length) throw new Error('some of the selected lines could not be loaded');
    pending = [...missed, ...pending.slice(length)];
  }
  return loaded;
}

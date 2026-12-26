/** A subtotal is never a complete total when one milestone is missing. */
export function coverage(
  rows: { task?: string; [key: string]: any }[],
  field: string,
) {
  const present = rows.filter((x) => Number.isFinite(x[field]));
  const subtotal = present.length
    ? present.reduce((n, x) => n + x[field], 0)
    : null;
  const missing = rows.filter((x) => !Number.isFinite(x[field]));
  return {
    measured: present.length,
    denominator: rows.length,
    subtotal,
    total: missing.length ? null : subtotal,
    missingTasks: new Set(missing.map((x) => x.task).filter(Boolean)).size,
    reason: !rows.length ? "no_records" : missing.length ? "incomplete" : null,
  };
}

const measures = new Map<string, { count: number; sum: number; max: number }>();
export function observe(name: string, n = 1) {
  const m = measures.get(name) ?? { count: 0, sum: 0, max: 0 };
  m.count++;
  m.sum += n;
  m.max = Math.max(m.max, n);
  measures.set(name, m);
}
export function measuresText() {
  return (
    [...measures]
      .flatMap(([key, m]) =>
        Object.entries(m).map(
          ([suffix, v]) => "wanba_community_" + key + "_" + suffix + " " + v,
        ),
      )
      .join("\n") + "\n"
  );
}
export const report = (
  event: string,
  fields: Record<string, number | string>,
) =>
  console.error(
    JSON.stringify({ event, at: new Date().toISOString(), ...fields }),
  );

import type { Item } from "./model.ts";

export function reuseExclusion(input: {
  task: string;
  employee?: string;
  originalTask?: string;
  authors?: string[];
  revision?: string;
  artifact?: string;
  version?: string;
  judge?: string;
}) {
  const {
    task,
    employee,
    originalTask,
    authors,
    revision,
    artifact,
    version,
    judge,
  } = input;
  if (
    !authors?.length ||
    !authors.every(Boolean) ||
    !employee ||
    !originalTask ||
    !revision ||
    !task
  )
    return "unknown_origin";
  if (originalTask === task || authors.includes(employee))
    return "not_independent";
  if (!artifact || !version) return "unbound";
  if (!judge || judge === employee || authors.includes(judge))
    return "unverified";
  return null;
}

export function independentUse(x: Item | undefined, r: Item) {
  return (
    !!x &&
    x.id === r.claim &&
    Array.isArray(r.artifacts) &&
    r.artifacts.some(
      (a: Item) =>
        !reuseExclusion({
          task: r.task,
          employee: r.owner,
          originalTask: x.task,
          authors: x.authors,
          revision: x.id,
          artifact: a.artifact,
          version: a.version,
          judge: r.verifiedBy,
        }),
    )
  );
}

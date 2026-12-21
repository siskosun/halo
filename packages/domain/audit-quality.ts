export type Sample = {
  family: string;
  truth: "correct" | "critical" | "wrong" | "unknown" | "undecided";
  choice?: "formal" | "limited" | "return" | "abstain" | "transfer";
  missing?: string;
  minutes?: number;
  cost?: number;
  followed?: boolean;
  reversed?: boolean;
};
export function quality(
  rows: Sample[],
  purpose: "formal" | "limited",
  policy?: { minimum: number; risk: number; coverage: number },
) {
  const rate = (num: number, den: number) => ({
    num,
    den,
    value: den ? num / den : null,
  });
  const judged = rows.filter((x) => x.truth !== "undecided"),
    done = judged.filter((x) => x.choice),
    released = done.filter((x) => x.choice === purpose);
  const crit = judged.filter((x) => x.truth === "critical"),
    families = new Set(crit.map((x) => x.family)),
    bad = crit.filter((x) => x.choice === purpose);
  const good = judged.filter((x) => x.truth === "correct"),
    uncertain = judged.filter((x) => x.truth === "unknown");
  const zeroUpper =
    families.size > 0 && crit.every((x) => x.choice) && bad.length === 0
      ? 1 - Math.pow(0.05, 1 / families.size)
      : null;
  const covered = rate(
    done.filter((x) => x.choice !== "abstain" && x.choice !== "transfer")
      .length,
    judged.length,
  );
  const sum = (field: "cost" | "minutes") => {
    const measured = done.filter((x) => x[field] != null);
    return {
      n: measured.length,
      value: measured.length
        ? measured.reduce((a, x) => a + x[field]!, 0)
        : null,
    };
  };
  return {
    n: rows.length,
    truth: rate(judged.length, rows.length),
    completed: done.length,
    missed: rows.filter((x) => !x.choice).length,
    critical: rate(bad.length, crit.length),
    contamination: rate(
      released.filter((x) => x.truth !== "correct").length,
      released.length,
    ),
    falseReturn: rate(
      good.filter((x) => x.choice === "return").length,
      good.length,
    ),
    unknownRelease: rate(
      uncertain.filter((x) => x.choice === purpose).length,
      uncertain.length,
    ),
    abstain: rate(
      uncertain.filter((x) => x.choice === "abstain").length,
      uncertain.length,
    ),
    transferred: rate(
      done.filter((x) => x.choice === "transfer").length,
      done.length,
    ),
    covered,
    zeroUpper,
    independentFamilies: families.size,
    minutes: sum("minutes"),
    cost: sum("cost"),
    mature: done.filter((x) => x.followed).length,
    reversed: done.filter((x) => x.reversed).length,
    sufficient: !!(
      policy &&
      families.size >= policy.minimum &&
      zeroUpper != null &&
      zeroUpper <= policy.risk &&
      covered.value != null &&
      covered.value >= policy.coverage &&
      judged.length === rows.length &&
      done.length === judged.length &&
      done.every((x) => x.followed)
    ),
  };
}

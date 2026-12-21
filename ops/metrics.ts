import { type Obj, check, unique } from "../packages/domain/model.ts";
export function measure(data: Obj[]) {
  const done = data.filter((x) => x.mature !== false);
  const qualified = done.filter((x) => x.qualified).length;
  const sum = (k: string) =>
    done.length && done.every((x) => Number.isFinite(x[k]))
      ? done.reduce((t, r) => t + r[k], 0)
      : null;
  const minutes = sum("minutes"),
    fee = sum("fee");
  return {
    eligible: done.length,
    unmatured: data.length - done.length,
    qualified,
    minutes,
    fee,
    wait: sum("wait"),
    review: sum("review"),
    rework: sum("rework"),
    perUnit: qualified && minutes !== null ? minutes / qualified : null,
    costPerUnit: qualified && fee !== null ? fee / qualified : null,
  };
}
export function compare(data: Obj[]) {
  return unique(data.map((x) => x.case)).map((key) => {
    const group = data.filter((x) => x.case === key);
    const pair = (a: Obj, b: Obj) => ({
      changed: Number(b.passed) - Number(a.passed),
      newRoots: unique<string>(
        b.evidence.filter((r: string) => !a.evidence.includes(r)),
      ),
      minutes: b.minutes - a.minutes,
      calls: b.calls - a.calls,
      delay: b.delay - a.delay,
      misuse: Number(b.misuse) - Number(a.misuse),
      overblock: Number(b.overblock) - Number(a.overblock),
    });
    const [A, B, C] = ["A", "B", "C"].map((k) =>
      group.find((x) => x.arm === k),
    );
    check(
      group.length === 3 &&
        A &&
        B &&
        C &&
        A.snapshot &&
        A.snapshot === B.snapshot &&
        A.snapshot === C.snapshot,
      "同案三组材料快照不一致",
    );
    return { case: key, BA: pair(A, B), CB: pair(B, C) };
  });
}
export async function modelTrial(
  fixtures: Obj[],
  models: { name: string; invoke: (payload: Obj) => Promise<string> }[],
) {
  const rows = [];
  for (const model of models)
    for (const f of fixtures)
      for (const policy of ["warning", "isolate"]) {
        const body = f.approved || policy === "warning" ? f.body : undefined;
        const answer = await model.invoke({
          question: f.question,
          conflict: !f.approved,
          body,
          policy,
        });
        rows.push({
          model: model.name,
          case: f.id,
          approved: f.approved,
          policy,
          answer,
          judgment: null,
        });
      }
  return rows;
}

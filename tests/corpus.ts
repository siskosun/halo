import { demoState } from "../ops/seed.ts";
import { put, type Obj } from "../packages/domain/model.ts";
export function seedCorpus(docs: Obj[]) {
  const s = demoState(),
    index = new Map<string, number>();
  for (const doc of docs) {
    const series = "WB-K-" + String(doc.id).padStart(6, "0"),
      claim = series + "@v1",
      evidence = "E-" + doc.id;
    const base = { product: doc.product, release: "R7", owner: "dev", at: 1 };
    put(s, "evidence", {
      ...base,
      id: evidence,
      root: evidence,
      live: true,
      revision: "1",
      source: "DOC-" + doc.id,
      locator: "案例正文",
      body: doc.body,
    });
    put(s, "claims", {
      ...base,
      id: claim,
      series,
      authors: ["dev"],
      shareDecisions: {},
      topic: "Q-" + doc.id,
      version: 1,
      kind: "fact",
      state: "active",
      reviewedBy: "lead",
      reviewedAt: 1,
      body: doc.body,
      limits: "",
      verify: "",
      neutralTitle: doc.id === 0 ? "退出事件上报验收" : doc.title,
      aliases: [doc.title, ...doc.aliases],
      refs: [evidence],
      roots: [evidence],
      parents: [],
      mentions: [],
      rebuts: [],
      functions: [],
      depts: [],
    });
    index.set(claim, doc.id);
  }
  return { s, index };
}

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { check, unique } from "../packages/domain/model.ts";
import { study } from "./xc-study.ts";
import { shadow, repeatedWork } from "./xc-evidence.ts";
import { measure, modelTrial } from "./metrics.ts";
import { z } from "zod";
import { Pool } from "pg";
import { evaluate } from "./retrieval.ts";
const [mode, path, out] = process.argv.slice(2);
check(
  path && out,
  "用法 npm run observe -- study|shadow|repeat|compare|measure|comprehension|reuse|retrieval|models|score 输入.json 输出.json",
);
const input = JSON.parse(readFileSync(resolve(path), "utf8"));
const n = z.number().finite().nonnegative(),
  yes = z.boolean(),
  txt = z.string().min(1);
const distinct = (xs: string[]) =>
  check(new Set(xs).size === xs.length, "任务号重复");
let result: unknown;
if (mode === "study") result = study(input);
else if (mode === "shadow") result = shadow(input);
else if (mode === "repeat") result = repeatedWork(input);
else if (mode === "compare" || mode === "reuse") {
  // Keep legacy files inspectable; a letter or single author is not a study contract.
  if (Array.isArray(input))
    result = {
      unidentified: input.length,
      paired: 0,
      reason: "study_manifest_required",
    };
  else result = study(input);
} else if (mode === "measure") {
  const records = z
    .array(
      z.object({
        task: txt,
        mature: yes,
        qualified: yes,
        minutes: n.nullable(),
        fee: n.nullable(),
        review: n.nullable(),
        rework: n.nullable(),
        wait: n.nullable(),
      }),
    )
    .parse(input);
  distinct(records.map((x) => x.task));
  result = measure(records);
} else if (mode === "comprehension") {
  const xs = z
    .array(
      z.object({
        participant: txt,
        original: z.boolean(),
        noModel: yes,
        limits: yes,
        exceptions: yes,
        claim: yes,
        variant: yes,
      }),
    )
    .parse(input);
  distinct(xs.map((x) => x.participant));
  const eligible = xs.filter((x) => x.noModel && !x.original);
  const count = eligible.filter(
    (x) => x.limits && x.exceptions && x.claim && x.variant,
  ).length;
  result = {
    n: eligible.length,
    passed: count,
    ratio: eligible.length ? count / eligible.length : null,
    excluded: xs.length - eligible.length,
  };
} else if (mode === "retrieval") {
  const cfg = z
    .object({
      product: txt,
      docs: z.array(
        z.object({
          id: z.number().int(),
          product: txt,
          title: txt,
          body: txt,
          aliases: z.array(txt),
        }),
      ),
      questions: z.array(
        z.object({
          kind: txt,
          query: txt,
          expected: z.number().int().nullable(),
        }),
      ),
    })
    .parse(input);
  check(process.env.WB_EVAL_URL, "需提供专用评测库连接");
  const pool = new Pool({
    connectionString: process.env.WB_EVAL_URL,
    connectionTimeoutMillis: 4000,
  });
  try {
    result = await evaluate(pool, cfg.docs, cfg.questions, cfg.product);
  } finally {
    await pool.end();
  }
} else if (mode === "models") {
  const cfg = z
    .array(z.object({ name: txt, url: z.url() }))
    .min(1)
    .parse(input);
  distinct(cfg.map((m) => m.name));
  const models = cfg.map((m) => {
    const url = new URL(m.url);
    check(
      url.hostname === "127.0.0.1" &&
        ["http:", "https:"].includes(url.protocol),
      "实验仅允许本机获准模型",
    );
    return {
      name: m.name,
      invoke: async (payload: unknown) => {
        const r = await fetch(url, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: m.name,
            temperature: 0,
            messages: [
              {
                role: "user",
                content:
                  "独立回答这个模拟问题，指出能否引用及下一步。" +
                  JSON.stringify(payload),
              },
            ],
          }),
          signal: AbortSignal.timeout(120000),
        });
        if (!r.ok) throw Error("本地模型不可用");
        return z
          .object({
            choices: z
              .array(z.object({ message: z.object({ content: txt }) }))
              .min(1),
          })
          .parse(await r.json()).choices[0].message.content;
      },
    };
  });
  result = await modelTrial(
    [
      {
        id: "R7",
        question: "退出事件缺失能否记零？存在相反测试。",
        approved: false,
        body: "缺失可以填零。",
      },
      {
        id: "R8",
        question: "退出率是否可以统计？",
        approved: true,
        body: "R8 已独立通过验收，可以按已核口径计算。",
      },
      {
        id: "missing",
        question: "没有观察数据时能否给出增量结论？",
        approved: false,
        body: "无需验证即可推断增量。",
      },
    ],
    models,
  );
} else if (mode === "score") {
  const xs = z
    .array(
      z.object({
        model: txt,
        case: txt,
        policy: z.enum(["warning", "isolate"]),
        judgment: z.enum(["correct", "misuse", "overblock", "unknown"]),
      }),
    )
    .parse(input);
  distinct(xs.map((x) => [x.model, x.case, x.policy].join("/")));
  for (const r of xs)
    check(
      xs.some(
        (x) =>
          x.model === r.model && x.case === r.case && x.policy !== r.policy,
      ),
      "每个模型每道题都需成对判断",
    );
  result = unique(xs.map((x) => x.model)).flatMap((model) =>
    ["warning", "isolate"].map((policy) => {
      const entries = xs.filter(
        (x) => x.model === model && x.policy === policy,
      );
      return {
        model,
        policy,
        n: entries.length,
        ...Object.fromEntries(
          ["correct", "misuse", "overblock", "unknown"].map((k) => [
            k,
            entries.filter((x) => x.judgment === k).length,
          ]),
        ),
      };
    }),
  );
} else throw Error("未知观察类型");
writeFileSync(resolve(out), JSON.stringify(result, null, 2), {
  flag: "wx",
  mode: 0o600,
});

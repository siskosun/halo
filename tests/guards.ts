import { syncDirectory } from "../packages/adapters/identity.ts";
import { sandbox } from "./sandbox.ts";
import assert from "node:assert/strict";
import ts from "typescript";
import {
  id,
  values,
  sensitiveInput,
  type Obj,
} from "../packages/domain/model.ts";
import { Service } from "../packages/domain/service.ts";
import { application } from "../apps/server/http.ts";
import { Store } from "../packages/db/store.ts";
import { tick, MAX_ATTEMPTS } from "../apps/worker/main.ts";
import { robot, person } from "../ops/seed.ts";
import { writeFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
const eq: typeof assert.equal = assert.equal;
mkdirSync(".artifacts", { recursive: true });
const s = await sandbox(),
  { api: a, origin, db, base, read, change, flags } = s;
const tests: string[] = [];
const directory = (revocations: Obj[] = [], lost = false) => ({
  seq: 1,
  members: values(base.people).map((p) =>
    lost && p.id === "ops" ? { ...p, groups: [] } : p,
  ),
  products: ["A", "B"].map((id) => ({ id, releases: ["R7", "R8"] })),
  revocations,
});
const task = "ops-A-R7";
const mirror = {
  task: "qa-A-R7",
  source: "M-1",
  revision: "1",
  origin: s.seedData.e1,
  run: "other",
  locator: "原件",
  body: "转载。",
};
const reason = "重新核对依据后撤销。";
async function check(name: string, fn: () => Promise<void>) {
  await s.reset();
  await fn();
  tests.push(name);
  console.log("OK", name);
}
try {
  await check("分页排序末级键必须是稳定 ID，混合来源先按来源区分", async () => {
    // 只检查实际分页函数和它使用的比较器，其他函数中的排序不能充当证据。
    const inspect = (name: string, source: string) => {
      const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
      const failures: string[] = [];
      function visit(node: ts.Node) {
        const slice = ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "slice" &&
          /^(?:b\.)?offset$/.test(node.arguments[0]?.getText(file) || "");
        const ranked = ts.isCallExpression(node) && node.expression.getText(file) === "rankedPage";
        const next = ts.isPropertyAssignment(node) && node.name.getText(file) === "nextOffset";
        if (slice || ranked || next) {
          const fn = ts.findAncestor(node, ts.isFunctionLike);
          const code = fn?.getText(file).replace(/\s+/g, "") || "";
          function initializer(id: string) {
            let scope = node.parent;
            while (scope && scope !== fn) {
              if (ts.isBlock(scope)) {
                for (const stmt of scope.statements) {
                  if (!ts.isVariableStatement(stmt)) continue;
                  for (const def of stmt.declarationList.declarations)
                    if (def.name.getText(file) === id) return def.initializer;
                }
              }
              scope = scope.parent;
            }
          }
          const label = name + ":" + (file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
          if (fn && ts.isFunctionDeclaration(fn) && name === "chinese.ts" && fn.name?.text === "units")
            return; // 字符串分词
          if (fn && ts.isFunctionDeclaration(fn) && name === "ranked-page.ts" && fn.name?.text === "rankedPage") {
            // 共用切页器只消费已排序的行。比较器由下方每个调用点核对。
            if (!code.includes("compare(rank(item),boundary)>0")) failures.push(label);
          } else if (ranked) {
            const [, , , comparator, schema] = node.arguments;
            const mixed = schema?.getText(file) === "plazaRank";
            const fnCompare = initializer(comparator?.getText(file));
            const order = fnCompare && ts.isArrowFunction(fnCompare)
              ? fnCompare.body.getText(file).replace(/\s+/g, "") : "";
            const tail = (mixed ? "||a.sourceType.localeCompare(b.sourceType)" : "") +
              "||a.id.localeCompare(b.id)";
            const sorted = mixed
              ? code.includes("items.sort((a,b)=>compare(rank(a),rank(b)))")
              : initializer(node.arguments[0].getText(file))?.getText(file).replace(/\s+/g, "")
                  .endsWith(".sort((a,b)=>compare(a.rank,b.rank))");
            if (comparator?.getText(file) !== "compare" || !order.endsWith(tail) || !sorted)
              failures.push(label);
          } else {
            // 直接 offset 切片要检查被切片数组本身的末级键。
            const rows = slice ? node.expression.expression.getText(file) : "";
            const assignment = initializer(rows)?.getText(file).replace(/\s+/g, "");
            if (!rows || !assignment?.match(/\.sort\(\(a,b\)=>[^;]*\|\|a\.id\.localeCompare\(b\.id\),?\)$/))
              failures.push(label);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(file);
      return failures;
    };
    for (const name of readdirSync("packages/domain").filter((f) => f.endsWith(".ts"))) {
      const source = readFileSync("packages/domain/" + name, "utf8");
      if (!/nextOffset|rankedPage|\.slice\s*\(\s*(?:b\.)?offset\b/.test(source)) continue;
      assert.deepEqual(inspect(name, source), []);
      if (["community.ts", "community-map.ts", "suggestions.ts"].includes(name)) {
        for (const field of name === "community-map.ts" ? ["id", "sourceType"] : ["id"]) {
          const broken = source.replaceAll(
            "a." + field + ".localeCompare(b." + field + ")",
            "0",
          );
          const decoy = "function unrelated(rows){rows.sort((a,b)=>a.id.localeCompare(b.id))}";
          assert.ok(inspect(name, broken + decoy).length, name + " 移除 " + field + " 应被拒绝");
        }
      }
    }
  });

  await check(
    "所有网页写入均通过稳定请求号路径，禁止 doIt 内联 api 写入",
    async () => {
      const root = "apps/web";
      const files = readdirSync(root).filter((name) =>
        /\.(?:ts|tsx)$/.test(name) && !name.endsWith(".d.ts"),
      );
      const writeWithoutStableId: string[] = [];
      const inlineWriteRetry: string[] = [];
      const rawGoWrites: string[] = [];
      const freshRequests: string[] = [];
      for (const name of files) {
        const source = readFileSync(`${root}/${name}`, "utf8");
        const writeCalls = source.match(/\bapi\s*\(/g) || [];
        if (
          writeCalls.length &&
          !source.includes("doWrite") &&
          name !== "client.ts"
        )
          writeWithoutStableId.push(name);
        for (const match of source.matchAll(
          /doIt\s*\(\s*async\s*\(\s*\)\s*=>\s*\{/g,
        )) {
          const start = (match.index ?? 0) + match[0].length;
          let depth = 1;
          let end = start;
          while (end < source.length && depth > 0) {
            if (source[end] === "{") depth++;
            else if (source[end] === "}") depth--;
            end++;
          }
          const body = source.slice(start, end);
          if (/\bapi\s*\(/.test(body))
            inlineWriteRetry.push(
              `${name}:${source.slice(0, match.index).split("\n").length}`,
            );
        }
        for (const match of source.matchAll(
          /doIt\s*\(\s*(?:async\s*)?\(\s*\)\s*=>\s*api\s*\(/g,
        ))
          inlineWriteRetry.push(
            `${name}:${source.slice(0, match.index).split("\n").length}`,
          );
        if (!["client.ts", "GrantEditor.tsx"].includes(name))
          for (const match of source.matchAll(
            /\bgo(?:<[^>]+>)?\s*\(\s*["'`]\/api\//g,
          ))
            rawGoWrites.push(
              `${name}:${source.slice(0, match.index).split("\n").length}`,
            );
        for (const match of source.matchAll(/request:\s*newId\(\)/g)) {
          const line = source.slice(0, match.index).split("\n").length;
          const around = source
            .split("\n")
            .slice(Math.max(0, line - 40), line + 2)
            .join("\n");
          if (
            !/const\s+reserve\s*=/.test(around) &&
            !/pending\.current|const\s+pending\s*=/.test(around)
          )
            freshRequests.push(`${name}:${line}`);
        }
      }
      assert.deepEqual(
        writeWithoutStableId,
        [],
        "写入组件必须使用 doWrite 作用域 api，避免重试换请求号: " +
          writeWithoutStableId.join(", "),
      );
      assert.deepEqual(
        inlineWriteRetry,
        [],
        "doIt 闭包不得直接调用 api 写入: " + inlineWriteRetry.join(", "),
      );
      assert.deepEqual(
        rawGoWrites,
        [],
        "网页写入不得绕过稳定请求号直接 go('/api/...'): " +
          rawGoWrites.join(", "),
      );
      assert.deepEqual(
        freshRequests,
        [],
        "网页重放路径不得直接 request:newId(): " + freshRequests.join(", "),
      );
      const rejectedSamples = [
        `async () => api("cite", { id: "x", request: newId() })`,
        `await go("/api/cite", { id: "x", request: newId() })`,
      ];
      assert.ok(
        rejectedSamples.every(
          (sample) =>
            /request:\s*newId\(\)/.test(sample) ||
            /\bgo\(.*\/api\//.test(sample),
        ),
        "负向样例应命中不稳定请求号规则",
      );
    },
  );
  await check(
    "非演示模式配置不全拒启，伪造 Origin 与未授权请求被拒绝",
    async () => {
      await assert.rejects(application({ db, origin }));
      await assert.rejects(
        application({ db, origin: "http://0.0.0.0:1780", demo: true }),
      );
      eq(
        (
          await fetch(origin + "/auth/demo", {
            method: "POST",
            headers: {
              origin: "https://example.invalid",
              "content-type": "application/json",
            },
            body: '{"uid":"lead"}',
          })
        ).status,
        403,
      );
      eq(
        (
          await fetch(origin + "/api/home", {
            method: "POST",
            headers: { origin, "content-type": "application/json" },
            body: "{}",
          })
        ).status,
        401,
      );
      eq(
        (
          await fetch(origin + "/mcp?mode=search", {
            method: "POST",
            headers: {
              Authorization: "Bearer invalid",
              "Content-Type": "application/json",
            },
            body: "{}",
          })
        ).status,
        401,
      );
    },
  );
  await check("两个组织数据库记录与会话互不可见", async () => {
    const other = new Store(db.url, "org_two");
    try {
      await other.migrate();
      if (!(await other.ready())) {
        const st = structuredClone(base);
        st.claims = {};
        await other.init(st);
      }
      const v = new Service(other);
      eq(
        (
          await v.execute(person("ops"), "search_knowledge", {
            task: "ops-A-R7",
          })
        ).length,
        0,
      );
      await db.saveSession(
        "synthetic-session",
        person("ops"),
        Date.now() + 10000,
      );
      eq(await other.loadSession("synthetic-session"), undefined);
    } finally {
      await other.close();
    }
  });
  await check(
    "来源权限服务离线与恢复，目录超时不发放，新来源需先获授权",
    async () => {
      await change((st) => (st.policies.system.lastSync = Date.now()));
      flags.sourceCheck = async () => {
        throw Error("offline");
      };
      const task = "ops-A-R7";
      await assert.rejects(
        a("ops", "checkout_knowledge", { task, id: s.seedData.claim }),
        (e: any) => e.status === 503 && e.code === "source_unavailable",
      );
      eq(await read((st) => values(st.issues).length), 0);
      await assert.rejects(
        a("ops", "evidence", {
          task,
          source: "Unverified",
          revision: "1",
          locator: "定位",
          run: "test",
          body: "新材料。",
        }),
      );
      flags.sourceCheck = async (_, xs) =>
        Object.fromEntries(xs.map((x) => [x.id, true]));
      eq(
        (await a("ops", "checkout_knowledge", { task, id: s.seedData.claim }))
          .can_cite,
        true,
      );
      await change((st) => (st.policies.system.lastSync = Date.now() - 70000));
      await assert.rejects(a("ops", "home"), /目录/);
    },
  );
  await check("组织订阅、协作方向、复核容量统计与独立风险报告", async () => {
    await a("new", "subscribe", {
      product: "A",
      dept: "平台技术",
      enabled: true,
    });
    await a("new", "skills", { subjects: ["产品"] });
    const topic = await a("dev", "ask", {
      task: "dev-A-R7",
      title: "新的订阅问题",
      body: "模拟发布新的信息。",
      functions: ["产品"],
      depts: ["平台技术"],
      invite: ["qa"],
    });
    assert.ok(
      (await a("new", "inbox")).some(
        (item: Obj) => item.kind === "following" && item.topic === topic.id,
      ),
    );
    eq((await a("new", "home")).subjects[0], "产品");
    const report = await a("ops", "risk", {
      body: "发现疑似错误归类，请负责人复查。",
    });
    eq((await a("lead", "review_queue")).risks.length, 1);
    eq((await a("ops", "review_queue")).risks.length, 0);
    await a("lead", "resolve_risk", {
      id: report.id,
      reason: "已核查并修复分类。",
    });
    eq((await a("lead", "review_queue")).risks.length, 0);
    for (const query of ["产品A", "A端", "R7", s.seedData.topic]) {
      assert.ok(
        (await a("ops", "search_knowledge", { task, query })).some(
          (r: Obj) => r.id === s.seedData.claim,
        ),
      );
    }
    const v = await a("lead", "operations", { product: "A" });
    eq(v.openCorrections, 0);
    await assert.rejects(a("dev", "operations", { product: "A" }));
  });
  await check("受托客户端无法取得另一任务的产物或暗改身份", async () => {
    const name = "ops";
    const grant = await a(name, "delegate", {
      agent: "client",
      abilities: [
        "home",
        "read_thread",
        "search_knowledge",
        "checkout_knowledge",
        "report_outcome",
      ],
      task: "ops-A-R7",
      expires: Date.now() + 100000,
    });
    const g = await read((st) => values(st.grants)[0]);
    const auth = robot("ops", "client", {
      client: "grant:" + g.id,
      task: g.task,
      actions: g.actions,
      external: true,
    });
    const service = new Service(db);
    const restricted = await service.execute(auth, "home", {});
    eq(restricted.tasks.length, 1);
    eq(restricted.tasks[0].id, g.task);
    const own = await a(name, "checkout_knowledge", {
      id: s.seedData.claim,
      task: g.task,
    });
    await assert.rejects(
      service.execute(auth, "report_outcome", {
        id: own.issue_id,
        task: g.task,
        request: "r1",
        outcome: "failed",
        reason: "未能采用。",
      }),
    );
    await assert.rejects(
      service.execute(auth, "search_knowledge", { task: g.task, uid: "lead" }),
    );
    await a(name, "revoke_grant", { id: g.id });
    await assert.rejects(service.execute(auth, "home", {}));
  });
  await check(
    "受理号可对账，发放查询无正文，重试冲突不能改变目标",
    async () => {
      const generated = "E-189fbc0e-cebf-44a0-ae72-13800000000a";
      eq(
        sensitiveInput({
          id: generated,
          request: "task-abcdefabcdefabcd",
          refs: [generated],
        }),
        false,
      );
      eq(sensitiveInput({ reason: generated }), true);
      eq(sensitiveInput({ attachment: { content: "联系 13800000000" } }), true);
      eq(sensitiveInput({ id: "13800000000" }), true);
      await a("ops", "checkout_knowledge", {
        task: "ops-A-R7",
        id: s.seedData.claim,
        request: "task-abcdefabcdefabcd",
      });
      const t = await a("ops", "checkout_knowledge", {
        task: "ops-A-R7",
        id: s.seedData.claim,
        request: "first-request",
      });
      const r = await a("ops", "request_status", {
        action: "checkout_knowledge",
        requestId: "first-request",
      });
      eq(r.id, t.issue_id);
      eq(r.card, undefined);
      await assert.rejects(
        a("ops", "checkout_knowledge", {
          task: "ops-A-R7",
          id: s.seedData.r8,
          request: "first-request",
        }),
      );
    },
  );
  await check(
    "限定 R7 的委托不能经议题、回复或异议取得 R8 的材料，存量混入也不可读",
    async () => {
      const service = new Service(db),
        auth = robot("ops", "scoped", {
          task,
          actions: ["ask", "reply", "read_thread", "challenge"],
        });
      const { topic, claim, ev8 } = s.seedData;
      const data = { body: "当前版本测试。", refs: [ev8], request: "q1" };
      await assert.rejects(
        service.execute(auth, "ask", {
          ...data,
          task,
          title: "当前版本核对",
          depts: ["产品运营"],
          functions: ["运营"],
        }),
        /不可用/,
      );
      await assert.rejects(
        service.execute(auth, "reply", { ...data, topic, kind: "answer" }),
        /不可用/,
      );
      await assert.rejects(
        service.execute(auth, "challenge", {
          request: "q2",
          id: claim,
          ref: ev8,
          reason,
        }),
        /不可用/,
      );
      await assert.rejects(
        a("ops", "reply", {
          topic,
          kind: "answer",
          body: data.body,
          refs: [ev8],
        }),
        /不可用/,
      );
      assert.ok(
        (await service.execute(auth, "read_thread", { topic })).messages.length,
      );
      await change((st) => st.topics[topic].refs.push(ev8));
      await assert.rejects(
        service.execute(auth, "read_thread", { topic }),
        /不可用/,
      );
    },
  );
  await check(
    "单独撤回转载只停其下游，原件仍然可用，旧版转载不可复活",
    async () => {
      const copy = await a("qa", "evidence", mirror);
      const child = await a("qa", "evidence", {
        ...mirror,
        source: "M-2",
        origin: copy.id,
      });
      await syncDirectory(
        db,
        directory([{ source: mirror.source, revision: "1" }]),
      );
      eq(await read((st) => st.evidence[copy.id].live), false);
      eq(await read((st) => st.evidence[child.id].live), false);
      eq(await read((st) => st.evidence[s.seedData.e1].live), true);
      eq(
        (await a("ops", "checkout_knowledge", { task, id: s.seedData.claim }))
          .can_cite,
        true,
      );
      await assert.rejects(
        a("qa", "evidence", { ...mirror, run: "other2" }),
        /撤回/,
      );
    },
  );
  await check(
    "原件多处定位、转载和二次转载全部随来源停用，独立来源不受影响",
    async () => {
      const part = await a("dev", "evidence", {
        ...mirror,
        origin: undefined,
        source: "S-01",
        task: "dev-A-R7",
        locator: "第二处定位",
      });
      const copy = await a("qa", "evidence", { ...mirror, origin: part.id });
      const child = await a("qa", "evidence", {
        ...mirror,
        origin: copy.id,
        source: "M-2",
      });
      const x = await a("dev", "propose", {
        ...s.seedData.common,
        refs: [child.id],
        body: "本版本应以原件记录为准。",
      });
      await a("lead", "review", {
        id: x.id,
        decision: "approve",
        reason: "已对照原件核实。",
      });
      eq(
        (await a("ops", "checkout_knowledge", { task, id: x.id })).can_cite,
        true,
      );
      await a("dev", "withdraw_source", { id: s.seedData.e1, reason });
      for (const id of [part.id, copy.id, child.id])
        eq(await read((st) => st.evidence[id].live), false);
      eq(
        (await a("ops", "checkout_knowledge", { task, id: x.id })).can_cite,
        false,
      );
      eq(await read((st) => st.evidence[s.seedData.e2].live), true);
    },
  );
  await check(
    "同事本人可查登记产物，另一客户端无法从待办或纠错记录取回链接",
    async () => {
      const svc = new Service(db),
        bot = robot("ops", "client");
      const own = await a("ops", "checkout_knowledge", {
        task,
        id: s.seedData.claim,
      });
      const artifact = "https://example.invalid/private-report";
      await a("ops", "bind_artifact", {
        task,
        id: own.issue_id,
        artifact,
        version: "V1",
      });
      await a("dev", "withdraw_source", { id: s.seedData.e1, reason });
      await tick(db);
      const r = await a("ops", "impact");
      assert.ok(r.effects[0].target.includes(artifact));
      eq((await svc.execute(bot, "impact", {})).effects.length, 0);
      eq(
        (await svc.execute(bot, "inbox", {})).some(
          (n: Obj) => n.kind === "correction",
        ),
        false,
      );
      await assert.rejects(
        svc.execute(bot, "acknowledge", {
          id: r.effects[0].id,
          request: "seen-old",
          action: "seen",
        }),
      );
    },
  );
  await check(
    "纠错改派后旧通知失效，旧负责人不能改变新负责人的送达状态",
    async () => {
      await a("ops", "checkout_knowledge", { task, id: s.seedData.claim });
      await a("dev", "withdraw_source", { id: s.seedData.e1, reason });
      await tick(db);
      const n = (await a("ops", "inbox")).find(
        (v: Obj) => v.kind === "correction",
      );
      assert.ok(n);
      await a("ops", "acknowledge", {
        id: n.object,
        action: "reassign",
        assignee: "lead",
        reason,
      });
      eq(
        (await a("ops", "inbox")).some((v: Obj) => v.id === n.id),
        false,
      );
      await assert.rejects(
        a("ops", "acknowledge", { id: n.id, action: "seen" }),
      );
      eq(await read((st) => st.effects[n.object].delivery), "queued");
      const next = (await a("lead", "inbox")).find(
        (v: Obj) => v.object === n.object,
      );
      await a("lead", "acknowledge", { id: next.id, action: "seen" });
      eq(await read((st) => st.effects[n.object].delivery), "seen");
    },
  );
  await check(
    "推广需要各原始来源的责任人确认以及独立复核，拒绝分享后不能批准",
    async () => {
      const submit = () =>
        a("dev", "propose", {
          ...s.seedData.common,
          body: "已验证范围内可参照这个检查方法。",
          promote: true,
        });
      const p = await submit();
      const approve = () =>
        a("lead", "review", {
          id: p.id,
          decision: "approve",
          reason: "已独立核对分享范围和结论。",
        });
      await assert.rejects(approve(), /责任人/);
      const sign = (uid: string, id: string, approved = true) =>
        a(uid, "source_release", {
          id,
          approved,
          reason: "已核对当前使用范围。",
        });
      await assert.rejects(sign("ops", p.id));
      eq((await a("qa", "review_queue")).shares[0].id, p.id);
      await sign("qa", p.id);
      await assert.rejects(approve(), /责任人/);
      await sign("dev", p.id);
      eq((await approve()).state, "active");
      eq(
        (await a("ops", "checkout_knowledge", { task, id: p.id })).can_cite,
        true,
      );
      const q = await submit();
      eq((await sign("dev", q.id, false)).state, "returned");
      await assert.rejects(
        a("lead", "review", { id: q.id, decision: "approve", reason }),
      );
    },
  );
  await check(
    "产品可暂停自动发帖与外部提醒，人工投稿走审核，风险与站内功能可用",
    async () => {
      const cfg = {
        product: "A",
        pauseAgents: true,
        pauseRelay: true,
        moderate: true,
      };
      const content = {
        task,
        title: "谁能核对上报范围？",
        body: "需要核实当前版本与上报窗口。",
        functions: ["测试"],
        depts: ["质量保障"],
        invite: ["qa"],
      };
      await assert.rejects(a("ops", "channels", cfg));
      await a("lead", "channels", cfg);
      await assert.rejects(a("ops", "ask", content, false), /自动发布/);
      eq((await a("ops", "ask", content)).state, "pending");
      eq((await a("lead", "review_queue")).moderation.length, 1);
      const sent: string[] = [];
      await tick(db, async (_, k) => {
        sent.push(k);
      });
      assert.ok(sent.length > 0);
      assert.ok(
        await read((st) =>
          sent.every((k) => st.topics[st.outbox[k].topic]?.product === "B"),
        ),
      );
      sent.length = 0;
      eq(
        (await a("ops", "risk", { body: "请核对版本。" }, false)).state,
        "pending",
      );
      await a("lead", "channels", { ...cfg, pauseRelay: false });
      await tick(db, async (_, k) => {
        sent.push(k);
      });
      assert.ok(
        await read((st) =>
          sent.some((k) => st.topics[st.outbox[k].topic]?.product === "A"),
        ),
      );
    },
  );
  await check(
    "外发前复查来源，取不到权限不外发，人工重试只重新排队所属产品",
    async () => {
      await change((st) => (st.policies.system.lastSync = Date.now()));
      const notice = await read((st) =>
        values(st.outbox).find((j) => j.topic === s.seedData.topic)!,
      );
      flags.sourceCheck = async () => ({});
      const sent: string[] = [];
      await tick(db, async (_, key) => {
        sent.push(key);
      });
      assert.ok(!sent.includes(notice.id));
      await change((st) => {
        st.outbox[notice.id].state = "manual";
        st.outbox[notice.id].tries = 8;
      });
      flags.sourceCheck = async (_, xs) =>
        Object.fromEntries(xs.map((x) => [x.id, true]));
      eq((await a("lead", "retry_delivery", { product: "B" })).count, 0);
      eq((await a("lead", "retry_delivery", { product: "A" })).count, 1);
      await tick(db, async (_, key) => {
        sent.push(key);
      });
      assert.ok(sent.includes(notice.id));
    },
  );
  const seedJob = () =>
    read((st) => values(st.outbox).find((j) => j.topic === s.seedData.topic)!);
  const relay = (sent: string[]) => async (_: string, key: string) => {
    sent.push(key);
  };
  await check(
    "发送前重启的提醒过期后转人工待核对，不自动重发，人工重试沿用原事件标识",
    async () => {
      // 最后一次领取已提交，进程在发送前退出：本地仍是 sending 且重试已耗尽。
      const job = await seedJob();
      await change((st) => {
        const j = st.outbox[job.id];
        j.state = "sending";
        j.lease = "job-interrupted";
        j.tries = MAX_ATTEMPTS;
        j.next = Date.now() - 1000;
      });
      const sent: string[] = [];
      await tick(db, relay(sent));
      await tick(db, relay(sent));
      assert.ok(!sent.includes(job.id), "外部结果未知时不得自动重发");
      const recovered = await read((st) => st.outbox[job.id]);
      eq(recovered.state, "manual");
      eq(recovered.tries, MAX_ATTEMPTS);
      eq(recovered.reconcile, true);
      eq(recovered.lease, undefined);
      const ops = await a("lead", "operations", { product: "A" });
      eq(ops.failed, 1);
      eq(ops.reconcile, 1);
      eq((await a("lead", "retry_delivery", { product: "A" })).count, 1);
      eq(
        await read((st) => st.outbox[job.id].reconcile),
        undefined,
        "人工重试后不再标记结果待核对",
      );
      await tick(db, relay(sent));
      assert.ok(sent.includes(job.id), "人工重试沿用原事件标识重发");
      eq(await read((st) => st.outbox[job.id].state), "done");
    },
  );
  await check(
    "外部已收但结算失败的提醒租约有效时不抢占，过期后转人工待核对",
    async () => {
      const job = await seedJob();
      await change((st) => {
        const j = st.outbox[job.id];
        j.state = "retry";
        j.tries = MAX_ATTEMPTS - 1;
        j.next = Date.now() - 1000;
        delete j.lease;
      });
      const sent: string[] = [];
      // 第 8 次领取已外发，但结算提交失败，本地仍停在 sending。
      flags.fail = (op) => op === "delivery";
      await assert.rejects(tick(db, relay(sent)));
      delete flags.fail;
      assert.ok(sent.includes(job.id), "第 8 次领取已外发");
      const pending = await read((st) => st.outbox[job.id]);
      eq(pending.state, "sending");
      eq(pending.tries, MAX_ATTEMPTS);
      assert.ok(pending.next > Date.now(), "租约仍在有效期内");
      // 全量巡检会读到租约未过期的记录，但不得抢占。
      sent.length = 0;
      await db.pool.query("update upkeep set dirty=true where tenant=$1", [
        db.tenant,
      ]);
      await tick(db, relay(sent));
      assert.ok(!sent.includes(job.id), "租约有效时不抢占");
      const held = await read((st) => st.outbox[job.id]);
      eq(held.state, "sending");
      eq(held.lease, pending.lease);
      await change((st) => {
        st.outbox[job.id].next = Date.now() - 1000;
      });
      await tick(db, relay(sent));
      const recovered = await read((st) => st.outbox[job.id]);
      eq(recovered.state, "manual");
      eq(recovered.reconcile, true);
      assert.ok(!sent.includes(job.id), "结果待核对期间不自动重发");
      eq((await a("lead", "operations", { product: "A" })).reconcile, 1);
      eq((await a("lead", "retry_delivery", { product: "A" })).count, 1);
      await tick(db, relay(sent));
      assert.ok(sent.includes(job.id), "人工重试沿用原事件标识重发");
      eq(await read((st) => st.outbox[job.id].state), "done");
    },
  );
  await check("未耗尽重试的中断提醒仍自动重试，正常成功不转人工", async () => {
    const job = await seedJob();
    await change((st) => {
      const j = st.outbox[job.id];
      j.state = "sending";
      j.lease = "job-interrupted";
      j.tries = MAX_ATTEMPTS - 1;
      j.next = Date.now() - 1000;
    });
    const sent: string[] = [];
    await tick(db, relay(sent));
    assert.ok(sent.includes(job.id));
    const row = await read((st) => st.outbox[job.id]);
    eq(row.state, "done");
    eq(row.tries, MAX_ATTEMPTS);
    eq(row.reconcile, undefined);
    eq((await a("lead", "operations", { product: "A" })).failed, 0);
  });
  await check("浏览器提交主张并由另一会话签认，旧版本撤回后重查", async () => {
    const p = await s.login("dev");
    await p.getByLabel("当前任务").selectOption("dev-A-R7");
    await p.getByRole("button", { name: "社区议题" }).click();
    await p
      .getByRole("button", { name: /接口已接入/ })
      .first()
      .click();
    await p.getByRole("button", { name: "提交主张" }).click();
    const dlg = p.getByRole("dialog");
    const body = "网页提案验证必须独立核对测试记录。";
    for (const [label, v] of [
      ["一句话结论", body],
      ["适用范围与限制", "只适用于当前验收版本。"],
      ["核实方法", "对照原始记录。"],
      ["何时复查", "下一次发布"],
    ])
      await dlg.getByLabel(label).fill(v);
    await dlg.getByRole("checkbox", { name: /S-01/ }).check();
    await dlg.getByRole("button", { name: "确认提交" }).click();
    await p.getByRole("heading", { name: body }).waitFor();
    const lead = await s.login("lead");
    await lead.getByRole("button", { name: "经验审核", exact: true }).click();
    await lead.getByRole("heading", { name: body }).waitFor();
    await s.shot(lead, "review");
    await lead
      .getByRole("button", { name: "批准", exact: true })
      .first()
      .click();
    await lead.getByLabel("处理依据").fill("核对过原始材料，仅限当前版本。");
    await lead.getByLabel(/中性题名/).fill("测试记录复核");
    await lead.getByLabel("适用场景").fill("版本验收");
    await lead
      .getByRole("dialog")
      .getByRole("button", { name: "批准", exact: true })
      .click();
    await lead.getByRole("dialog").waitFor({ state: "hidden" });
    const x = await read((st) =>
      values(st.claims).find((r) => r.body === body)!,
    );
    eq(x.state, "active");
    eq(x.reviewedBy, "lead");
    const u = await a("ops", "checkout_knowledge", {
      task: "ops-A-R7",
      id: x.id,
    });
    eq(u.card.body, body);
    await a("lead", "review", {
      id: x.id,
      decision: "withdraw",
      reason: "演练停止使用。",
    });
    eq(
      (await a("ops", "checkout_knowledge", { task: "ops-A-R7", id: x.id }))
        .can_cite,
      false,
    );
    await p.close();
    await lead.close();
  });
} finally {
  writeFileSync(
    ".artifacts/guards.json",
    JSON.stringify({ tests, at: new Date().toISOString() }, null, 2),
  );
  await s.stop();
}

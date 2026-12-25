import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  compileQuery,
  rank,
  queryFitsContext,
} from "../packages/domain/chinese.ts";
import { supportsQuestion } from "../packages/domain/knowledge.ts";
import { sandbox } from "./sandbox.ts";
import { values, type Obj } from "../packages/domain/model.ts";
const s = await sandbox();
const { claim, r8, e1 } = s.seedData,
  task = "ops-A-R7";
const tests: string[] = [];
const record: Obj[] = [];
const lookup = (query: string) =>
  s.api("ops", "search_knowledge", { task, query });
const checkout = (query: string) =>
  s.api("ops", "checkout_knowledge", { task, query });
async function check(name: string, run: () => Promise<void>) {
  await s.reset();
  await run();
  console.log("OK", name);
  tests.push(name);
}
function refused(r: Obj) {
  assert.equal(r.can_cite, false);
  assert.ok(!r.issue_id && !r.card && !r.sources);
}
function neutral(rows: Obj[]) {
  assert.deepEqual(
    rows.map((x) => x.id),
    [claim],
  );
  assert.ok(
    !rows.some(
      (x) =>
        x.body ||
        x.refs ||
        x.sources ||
        x.aliases ||
        x.verify ||
        x.limits ||
        x.card,
    ),
  );
}
try {
  await check("同义、词序和长问句的命中不依赖全词相同", async () => {
    assert.ok(rank("投放排重", ["买量去重口径"]) > 0);
    assert.ok(
      rank("常规配对和第一盘要分别核验吗", ["首局匹配和普通匹配需要分开检查"]) >
        0,
    );
    assert.ok(rank("ＣＶＲ增长", ["转化率上升"]) > 0);
    assert.equal(rank("？？？", ["正文"]), 0);
    assert.equal(rank("...", ["正文"]), 0);
    assert.equal(rank("增长", []), 0);
  });
  await check("短词容错仅给候选，不能自动发放", async () => {
    for (const query of ["退处统记", "退出统记", "退统出计"]) {
      assert.equal(compileQuery(query)(["退出统计"]).kind, "typo");
      neutral(await lookup(query));
      const r = await checkout(query);
      refused(r);
      record.push({ query, decision: r.decision });
    }
    assert.equal(await s.read((x) => values(x.issues).length), 0);
  });
  await check("额外指标和数字不因主题相近而消失", async () => {
    for (const query of [
      "退出率能决定全年奖金吗",
      "退出率的月活是多少",
      "退出统计能预测明年收入吗",
      "退出统计要花费多少元",
      "退出统计超过30%",
      "退出统计能算次留吗",
    ]) {
      assert.deepEqual(await lookup(query), []);
      refused(await checkout(query));
    }
    assert.equal(rank("比例为1.5%", ["比例为15%"]), 0);
    assert.equal(rank("统计7日", ["统计17日"]), 0);
    assert.ok(rank("Android 图标交付", ["安卓图标交付要求"]) > 0);
    assert.ok(rank("electronic 信息", ["electronic 信息"]) > 0);
    assert.equal(rank("Android ROI", ["安卓图标交付"]), 0);
    assert.equal(rank("Android CTR", ["安卓图标交付"]), 0);
    assert.ok(rank("换货申请多久生效", ["换货申请七个工作日内生效"]) > 0);
    assert.ok(rank("换货申请多长时间生效", ["换货申请七个自然日内生效"]) > 0);
    assert.equal(rank("支付转化率的分母", ["支付转化率的变化与活动无关"]), 0);
    assert.equal(
      rank("应用图标要求多少像素", ["应用图标提交规范，使用透明背景"]),
      0,
    );
  });
  await check(
    "任务的产品和版本不能被口语输入覆盖，精确知识编号可定位",
    async () => {
      assert.equal(queryFitsContext("R７.１ 退出", "A", "R7"), false);
      for (const query of [
        "R8 退出统计",
        "产品 B R7 退出统计",
        "R 8 退出事件",
        "R70 退出统计",
        "R7 和 R8 退出统计",
        "产品 B 退出事件",
        "B端的退出率",
        "B产品退出率",
        r8,
      ]) {
        assert.deepEqual(await lookup(query), []);
        refused(await checkout(query));
      }
      for (const query of [
        claim,
        claim.split("@")[0],
        "Ｒ７",
        "产品A",
        "退出统计",
      ])
        neutral(await lookup(query));
      refused(
        await s.api("ops", "checkout_knowledge", {
          id: claim,
          task,
          query: "R8 退出事件",
        }),
      );
      assert.equal((await checkout(claim)).card.id, claim);
    },
  );
  await check(
    "症状、否定和缺少条件都不能发正文，字面充分时可取用",
    async () => {
      for (const query of [
        "强退漏埋点",
        "非退出率",
        "退出率高吗",
        "产品A",
        "A端",
        "R7",
        "退出率多高才算好",
      ]) {
        refused(await checkout(query));
      }
      assert.equal((await lookup("强退漏埋点"))[0].relation, "symptom");
      for (const term of ["强退漏埋点", "举报去重"]) {
        assert.equal(supportsQuestion(term + "为什么", [term]), false);
      }
      assert.equal(supportsQuestion("强退漏埋点吗", ["强退漏埋点"]), false);
      assert.equal((await checkout("退出事件缺失能否填零")).card.id, claim);
    },
  );
  await check("浏览器、HTTP、MCP 对新候选和禁止发放的判断一致", async () => {
    const p = await s.login("ops");
    try {
      for (const op of ["search_knowledge", "checkout_knowledge"]) {
        const b = { task, query: "退处统记" };
        const results = [
          (await s.web(p, op, b)).body,
          (await s.http("ops", op, b)).body,
          await s.mcp("ops", op, b),
        ];
        for (const r of results)
          op === "search_knowledge" ? neutral(r) : refused(r);
        for (const r of results) assert.deepEqual(r, results[0]);
      }
    } finally {
      await p.close();
    }
  });
  await check("来源权限收回即刻生效，不复用上次查询结果", async () => {
    neutral(await lookup("退处统记"));
    await s.change((x) => {
      x.evidence[e1].access = false;
    });
    for (const query of ["退出统计", "退处统记", "强退漏埋点", claim]) {
      assert.deepEqual(await lookup(query), []);
      refused(await checkout(query));
    }
  });
  await check(
    "产品冻结、来源撤回、过期、争议和组限制均不展示候选",
    async () => {
      const changes = [
        (x: Obj) => {
          x.policies.A.frozen = true;
        },
        (x: Obj) => {
          x.evidence[e1].live = false;
        },
        (x: Obj) => {
          x.claims[claim].until = 1;
        },
        (x: Obj) => {
          x.disputes.test = { id: "test", claim, state: "hold" };
        },
        (x: Obj) => {
          x.claims[claim].group = "测试组";
        },
      ];
      for (const apply of changes) {
        await s.reset();
        await s.change(apply);
        assert.deepEqual(await lookup("退处统记"), []);
        refused(await checkout("退出统计"));
      }
    },
  );
  await check("新增模糊候选不能使有歧义的查询自动发放", async () => {
    await s.change((x) => {
      x.claims.second = {
        ...x.claims[claim],
        id: "second",
        series: "other",
        aliases: ["退出统计"],
        body: "另一条退出统计说明。",
      };
    });
    assert.equal((await lookup("退出统计")).length, 2);
    refused(await checkout("退出统计"));
  });
  await check("独立核实前，搜索及相似推荐均不使用隐藏的标题", async () => {
    const hidden = values(s.base.topics).find(
      (x) => x.important && x.owner === "qa",
    )!;
    assert.ok(hidden);
    const list = await s.api("ops", "list_topics", { query: hidden.title });
    assert.ok(!list.some((x: Obj) => x.id === hidden.id));
    const posted = await s.api("ops", "ask", {
      task,
      title: hidden.title,
      body: "请核对研发版另一次测试所需的输入和步骤。",
      depts: ["质量保障"],
      functions: ["测试"],
    });
    assert.ok(
      Array.isArray(posted.similar) && !posted.similar.includes(hidden.id),
    );
  });
  await check("同样相关时已复核排在个人分享前，withMeta 标明未截断", async () => {
    await s.api("lead", "channels", {
      product: "A",
      moderate: false,
      pauseAgents: false,
      pauseRelay: false,
      shareMode: "light",
    });
    const devTask = await s.api("dev", "create_task", {
      title: "R7 口径分享",
      product: "A",
      release: "R7",
    });
    const shared = await s.api("dev", "quick_share", {
      task: devTask.id,
      kind: "fact",
      body: "R7 的退出事件尚未通过端到端验收，不能填零或据此计算退出率。",
      limits: "仅适用于产品 A 的 R7",
      verify: "核对照片与原始事件记录",
    });
    const meta = await s.api("ops", "search_knowledge", {
      task,
      query: "不能填零",
      withMeta: true,
    });
    assert.equal(meta.truncated, false);
    assert.ok(Array.isArray(meta.items) && meta.items.length >= 1);
    const verifiedAt = meta.items.findIndex((x: Obj) => x.id === claim);
    const sharedAt = meta.items.findIndex((x: Obj) => x.id === shared.id);
    assert.ok(verifiedAt >= 0, "已复核口径应能被检索到");
    if (sharedAt >= 0)
      assert.ok(
        verifiedAt < sharedAt,
        "同样相关时已复核应排在个人分享前面",
      );
    const issued = await checkout("不能填零");
    assert.equal(issued.can_cite, true);
  });
  mkdirSync(".artifacts", { recursive: true });
  writeFileSync(
    ".artifacts/search-guards.json",
    JSON.stringify({ at: new Date().toISOString(), tests, record }, null, 2),
  );
} finally {
  await s.stop();
}

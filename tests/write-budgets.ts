import assert from "node:assert/strict";
import { hash, id, put } from "../packages/domain/model.ts";
import { sandbox } from "./sandbox.ts";

const { api, http, db, flags, read, stop, change, seedData } = await sandbox();
const edge = Math.ceil(Date.now() / 600000) * 600000;
let now = edge - 1;
flags.now = () => now;
flags.rateLimitOverrides = { createTaskPerMin: 1, draftWritePerMin: 2 };
const task = { product: "A", release: "R7", title: "合成预算测试" };
const create = (request: string, uid = "dev") =>
  api(uid, "create_task", { ...task, request });
const limited = (seconds: number) => (e: any) =>
  e.status === 429 &&
  e.code === "rate_limited" &&
  e.message.includes(" " + seconds + " 秒");
const events = async (bucket: string) =>
  (
    await db.pool.query(
      "select events from write_budgets where tenant=$1 and bucket=$2",
      [db.tenant, hash(bucket)],
    )
  ).rows[0]?.events.map(Number) ?? [];
const taskEvents = () => events("task:1m:dev");
const counts = () =>
  read((s) =>
    [s.tasks, s.audit, s.ops].map((table) => Object.keys(table).length),
  );
try {
  await assert.rejects(api("dev", "create_task", {}), { code: "schema" });
  await assert.rejects(create("denied-budget", "other"), { status: 404 });
  await assert.rejects(
    api("dev", "create_task", { ...task, release: "R999" }),
    /已登记版本/,
  );
  flags.fail = (op) => op === "create_task";
  await assert.rejects(create("failed-budget"), { code: "commit_failed" });
  delete flags.fail;
  assert.deepEqual(await taskEvents(), []);
  assert.deepEqual(await events("task:1m:other"), []);
  const first = await create("first-budget");
  now = edge;
  assert.equal((await create("first-budget")).id, first.id);
  await assert.rejects(create("second-budget"), limited(60));
  const before = await counts();
  await assert.rejects(
    api("dev", "create_task", {
      ...task,
      request: "first-budget",
      title: "不同参数",
    }),
    { status: 409 },
  );
  await assert.rejects(
    api("dev", "create_task", task, false, "another"),
    limited(60),
  );
  assert.deepEqual(await counts(), before);
  assert.deepEqual(await taskEvents(), [edge - 1]);
  await create("isolated-budget", "qa");
  now += 59998;
  await assert.rejects(create("second-budget"), limited(1));
  now++;
  const race = await Promise.allSettled([
    create("race-one"),
    create("race-two"),
  ]);
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(race.some((r) => r.status === "rejected" && limited(60)(r.reason)));
  assert.deepEqual(await taskEvents(), [now]);
  now += 60000;
  const same = await Promise.all([
    create("same-budget"),
    create("same-budget"),
  ]);
  assert.equal(same[0].id, same[1].id);
  assert.deepEqual(await taskEvents(), [now]);
  now += 60000;
  flags.afterCommit = (op) => op === "create_task";
  await assert.rejects(create("lost-response"), /response interrupted/);
  delete flags.afterCommit;
  const committed = await counts();
  await create("lost-response");
  assert.deepEqual(await counts(), committed);
  assert.deepEqual(await taskEvents(), [now]);

  now += 60000;
  const common = await api("dev", "create_task", {
    product: "DATA-LAB",
    release: "通用",
    title: "合成草稿",
  });
  const grant = await api("dev", "delegate", {
    agent: "budget-test",
    commonsOnly: true,
    abilities: [
      "capture_draft",
      "update_draft",
      "list_drafts",
      "request_status",
    ],
    expires: now + 3600000,
  });
  const draft = {
    capsule: {
      subtopic: "统计分析",
      template: "experiment",
      stack: "通用",
      symptom: "重复记录是否影响结果",
      details: "将合成数据复制一份再合并",
      beforeAfter: "合并后事件翻倍而唯一账号数不变",
      deadEnds: [],
      decontextualized: true,
    },
    checkGuide: ["对比唯一账号数与事件数"],
    task: common.id,
    kind: "case",
    body: "重复数据影响指标核算",
    limits: "仅限合成样本",
    verify: "对比事件量和去重人数",
    trigger: "样本变化时复核",
  };
  const saved = await http(grant.token, "capture_draft", draft);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const edit = {
    task: draft.task,
    id: saved.body.id,
    revision: 1,
    body: "重复数据影响指标统计",
  };
  const edited = await http(grant.token, "update_draft", edit);
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  await assert.rejects(api("dev", "capture_draft", draft), limited(60));
  assert.deepEqual(await events("draft:1m:dev"), [now, now]);

  const ids = [id("EV"), id("EV"), id("EV")];
  await change((s) => {
    for (const key of ids)
      put(s, "evidence", {
        ...s.evidence[seedData.e1],
        id: key,
        source: key,
        root: key,
        owner: "dev",
        live: true,
      });
  });
  const withdraw = (i: number) =>
    api("dev", "withdraw_source", { id: ids[i], reason: "合成数据撤回" });
  const short = () => events("wd-src:10m:dev");
  flags.rateLimitOverrides = {
    withdrawSourcePer10Min: 1,
    withdrawSourcePerHour: 2,
  };
  now = edge + 599999;
  await withdraw(0);
  await withdraw(0);
  now++;
  await assert.rejects(withdraw(1), limited(600));
  now += 599999;
  await withdraw(1);
  await assert.rejects(withdraw(2), limited(3000));
  now += 600000;
  await assert.rejects(withdraw(2), limited(2400));
  assert.deepEqual(await short(), [now - 600000]);
  assert.equal(await read((s) => s.evidence[ids[2]].live), true);
  now += 2400000;
  await withdraw(2);
  assert.deepEqual(await short(), [now]);
  flags.rateLimitOverrides = {
    withdrawSourcePer10Min: 0,
    withdrawSourcePerHour: 1,
  };
  const fourth = id("EV");
  await change((s) => {
    put(s, "evidence", {
      ...s.evidence[seedData.e1],
      id: fourth,
      source: fourth,
      root: fourth,
      owner: "dev",
      live: true,
    });
  });
  ids.push(fourth);
  await assert.rejects(withdraw(3), limited(3600));
  now += 3600000;
  await withdraw(3);
  assert.deepEqual(await short(), [now - 3600000]);
  await db.maintain(30, false);
  assert.deepEqual(await short(), []);
  assert.deepEqual(await events("wd-src:1h:dev"), [now]);
  console.log("write budgets OK");
} finally {
  await stop();
}

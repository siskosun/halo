import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { person } from "../ops/seed.ts";

const s = await sandbox();
const results: string[] = [];

try {
  // 1) Legacy vouchers (no usage field) keep working on non-knowledgeUse cards, while new knowledgeUse cards stay strict.
  const vid = "I-LEGACY-HEALTH-1";
  const strictVid = "I-LEGACY-HEALTH-2";
  await s.change((st) => {
    const base = Object.values(st.claims).find(
      (c: any) => c.product === "A" && c.state === "active" && c.reviewedBy,
    ) as any;
    const cid = "WB-K-HEALTH-GRAY@v1";
    const sid = "WB-K-HEALTH-METHOD@v1";
    st.claims[cid] = {
      ...structuredClone(base),
      id: cid,
      series: "WB-K-HEALTH-GRAY",
      version: 1,
      state: "active",
      reviewedBy: "lead",
      body: base.body + " 当前灰度配置状态为放量中",
    };
    delete (st.claims[cid] as any).knowledgeUse;
    st.claims[sid] = {
      ...structuredClone(st.claims[cid]),
      id: sid,
      series: "WB-K-HEALTH-METHOD",
      knowledgeUse: "method",
    };
    const baseIssue: any = {
      key: "legacy-health-key",
      task: "ops-A-R7",
      product: "A",
      release: "R7",
      owner: "ops",
      client: person("ops").client,
      at: Date.now(),
      receipt: "ok",
      outcome: "unknown",
      artifacts: [],
      cited: false,
      input: "legacy",
      scope: {},
    };
    st.issues[vid] = { ...baseIssue, id: vid, claim: cid };
    st.issues[strictVid] = { ...baseIssue, usageVersion: 1, id: strictVid, key: "legacy-health-key-2", claim: sid };
  });

  await s.api("ops", "cite", { task: "ops-A-R7", id: vid });
  assert.equal(await s.read((st) => st.issues[vid].cited), true);
  await s.api("ops", "report_outcome", {
    task: "ops-A-R7",
    id: vid,
    outcome: "pending",
    reason: "升级后存量凭证继续反馈验证进度",
  });
  assert.equal(await s.read((st) => st.issues[vid].outcome), "pending");
  const rev: any = await s.api("ops", "revalidate", {
    task: "ops-A-R7",
    id: vid,
  });
  assert.equal(rev.can_cite, true, "存量凭证 revalidate 不应再抛 409");
  await assert.rejects(
    s.api("ops", "cite", { task: "ops-A-R7", id: strictVid }),
    (e: any) => e?.status === 409,
    "带新 knowledgeUse 标记的卡无 usage 凭证仍须拒绝",
  );
  results.push("UH-01 OK 升级前存量凭证在旧卡上可继续引用/反馈/重验，新 knowledgeUse 卡严格校验不变");

  // 2) writeProbe detects writer-version gate / unmarked writes without mutating seq or changes.
  const seqQ = () =>
    s.db.pool
      .query("select seq from workspace where tenant=$1", [s.db.tenant])
      .then((r) => String(r.rows[0].seq));
  const changesQ = () =>
    s.db.pool
      .query("select count(*)::int as n from changes where tenant=$1", [s.db.tenant])
      .then((r) => Number(r.rows[0].n));
  const seqBefore = await seqQ(),
    chBefore = await changesQ();
  assert.equal(await s.db.writeProbe(), true);
  await assert.rejects(
    () => s.db.writeProbe("10"),
    (e: any) => e?.code === "55000",
  );
  await assert.rejects(
    () => s.db.writeProbe(null),
    (e: any) => e?.code === "55000",
  );
  assert.equal(await s.db.writeProbe(), true, "探针回滚后连接池事务状态保持干净");
  assert.equal(await seqQ(), seqBefore, "写探针不得修改 workspace.seq");
  assert.equal(await changesQ(), chBefore, "写探针不得产生增量日志");
  results.push("UH-02 OK writeProbe 通过新版写入校验、拒绝旧写入版本/无标记写入且不产生数据变更");

  // 3) /healthz returns 200 only when ready AND writeProbe pass; 503 when write probe fails.
  const okRes = await fetch(s.origin + "/healthz");
  assert.equal(okRes.status, 200);
  const okBody: any = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.writeOk, true);
  const origProbe = s.db.writeProbe.bind(s.db);
  (s.db as any).writeProbe = async () => false;
  try {
    const badRes = await fetch(s.origin + "/healthz");
    assert.equal(badRes.status, 503, "写探针失败时健康检查必须返回 503");
    const badBody: any = await badRes.json();
    assert.equal(badBody.ok, false);
    assert.equal(badBody.writeOk, false);
  } finally {
    (s.db as any).writeProbe = origProbe;
  }
  assert.equal((await fetch(s.origin + "/healthz")).status, 200);
  results.push("UH-03 OK /healthz 写入探针失败返回 503、恢复后 200（杜绝只看静态首页 200 的假健康）");

  // 4) Browser: editing search box q without submitting must not poison explicit card checkout.
  const page = await s.login("ops");
  try {
    await page
      .locator('nav[aria-label="主导航"]')
      .getByRole("button", { name: "经验库", exact: true })
      .click();
    const input = page.getByRole("textbox", { name: "搜索" });
    await input.waitFor({ timeout: 10000 });
    await input.fill("退出事件");
    await input.press("Enter");
    const takeBtn = page.getByRole("button", { name: "核验取用", exact: true }).first();
    await takeBtn.waitFor({ timeout: 15000 });

    await input.fill("香蕉苹果橘子未提交残留词");
    const respPromise = page.waitForResponse(
      (r) => r.url().endsWith("/checkout_knowledge") && r.request().method() === "POST",
      { timeout: 15000 },
    );
    await takeBtn.click();
    const resp = await respPromise;
    assert.equal(resp.status(), 200);
    const raw: any = await resp.json();
    const out = raw?.can_cite !== undefined ? raw : raw?.result;
    const reqBody: any = resp.request().postDataJSON();
    assert.notEqual(
      reqBody?.query,
      "香蕉苹果橘子未提交残留词",
      "取用请求不得附带未提交的输入框文字",
    );
    assert.equal(out?.can_cite, true, `卡片本身可取用时不应被搜索框残留词拦截: ${JSON.stringify(out).slice(0, 200)}`);
    results.push("UH-04 OK 网页修改搜索框未提交时点击卡片取用不受影响");
  } finally {
    await page.close();
  }

  for (const line of results) console.log(line);
  console.log(`checkout-usage-health checked ${results.length} passed`);
} finally {
  await s.stop();
}

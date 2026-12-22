import assert from "node:assert/strict";
import { hash } from "../packages/domain/model.ts";
import { legacyPublicRead } from "../packages/adapters/legacy-public-read.ts";
import { skillRevision } from "../packages/domain/release.ts";
import type { sandbox } from "./sandbox.ts";

type Sandbox = Awaited<ReturnType<typeof sandbox>>;
const previous = [
  "request_status",
  "list_drafts",
  "update_draft",
  "home",
  "list_spaces",
  "create_task",
  "search_knowledge",
  "inspect_knowledge",
  "checkout_knowledge",
  "capture_draft",
  "challenge",
  "ask",
  "reply",
  "inbox",
];

export async function testLegacyRead(s: Sandbox) {
  const { db, mcp, http } = s;
  const cutoff = Date.now() - 60000;
  const priorEnv = process.env.WB_LEGACY_COMMONS_BEFORE_MS;
  const token = "wbo_at_isolated";
  const current = "wbo_at_current";
  const row = {
    clientId: "test",
    clientName: "test",
    uid: "ops",
    epoch: s.base.people.ops.epoch,
    actions: previous,
    autonomous: false,
    external: true,
    commonsOnly: true,
    includeCommons: false,
    accessExp: Date.now() + 3600000,
    refreshExp: Date.now() + 7200000,
  };
  try {
    delete process.env.WB_LEGACY_COMMONS_BEFORE_MS;
    for (const key of [token, current]) {
      await db.createOAuthToken({
        ...row,
        id: key,
        accessHash: hash(key),
        refreshHash: hash("refresh" + key),
      });
    }
    await db.pool.query(
      "update oauth_tokens set created_at=to_timestamp($3/1000.0) where tenant=$1 and id=$2",
      [db.tenant, token, cutoff - 2000],
    );
    assert.equal((await http(token, "search_commons")).status, 403);
    process.env.WB_LEGACY_COMMONS_BEFORE_MS = String(cutoff);
    const sample = { ...row, createdAt: cutoff - 1 };
    assert.ok(legacyPublicRead(sample));
    assert.ok(
      legacyPublicRead({
        ...sample,
        actions: previous.filter((k) => k !== "checkout_knowledge"),
      }),
    );
    assert.ok(
      legacyPublicRead({
        ...sample,
        actions: [...previous, "withdraw_experience", "share_experience"],
      }),
    );
    for (const patch of [
      { createdAt: cutoff },
      { createdAt: NaN },
      { createdAt: 0 },
      { commonsOnly: false },
      { task: "locked" },
      { autonomous: true },
      { includeCommons: true },
      { actions: previous.filter((k) => k !== "inspect_knowledge") },
      { actions: [...previous, "search_open_questions"] },
      { actions: ["home", "list_spaces"] },
    ])
      assert.equal(legacyPublicRead({ ...sample, ...patch }), false);
    assert.equal((await http(current, "search_commons")).status, 403);
    const manual = await s.api("ops", "delegate", {
      agent: "manual",
      commonsOnly: true,
      abilities: previous,
      expires: row.accessExp,
    });
    assert.equal((await http(manual.token, "search_commons")).status, 403);
    const allowed = [...previous, "search_commons"].sort();
    assert.deepEqual((await mcp(token, "tools")).sort(), allowed);
    const apiTools = await fetch(s.origin + "/tools", {
      headers: { authorization: "Bearer " + token },
    });
    assert.deepEqual(((await apiTools.json()) as string[]).sort(), allowed);
    for (const bitanRevision of [
      undefined,
      skillRevision - 1,
      skillRevision,
      skillRevision + 1,
    ]) {
      const { bitan } = await mcp(token, "home", { bitanRevision });
      assert.equal(bitan.reportedRevision, bitanRevision ?? null);
      assert.equal(bitan.publicSearchAccess, "legacy");
      assert.equal(bitan.userNotice, undefined);
      assert.deepEqual(bitan.reauthorizeFor, [
        "search_open_questions",
        "search_suggestions",
      ]);
      assert.equal(bitan.feedbackAuthorized, false);
    }
    for (const op of ["search_open_questions", "search_suggestions"])
      assert.equal((await http(token, op)).status, 403);
    const office = { product: "OFFICE-AUTO" };
    const count = async () =>
      (await mcp(token, "list_spaces", { spaceKind: "commons" })).find(
        (r: { id: string }) => r.id === office.product,
      ).stats.discoverableClaims;
    assert.equal(await count(), 0);
    assert.deepEqual(await mcp(token, "search_commons", office), []);
    const t = await s.api("dev", "create_task", {
      ...office,
      release: "通用",
      title: "表格自动化样例",
    });
    const guide = "用两行合成表格对比合并前后记录数";
    await s.api("dev", "quick_share", {
      task: t.id,
      kind: "method",
      body: "表格自动化合并前可先核对列名顺序",
      limits: "仅适用于同结构的合成表格",
      verify: guide,
      checkGuide: [guide],
      trigger: "列名变化后重查",
      capsule: {
        subtopic: "Excel",
        template: "method",
        stack: "通用",
        symptom: "表格自动化",
        details: "合并前比较列名顺序",
        beforeAfter: "样例合并前后分别为两条和四条记录，列名顺序相同",
        methodLevel: "tested",
        deadEnds: [],
        decontextualized: true,
      },
    });
    const before = await s.read((st) => Object.keys(st.tasks));
    const [hit] = await mcp(token, "search_commons", { query: "表格自动化" });
    assert.equal(hit.product, office.product);
    assert.equal(hit.can_cite, false);
    assert.equal(await count(), 1);
    const page = await mcp(current, "inspect_knowledge", { id: hit.id });
    assert.equal(page.directContent.body, hit.body);
    assert.deepEqual(await mcp(token, "search_commons", { product: "A" }), []);
    for (const patch of [
      { restricted: true },
      { privateTo: "dev" },
      { state: "withdrawn" },
      { group: "closed" },
      { limitedInputs: ["secret"] },
    ]) {
      const prior = await db.tx("restrict", (st) => {
        const prior = structuredClone(st.claims[hit.id]);
        Object.assign(st.claims[hit.id], patch);
        return prior;
      });
      assert.deepEqual(await mcp(token, "search_commons", office), []);
      assert.equal(await count(), 0);
      await db.tx("restore", (st) => {
        st.claims[hit.id] = prior;
      });
    }
    assert.deepEqual(await s.read((st) => Object.keys(st.tasks)), before);
    assert.deepEqual(
      (await db.listOAuthConnections("ops")).find((x) => x.id === token)
        ?.actions,
      previous,
    );
    const next = "wbo_at_rotated_test";
    const result = await db.rotateOAuthToken(
      hash("refresh" + token),
      row.clientId,
      {
        accessHash: hash(next),
        refreshHash: hash("new-rotate"),
        accessExp: row.accessExp,
      },
    );
    assert.equal(result.status, "ok");
    assert.deepEqual((await mcp(next, "tools")).sort(), allowed);
    assert.equal((await http(token, "search_commons")).status, 401);
    await db.revokeOAuthConnection("ops", token);
    assert.equal((await http(next, "search_commons")).status, 401);
    console.log(
      "OK legacy read: exact scope, version independence, visible rows, no writes, rotation and revocation",
    );
  } finally {
    if (priorEnv === undefined) delete process.env.WB_LEGACY_COMMONS_BEFORE_MS;
    else process.env.WB_LEGACY_COMMONS_BEFORE_MS = priorEnv;
  }
}

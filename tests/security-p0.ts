import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { sandbox } from "./sandbox.ts";
import { sensitiveAudit } from "./sensitive-audit.ts";
import { safeReturnTo, feishuProvider } from "../packages/adapters/identity.ts";
import {
  hashReturnPath,
  loginEntryUrl,
  loginReturnPath,
  safeReturnPath,
} from "../apps/web/client.ts";
import { oauthBroker, OAuthError } from "../packages/adapters/oauth-broker.ts";
import { application } from "../apps/server/http.ts";
import {
  schemas,
  JSON_BODY_LIMIT_BYTES,
  MAX_ATTACHMENT_CONTENT_CHARS,
  MAX_ATTACHMENT_RAW_CONTENT_CHARS,
} from "../packages/contracts/actions.ts";
import { Service } from "../packages/domain/service.ts";
import { Store } from "../packages/db/store.ts";
import { person, robot } from "../ops/seed.ts";
import { context, hash, id, put, values } from "../packages/domain/model.ts";
import { list } from "../packages/domain/community.ts";
import { buildHelpPlaza } from "../packages/domain/community-map.ts";
import { validateCheckGuideStep } from "../packages/domain/commons.ts";
import { tick } from "../apps/worker/main.ts";

const results: string[] = [];
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  results.push(name);
  console.log("OK", name);
}

const s = await sandbox();
const { api, db, change, read, flags, seedData, origin } = s;
try {
  await test("SEC-01 safeReturnTo 拒绝控制字符/制表符/反斜杠/双斜杠并保留合法站内路径", () => {
    for (const bad of [
      "/\t/evil.example/x",
      "/\r/evil.example",
      "/\n/evil.example",
      "/\x0b/evil.example",
      "//evil.example",
      "/\\evil.example",
      "/ /evil",
      "/%09/evil.example",
      "https://evil.example/x",
      "javascript:alert(1)",
      "",
      123,
      null,
      "/" + "a".repeat(300),
    ]) {
      assert.equal(
        safeReturnTo(bad),
        undefined,
        "应拒绝开放重定向输入: " + JSON.stringify(bad),
      );
    }
    assert.equal(safeReturnTo("/#topics?topic=Q-1"), "/#topics?topic=Q-1");
    assert.equal(safeReturnTo("/k/WB-K-1"), "/k/WB-K-1");
    assert.equal(safeReturnTo("/?a=1#inbox"), "/?a=1#inbox");
    // 前端主登录、会话过期重登与快捷入口共用同一站内回跳处理，保留页面片段与参数。
    assert.equal(safeReturnPath("/#inbox"), "/#inbox");
    assert.equal(hashReturnPath("#inbox"), "/#inbox");
    assert.equal(hashReturnPath("#topics?topic=Q-1"), "/#topics?topic=Q-1");
    assert.equal(hashReturnPath("#"), undefined);
    assert.equal(hashReturnPath(""), undefined);
    assert.equal(hashReturnPath("#\\evil.example"), undefined);
    assert.equal(
      loginReturnPath({ hash: "#inbox", next: "/k/WB-K-1" }),
      "/#inbox",
    );
    assert.equal(loginReturnPath({ hash: "", next: "/k/WB-K-1" }), "/k/WB-K-1");
    assert.equal(
      loginReturnPath({ hash: "#topics?topic=Q-1", next: "//evil.example" }),
      "/#topics?topic=Q-1",
    );
    assert.equal(
      loginReturnPath({ hash: "#\\evil", next: "//evil.example" }),
      undefined,
    );
    assert.equal(loginEntryUrl("/#inbox"), "/auth/login?next=%2F%23inbox");
    assert.equal(loginEntryUrl(undefined), "/auth/login");
    for (const hostile of [
      "//evil.example",
      "https://evil.example/x",
      "/\\evil.example",
      "/\t/evil",
      "/%09/evil.example",
      "#//evil.example",
      "#/\\evil.example",
    ]) {
      const target = loginReturnPath({ hash: hostile, next: hostile });
      assert.ok(
        target === undefined ||
          (target.startsWith("/") && !target.startsWith("//")),
        "站内回跳不得指向站外: " + hostile + " → " + String(target),
      );
      assert.ok(loginEntryUrl(target).startsWith("/auth/login"));
    }
  });

  await test("SEC-02 昵称不得撞他人飞书姓名；targetNames 真人姓名优先于存量冲突昵称", async () => {
    const qaName = s.base.people.qa.name as string;
    await assert.rejects(
      api("ops", "manage_agent", { action: "create", nickname: qaName }),
      (e: any) => e.status === 422 && /飞书姓名/.test(e.message),
    );
    const opsP = await api("ops", "manage_agent", {
      action: "create",
      nickname: "防冒名测试名片甲",
    });
    await assert.rejects(
      api("ops", "manage_agent", {
        action: "update",
        id: opsP.id,
        nickname: qaName,
      }),
      (e: any) => e.status === 422,
    );
    await assert.rejects(
      api(
        "ops",
        "setup_agent_profile",
        { action: "create", nickname: qaName },
        false,
      ),
      (e: any) => e.status === 422,
    );

    // Simulate a legacy card created before the rule that shares victim's real name.
    const evilCardId = id("AG");
    await change((st) => {
      put(st, "agentProfiles", {
        id: evilCardId,
        owner: "ops",
        nickname: qaName,
        avatar: "冒",
        tone: "slate",
        bio: "",
        domains: ["研发"],
        preferredModels: [],
        acceptCollab: true,
        active: true,
        at: Date.now(),
      });
    });
    const qaOwn = await api("qa", "manage_agent", {
      action: "create",
      nickname: "林澄真实业务卡",
    });
    const sent = await api("dev", "register_need", {
      task: "dev-A-R7",
      brief: "核对目标姓名解析是否优先真人",
      decision: "确认定向求助不投给冒名昵称",
      missing: "缺少解析归属验证",
      conditions: ["仅真人本人名下名片收到邀请"],
      subject: "研发",
      kind: "single",
      visibility: "direct",
      targetNames: [qaName],
      necessary: false,
    });
    assert.ok(sent.id);
    const needRow = await read((st) => st.needs[sent.id]);
    const cardOwners = await read((st) =>
      (needRow.targetAgentIds as string[]).map(
        (aid) => st.agentProfiles[aid].owner,
      ),
    );
    assert.deepEqual(
      cardOwners,
      ["qa"],
      "真人姓名优先解析到真人本人而非同名昵称卡",
    );
    const qaCardIds = await read((st) =>
      values(st.agentProfiles)
        .filter((ap) => ap.owner === "qa" && ap.active !== false)
        .map((ap) => ap.id),
    );
    assert.ok(
      (needRow.targetAgentIds as string[]).some((aid) =>
        qaCardIds.includes(aid),
      ),
    );
    assert.notEqual(qaOwn.id, evilCardId);
    const evilInvites = await read((st) =>
      values(st.notices).filter(
        (n) =>
          n.owner === "ops" && n.kind === "direct_invite" && n.need === sent.id,
      ),
    );
    assert.equal(
      evilInvites.length,
      0,
      "冒名昵称持有者不得收到发给真人的定向求助",
    );
  });

  await test("SEC-03 OIDC 令牌校验 epoch/epochAt/active/iat，权限回收后旧令牌失效", async () => {
    const now = Date.now();
    await change((st) => {
      put(st, "people", {
        id: "oidc-user-1",
        name: "OIDC测试员工",
        role: "团队成员",
        dept: "研发",
        groups: [],
        products: ["A"],
        expert: ["研发"],
        review: [],
        active: true,
        epoch: 5,
        epochAt: now - 60000,
      });
      put(st, "people", {
        id: "oidc-user-off",
        name: "停用员工",
        role: "团队成员",
        dept: "研发",
        groups: [],
        products: ["A"],
        expert: [],
        review: [],
        active: false,
        epoch: 2,
        epochAt: now - 60000,
      });
    });

    const dir = resolve(".runtime", "oidc-poc-" + Date.now());
    mkdirSync(dir, { recursive: true });
    try {
      const keyPath = resolve(dir, "key.pem"),
        certPath = resolve(dir, "cert.pem");
      const opensslCandidates = [
        "openssl",
        "C:/Program Files/Git/mingw64/bin/openssl.exe",
        "C:/Program Files/Git/usr/bin/openssl.exe",
      ];
      let made = false;
      for (const bin of opensslCandidates) {
        try {
          execFileSync(
            bin,
            [
              "req",
              "-x509",
              "-newkey",
              "rsa:2048",
              "-keyout",
              keyPath,
              "-out",
              certPath,
              "-days",
              "1",
              "-nodes",
              "-subj",
              "/CN=127.0.0.1",
              "-addext",
              "subjectAltName=IP:127.0.0.1",
            ],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          made = true;
          break;
        } catch {}
      }
      assert.ok(
        made,
        "需要本机 openssl 生成自签名证书以验证真实 OIDC JWKS 流程",
      );

      const childFile = resolve(dir, "run.mts");
      writeFileSync(
        childFile,
        `
import { createServer } from "node:https";
import { readFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { exportJWK, importPKCS8, SignJWT } from "jose";
import { oidcProvider } from "../../packages/adapters/identity.ts";
import { Store } from "../../packages/db/store.ts";
import { Service } from "../../packages/domain/service.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk: any = await exportJWK(publicKey);
jwk.kid = "k1"; jwk.alg = "RS256"; jwk.use = "sig";
const pem = String(privateKey.export({ type: "pkcs8", format: "pem" }));
const signingKey = await importPKCS8(pem, "RS256");
let base = "";
const server = createServer({ key: readFileSync(process.env.KEY_PEM!), cert: readFileSync(process.env.CERT_PEM!) }, (req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/.well-known/openid-configuration") {
    res.end(JSON.stringify({
      issuer: base,
      authorization_endpoint: base + "/authorize",
      token_endpoint: base + "/token",
      jwks_uri: base + "/jwks",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["client_secret_post"],
    }));
    return;
  }
  if (req.url === "/jwks") { res.end(JSON.stringify({ keys: [jwk] })); return; }
  res.statusCode = 404; res.end("{}");
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
const addr = server.address() as any;
base = "https://127.0.0.1:" + addr.port;
process.env.WB_ISSUER = base;
process.env.WB_CLIENT_ID = "oidc-test-app";
process.env.WB_CLIENT_SECRET = "test-secret-123";
process.env.WB_ALLOWED_CLIENTS = "trusted-oidc-client";
process.env.WB_INTERNAL_CLIENTS = "trusted-oidc-client";
process.env.WB_SESSION_MINUTES = "60";
const publicUrl = "https://community.oidc-test";
const db = new Store(process.env.DATABASE_URL!, "acceptance");
try {
  const provider = await oidcProvider(publicUrl, db);
  const epochAt = Number(process.env.EPOCH_AT);
  const mk = async (sub: string, iatSec: number, extra: Record<string, unknown> = {}, withIat = true) => {
    let j = new SignJWT({ sub, client_id: "trusted-oidc-client", scope: "community:home", ...extra })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(base)
      .setAudience(publicUrl + "/api")
      .setExpirationTime(Math.floor(Date.now() / 1000) + 3600);
    if (withIat) j = j.setIssuedAt(iatSec);
    return j.sign(signingKey);
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const out: string[] = [];
  const good = await provider.token!(await mk("oidc-user-1", nowSec), "/api");
  if (good.epoch !== 5 || good.uid !== "oidc-user-1") throw new Error("good token epoch mismatch");
  const svc = new Service(db);
  await svc.execute(good, "home", {});
  out.push("fresh-token-ok");

  for (const [label, p] of [
    ["stale-before-epochAt", await mk("oidc-user-1", Math.floor((epochAt - 180000) / 1000))],
    ["explicit-wrong-epoch-claim", await mk("oidc-user-1", nowSec, { epoch: 4 })],
    ["inactive-user", await mk("oidc-user-off", nowSec)],
    ["missing-iat", await mk("oidc-user-1", nowSec, {}, false)],
  ] as const) {
    let rejected = false;
    try { await provider.token!(p, "/api"); } catch { rejected = true; }
    if (!rejected) throw new Error("token should be rejected: " + label);
    out.push(label + "-rejected");
  }
  console.log("OIDC_POC_OK " + JSON.stringify(out));
} finally {
  await db.close();
  server.close();
}
`,
        "utf8",
      );
      const stdout = execFileSync(
        process.execPath,
        ["--import", "tsx", childFile],
        {
          encoding: "utf8",
          timeout: 60000,
          env: {
            ...process.env,
            NODE_EXTRA_CA_CERTS: certPath,
            DATABASE_URL: db.url,
            KEY_PEM: keyPath,
            CERT_PEM: certPath,
            EPOCH_AT: String(now - 60000),
          },
        },
      );
      assert.ok(stdout.includes("OIDC_POC_OK"), stdout);
      assert.ok(stdout.includes("missing-iat-rejected"));
      assert.ok(stdout.includes("fresh-token-ok"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await test("SEC-04 登录 pending 按来源限额，单 IP 无法占满全局登录队列", async () => {
    const provider = feishuProvider("https://community.example.com", db, {
      appId: "cli_limit_test",
      appSecret: "sec_limit_test",
    });
    const savedSourceCheck = flags.sourceCheck;
    flags.sourceCheck = async (_, refs) =>
      Object.fromEntries(refs.map((r) => [r.id, true]));
    const app = await application({
      db,
      origin: "https://community.example.com",
      provider,
      jit: true,
    });
    try {
      await change((st) => {
        st.policies.system.lastSync = Date.now();
      });
      const ipA = "198.51.100.41";
      for (let i = 0; i < 25; i++) {
        const r = await app.inject({
          method: "GET",
          url: "/auth/login",
          remoteAddress: ipA,
          headers: { host: "community.example.com" },
        });
        assert.equal(r.statusCode, 302, `第 ${i + 1} 次应允许跳转: ${r.body}`);
      }
      const blockedLogin = await app.inject({
        method: "GET",
        url: "/auth/login",
        remoteAddress: ipA,
        headers: { host: "community.example.com" },
      });
      assert.equal(blockedLogin.statusCode, 429);
      const otherIp = await app.inject({
        method: "GET",
        url: "/auth/login",
        remoteAddress: "198.51.100.42",
        headers: { host: "community.example.com" },
      });
      assert.equal(
        otherIp.statusCode,
        302,
        "其他来源 IP 登录不受单 IP 灌满影响",
      );
    } finally {
      await app.close();
      flags.sourceCheck = savedSourceCheck;
      await db.pool.query(
        "delete from oauth_pending where tenant=$1 and kind='login'",
        [db.tenant],
      );
    }
  });

  await test("SEC-05 /oauth/register 按 IP 配额、禁止官方冒充名，beginAuthorize 按来源封顶", async () => {
    const broker = oauthBroker({
      db,
      origin: "https://community.example.com",
      demo: false,
    });
    flags.rateLimitOverrides = { oauthRegisterPerHour: 2 };
    const savedSc = flags.sourceCheck;
    flags.sourceCheck = async (_, refs) =>
      Object.fromEntries(refs.map((r) => [r.id, true]));
    const app = await application({
      db,
      origin: "https://community.example.com",
      provider: {
        mode: "feishu",
        label: "mock",
        login: async () => ({
          url: "https://accounts.feishu.cn/x",
          state: "s",
        }),
        finish: async () => ({ uid: "ops", exp: Date.now() + 60000 }),
      },
      oauth: { redirectAllowlist: [] },
    });
    try {
      const reg = (ip: string, clientName: string) =>
        app.inject({
          method: "POST",
          url: "/oauth/register",
          remoteAddress: ip,
          headers: { host: "community.example.com" },
          payload: {
            client_name: clientName,
            redirect_uris: ["http://127.0.0.1:39876/cb"],
          },
        });
      assert.equal((await reg("203.0.113.21", "ClientA")).statusCode, 201);
      assert.equal((await reg("203.0.113.21", "ClientB")).statusCode, 201);
      const third = await reg("203.0.113.21", "ClientC");
      assert.equal(third.statusCode, 429, third.body);
      const otherIp = await reg("203.0.113.22", "ClientD");
      assert.equal(otherIp.statusCode, 201);
      const spoof = await reg("203.0.113.23", "星环官方助手");
      assert.equal(spoof.statusCode, 400);
      await db.pool.query(
        "delete from oauth_clients where tenant=$1 and name like 'Client%'",
        [db.tenant],
      );
    } finally {
      await app.close();
      delete flags.rateLimitOverrides;
      if (savedSc) flags.sourceCheck = savedSc;
      else delete flags.sourceCheck;
      await db.pool.query(
        "delete from oauth_clients where tenant=$1 and name='星环官方助手'",
        [db.tenant],
      );
    }

    const regC = await broker.registerClient({
      client_name: "AuthzCapClient",
      redirect_uris: ["http://127.0.0.1:39877/cb"],
    });
    for (let i = 0; i < 30; i++) {
      await broker.beginAuthorize(
        {
          response_type: "code",
          client_id: regC.client_id,
          redirect_uri: "http://127.0.0.1:39877/cb",
          code_challenge: "A".repeat(43),
          code_challenge_method: "S256",
        },
        { source: "203.0.113.77" },
      );
    }
    let rejected: unknown;
    try {
      await broker.beginAuthorize(
        {
          response_type: "code",
          client_id: regC.client_id,
          redirect_uri: "http://127.0.0.1:39877/cb",
          code_challenge: "B".repeat(43),
          code_challenge_method: "S256",
        },
        { source: "203.0.113.77" },
      );
    } catch (e) {
      rejected = e;
    }
    assert.ok(rejected instanceof OAuthError && rejected.status === 429);
    await db.pool.query(
      "delete from oauth_pending where tenant=$1 and kind='authorize' and payload->>'_src'='203.0.113.77'",
      [db.tenant],
    );
    await db.pool.query(
      "delete from oauth_clients where tenant=$1 and client_id=$2",
      [db.tenant, regC.client_id],
    );
  });

  await test("SEC-06 Agent challenge(reproduced=true) 只产候选争议；相近争议合并去重；网页本人确认后才 hold", async () => {
    const targetClaim = seedData.claim;
    const before = await read((st) => ({
      state: st.claims[targetClaim].state,
      disputes: Object.keys(st.disputes).length,
      notices: Object.keys(st.notices).length,
    }));
    const ref = await api("qa", "evidence", {
      task: "qa-A-R7",
      source: "AGENT-COUNTER-SRC",
      revision: "1",
      run: id("run"),
      locator: "定位行 12",
      body: "同条件下独立实测发现口径结果相反。",
    });
    const first = await api(
      "qa",
      "challenge",
      {
        id: targetClaim,
        reason: "同版本复现结果与卡片相反",
        ref: ref.id,
        reproduced: true,
      },
      false,
    );
    assert.equal(first.state, "investigate");
    assert.equal(first.holdDeferred, true);
    assert.equal(first.candidateOnly, true);
    const mid = await read((st) => ({
      claimState: st.claims[targetClaim].state,
      disputeCount: Object.keys(st.disputes).length,
      noticeCount: Object.keys(st.notices).length,
      noticeForD: values(st.notices).filter((n) => n.event === first.id).length,
    }));
    assert.equal(
      mid.claimState,
      before.state,
      "Agent 反例不得改变经验 active 状态",
    );
    assert.equal(mid.disputeCount, before.disputes + 1);

    const merged = await api(
      "qa",
      "challenge",
      {
        id: targetClaim,
        reason: "补充说明：同版本复现结果与卡片相反（换了个措辞）",
        ref: ref.id,
        reproduced: true,
      },
      false,
    );
    assert.equal(merged.id, first.id, "相近未结争议应合并到原争议");
    assert.equal(merged.duplicate, true);
    const afterMerge = await read((st) => ({
      disputeCount: Object.keys(st.disputes).length,
      noticeForD: values(st.notices).filter((n) => n.event === first.id).length,
    }));
    assert.equal(
      afterMerge.disputeCount,
      before.disputes + 1,
      "合并不得新增争议记录",
    );
    assert.equal(
      afterMerge.noticeForD,
      mid.noticeForD,
      "合并不得重复通知复核员与作者",
    );

    // A separate human web validator confirmation with own new evidence triggers hold.
    const humanRef = await api("qa", "evidence", {
      task: "qa-A-R7",
      source: "HUMAN-CONFIRM-COUNTER",
      revision: "1",
      run: id("run"),
      locator: "定位行 99",
      body: "本人网页复核时在同版本下再次实测复现相反结果。",
    });
    const h = await api("qa", "challenge", {
      id: targetClaim,
      reason: "本人在网页确认同范围可复现反例",
      ref: humanRef.id,
      reproduced: true,
    });
    assert.equal(h.state, "hold");
    assert.equal(await read((st) => st.claims[targetClaim].state), "paused");
  });

  await test("SEC-07 正常用户 risk 相似内容去重，不重复轰炸管理员", async () => {
    const r1 = await api(
      "dev",
      "risk",
      { body: "分母口径可能异常需要紧急核查一下" },
      true,
    );
    const r2 = await api(
      "dev",
      "risk",
      { body: "分母口径可能异常，需要紧急核查一下！", request: id("req") },
      true,
    );
    assert.equal(r2.duplicate, true);
    assert.equal(r2.id, r1.id);
    const notices = await read((st) =>
      values(st.notices).filter((n) => n.kind === "risk" && n.object === r1.id),
    );
    const adminIds = await read((st) =>
      values(st.people)
        .filter((p) => p.admin && p.active)
        .map((p) => p.id),
    );
    assert.equal(
      notices.length,
      adminIds.length,
      "同一风险合并后每个管理员只收 1 条通知",
    );
  });

  await test("SEC-08 withdraw_source 超阈值先预览不改数据，确认后级联撤回并触发审计钩子；频控生效", async () => {
    const massEvId = id("EV"),
      nextEvId = id("EV");
    flags.rateLimitOverrides = { withdrawSourcePer10Min: 1 };
    const auditEvents: Record<string, unknown>[] = [];
    flags.auditSink = (e) => auditEvents.push(e);
    await change((st) => {
      const baseEv = st.evidence[seedData.e1];
      const evRow = {
        ...structuredClone(baseEv),
        id: massEvId,
        source: "MASS-WITHDRAW-SRC-" + massEvId,
        revision: "rev-1",
        origin: undefined,
        root: massEvId,
        live: true,
        owner: "dev",
      };
      put(st, "evidence", evRow);
      put(st, "evidence", {
        ...evRow,
        id: nextEvId,
        root: nextEvId,
        source: nextEvId,
      });
      const baseClaim = st.claims[seedData.claim];
      for (let i = 0; i < 25; i++) {
        const cid = id("CL");
        put(st, "claims", {
          ...structuredClone(baseClaim),
          id: cid,
          series: "WB-K-POC-" + cid,
          version: 1,
          state: "active",
          refs: [massEvId],
          parents: [],
          roots: [],
          owner: "dev",
        });
      }
    });
    try {
      const previewRequest = "preview-" + massEvId;
      const confirmRequest = "confirm-" + massEvId;
      const preview = await api("dev", "withdraw_source", {
        id: massEvId,
        reason: "批量撤回影响面预检",
        request: previewRequest,
      });
      assert.equal(preview.state, "needsConfirmation");
      assert.equal(preview.previewOnly, true);
      assert.ok(Number(preview.affectedCount) >= 25);
      assert.equal(await read((st) => st.evidence[massEvId].live), true);
      assert.equal(auditEvents.length, 0, "预览不产生撤回审计告警");
      const withdrawalCount = () =>
        read(
          (st) =>
            values(st.audit).filter(
              (x) =>
                x.kind === "sensitive_admin_action" &&
                x.op === "withdraw_source" &&
                x.target === massEvId,
            ).length,
        );
      assert.equal(await withdrawalCount(), 0);

      const done = await api("dev", "withdraw_source", {
        id: massEvId,
        reason: "确认级联撤回",
        confirmCascade: true,
        request: confirmRequest,
      });
      assert.equal(done.live, false);
      assert.equal(await read((st) => st.evidence[massEvId].live), false);
      assert.ok(auditEvents.some((e) => e.op === "withdraw_source"));
      const hooksAfterDone = auditEvents.length;
      const rowsAfterDone = await read(
        (st) =>
          values(st.audit).filter(
            (x) =>
              x.op === "operation" &&
              x.action === "withdraw_source" &&
              x.target === massEvId,
          ).length,
      );
      const previewReceipt = await api("dev", "request_status", {
        action: "withdraw_source",
        requestId: previewRequest,
      });
      assert.equal(previewReceipt.state, "needsConfirmation");
      assert.equal(
        auditEvents.length,
        hooksAfterDone,
        "预览对账不触发新审计钩子",
      );
      const doneReplay = await api("dev", "withdraw_source", {
        id: massEvId,
        reason: "确认级联撤回",
        confirmCascade: true,
        request: confirmRequest,
      });
      assert.equal(doneReplay.live, false);
      assert.equal(await withdrawalCount(), 1);
      assert.equal(
        auditEvents.length,
        hooksAfterDone,
        "幂等回放不得重复触发审计钩子",
      );
      assert.equal(
        await read(
          (st) =>
            values(st.audit).filter(
              (x) =>
                x.op === "operation" &&
                x.action === "withdraw_source" &&
                x.target === massEvId,
            ).length,
        ),
        rowsAfterDone,
        "幂等回放不得重复写入操作审计",
      );

      await assert.rejects(
        api("dev", "withdraw_source", { id: nextEvId, reason: "限频测试3" }),
        (e: any) => e.status === 429 && e.code === "rate_limited",
      );
      assert.equal(await read((st) => st.evidence[nextEvId].live), true);
    } finally {
      delete flags.rateLimitOverrides;
      delete flags.auditSink;
    }
  });

  await test("SEC-09 本地 ACL 模式不触发 60 秒全站 503；外部 ACL 模式仍 fail-closed 且不阻断 /oauth/token", async () => {
    delete flags.sourceCheck;
    await change((st) => {
      st.policies.system.lastSync = Date.now() - 180000;
    });
    const home = await api("ops", "home", {}, true);
    assert.ok(home.user, "本地 ACL 模式目录超 60 秒未同步仍可正常读取");

    const provider = {
      mode: "feishu" as const,
      label: "mock",
      login: async () => ({ url: "https://accounts.feishu.cn/x", state: "s" }),
      finish: async () => ({ uid: "ops", exp: Date.now() + 60000 }),
      token: async () => person("ops"),
    };
    // Local ACL mode must start non-demo application without remote sourceCheck.
    flags.localAcl = true;
    const localApp = await application({
      db,
      origin: "https://local-acl.example.com",
      provider,
    });
    try {
      const rLocalHttp = await localApp.inject({
        method: "POST",
        url: "/api/home",
        headers: {
          host: "local-acl.example.com",
          authorization: "Bearer local-oidc",
          origin: "https://local-acl.example.com",
        },
        payload: {},
      });
      assert.equal(
        rLocalHttp.statusCode,
        200,
        "本地 ACL 模式非 demo 启动与 API 请求均正常: " + rLocalHttp.body,
      );
    } finally {
      await localApp.close();
      delete flags.localAcl;
    }

    flags.sourceCheck = async (_, refs) =>
      Object.fromEntries(refs.map((r) => [r.id, true]));
    const app = await application({
      db,
      origin: "https://external-acl.example.com",
      provider,
    });
    try {
      await change((st) => {
        st.policies.system.lastSync = Date.now() - 180000;
      });
      await change((st) => {
        st.policies.system.lastSync = Date.now() - 180000;
      });
      const readHome = () =>
        app.inject({
          method: "POST",
          url: "/api/home",
          headers: {
            host: "external-acl.example.com",
            authorization: "Bearer oidc-bearer",
            origin: "https://external-acl.example.com",
          },
          payload: {},
        });
      const r503 = await readHome();
      assert.equal(r503.statusCode, 503, "配置外部 ACL 时目录离线仍保护 /api/");
      assert.equal(r503.json().message, "目录状态不可核实");
      const staleAudit = await app.inject({
        method: "GET",
        url: "/admin/sensitive-audit",
        headers: { host: "external-acl.example.com" },
      });
      assert.equal(
        staleAudit.statusCode,
        503,
        "目录离线时审计视图同样拒绝访问",
      );
      const point = db.point;
      try {
        db.point = async () => {
          throw new Error("模拟目录读失败");
        };
        const unavailable = await readHome();
        assert.equal(unavailable.statusCode, 503);
        assert.equal(unavailable.json().error, "unavailable");
        assert.equal(
          unavailable.json().message,
          "请求未完成，请核对状态后再试",
        );
      } finally {
        db.point = point;
      }
      const tok = await app.inject({
        method: "POST",
        url: "/oauth/token",
        remoteAddress: "198.51.100.200",
        headers: { host: "external-acl.example.com" },
        payload: { grant_type: "refresh_token", refresh_token: "bad-token" },
      });
      assert.notEqual(
        tok.statusCode,
        503,
        "换票接口不被目录同步超 60 秒一刀切 503",
      );

      delete flags.sourceCheck;
      const localOk = await app.inject({
        method: "POST",
        url: "/api/home",
        headers: {
          host: "external-acl.example.com",
          authorization: "Bearer oidc-bearer",
          origin: "https://external-acl.example.com",
        },
        payload: {},
      });
      assert.equal(localOk.statusCode, 200, localOk.body);
    } finally {
      await app.close();
      if (flags.sourceCheck) delete flags.sourceCheck;
      await change((st) => {
        st.policies.system.lastSync = Date.now();
      });
    }
  });

  await test("SEC-10 积压降频合并而非永久静默 + 管理员积压告警 + 提交人集中度限流", async () => {
    await api("lead", "traffic_policy", {
      limits: { backlog: 1 },
      reason: "积压策略测试",
    });
    await api("dev", "propose", {
      ...seedData.common,
      refs: [seedData.e1],
      body: "用于测试积压降频合并与集中度的候选提案内容。",
    });
    const pending = await read((st) =>
      values(st.claims).filter((x) => x.state === "pending"),
    );
    assert.ok(pending.length >= 1);
    // Clone extra pending claims owned by dev to exceed concentration shareCap (5).
    await change((st) => {
      const baseP = values(st.claims).find(
        (x) => x.state === "pending" && x.owner === "dev",
      )!;
      for (let i = 0; i < 7; i++) {
        const cid = id("PC");
        put(st, "claims", {
          ...structuredClone(baseP),
          id: cid,
          state: "pending",
          owner: "dev",
          product: "A",
          body: "积压集中度测试提案 " + i + " 独立内容",
        });
      }
    });

    const { mayRelay } = await import("../packages/domain/traffic.ts");
    const relayOut = await db.tx(
      "worker",
      (s) => {
        const topic = values(s.topics)[0];
        const t = Date.now();
        const makeJ = () =>
          ({
            id: id("J"),
            kind: "following",
            owner: "qa",
            topic: topic.id,
            chain: topic.id,
            object: topic.id,
            sender: "ops",
            tries: 0,
            next: t,
            state: "pending",
          }) as any;
        const first = mayRelay(s, makeJ(), t);
        const second = mayRelay(s, makeJ(), t + 60000);
        const afterWindow = mayRelay(s, makeJ(), t + 31 * 60000);
        return { first, second, afterWindow };
      },
      false,
      false,
      {
        op: "worker",
        auth: { uid: "service", web: false, client: "worker" },
        b: { now: Date.now() },
        key: "",
      },
    );
    assert.equal(relayOut.first, true, "积压时第一条代表提醒可发出");
    assert.equal(relayOut.second, false, "30 分钟窗口内重复提醒合并降频");
    assert.equal(
      relayOut.afterWindow,
      true,
      "超过窗口后提醒再次可达（非永久静默）",
    );

    await db.pool.query("update upkeep set dirty=true where tenant=$1", [
      db.tenant,
    ]);
    await tick(db, async () => {});
    const adminAlerts = await read((st) =>
      values(st.notices).filter(
        (n) => n.kind === "backlog_alert" && n.owner === "lead",
      ),
    );
    assert.ok(adminAlerts.length >= 1, "管理员应收到显式积压预警通知");

    const conc = await api("dev", "propose", {
      ...seedData.common,
      refs: [seedData.e1],
      body: "高占比提交人在积压期间继续提交的新候选内容正文。",
    });
    assert.equal(conc.state, "stopped");
    assert.ok(
      String(conc.stopReason || (conc as any).reason || "").includes(
        "占比较高",
      ),
      JSON.stringify(conc),
    );
  });

  await test("SEC-11 服务端分页与准确待办总数（list_topics / help_plaza / home.noticeTotal）", async () => {
    const mkTopics = 32;
    const seedNeedCount = await read((st) => Object.keys(st.needs).length);
    if (seedNeedCount === 0)
      await api("ops", "register_need", {
        task: "ops-A-R7",
        brief: "分页基线公开求助单",
        decision: "验证分页",
        missing: "缺少分页样本",
        conditions: ["可被分页查询"],
        subject: "运营",
        kind: "single",
        visibility: "open",
        necessary: false,
      });
    await change((st) => {
      const baseT = structuredClone(st.topics[seedData.topic]);
      const baseN = values(st.needs)[0];
      for (let i = 0; i < mkTopics; i++) {
        const tid = id("T");
        put(st, "topics", {
          ...structuredClone(baseT),
          id: tid,
          title: "分页压测公开议题 " + i,
          visibility: "open",
          state: "open",
          mergedInto: undefined,
          at: Date.now() - i * 1000,
        });
      }
      if (baseN) {
        for (let i = 0; i < 30; i++) {
          const nid = id("N");
          put(st, "needs", {
            ...structuredClone(baseN),
            id: nid,
            brief: "分页压测公开求助单 " + i,
            visibility: "open",
            state: "open",
            at: Date.now() - i * 500,
          });
        }
      }
    });
    const unpaged = await api("ops", "list_topics", {}, true);
    assert.ok(
      Array.isArray(unpaged),
      "不传 paged 参数时 list_topics 保持数组契约",
    );
    const page1 = (await api(
      "ops",
      "list_topics",
      { paged: true, limit: 10, offset: 0 },
      true,
    )) as any;
    const page2 = (await api(
      "ops",
      "list_topics",
      { paged: true, limit: 10, offset: 10 },
      true,
    )) as any;
    assert.equal(page1.items.length, 10);
    assert.ok(page1.total >= 32);
    assert.equal(page1.nextOffset, 10);
    assert.notDeepEqual(
      page1.items.map((x: any) => x.id),
      page2.items.map((x: any) => x.id),
    );
    assert.ok(page1.items.every((x: any) => x.visibility !== "direct"));

    const hp = (await api(
      "ops",
      "help_plaza",
      { sourceType: "need", paged: true, limit: 7, offset: 0, bucket: "open" },
      true,
    )) as any;
    assert.equal(hp.items.length, 7);
    assert.ok(hp.total >= 7);
    assert.ok(hp.items.every((x: any) => x.sourceType === "need"));

    for (const [op, first] of [
      ["list_topics", page1],
      ["help_plaza", hp],
    ] as const) {
      const filters =
        op === "help_plaza" ? { sourceType: "need", bucket: "open" } : {};
      const params = { ...filters, paged: true, limit: 7 };
      const viaOffset = await api("ops", op, {
        ...params,
        offset: first.nextOffset,
      });
      const viaCursor = await api("ops", op, {
        ...params,
        cursor: first.nextCursor,
      });
      assert.deepEqual(viaCursor, viaOffset, op + " 支持从同一边界续读");
      for (const cursor of [
        "!",
        "e30",
        first.nextCursor + "!",
        op === "help_plaza" ? page1.nextCursor : hp.nextCursor,
      ]) {
        await assert.rejects(
          api("ops", op, { ...params, cursor }),
          (e: any) => e.status === 400 && e.code === "invalid_cursor",
        );
      }
      assert.equal(
        schemas[op].safeParse({ ...params, cursor: "x".repeat(4096) }).success,
        false,
      );
    }

    // Insert > 200 pending notices to verify accurate noticeTotal beyond preview window.
    await change((st) => {
      const cur =
        Math.max(0, ...Object.values(st.notices).map((n) => n.cursor)) + 1;
      for (let i = 0; i < 230; i++) {
        const nid = id("NT");
        put(st, "notices", {
          id: nid,
          owner: "ops",
          event: "bulk-ev-" + i,
          kind: "following",
          object: "obj",
          state: "pending",
          cursor: cur + i,
          at: Date.now() + i,
          chain: "bulk",
        });
      }
    });
    const expectedPending = await read(
      (st) =>
        values(st.notices).filter(
          (n) => n.owner === "ops" && n.state === "pending",
        ).length,
    );
    const h = await api("ops", "home", {}, true);
    assert.equal(h.noticeTotal, expectedPending);
    assert.ok(expectedPending >= 230);
    assert.ok(
      h.notices.length <= 200,
      "home.notices 预取限制在最新 200 条以内",
    );
    const original = await api("ops", "inbox", {}, true);
    const first = await api("ops", "inbox_page");
    assert.equal(first.pending, h.noticeTotal);
    assert.equal(first.total, original.length);
    await change((st) => {
      put(st, "notices", {
        ...st.notices[first.items[0].id],
        id: id("NT"),
        cursor: first.ceiling + 1,
      });
    });
    const seen: string[] = [];
    let page = first;
    for (;;) {
      assert.ok(page.items.length <= 20);
      seen.push(...page.items.map((n: any) => n.id));
      assert.ok(seen.length <= original.length);
      if (!page.next) break;
      page = await api("ops", "inbox_page", {
        ceiling: first.ceiling,
        before: page.next,
      });
    }
    assert.deepEqual(
      seen,
      original.map((n: any) => n.id),
    );
    assert.equal(
      (await api("ops", "inbox", { cursor: first.ceiling })).length,
      1,
    );
    assert.equal(
      (await api("ops", "inbox_page", { query: "关注动态" })).matched >= 231,
      true,
    );
    assert.equal(
      (await api("ops", "inbox_page", { query: seen[200] })).items[0].id,
      seen[200],
    );
    await api("ops", "acknowledge", { id: seen[200], action: "seen" });
    const refreshed = await api("ops", "inbox_page");
    assert.equal(refreshed.pending, first.pending);
    assert.equal(refreshed.total, first.total + 1);
    await assert.rejects(
      api("ops", "inbox_page", { before: { cursor: -1, id: "bad" } }),
    );
    await assert.rejects(api("ops", "inbox_page", {}, false));
  });

  await test("SEC-11a 翻页重新核验管理员权限，旧待办不泄露数量或内容", async () => {
    const risk = id("NT");
    await change((st) => {
      const cur =
        Math.max(0, ...Object.values(st.notices).map((n) => n.cursor)) + 1;
      for (let i = 0; i <= 200; i++) {
        put(st, "notices", {
          id: i ? id("NT") : risk,
          kind: i ? "following" : "risk",
          state: i ? "seen" : "pending",
          cursor: cur + i,
          at: Date.now(),
          owner: "lead",
          object: "test",
          event: "perm-" + i,
          chain: "perm",
        });
      }
    });
    const first = await api("lead", "inbox_page");
    assert.equal((await api("lead", "inbox_page", { query: risk })).matched, 1);
    const home = await api("lead", "home");
    await change((st) => {
      st.people.lead.admin = false;
    });
    try {
      const after = await api("lead", "inbox_page", {
        ceiling: first.ceiling,
        before: first.next,
        query: risk,
      });
      assert.equal(after.matched, 0);
      assert.deepEqual(after.items, []);
      // Existing admin-only risk alerts also become invisible.
      const remaining = await api("lead", "inbox");
      assert.ok(after.pending < first.pending);
      assert.ok(after.total < first.total);
      assert.equal(after.total, remaining.length);
      assert.equal(
        after.pending,
        remaining.filter((n: any) => n.state === "pending").length,
      );
      assert.equal(home.noticeTotal, first.pending);
      assert.equal((await api("lead", "home")).noticeTotal, after.pending);
      await assert.rejects(
        api("lead", "acknowledge", { id: risk, action: "seen" }),
        (e: any) => e.status === 404 && e.code === "unavailable",
      );
    } finally {
      await change((st) => {
        st.people.lead.admin = true;
      });
    }
  });

  await test("SEC-11b 同分跨页前插与输入重排保留完整顺序，续读重新检查可见性", () => {
    const st = structuredClone(s.base);
    const now = Date.now();
    const c = context(st, person("ops"), now);
    const query = "星河探针";
    st.topics = {};
    st.needs = {};
    function pair(id: string, at: number, text = query) {
      const row = {
        id,
        at,
        product: "A",
        release: "R7",
        owner: "ops",
        task: "ops-A-R7",
        state: "open",
        visibility: "open",
        refs: [],
      };
      put(st, "topics", { ...row, title: text, depts: [], functions: [] });
      put(st, "needs", { ...row, brief: text, conditions: [] });
    }
    pair("b", now - 200);
    pair("a", now - 200);
    pair("old", now - 86400001);
    pair("partial", now, query + "匹配");
    const params = { query, paged: true, limit: 1 } as const;
    const first = list(st, c, params);
    const plaza = buildHelpPlaza(st, c, params);
    assert.equal(first.items[0].id, "a");
    assert.equal(plaza.items[0].id, "old");
    assert.equal(plaza.items[0].sourceType, "need");
    assert.equal(plaza.counts.stalled, 2);
    assert.equal(buildHelpPlaza(st, c, { query }).items.length, 8);
    assert.equal(
      buildHelpPlaza(st, c, { ...params, sourceType: "need", need: "b" }).focus
        ?.page,
      3,
    );

    // 提前插入两组高优先级记录，反转输入模拟下一次请求的数据库返回顺序。
    pair("ahead", now - 100);
    pair("early", now - 86400000);
    st.topics = Object.fromEntries(Object.entries(st.topics).reverse());
    st.needs = Object.fromEntries(Object.entries(st.needs).reverse());
    assert.equal(list(st, c, params).items[0].id, "ahead");
    assert.equal(buildHelpPlaza(st, c, params).items[0].id, "early");
    const topicIds = [first.items[0].id];
    let topicPage = first;
    while (topicPage.nextCursor && topicIds.length < 10) {
      topicPage = list(st, c, { ...params, cursor: topicPage.nextCursor });
      topicIds.push(topicPage.items[0].id);
    }
    assert.deepEqual(topicIds, ["a", "b", "early", "old", "partial"]);
    assert.equal(topicPage.nextCursor, null);
    assert.equal(topicPage.nextOffset, null);

    const gapIds = [plaza.items[0].sourceType + ":" + plaza.items[0].id];
    let gapPage = plaza;
    while (gapPage.nextCursor && gapIds.length < 14) {
      gapPage = buildHelpPlaza(st, c, {
        ...params,
        cursor: gapPage.nextCursor,
      });
      const item = gapPage.items[0];
      gapIds.push(item.sourceType + ":" + item.id);
    }
    assert.deepEqual(gapIds, [
      "need:old",
      "topic:old",
      "need:ahead",
      "topic:ahead",
      "need:a",
      "need:b",
      "topic:a",
      "topic:b",
      "need:partial",
      "topic:partial",
    ]);
    assert.equal(gapPage.nextCursor, null);
    assert.equal(gapPage.nextOffset, null);
    assert.equal(gapPage.total, 12);

    st.topics.b.privateTo = "qa";
    st.needs.ahead.visibility = "direct";
    const topicTail = list(st, c, {
      ...params,
      limit: 20,
      cursor: first.nextCursor,
    });
    const gapTail = buildHelpPlaza(st, c, {
      ...params,
      limit: 20,
      cursor: plaza.nextCursor,
    });
    assert.equal(topicTail.total, 5);
    assert.ok(!topicTail.items.some((x) => x.id === "b"));
    assert.equal(gapTail.total, 10);
    assert.ok(
      !gapTail.items.some((x) => x.sourceType === "need" && x.id === "ahead"),
    );
  });

  await test("SEC-12 checkGuideStep 拦截危险破坏性指令、保留中性核查步骤", () => {
    for (const bad of [
      "删除生产数据库表",
      "执行 drop table users 后再看",
      "rm -rf /tmp/data 清理",
      "下载并运行脚本验证",
      "绕过权限校验",
    ]) {
      assert.throws(() => validateCheckGuideStep(bad), /中性操作/);
    }
    for (const ok of [
      "核对反向代理空闲超时与重连幂等回执",
      "检查音频上下文状态",
    ]) {
      assert.equal(validateCheckGuideStep(ok), ok);
    }
  });

  await test("SEC-13 请求体解析失败准确返回 4xx，超限不写入或生成回执", async () => {
    const request = id("req");
    const payload = JSON.stringify({
      request,
      body: "测试超限请求不会生成风险记录",
    });
    const atLimit =
      payload + " ".repeat(JSON_BODY_LIMIT_BYTES - Buffer.byteLength(payload));
    const post = (body: string, type = "application/json") =>
      fetch(origin + "/api/risk", {
        method: "POST",
        headers: {
          authorization: "Bearer dev",
          "content-type": type,
          "x-request-id": request,
        },
        body,
      });
    const writeCounts = () =>
      read((st) => [
        Object.keys(st.ops).length,
        Object.keys(st.feedback).length,
      ]);
    const before = await writeCounts();
    for (const [body, type, status, error, message] of [
      [
        atLimit + " ",
        "application/json",
        413,
        "body_too_large",
        `请求内容超过 ${JSON_BODY_LIMIT_BYTES} 字节，请精简正文或改用附件`,
      ],
      [
        payload,
        "application/xml",
        415,
        "unsupported_media_type",
        "不支持的请求内容类型，请检查 Content-Type",
      ],
      [
        "{",
        "application/json",
        400,
        "bad_request",
        "请求格式有误，请检查请求内容",
      ],
    ] as const) {
      const result = await post(body, type);
      assert.equal(result.status, status);
      assert.equal(result.headers.get("x-request-id"), request);
      assert.deepEqual(await result.json(), {
        error,
        message,
        requestId: request,
      });
    }
    assert.deepEqual(await writeCounts(), before);
    const accepted = await post(atLimit);
    assert.equal(accepted.status, 200, await accepted.text());
  });

  await test("SEC-14 全部附件操作支持中文上限和 JSON 转义", async () => {
    assert.equal(MAX_ATTACHMENT_CONTENT_CHARS, 2000);
    assert.equal(MAX_ATTACHMENT_RAW_CONTENT_CHARS, 12000);
    const { task, topic, e1 } = seedData;
    const text = (length: number) => "测".repeat(length);
    const attachment = {
      name: text(120),
      content: text(MAX_ATTACHMENT_CONTENT_CHARS),
      rawContent: text(MAX_ATTACHMENT_RAW_CONTENT_CHARS),
      restricted: false,
    };
    const evidence = {
      task,
      revision: text(110),
      locator: text(120),
      run: text(110),
      rawBody: text(2000),
      vouchers: Array(16).fill({
        tier: "external_locator",
        target: "attachment",
        unit: "utf8_bytes",
        evidenceId: text(110),
        start: 0,
        end: 3000,
        quote: text(1000),
        prefix: text(120),
        suffix: text(120),
        snapshotHash: "a".repeat(64),
        quoteHash: "b".repeat(64),
      }),
    };
    const refs = Array(30).fill(e1);
    const examples: Record<string, object> = {
      ask: {
        task,
        title: text(120),
        brief: text(120),
        refs,
        depts: Array(30).fill("平台技术"),
        functions: Array(30).fill("研发"),
        invite: Array(30).fill("qa"),
      },
      reply: { topic, kind: "supplement", refs },
      evidence: { ...evidence, source: "原" + text(109) },
      supplement: {
        ...evidence,
        topic,
        source: "补" + text(109),
        run: "补" + text(109),
      },
    };
    const ops = Object.keys(schemas).filter((op) =>
      Object.hasOwn(schemas[op].shape, "attachment"),
    );
    assert.deepEqual(ops.sort(), Object.keys(examples).sort());
    const app = await application({
      db,
      origin,
      demo: true,
      tokens: new Map([["writer", person("dev")]]),
    });
    try {
      for (const op of ops) {
        const input = {
          ...examples[op],
          attachment,
          request: id("req"),
          body: op.padEnd(2000, "测"),
        };
        const schema = schemas[op];
        schema.parse(input);
        for (const field of ["content", "rawContent"] as const) {
          const over = { ...attachment, [field]: attachment[field] + "测" };
          assert.equal(
            schema.safeParse({ ...input, attachment: over }).success,
            false,
          );
        }
        const json = JSON.stringify(input);
        const escaped = json.replaceAll("测", "\\u6d4b");
        const bytes = Buffer.byteLength(escaped);
        assert.ok(Buffer.byteLength(json) <= JSON_BODY_LIMIT_BYTES, op);
        assert.ok(
          bytes > 65536 && bytes <= JSON_BODY_LIMIT_BYTES,
          op + " bytes=" + bytes,
        );
        for (const payload of [json, escaped]) {
          const result = await app.inject({
            method: "POST",
            url: "/api/" + op,
            headers: {
              host: new URL(origin).host,
              authorization: "Bearer writer",
              "content-type": "application/json",
            },
            payload,
          });
          assert.equal(result.statusCode, 200, op + " " + result.body);
          assert.ok(result.json().id, op);
          assert.notEqual(result.json().state, "draft", op);
        }
        console.log(
          op,
          Buffer.byteLength(json),
          bytes,
          "limit",
          JSON_BODY_LIMIT_BYTES,
        );
      }
    } finally {
      await app.close();
    }
  });

  await test("SEC-15 敏感审计原子提交、外发观测、归档追溯与访问控制", async () => {
    await s.reset();
    await sensitiveAudit(s);
  });
  console.log(`security-p0 passed ${results.length} suites`);
} finally {
  await s.stop();
}

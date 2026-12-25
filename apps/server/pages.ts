import {archive,sha256,files,version,serverVersion,skillRevision,rawSkill,skillFileSha256} from "../../packages/domain/release.ts";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type Auth, Problem, need } from "../../packages/domain/model.ts";
import {
  type KnowledgePageView,
  renderKnowledgeHtml,
  renderKnowledgeMarkdown,
} from "../../packages/domain/pages.ts";
import type { Service } from "../../packages/domain/service.ts";
import type { Store } from "../../packages/db/store.ts";

type MountOptions = {
  db: Store;
  service: Service;
  origin: string;
  sessionKey: (r: FastifyRequest) => string | undefined;
  lan: boolean;
  demo?: boolean;
  authenticateBearer: (r: FastifyRequest) => Promise<Auth>;
};

type Format = "html" | "md" | "json";

function pickFormat(req: FastifyRequest, forcedMd: boolean): Format {
  if (forcedMd) return "md";
  const q = (req.query as Record<string, string | undefined>)?.format;
  if (q === "md" || q === "markdown") return "md";
  if (q === "json") return "json";
  if (q === "html") return "html";
  const accept = String(req.headers.accept || "").toLowerCase();
  if (accept.includes("text/markdown")) return "md";
  if (accept.includes("application/json") && !accept.includes("text/html"))
    return "json";
  return "html";
}

function sendError(
  reply: FastifyReply,
  format: Format,
  status: number,
  message: string,
  loginHref?: string,
) {
  reply.header("Vary", "Accept, Authorization, Cookie");
  if (format === "json")
    return reply.code(status).send({ error: "unavailable", message });
  if (format === "md")
    return reply
      .code(status)
      .type("text/markdown; charset=utf-8")
      .send(`# ${status === 401 ? "需要登录" : "无法查看"}\n\n${message}\n`);
  const esc = (v: string) =>
    v
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  const safe = esc(message);
  const bodyHtml =
    status === 401
      ? `<h1>请先登录后查看</h1><p>${safe}</p><p>这是一条受控经验链接。为保护经验内容与存在性，需登录后按你的空间、任务与来源权限查看；若你不在对应权限范围内，登录后仍会提示无法访问，这并不代表账号异常。</p><p><a class="btn" href="${esc(loginHref || "/auth/login")}">登录并返回这条经验 →</a></p><p><a href="/">先去工作台 / 首页（不保留本条链接）</a></p>`
      : `<h1>没有可查看的记录</h1><p>${safe}</p><p><a href="/">返回星环茶室登录 / 工作台 →</a></p>`;
  return reply
    .code(status)
    .type("text/html; charset=utf-8")
    .send(
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" href="/brand/favicon-64.png"><title>${status === 401 ? "需要登录" : "无法查看"} · 星环茶室</title><style>body{font-family:"Inter","Plus Jakarta Sans","PingFang SC","Microsoft YaHei UI",sans-serif;background:#F7F8FC;color:#231B52;margin:0;padding:48px 20px}.box{max-width:520px;margin:0 auto;background:#FFFFFF;border:1px solid #ECEEF6;border-radius:16px;padding:28px;box-shadow:0 2px 10px rgba(35,27,82,0.03)}.brand{display:flex;align-items:center;gap:10px;margin-bottom:16px}.brand img{width:34px;height:34px;border-radius:9px;background:#F3F1FE;padding:3px;border:1px solid #E5E0FA}.brand b{font-size:16px;color:#231B52}h1{margin:0 0 12px;font-size:20px;color:#231B52}p{color:#3A3D52;line-height:1.7}a{color:#523EE8;font-weight:600;text-decoration:none}a:hover{text-decoration:underline}.btn{display:inline-block;background:#523EE8;color:#fff;padding:10px 18px;border-radius:10px;margin:6px 0}.btn:hover{text-decoration:underline}</style></head><body><main class="box"><div class="brand"><img src="/brand/logo-mark.png" alt="星环茶室"><b>星环茶室 · HALO COMMONS</b></div>${bodyHtml}</main></body></html>`,
    );
}

export function mountKnowledgePages(
  app: FastifyInstance,
  { db, service, origin, sessionKey, lan, demo = false, authenticateBearer }: MountOptions,
) {
  async function authReadOnly(req: FastifyRequest): Promise<Auth> {
    if (req.headers.authorization) return authenticateBearer(req);
    const key = sessionKey(req);
    need(key, "请先登录后查看受控经验", 401);
    const user = await db.loadSession(key);
    need(user, "登录已失效，请重新登录", 401);
    return user;
  }

  async function handle(
    req: FastifyRequest,
    reply: FastifyReply,
    rawSeries: string,
    rawRev?: string,
  ) {
    let forcedMd = false;
    let series = rawSeries;
    let revStr = rawRev;
    if (revStr !== undefined) {
      if (revStr.endsWith(".md")) {
        forcedMd = true;
        revStr = revStr.slice(0, -3);
      }
    } else if (series.endsWith(".md")) {
      forcedMd = true;
      series = series.slice(0, -3);
    }
    const format = pickFormat(req, forcedMd);
    reply.header("Vary", "Accept, Authorization, Cookie");
    let returnTo: string | undefined;
    try {
      // Strictly separate /k/:series (root series only) and /k/:series/revisions/:rev
      if (!series || series.includes("@")) {
        throw new Problem(
          404,
          "请使用稳定系列地址（/k/<series>）或固化版本地址（/k/<series>/revisions/<rev>）",
          "not_found",
        );
      }
      let rev: number | undefined;
      if (revStr !== undefined) {
        if (!/^[1-9]\d{0,4}$/.test(revStr))
          throw new Problem(404, "没有可查看的记录", "not_found");
        rev = Number(revStr);
      }
      returnTo =
        "/k/" +
        encodeURIComponent(series) +
        (rev !== undefined ? "/revisions/" + rev : "");
      const auth = await authReadOnly(req);
      const q = (req.query as Record<string, string | undefined>) || {};
      const input: Record<string, unknown> = { series };
      if (rev !== undefined) input.rev = rev;
      if (q.task) input.task = q.task;
      if (q.issue) input.issue = q.issue;
      if (q.audit === "1" || q.audit === "true") input.audit = true;
      const view = (await service.execute(
        auth,
        "inspect_knowledge",
        input,
      )) as KnowledgePageView;
      if (format === "json") return reply.send(view);
      if (format === "md")
        return reply
          .type("text/markdown; charset=utf-8")
          .send(renderKnowledgeMarkdown(view, origin));
      return reply
        .type("text/html; charset=utf-8")
        .send(renderKnowledgeHtml(view, origin));
    } catch (e: any) {
      const p = e instanceof Problem;
      const status = p ? e.status : e?.statusCode === 400 ? 400 : 503;
      const message = p ? e.message : "请求未完成，请核对状态后再试";
      if (!lan && status === 401 && format !== "html") {
        reply.header(
          "WWW-Authenticate",
          `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api"`,
        );
      }
      const loginHref =
        status === 401 && returnTo
          ? demo
            ? "/?next=" + encodeURIComponent(returnTo)
            : "/auth/login?next=" + encodeURIComponent(returnTo)
          : undefined;
      return sendError(reply, format, status, message, loginHref);
    }
  }

  app.get("/k/:series", async (req, reply) =>
    handle(req, reply, String((req.params as any).series || "")),
  );
  app.get("/k/:series/revisions/:rev", async (req, reply) =>
    handle(
      req,
      reply,
      String((req.params as any).series || ""),
      String((req.params as any).rev || ""),
    ),
  );
  // Keep discovery text separate: an installed SKILL.md must begin with YAML.
  app.get("/skills/bitan/manifest.json", async (_req, reply) =>
    reply.header("Cache-Control", "no-store").send({ version, sha256, files, serverVersion, skillRevision, skillSha256: skillFileSha256 }),
  );
  app.get("/skills/bitan/download/:version", async (req, reply) => {
    if ((req.params as { version: string }).version !== version)
      return reply.code(404).send({ message: "技能版本已更新，请刷新接入页" });
    return reply
      .type("application/zip")
      .header("Cache-Control", "no-store")
      .header(
        "Content-Disposition",
        'attachment; filename="bitan-' + version + '.zip"',
      )
      .send(archive);
  });
  const skillEtag = `"${skillFileSha256}"`;
  const serveSkill = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header("ETag", skillEtag).header("Cache-Control", "no-cache");
    const inm = String(req.headers["if-none-match"] || "");
    if (inm.split(",").map((s) => s.trim()).includes(skillEtag))
      return reply.code(304).send();
    return reply.type("text/markdown; charset=utf-8").send(rawSkill);
  };
  app.get("/skill.md", serveSkill);
  app.get("/.well-known/skill.md", serveSkill);
  const faviconPath = [
    fileURLToPath(new URL("../../dist/brand/favicon-64.png", import.meta.url)),
    fileURLToPath(new URL("../../public/brand/favicon-64.png", import.meta.url)),
  ].find((path) => existsSync(path));
  app.get("/favicon.ico", async (_req, reply) => {
    if (!faviconPath) return reply.code(404).send();
    return reply
      .type("image/png")
      .header("Cache-Control", "public, max-age=86400")
      .send(readFileSync(faviconPath));
  });
  app.get("/robots.txt", async (_req, reply) =>
    reply
      .type("text/plain; charset=utf-8")
      .header("Cache-Control", "public, max-age=3600")
      .send(
        [
          "User-agent: *",
          "Allow: /skill.md",
          "Allow: /.well-known/",
          "Allow: /skills/bitan/",
          "Disallow: /",
          "Sitemap: " + origin + "/sitemap.xml",
          "",
        ].join("\n"),
      ),
  );
  app.get("/sitemap.xml", async (_req, reply) =>
    reply
      .type("application/xml; charset=utf-8")
      .header("Cache-Control", "public, max-age=3600")
      .send(
        `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${origin}/</loc></url>\n  <url><loc>${origin}/skill.md</loc></url>\n</urlset>\n`,
      ),
  );
}

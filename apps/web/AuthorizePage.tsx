import { useState, useEffect } from "react";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { Brand } from "./forms.tsx";
import { go, type OAuthRequestInfo } from "./client.ts";
import { GrantEditor } from "./GrantEditor.tsx";
import type { Home } from "../../packages/contracts/responses.ts";

export function AuthorizePage({
  req,
  csrf,
  home,
  onDone,
}: {
  req?: string;
  csrf: string;
  home: Home;
  onDone: () => void;
}) {
  const [info, setInfo] = useState<OAuthRequestInfo>();
  const [err, setErr] = useState("");
  useEffect(() => {
    let current = true;
    setInfo(undefined);
    setErr("");
    if (!req) {
      setErr("请从客户端重新发起连接。");
      return;
    }
    go<OAuthRequestInfo>("/oauth/request?req=" + encodeURIComponent(req))
      .then((value) => {
        if (current) setInfo(value);
      })
      .catch((e) => {
        if (current) setErr(e.message || "授权请求已失效");
      });
    return () => {
      current = false;
    };
  }, [req]);
  async function respond(decision: "approve" | "deny", grant?: object, feedbackConsent?: boolean) {
    if (!req || info?.req !== req) throw Error("请求已变化，请重新连接。");
    const result = await go<{ redirectUrl: string; feedbackGranted?: boolean }>(
      "/oauth/authorize",
      { req, decision, ...grant, feedbackConsent },
      csrf,
    );
    if (decision === "approve" && result.feedbackGranted !== feedbackConsent) {
      throw Error("服务器返回的自动反馈权限与选择不一致，已停止连接。请从客户端重新发起授权。");
    }
    window.location.assign(result.redirectUrl);
  }
  return (
    <main className="login grantLogin">
      <section className="loginBox oauthBox">
        <Brand />
        <h1>授权 Agent 客户端接入</h1>
        {err ? (
          <>
            <p role="alert" className="warn">
              {err}
            </p>
            <button onClick={onDone}>返回工作台</button>
          </>
        ) : info && info.req === req ? (
          <>
            <div className="oauthCard">
              <div className="oauthHead">
                <strong>{info.clientName}</strong>
                <span
                  className={
                    "badge " + (info.external ? "warnBadge" : "okBadge")
                  }
                >
                  {info.external ? (
                    <>
                      <ShieldAlert size={14} />
                      外部客户端（拦截受限内部资料）
                    </>
                  ) : (
                    <>
                      <ShieldCheck size={14} />
                      受信任内部客户端
                    </>
                  )}
                </span>
              </div>
              <small>
                当前身份　{home.user.name} · {home.user.dept}　　回调目标　
                {info.redirectHost}
              </small>
            </div>
            <GrantEditor
              key={req}
              home={home}
              client={info.clientName}
              approve={(data, _name, feedback) => respond("approve", data, feedback)}
              decline={() => respond("deny")}
            />
          </>
        ) : (
          <p role="status">正在核验授权请求…</p>
        )}
      </section>
    </main>
  );
}

import type { Home, Notice } from "../../packages/contracts/responses.ts";
import { spaceName, topicName } from "./presentation.tsx";
import { date, label } from "./shared.tsx";
import { f } from "./forms.tsx";
import type { ScopedApi } from "./main.tsx";

export type InboxItemDeps = {
  home: Home;
  navTo: (p: string, id?: string, query?: string) => void;
  acceptDirectInvite: (x: Notice) => void;
  form: (
    title: string,
    op: string,
    fs: any[],
    args?: Record<string, any>,
    transform?: any,
    after?: (r: any) => Promise<void>,
    description?: string,
    submit?: string,
  ) => void;
  toast: (text: string) => void;
  refresh: () => Promise<void>;
  doIt: (fn: () => Promise<unknown>) => void;
  doWrite: (fn: (api: ScopedApi) => Promise<unknown>) => void;
};

export function renderInboxItem(x: Notice, deps: InboxItemDeps) {
  const { home, navTo, acceptDirectInvite, form, toast, refresh, doWrite } =
    deps;
  return (
    <div className="row" key={x.id} style={{ flexWrap: "wrap" }}>
      <button
        className="link flex"
        onClick={() =>
          navTo(
            x.topic
              ? "topics"
              : x.kind === "correction"
                ? "impact"
                : x.kind === "direct_invite" || x.kind === "backlog_alert"
                  ? x.kind === "direct_invite"
                    ? "coop"
                    : "review"
                  : "review",
            x.topic,
          )
        }
      >
        <strong>{topicName(x.summary)}</strong>
        {x.note && <small className="inboxNote">{x.note}</small>}
        <small>
          {[
            label(x.kind),
            x.round && "第" + x.round + "轮",
            x.recipientAgentProfileId
              ? "收件身份：" +
                (home.agentDirectory?.find(
                  (a) => a.id === x.recipientAgentProfileId,
                )?.nickname || "指定 Agent")
              : undefined,
            spaceName(home, x.product),
            x.release,
            x.linkedState && label(x.linkedState),
            date(x.at),
          ]
            .filter(Boolean)
            .join(" · ")}
        </small>
      </button>
      {x.kind === "direct_invite" && x.myState === "ended" && (
        <small>已结束</small>
      )}
      {x.kind === "direct_invite" && x.need && x.myState === "offered" ? (
        <div className="actions" style={{ marginTop: 0 }}>
          <button
            type="button"
            className="primary"
            onClick={() => acceptDirectInvite(x)}
          >
            接受求助
          </button>
          <button
            type="button"
            onClick={() =>
              form(
                "婉拒定向求助",
                "take_part",
                [
                  f(
                    "reason",
                    "婉拒原因（选填，会告知发起人）",
                    undefined,
                    true,
                  ),
                ],
                {
                  id: x.need,
                  round: x.round,
                  conditionRevision: x.conditionRevision,
                  claimRevision: x.claimRevision,
                  action: "decline",
                },
                undefined,
                async () => {
                  toast("已婉拒并通知发起人");
                  await refresh();
                },
                "婉拒后对方会收到提醒；你也可以在回复里说明是否愿意在后续协助。",
                "确认婉拒",
              )
            }
          >
            拒绝
          </button>
        </div>
      ) : x.kind === "direct_invite" && x.myState === "working" ? (
        <small>已接受</small>
      ) : x.kind === "direct_invite" && x.myState === "decline" ? (
        <small>已婉拒</small>
      ) : x.state === "pending" ? (
        <button
          onClick={() =>
            doWrite(async (api) => {
              await api("acknowledge", { id: x.id, action: "seen" });
              await refresh();
            })
          }
        >
          已读
        </button>
      ) : (
        <small>已读</small>
      )}
    </div>
  );
}

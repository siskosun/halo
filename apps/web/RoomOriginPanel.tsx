import { useState } from "react";
import { go } from "./client.ts";
import { accessLost, type Room } from "./roomTimeline.ts";

// B11 (#159): 网页独立发起的房间可以完全不绑定飞书群；房主也可以把网页房
// 绑定到白名单里的一个飞书群（只同步绑定之后的新消息），或把网页发起的房
// 从群上解绑。所有判定都在服务端（RoomOrigins）：这里只展示差异、让房主
// 确认，并把 409 的业务码翻成一句人话，从不本地推断权限或成员关系。

type Candidate = {
  chatId: string;
  groupSize: number;
  diff: { missingInGroup: string[]; notInRoom: string[] };
  canLink: boolean;
  reason?: "members_not_in_group" | "group_has_room";
  digest: string;
  existingRoomId?: string;
  label?: string;
};
type Preview = {
  roomId: string;
  origin: "feishu" | "web";
  revision: number;
  linked: boolean;
  startSeq: number;
  candidates: Candidate[];
};
type Outcome = {
  code: string;
  origin?: string;
  chatId?: string;
  linkStartSeq?: number;
  revision?: number;
  diff?: { missingInGroup: string[] };
};

const linkErrors: Record<string, string> = {
  stale_revision: "房间状态已变化，请重新核对后再确认。",
  stale_group: "群成员刚刚变化，请重新核对差异后再确认。",
  group_unavailable: "群成员暂时无法读取，请稍后重试。",
  group_has_room: "该群已有进行中的房间，不能重复绑定。",
  members_not_in_group: "房间内有成员不在该群中，请先调整成员或换一个群。",
  busy: "还有待送达的飞书消息，请稍后再解除绑定。",
  closed: "房间已关闭或需要重新开房。",
  denied: "没有此操作权限，请核对当前角色。",
  invalid: "请求内容有误，请刷新后重试。",
};

const reasonText: Record<string, string> = {
  group_has_room: "该群已有进行中的房间",
  members_not_in_group: "房间成员不在群中",
};

function CandidateRow({
  candidate,
  busy,
  confirming,
  onAsk,
  onConfirm,
  onCancel,
}: {
  candidate: Candidate;
  busy: boolean;
  confirming: boolean;
  onAsk: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { missingInGroup, notInRoom } = candidate.diff;
  return (
    <li className="rooms-origin-candidate">
      <div className="rooms-row">
        <b>{candidate.chatId}</b>
        <small>群成员 {candidate.groupSize} 人</small>
        {candidate.canLink ? (
          !confirming && (
            <button
              type="button"
              disabled={busy}
              aria-label={"绑定 " + candidate.chatId}
              onClick={onAsk}
            >
              绑定
            </button>
          )
        ) : (
          <small className="rooms-origin-blocked">
            {reasonText[candidate.reason ?? ""] ?? "暂不可绑定"}
            {candidate.reason === "group_has_room" && candidate.label
              ? "（" + candidate.label + "）"
              : ""}
          </small>
        )}
      </div>
      {missingInGroup.length > 0 && (
        <small>不在群里的房间成员：{missingInGroup.join("、")}</small>
      )}
      {notInRoom.length > 0 && (
        <small>群里有但未进房间：{notInRoom.join("、")}</small>
      )}
      {confirming && (
        <div className="rooms-origin-confirm">
          <p>
            绑定后只有新消息会同步到 {candidate.chatId}，此前的讨论不会补发。
          </p>
          <div className="rooms-row">
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={onConfirm}
            >
              确认绑定
            </button>
            <button type="button" disabled={busy} onClick={onCancel}>
              取消
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

export function RoomOriginPanel({
  room,
  path,
  host,
  onChanged,
  onRevoke,
}: {
  room: Room;
  path: string;
  host: boolean;
  onChanged: () => void;
  onRevoke: () => void;
}) {
  const [preview, setPreview] = useState<Preview>();
  const [confirming, setConfirming] = useState<string>();
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");

  async function call(body: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setNote("");
    try {
      const result = await go<Outcome>(path + "/link-group", body, "");
      if (result.code === "ok") {
        setPreview(undefined);
        setConfirming(undefined);
        setConfirmUnlink(false);
        onChanged();
        return;
      }
      setConfirming(undefined);
      setConfirmUnlink(false);
      const missing = result.diff?.missingInGroup?.length
        ? "（" + result.diff.missingInGroup.join("、") + "）"
        : "";
      setNote(
        (linkErrors[result.code] ?? "操作未完成，请稍后重试。") + missing,
      );
      if (result.code === "stale_revision" || result.code === "stale_group")
        onChanged();
    } catch (error) {
      setConfirming(undefined);
      setConfirmUnlink(false);
      if (accessLost(error)) {
        onRevoke();
        return;
      }
      // 业务冲突走 409：go 抛出带 code 与响应体的错误，按业务码翻译。
      const { code, body } = error as { code?: string; body?: Outcome };
      const missing = body?.diff?.missingInGroup?.length
        ? "（" + body.diff.missingInGroup.join("、") + "）"
        : "";
      setNote((linkErrors[code ?? ""] ?? "操作未完成，请稍后重试。") + missing);
      if (code === "stale_revision" || code === "stale_group") onChanged();
    } finally {
      setBusy(false);
    }
  }

  async function loadPreview() {
    if (busy) return;
    setBusy(true);
    setNote("");
    try {
      const result = await go<Preview>(
        path + "/link-group",
        { action: "preview" },
        "",
      );
      setPreview(result);
    } catch (error) {
      setPreview(undefined);
      if (accessLost(error)) onRevoke();
      else setNote("群成员暂时无法读取，请稍后重试。");
    } finally {
      setBusy(false);
    }
  }

  const linkedFromWeb =
    room.origin === "feishu" && room.linkStartSeq !== undefined;

  if (linkedFromWeb) {
    return (
      <section className="rooms-panel rooms-origin" aria-label="飞书群绑定">
        <h2>已绑定飞书群</h2>
        <p role="status">
          本房间最初由网页发起，现已绑定飞书群。只有 #{room.linkStartSeq}{" "}
          及之后的新消息会同步到群里，绑定前的讨论不会补发。
        </p>
        {host ? (
          confirmUnlink ? (
            <div className="rooms-origin-confirm">
              <p>解除后新消息只在网页送达，不再发到群里。</p>
              <div className="rooms-row">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void call({
                      action: "unlink",
                      expectedRevision: room.revision,
                    })
                  }
                >
                  确认解除
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmUnlink(false)}
                >
                  取消
                </button>
              </div>
            </div>
          ) : (
            <div className="rooms-row">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setNote("");
                  setConfirmUnlink(true);
                }}
              >
                解除绑定
              </button>
            </div>
          )
        ) : (
          <p role="status">仅房主可解除绑定。</p>
        )}
        {note && <p role="alert">{note}</p>}
      </section>
    );
  }

  return (
    <section className="rooms-panel rooms-origin" aria-label="网页独立房间">
      <h2>网页独立房间</h2>
      <p role="status">
        本房间由网页直接发起，不绑定任何飞书群：消息只在本房间内送达，不会发到群里。
      </p>
      {!host ? (
        <p role="status">仅房主可绑定飞书群。</p>
      ) : (
        <>
          <div className="rooms-row">
            <button
              type="button"
              disabled={busy || room.state === "ended"}
              onClick={() => void loadPreview()}
            >
              {preview ? "重新核对群成员" : "绑定飞书群"}
            </button>
            {preview && (
              <small>
                绑定后从 #{preview.startSeq} 起的新消息同步到群，旧讨论不补发
              </small>
            )}
          </div>
          {preview &&
            (preview.candidates.length ? (
              <ul className="rooms-origin-list">
                {preview.candidates.map((candidate) => (
                  <CandidateRow
                    key={candidate.chatId}
                    candidate={candidate}
                    busy={busy}
                    confirming={confirming === candidate.chatId}
                    onAsk={() => {
                      setNote("");
                      setConfirming(candidate.chatId);
                    }}
                    onCancel={() => setConfirming(undefined)}
                    onConfirm={() =>
                      void call({
                        action: "link",
                        chatId: candidate.chatId,
                        expectedRevision: preview.revision,
                        expectedDigest: candidate.digest,
                      })
                    }
                  />
                ))}
              </ul>
            ) : (
              <p role="status">
                没有可绑定的群：需要先加入已开通协作的飞书群。
              </p>
            ))}
        </>
      )}
      {note && <p role="alert">{note}</p>}
    </section>
  );
}

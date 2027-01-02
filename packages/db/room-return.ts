// B12 (#165): return-to-origin for the owner's own private todo (B06).
//
// A signed-in employee gets a short-lived, opaque reference ("rr_" + 32
// base64url characters) for one of their own invitations and the web resolves
// it back to room -> topic -> public seq. The reference is only a pointer: the
// server stores nothing but its SHA-256 digest (room_todo_ref), and every
// resolve re-verifies tenant, uid, the caller's own invitation, expiry,
// membership/directory/epoch/snapshot/session and the current room revision
// through the single B06 access chain (invitationAccess). No new switch, no
// new result code, no change to the frozen contracts, to PrivateTodo or to
// the group entry texts; forwarding, switching accounts, replaying, revoking
// or letting the invitation expire can never be used for someone else.
//
// All checks are fail-closed: unauthorized callers always get the same empty
// 404, and the non-ok 200 codes (accept/stale/locked/expired) carry no id at
// all. The raw reference never appears in logs, audit, events, outbox or the
// database.
import { randomBytes } from "node:crypto";
import { agentsEnabled } from "../domain/room-agents.ts";
import { hash } from "../domain/model.ts";
import type { TodoState } from "../contracts/room-collab.ts";
import {
  deriveTodoState,
  invitationAccess,
  invitationsEnabled,
  ownInvitationTx,
  type InvitationUser,
} from "./room-invitations.ts";
import type { Store } from "./store.ts";

// Reference lifetime: at most 30 minutes, never beyond the invitation or the
// room expiry (enforced in SQL with LEAST).
export const RETURN_REF_TTL_MS = 30 * 60 * 1000;
// "rr_" + 32 base64url characters (24 random bytes, 192 bits).
export const returnRefFormat = "rr_[A-Za-z0-9_-]{32}";
export const returnRefPattern = /^rr_[A-Za-z0-9_-]{32}$/;
// At most this many live references are kept per invitation; older rows are
// dropped when a new reference is issued and stop resolving immediately.
export const RETURN_REF_KEEP = 5;

// Same switch intersection as B06 invitations (WB_ROOM_COLLAB_V1==="true",
// WB_ROOM_ENABLED==="true", WB_ROOM_AGENTS_V2!=="false" + collabV1
// negotiation). No new environment variable.
export function returnEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return invitationsEnabled(env);
}

const INSTALL_URL_MAX = 512;

// Optional single staff-accessible HTTPS install entry for the desktop app.
// Unset or empty -> undefined (the web then points to the administrator and
// never hardcodes any release address). Anything that is not an absolute
// https URL, carries credentials, whitespace/control characters or is longer
// than 512 characters is treated as not configured; the raw value is never
// echoed back.
export function installUrl(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const raw = env.WB_ROOM_INSTALL_URL;
  if (typeof raw !== "string" || raw === "") return undefined;
  if (raw.length > INSTALL_URL_MAX) return undefined;
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return undefined;
    if (url.username !== "" || url.password !== "") return undefined;
    if (!url.hostname || url.origin === "null") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

export type ReturnIssue = { ref: string; expiresAtMs: number };

export type ReturnOutcome =
  | {
      code: "ok";
      roomId: string;
      inviteId: string;
      topicId: string;
      publicSeq?: number;
      state: TodoState;
      roomState: string;
      revision: number;
      expiresAtMs: number;
    }
  | { code: "accept" }
  | { code: "stale" }
  | { code: "locked" }
  | { code: "expired" };

export class RoomReturns {
  constructor(private db: Store) {}

  // POST /rooms/:id/invitations/:inviteId/ref. Every failure is undefined
  // (empty 404) so the route never reveals whether the room, the invitation
  // or another owner's todo exists. Writes one digest row (after trimming
  // expired rows and keeping the newest RETURN_REF_KEEP) and nothing else:
  // no public event, no outbox, no audit body, no log line, no revision bump.
  async issue(
    user: InvitationUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    inviteId: string,
  ): Promise<ReturnIssue | undefined> {
    if (!returnEnabled()) return undefined;
    const tenant = this.db.tenant;
    const result = await invitationAccess(
      this.db,
      user,
      listMembers,
      roomId,
      { allowExpired: true, invited: "deny" },
      async (tx, room) => {
        const found = await ownInvitationTx(
          tx,
          tenant,
          room.id,
          inviteId,
          user.uid,
          true,
        );
        if (!found) return undefined;
        const { invitation, request } = found;
        // #185: an expired invitation derives "expired" (invitation.expired)
        // and therefore never gets a new reference.
        const state = deriveTodoState(
          invitation.state,
          request.state,
          room,
          invitation.expired,
        );
        if (state === "expired" || room.state === "ended" || !room.live)
          return undefined;
        const ref = "rr_" + randomBytes(24).toString("base64url");
        const {
          rows: [inserted],
        } = await tx.query<{ expires_ms: number }>(
          `INSERT INTO room_todo_ref(tenant,ref_hash,room,invitation,owner_uid,expires)
           SELECT $1,$2,$3,$4,$5,LEAST(clock_timestamp() + interval '30 minutes', i.expires, r.expires)
           FROM room_invitation i JOIN room r ON r.tenant=i.tenant AND r.id=i.room
           WHERE i.tenant=$1 AND i.room=$3 AND i.id=$4 AND i.owner_uid=$5
             AND i.expires > clock_timestamp() AND r.expires > clock_timestamp()
           RETURNING floor(extract(epoch FROM expires)*1000)::float8 AS expires_ms`,
          [tenant, hash(ref), room.id, invitation.id, user.uid],
        );
        if (!inserted) return undefined;
        await tx.query(
          `DELETE FROM room_todo_ref
           WHERE tenant=$1 AND room=$2 AND invitation=$3
             AND (
               expires <= clock_timestamp()
               OR ref_hash NOT IN (
                 SELECT ref_hash FROM room_todo_ref
                 WHERE tenant=$1 AND room=$2 AND invitation=$3
                 ORDER BY created_at DESC, ref_hash DESC
                 LIMIT ${RETURN_REF_KEEP}
               )
             )`,
          [tenant, room.id, invitation.id],
        );
        return { ref, expiresAtMs: Math.floor(inserted.expires_ms) };
      },
    );
    return result.ok ? result.value : undefined;
  }

  // GET /rooms/return?ref=... Tenant -> uid -> own invitation -> expiry ->
  // membership/directory/epoch/snapshot/session (the shared B06 chain) -> not
  // accepted -> room state -> current revision. Returns undefined for every
  // invalid / foreign / unauthorized reference (empty 404). Besides the same
  // !synced pause the B06 chain always performs, nothing is written.
  async locate(
    user: InvitationUser,
    listMembers: (chat: string) => Promise<string[]>,
    ref: string,
  ): Promise<ReturnOutcome | undefined> {
    if (!returnEnabled()) return undefined;
    if (typeof ref !== "string" || !returnRefPattern.test(ref))
      return undefined;
    const tenant = this.db.tenant;
    const refHash = hash(ref);
    const {
      rows: [row],
    } = await this.db.pool.query<{
      room: string;
      invitation: string;
      owner_uid: string;
    }>(
      `SELECT room,invitation::text AS invitation,owner_uid
       FROM room_todo_ref WHERE tenant=$1 AND ref_hash=$2`,
      [tenant, refHash],
    );
    if (!row || row.owner_uid !== user.uid) return undefined;
    const access = await invitationAccess(
      this.db,
      user,
      listMembers,
      row.room,
      { allowExpired: true, invited: "report" },
      async (tx, room): Promise<ReturnOutcome | undefined> => {
        const {
          rows: [now],
        } = await tx.query<{ now_ms: number }>(
          "SELECT floor(extract(epoch FROM clock_timestamp())*1000)::float8 AS now_ms",
        );
        const {
          rows: [refRow],
        } = await tx.query<{ expired: boolean }>(
          `SELECT expires<=clock_timestamp() AS expired
           FROM room_todo_ref
           WHERE tenant=$1 AND ref_hash=$2 AND room=$3 AND invitation=$4 AND owner_uid=$5`,
          [tenant, refHash, row.room, row.invitation, user.uid],
        );
        if (!refRow) return undefined;
        const found = await ownInvitationTx(
          tx,
          tenant,
          room.id,
          row.invitation,
          user.uid,
        );
        if (!found) return undefined;
        const { invitation, request } = found;
        const state = deriveTodoState(
          invitation.state,
          request.state,
          room,
          invitation.expired,
        );
        // Expiry first: an expired reference only says "expired" and carries
        // no id (never reveals whether the room or another member exists).
        if (
          refRow.expired ||
          invitation.expires_ms <= now.now_ms ||
          !room.live ||
          request.state === "cancelled" ||
          request.state === "failed" ||
          invitation.state === "expired"
        )
          return { code: "expired" };
        if (room.state === "ended" || room.reopen_required || !agentsEnabled())
          return { code: "locked" };
        // Explicit whitelist projection only: no chatId, ownerUid, body,
        // question text, request snapshot, device, profileId, other invites
        // and never the reference itself.
        return {
          code: "ok",
          roomId: room.id,
          inviteId: invitation.id,
          topicId: invitation.topic_id,
          ...(invitation.public_seq === null
            ? {}
            : { publicSeq: invitation.public_seq }),
          state,
          roomState: room.state,
          revision: room.revision,
          expiresAtMs: Math.floor(
            Math.min(invitation.expires_ms, room.expires_ms),
          ),
        };
      },
    );
    if (access.ok) return access.value;
    if (access.reason === "invited") return { code: "accept" };
    if (access.reason === "stale") return { code: "stale" };
    if (access.reason === "locked") return { code: "locked" };
    return undefined;
  }
}

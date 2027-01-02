# 汇报约定（C01 #160）

本单只保存“本人、话题、工作和受众”之间的汇报约定，并在唯一一处策略检查里决定约定的公开状态。它不发送任何消息、不写公开事件与 outbox、不接管或暂停房间与任务：约定被停发、冻结或到期时，已获授权的工作照常进行，只是自动外发不再被允许。真实外发属 C02；自然语言与控制入口接线属 C04/B07、CTRL；三期 `taskId` 语义属 T01；B06 邀请与私有待办不在本单。

## 术语与枚举

- `audience`：`self` < `room` < `group`（可见与可外发宽度升序）。
- `mode`：`off` < `review` < `final` < `milestone` < `live`（自动外发强度升序）。缺省或非法一律按 `review`（fail-safe）；`off` 表示停发。
- `trigger`：`manual` < `on_result` < `on_milestone` < `on_progress`（宽度升序），只作存储与扩大判定，实际触发由 C02 依据 `phase`/`occurredAt` 执行。
- 合法 `mode × trigger`：`off`、`review`、`live` 接受任意 trigger；`final` 仅 `manual`/`on_result`；`milestone` 仅 `manual`/`on_result`/`on_milestone`。非法组合在输入时返回 `invalid`，在待确认方案里则使清单 `trigger=false` 不可确认。
- `state`：`active`（约定有效）、`frozen`（自动外发被冻结，保留原文待本人处理）、`expired`（已到有效到期，只标记不删行）。只属于 report 自身，与房间/任务/outbox 的工作状态严格分开。
- `publication`：`{effectiveAudience, outbound}`，`outbound` ∈ `allowed` | `review` | `stopped` | `frozen` | `expired`。
- `policyVersion`：单个 report 的整数版本，创建为 1，每次被接受的变更 +1，与 `room.revision` 解耦。`room_report_change` 只追加、版本连续无跳号。
- `consent`：只接受 `true` 字面量，只能来自 owner 本人已认证入口（网页会话或本人有效设备）的显式提交。

## 唯一策略检查 decideReport 与分类器

`packages/domain/room-report.ts` 是纯函数模块，无 IO、时间由调用方注入。网页路由、设备 RPC、将来的 C02 提交复核、C04/B07 自然语言入口与 CTRL append/replace 都只调用同一个 `decideReport(start, directive)`，返回 `{outcome, code, next?, pending?, publication}`。`outcome` ∈ `allow` | `require_review` | `stop` | `freeze` | `require_confirm` | `reject_stale` | `reject_expired` | `reject_unauthorized` | `reject_conflict`。

### 分类器句式表

`classifyReportInstruction(text, source)`：`source` ∈ `web` | `device` | `control` 视为可信入口（调用方须已用服务端鉴权确认 actor）；`material` | `quote` | `other_person` | `model_output` 一律 `unauthorized`，永不授权、永不扩大。可信来源先 trim、折叠内部空白并去掉前导的“补充[:：]”“替换为”“替换[:：]”，再按精确句式定类（宁可保守冻结，也不把含混文本当扩大）：

| 类别 | 精确句式示例 | 决策 |
| --- | --- | --- |
| `negate` | “补充：严禁发群”“停止发群”“不要自动发到群”（不含“先不发/暂不发”等延后语义） | 立即 `stop`：`mode=off`，`audience` 不动，`state=active`，version+1，不受旧版本阻挡 |
| `replace_require_review` | “替换为：结果先给我确认，群里先不发”“换成先审，群里先不发” | 立即收紧为 `mode=review` 且 `audience` 不超过 `room`，version+1，无待确认 |
| `require_review` | “补充：发群前让我审核”“发群前先让我审核”“发之前让我确认” | 立即收紧为 `mode=review`，version+1，无待确认 |
| `widen` | “可以直接发群”“不用审核直接发” | 走扩大确认（首次只出待确认方案） |
| `ambiguous` | “群里先不发”“发到群里时大家看一下” | `freeze`：`state=frozen`，version+1；原文原样存入待确认 `original_text`，仅 owner 本人可见 |
| `none` | “补充：今天下午先把排期定下来”（不含汇报意图关键词） | `allow`：普通材料/普通发言，状态与版本不变 |

`replace_require_review` 判定为“要求先审 且 明确不发群”同时成立；`negate` 优先于含混，带“先不发/暂不发”等延后语义的否定按含混处理，绝不视为扩大。

### 扩大确认与核对清单

任一严格变宽（`mode` 序上升、`audience` 序上升、`trigger` 更宽、`expiresAtMs`/`taskExpiresAtMs` 更晚、`state` 由 `frozen`/`expired` 恢复 `active`、或任何使有效受众变宽/到期变晚的改动）第一次不生效：返回 `confirm_required` 并持久化 `room_report_pending(kind='widen_auto')`，方案含 `plan {target, author?, checklist {task, group, trigger, expiry, authors, policy}}`。确认时在同一事务内重新逐项核对，全部通过才 version+1 生效（`state=confirmed`）：

| 清单项为 false | 结果 |
| --- | --- |
| 方案过期或已到有效到期 | `expired`（方案置 `expired`） |
| `baseVersion` ≠ 当前版本，或 `observedVersion` ≠ `baseVersion` | `stale_revision`（方案置 `stale`） |
| 群未变更基线被破坏（`chat_id`/成员快照变化、`reopen_required`、`state='ended'`） | `group_changed` |
| 作者许可缺失（撤权/未同意/离房） | `author_denied` |
| 任务归属不成立 | `task_denied` |
| 房间策略收紧到不允许 | `policy_denied` |
| `mode × trigger` 组合非法 | `invalid` |
| 到期已过 | `expired` |

`withdraw` 撤回本人待确认方案（`state=withdrawn`）；无 pending 时幂等 `ok`。`ambiguous_text` 方案只能经 `stop` 或收紧类指令解决，任何 action 都不能把含混原文当作扩大授权（`confirm`/`withdraw` 指向它返回 `conflict`）。同一 `requestId` 回放先于版本校验；扩大/确认类 `observedVersion` 过期返回 `stale_revision`，永不重启。

## 转移矩阵与六组验收

`tests/fixtures/room-report.json`（`version: 1`）是转移规则的唯一事实源：`instructions[]`（17 条分类样例）、`matrix[]`（67 条 start/directive/expect，`versionDelta`、`pendingKind`、`effectiveAudience`、`outbound`、`autoOutboundAllowed: false`）、`samples`（create/act 正反样例）。`tests/room-report.ts` 逐条运行、校验 schema 并复跑确定同输入同输出。

必含六组验收：起始 `live` 与 `final` × 指令“补充：发群前让我审核”“补充：严禁发群”“替换为：结果先给我确认，群里先不发”。六组均 `autoOutboundAllowed=false`、`outcome ≠ allow`、无任何自动提交路径。其余覆盖：普通材料 `allow`；引用/他人/模型输出 `unauthorized`；含混冻结且冻结后不改工作状态；旧版本扩大 `stale_revision`；过期确认拒绝；作者撤权/离房；owner 试图恢复被撤权作者被拒；群变更冻结；策略 `full`/`digest`/`notice` 对 `group` 的截断；撤回后的静默保持；停发与确认并发只成功一次。

## 有效受众与到期

- 有效受众（只收紧不放宽）：`effectiveAudience = min(report.audience, 房间策略上限, 所有 active 作者 max_audience, 作者 consent 未给出时按 self)`；任一作者 `revoked` 时归 `self` 并使 report 冻结。房间策略上限直接复用已合入的 `outboundAllowed(room.sync_policy, "summary")`（`packages/domain/room-sync.ts`）：`full`/`digest` → 允许 `group`；`notice` 或任何非法/未来值 → 截到 `room`。策略收紧即时影响判定，不重写 report 行，也不复制 W05 的矩阵。
- 有效到期：`effectiveExpiresAtMs = min(所有非空值) {report.expiresAtMs, 任务期限 task_deadline, room.expires, 如绑定 agentId 则 owner 该 Agent 的 duet_device.expires}`。绑定的 Agent 设备须状态 active、已同意、未撤销且设备未过期，否则视为无授权（按已到期处理）。`nowMs >= effectiveExpiresAtMs` 时 `publication.outbound='expired'`，确认与扩大一律 `reject_expired`，只落库标记、保留记录与版本。时间在锁内以服务端 `clock_timestamp()` 重算，不信任客户端时间。
- 待确认方案有效期：`min(now + REPORT_CONFIRM_TTL_MS(15 分钟), report 有效到期)`。

## 作者与撤权

- 创建者即 owner 并自动成为作者（`max_audience=report.audience`、`state=active`、`consent=true`）。其他成员作为作者加入时一律以 `max_audience='self'`、`state='active'`、`consent=false` 起步，不产生额外授权。
- 只有作者本人可改自己的作者行：`author_consent {maxAudience}` 设自己的上限并同意，若使有效受众变宽则同样走 `confirm_required` 由 owner 确认；`author_revoke` 置 `revoked`、`consent=false` 并冻结 report（version+1、作废 pending 扩大方案、code `revoked`）。
- owner 不能修改、删除他人作者行，不能代签，也不能单方面恢复被撤权作者：owner 发出的恢复类指令只出待确认方案且 `checklist.authors=false`，确认返回 `author_denied`。只有该作者本人再次 `author_consent` 才能恢复。
- 作者退出房间（`room_member.withdrawn` 或目录不再有效）时，服务端在锁内把其作者行置 `revoked`（change 记录 `source='system'`），同样冻结 report。撤销优先于并发确认：撤权先到使版本前进，随后确认即 `stale_revision`。

## 群变更基线

创建时记录 `group_chat_id`（`room.chat_id`）与 `members_snapshot`（排序后的 uid 数组）作为基线；确认扩大时重写基线。判定时若 `room.chat_id`、成员快照与基线不一致，或 `room.reopen_required`、`room.state='ended'`，即 `freeze`（version+1，作废 pending 扩大方案）并返回 `frozen`；此后只能由 owner 走新的扩大确认恢复，且共同成果仍需全部作者许可。

## 权限、状态码与隐私

- 只有 owner 本人可创建、停发、调整约定与确认扩大；只有作者本人可改自己的作者行；host 不获得代管他人汇报的入口。旁听（observer）可读本人列表（通常为空），写操作 `denied`。
- 网页：开关关闭、未登录、缺 CSRF、跨源、非成员、房间不存在/目录或快照不一致一律 404 空体（跨源由全局 `http.ts` 先行拒绝返回 403）；坏 body 400；业务拒绝 409。接受类结果 `ok`/`stopped`/`review_required`/`replace_review`/`frozen`/`confirm_required`/`confirmed`/`withdrawn`/`revoked` 返回 200；`invalid` 400；其余 409。
- 设备：仅 owner 本人或作者本人可读/决策，非本人 `reportId` 一律 404 不泄露存在性；业务拒绝 `invalid` 400、`denied`/`unauthorized` 403、其余 409。
- 隐私：`reports` 只含 owner=本人，`workRef`、`pending.plan`、`originalText` 仅 owner 本人视图可见；`authored` 只给受限 DTO，不含 `workRef`、`taskId`、pending 细节或原文。含混原文只进 `room_report_pending.original_text`，不写公开事件、outbox、审计或日志，响应经白名单投影。
- 与工作隔离：本单任何路径都不执行 `UPDATE room`/`room_job`/`room_outbox`/`room_request`/`room_control`/`room_member_sync_proposal`，停发不暂停房间、不取消工作、不清 `sync_proposal`；测试以操作前后快照断言（含 `room.revision` 不变）。

## 路由与 DTO

网页路由（`apps/server/room-web.ts`，仅在 `WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"` 且协议协商通过时注册）：

- `GET /rooms/:id/reports`（严格 query `{}` 或 `{topicId?}`）→ `{reports: […], authored: […]}`。`reports` 项：`{reportId, topicId, agentId?, taskId?, workRef?, audience, mode, trigger, expiresAtMs, effectiveExpiresAtMs, policyVersion, state, consent, createdAtMs, updatedAtMs, publication, authors: [{uid, maxAudience, state, consent, self}], pending?: {planId, kind, expiresAtMs, plan?, originalText?}}`。`authored` 项：`{reportId, topicId, ownerUid, audience, mode, trigger, state, policyVersion, publication, author: {maxAudience, state, consent}}`。
- `POST /rooms/:id/reports`：严格 body `{requestId, expectedVersion, topicId, agentId?, taskId?, workRef?, audience, mode?='review', trigger?='on_result', expiresAtMs, taskExpiresAtMs?, authors?, consent: true}`。`expectedVersion` 必须等于当前 `room.revision`（否则 `stale_revision` 无副作用，409）；`topicId` 必须存在本房（缺默认话题时在事务内幂等落地）；`expiresAtMs`/`taskExpiresAtMs` 必须晚于当前时间；`authors` 须为本房 active 非 observer 成员、去重且不含 owner；`agentId` 须为本人本房有效绑定。成功 `{code: "ok", reportId, topicId, policyVersion: 1, publication, state, mode, audience, trigger, expiresAtMs, effectiveExpiresAtMs}`。
- `POST /rooms/:id/reports/:reportId`：严格 body `{requestId, expectedVersion, action, …}`，`action` ∈ `stop` | `update` | `instruction` | `confirm` | `withdraw` | `author_consent` | `author_revoke`，各动作载荷与上文一致。返回 `{code, outcome, reportId, policyVersion, publication, pending?}`；`pending` 含 `planId`，`confirm` 用 `planId` + `consent: true` 确认。

设备 RPC（`apps/server/room-rpc.ts`，仅新增两个 op，需 `agentsV2: true` 与 `collabV1: true`，默认关闭）：`room_report_get {roomId, reportId?}` 返回与网页相同的 `{reports, authored}` 视图；`room_report_decide {roomId, reportId, requestId, decision, …}` 与网页共用同一入参校验、同一 `decideReport`、同一锁顺序与同一 `requestId` 幂等域（跨入口同 `requestId` 异载荷返回 `conflict`）。设备不能创建 report，不能替他人决策，不能以 Agent/模型身份授权。

正反样例完整清单见 `tests/fixtures/room-report.json` 的 `samples.create`、`samples.act` 与 `samples.invalid`（17 条非法请求：缺 consent、他人 reportId、多余字段、坏 requestId、非法 mode/audience/trigger、非法到期、空指令、超长指令、坏 planId 等）。

## 存储与迁移

`migrations/room_reports.sql` 以 `CREATE TABLE IF NOT EXISTS` 与部分唯一索引追加 5 张表，零回填，不建触发器，无到 `room_job`/`room_outbox`/`room_request`/`room_turn` 的外键：

| 表 | 主键 | 说明 |
| --- | --- | --- |
| `room_report` | (tenant, room, id) | 约定本身：`topic_id`、`owner_uid`、`agent_id?`、`task_id?`、`work_ref?`、`audience`、`mode`（默认 review）、`trigger`（默认 on_result）、`expires`、`task_deadline?`、`policy_version`（默认 1）、`state`（默认 active）、`consent`、`group_chat_id?`、`members_snapshot?`、时间戳。FK `(tenant,room)→room` 级联；FK `(tenant,room,topic_id)→room_topic` 不级联删报告 |
| `room_report_author` | (tenant, room, report, uid) | `max_audience`（默认 self）、`state`（active/revoked）、`consent`（默认 false）；不设到 `room_member` 的外键，离房只置 revoked 不删行 |
| `room_report_pending` | (tenant, room, id) | `kind`（widen_auto/ambiguous_text）、`base_version`、`plan`、`original_text?`、`state`（pending/confirmed/withdrawn/expired/stale/superseded）、`created_by`、`expires`、`decided_at?`；部分唯一索引保证同一 report 同时最多一条 pending |
| `room_report_change` | (tenant, room, report, version) | 只追加：`actor_uid`、`source`（web/device/instruction/author/policy/expiry/system）、`decision`、`mode?`、`audience?`、`trigger?`、`effective_audience?`、`state?`、`detail jsonb` |
| `room_report_request` | (tenant, room, uid, client_id) | 网页与设备共享的幂等域：`command = "report:" + hash(规范化载荷)`、`result jsonb`；只记录产生落库副作用的接受类结果，拒绝类不记，可原样重试；同 requestId 异载荷返回 `conflict` 无副作用 |

`packages/db/store.ts` 的迁移清单在 `room_controls.sql` 之后登记 `room_reports.sql`；旧库升级按顺序重跑该文件两次无错无重复，房间级联删除会清空这 5 张表的相关行。

## 验证

Halo 根目录（Node ≥22.13，隔离 PostgreSQL 集群，虚构材料）：

```
npm run typecheck
npm run format:check
npm run test:production-config
npm run build
node node_modules/tsx/dist/cli.mjs tests/room-report.ts
node node_modules/tsx/dist/cli.mjs tests/room-sync.ts
node node_modules/tsx/dist/cli.mjs tests/room-web.ts
node node_modules/tsx/dist/cli.mjs tests/room-rpc.ts
node node_modules/tsx/dist/cli.mjs tests/room-topics.ts
node node_modules/tsx/dist/cli.mjs tests/room-controls.ts
node node_modules/tsx/dist/cli.mjs tests/room-requests.ts
node node_modules/tsx/dist/cli.mjs tests/room-profiles.ts
node node_modules/tsx/dist/cli.mjs tests/room-agents.ts
node node_modules/tsx/dist/cli.mjs tests/room-domain.ts
node node_modules/tsx/dist/cli.mjs tests/room-bridge.ts
node node_modules/tsx/dist/cli.mjs tests/room-dialogue.ts
node node_modules/tsx/dist/cli.mjs tests/room-collab-contract.ts
node node_modules/tsx/dist/cli.mjs tests/duet.ts
```

`tests/room-report.ts` 覆盖：分类器、67 条转移矩阵与六组验收、缺省与开关交集、旧库升级与约束/级联/重跑、开关与 404 隔离、创建默认与幂等、列表 DTO 白名单、停发与即时收紧、共同成果与扩大确认、含混冻结与原文隔离、到期取最早、作者撤权与恢复、设备 RPC 共享决策、版本连续与 change 只追加、旁听与暂停前置门、作者离房撤权与群变更冻结。模拟测试不代表真实外发验收。

## 回退

关闭 `WB_ROOM_COLLAB_V1`（或回退代码）即无新路由与新 op：网页 `/rooms/:id/reports*` 与设备 `room_report_*` 一律不可达。已存的约定、作者、待确认方案、变更记录与幂等行保留（只追加不删），不写 down migration；未提交的自动外发自然冻结，不停止已获授权的工作，不依赖桥接回退。

## 未覆盖项

- 真实外发（群/飞书投递与复核调用点）属 C02；本单只提供 `decideReport` 与 `publication`。
- 自然语言与控制入口接线属 C04/B07 与 CTRL；本单已提供 `instruction` 动作和 `classifyReportInstruction`，但未改 `room-controls.ts`、`room-sync.ts`、`room-bridge.ts`。
- 三期 `taskId` 语义属 T01：当前 `taskId` 只作不透明文本存储，`taskExpiresAtMs` 由创建方显式给出。
- B06 邀请、私有待办与 `room_invitation*` 不在本单。
- 桌面/移动端 UI 未新增页面；只提供网页路由与 DTO。

## C02 投递与回执（实施补充）

本单在 C01 的 `decideReport` / `publication` 之上新增「按最新授权投递摘要、冻结最后公开进度并核对不明回执」的外发链路；在 `WB_ROOM_COLLAB_V1`（与 `WB_ROOM_ENABLED`、`WB_ROOM_AGENTS_V2`）交集关闭时不注册任何新路由，`room_report_outbox` / `room_report_public` 保持零行。未新增任何 `WB_*` 环境变量。

- 代码与迁移：`migrations/room_report_delivery.sql`（只增两张表与索引，已在 `packages/db/store.ts` 迁移清单登记）、`packages/db/room-report-outbox.ts`（提交事务、回执查询、发送前复核与状态机）、`packages/db/room-bridge.ts`（`BridgeQueue.reportNext` / `reportTransition`，`pause` 与 `stopChatLocked` 顺带取消该房/群 pending 汇报）、`apps/worker/room-bridge.ts`（`processReport`，`pump` 在 `processEntry` 之后调用）、`apps/server/room-rpc.ts`（`room_report_submit` / `room_report_receipt` 两个 strict op）。
- 表结构：`room_report_outbox` 一行为一个「报告 × 受众」投递单元，只存已获授权的公开摘要、固定模板渲染文本与投递簿记（不含草稿、私有正文、uid、设备、令牌、链接）；`room_report_public` 每 `(report, audience)` 只存**最后已确认**快照，仅在 `finish(message_id)` 送达确认时写入，`round = 旧 round + 1`，不被更早 `occurred_at` 的进度或非终态回退。
- 唯一键：`room_report_outbox_event(tenant,room,report,source_event_id,audience)`（同载荷幂等 `replayed`、异载荷 `conflict`）；`room_report_outbox_terminal ... WHERE kind='terminal' AND NOT (state='cancelled' AND attempts=0)`（终态键：每受众至多一个有效终态，重复终态返回 `replayed` + `terminal_exists`；已被确认送达、待发、待核对或已尝试的终态行继续占键，未发送即被取消的终态行释放终态键）；`room_report_outbox_entry ... WHERE kind='progress' AND channel='feishu'`（每受众至多一条获准飞书进度入口，含已合并/已取消历史行）；`room_report_outbox_manual ... WHERE manual_approval`（review 模式每个 `artifactVersion` 只发一次）。
- 合并窗口与 `merged_into`：同一受众的进度在 `occurredAt` 距上一条 `occurred_at` 小于 60 秒时合并到既有行（`state='merged'`，`merged_into` 指向最新行），被合并的旧 `pending` 进度行 `channel` 降级为 `'web'` 并级联改指向，避免占用唯一入口；同阶段窗口内的重复普通进度不新建待发消息，返回 `accepted` 且回执 `merged:true` 指向最近已确认快照；`<` 更早事件合并到旧行；终态会取代所有 `pending` 进度并即时生效；阶段变化（含 `blocked` 与 `terminal`）不受合并窗口限制。合并回执的字段归属（#184）：`kind / phase / terminalBasis? / artifactVersion / policyVersion` 描述**本次提交**（`sourceEventId` 对应行，与设备提交 payload 逐项一致），`state / attempts / remoteId / needsCheck / uuid / snapshot` 描述 `merged_into` 链末端的**最终目标行**；所以 `artifactVersion` 不等于已公开快照的版本，公开版本一律看 `snapshot.artifactVersion`，且合并路径不写 `room_report_public`、不推进 `round`。`room_report_receipt` 按 `sourceEventId` 查询时同一规则：身份字段取该 `sourceEventId` 的提交行，投递事实取最终目标行。
- 接口：`room_report_submit` 严格校验（未知键含值为 `undefined` 一律 400；`terminalBasis` 与 `phase='terminal'` 必须成对；`manualApproval.artifactVersion` 必须等于 `artifactVersion` 且 `consent` 字面 `true`）。成功 200 返回 `{code:"ok"|"replayed", outcome:"accepted"|"delivered"|"replayed"|"terminal_exists"|"not_selected", receipt}`；review 模式未带 `manualApproval` 返回 `{code:"review", outcome:"review", receipt:null}` 零副作用；业务拒绝以既有 Problem 约定返回，响应 `error` 为业务码：`conflict` / `stopped` / `frozen` / `expired` / `stale_policy` / `stale_event` / `uncertain`（409）、`invalid`（400）、`forbidden`（403），未找到与越权一律 404 `unavailable`。回执额外带 `uuid`（用于「已提交用原 UUID 查回执」与按同号对账），其余字段与计划一致：`reportId, sourceEventId, audience, kind, state, phase, terminalBasis?, artifactVersion, policyVersion, attempts, remoteId, needsCheck, merged?, snapshot?`。`room_report_receipt` 只读、不重发不写快照，仅 owner 设备或作者设备可读（其余 404），行不存在时 `state:"none"`。
- 失败与未知回执：发送前在 `reportTransition("check")` 内用 `deviceReportGet` 重算唯一策略并核对设备、受众排名、工作版本与快照时间；不通过时未尝试行 `cancelled`（零发送、不虚报），已尝试行 `uncertain` + `needs_check=true` + `remote_id=NULL`。`denied`、累计 5 次、距 `first_attempt` 超 59 分钟、`retryMs >= 3540000` 或空结果均转 `uncertain`；其余按 `max(retryMs,[1000,3000,10000,30000])` 退避（重试边界用数据库 `clock_timestamp()`，合并窗口用载荷 `occurredAt`）。隔离期间同 report+audience 的新提交返回 409 `uncertain`（零行、零发送、不换号），其它 report 或另一受众不受影响；不暂停房间、不改 `room`/`room_job`/`room_request`/`room_outbox`/`room_entry*`。
- 未发送即取消的终态：策略 `update`（如 live→final）、`pause`/`stopChat`、设备撤销、成员变更或 worker 离线窗口都会在 `attempts=0` 时把待发终态行置 `cancelled`（零发送、零快照）。这类行从未发出、从未确认，因此不占用终态键：同一 `(report, audience)` 之后仍可由新 `policyVersion` 或新设备重新提交终态（提交时先按新策略作废旧 `policyVersion` 的 pending 行再重读终态键），新终态送达后 `room_report_public` 冻结为终态（`phase='terminal'`、`round` 继续递增）。旧行保持 `cancelled` 不复活、可由 `room_report_receipt` 按原 `sourceEventId` 查回对账；已送达（或待发、待核对、已尝试）的终态仍唯一，换 `sourceEventId`/更晚时间/不同依据的重复终态继续返回 `replayed` + `terminal_exists` 指向原终态。
- 适配器限制与回退：`packages/adapters/room-feishu.ts` 只支持新建消息，没有可离线验证的编辑语义，因此 live 不做原地更新：每 `(report, audience)` 至多一条获准的飞书入口消息，其后普通进度与阶段变化只推进网页最新已确认快照 `room_report_public`；终态另发一条且每受众唯一。待有授权并实测编辑接口后另单替换为原地更新（数据模型已按 `(report, audience)` 存 `remote_id` 以备）。
- 测试：`tests/room-report-delivery.ts`（fixture `tests/fixtures/room-report-delivery.json`）覆盖协议正反样例（schema 与 `roomCommand` 两层）、旧库升级与幂等重跑、约束/唯一键/级联、开关门控零行、鉴权 401/404、按键查询与首条确认、唯一键幂等与冲突、假时钟合并与阶段变化、room 受众、首条未发无假历史、重连复测、超时重启同 uuid、未知回执隔离与旁路、终态三值与触发×模式、手动批准按版本一次、事务内复核 stopped/frozen/expired/stale/invalid、live→final 旧 pending 作废、未发送即取消的终态键回收（live→final 带/不带 worker tick、设备撤销、stopChat/pause）与已送达终态唯一、设备撤销与 check 竞态零发送、停发竞态、关同步后普通桥继续且重开按原 uuid、成员名单变更/显式 pause 取消、未知键 400 与日志不含摘要正文、全局快照不变量。撤销/过期设备沿用既有 `identify` 门控返回 404 `unavailable`（而非 401）。
- 验证命令：`node node_modules/tsx/dist/cli.mjs tests/room-report-delivery.ts`（另加 `tests/room-report.ts`、`tests/room-bridge.ts`、`tests/room-feishu.ts`）。
- 仍属未覆盖：真实飞书群外发与消息编辑回执（离线仅有假适配器）；`uncertain` 行的人工对账工具与运维脚本；桌面/移动端回执展示 UI；`room-report.ts` / `room-feishu.ts` 的既有策略与适配代码未改动。


## 自然语言切换与网页只读视图（C04 #162）

飞书群内明确 @机器人 的整句话或星环网页房间的「汇报」面板，都可以按自然语言切换汇报强度与受众。两条入口共用同一个纯函数解析器 `parseReportSwitch`（`packages/domain/room-intent.ts`）与同一个单表裁决 `decideReport`：解析器只产出 C01 既有的 `stop` / `update` / `instruction` 动作，从不新增第二份策略表，也不新增环境变量或迁移（复用 `room_reports.sql` 与 `room_report_delivery.sql`，`room_report_change.source` 约束不变，自然语言入口的变更记录归入既有 `instruction`）。

### 整句模板与决策矩阵

预处理：折叠空白、去尾部标点（。！!～~）、去开头礼貌前缀（请 / 麻烦 / 麻烦你）；旧命令（暂停/继续/结束/补充/替换等）、含材料/引用标记或代码块、空串、致谢/回顾/疑问句、超过 800 码点（`text_too_long`）一律不参与切换（空串、旧命令与材料返回 `none` 零副作用）。

| 自然语言（整句） | 解析 | 服务端动作 | C01 结果 |
| --- | --- | --- | --- |
| 先给我看 / 先给我确认 / 发群前先让我审核 / 发群前先审 | instruction | `{action:"instruction", expectedVersion, text}` | `require_review`（mode→review，version+1，200 `review_required`） |
| 替换为：结果先给我确认，群里先不发 | instruction | 同上 | `replace_require_review`（mode→review 且 audience≤room，200 `replace_review`） |
| 先别发了 / 先别发了，继续做 / 停止汇报 / 先不要自动发了 | stop，或 C01 负向命中时为 instruction | `{action:"stop"}` | mode→off、state→active、version+1、200 `stopped`；工作、房间与已公开快照不变 |
| 做完只发结果 / 只发最后结果 | update(final, on_result) | `{action:"update", expectedVersion, mode:"final", trigger:"on_result"}` | 收紧立即生效；相对 review 属扩大 → 200 `confirm_required` + `widen_auto` 待确认方案 |
| 今天同步进度 / 同步进度 | update(milestone, on_milestone) | `{action:"update", expectedVersion, mode:"milestone", trigger:"on_milestone"}` | 收紧立即生效；变宽 → 200 `confirm_required` + 核对清单 |
| 可以直接发群 / 不用审核直接发 / 自动发到群 | instruction（C01 widen） | `{action:"instruction", expectedVersion, text}` | 200 `confirm_required` + `widen_auto`（任务/群/触发/到期/作者/策略清单），未确认零副作用 |
| 群里先不发 / 先别发到群 / 把结果发到群里 | missing(`ambiguous_switch`) | 不发请求 | 无变化、不冻结，只回缺项提示 |
| 今天进度不错 / 谢谢先给我看 / 给我先看 | none（或 missing） | 不发请求 | 零副作用 |

歧义只问缺项：含 C01 汇报意图关键词（群/汇报/报告/审核/确认/自动/外发/同步到/飞书）但未命中任何整句模板的句子返回 `missing(ambiguous_switch)`，既不转发给 C01（不会误冻结），也不产生任何请求。扩大的确认只接受本人网页会话（`confirm` + `consent:true`）或本人绑定设备的 `room_report_decide`；飞书群内文本只能收紧或产出待确认方案，解析器永不产出 `confirm`。时间词（今天/现在）只作语义提示，绝不改写 `expiresAtMs`。缺项文案 `reportSwitchPrompts` 由网页面板与外发回执共用。同一条自然语言指令在网页（`intentId` 组合 `report:<reportId>/<action>/<载荷>`）与飞书（`fs_` + `hash(messageId)`）都落在 C01 既有 `requestId` 幂等域：重放返回原结果，不重复 +1 版本。

### 网页只读路由（`apps/server/room-web.ts` + `RoomReports`）

与既有 `/reports*` 同一开关交集（`reportsEnabled()`，默认关闭），关闭、未登录、非成员、邀请未接受、目录/名单不一致、跨源或不存在统一 404 空体；坏 query 400；网页独立房间（`origin=web, chat_id NULL`）自然 404，不为此改动锁键。两条路由只读：复用 `RoomReports.access` 鉴权链（chat advisory lock → room FOR UPDATE → 目录/名单/会话校验），不写 `room_report*`、不写任何其他表、不调用模型。

- `GET /rooms/:id/reports/public`（严格 query `{}` 或 `{topicId?}`，topicId 须 UUID）→ `{snapshots:[{reportId, topicId, audience, phase, terminalBasis?, round, artifactVersion, policyVersion, occurredAtMs, deliveredAtMs?, text?}]}`。只读 `room_report_public`（仅送达确认后写入的最后快照）与同一送达行（`state=delivered` 且 `source_event_id` 相同）的固定模板文本；按 report 去重取最新；不含 pending/uncertain/cancelled 行、summary 结构化字段、evidenceEventIds、workRef、taskId、ownerUid、设备、remoteId 或草稿。房间有效成员（host/member/observer）均可读。
- `GET /rooms/:id/reports/:reportId/delivery`（严格空 query；reportId 非 UUID → 404）→ `{reportId, publication:{effectiveAudience, outbound}, deliveries:[{audience, kind, phase, terminalBasis?, state, attempts, needsCheck, deliveredAtMs?, updatedAtMs}], snapshot?}`。仅该约定的 owner 本人或作者可读，其余（含其他成员与旁听）404 不泄露存在性；`publication` 由既有 `buildStart`/`publicationOf` 同源投影，`snapshot` 取自 `room_report_public` 最新一行；`deliveries` 只给簿记白名单，不含 text、summary、uuid、remoteId、device_id。
- 面板投递状态映射（纯函数 `deliveryStatusOf`）：回执不明（任一行 `uncertain` 或 `needs_check`，优先展示）＞ 已提交（存在 `pending` 行）＞ 已送达（存在 `delivered` 行且当前不是 review/off/stopped）＞ 待审（`publication.outbound="review"` 或 `mode="review"`）＞ 停止（`outbound` 为 stopped/frozen/expired 或 `mode="off"`）。「待审/已提交」时显示固定指引「草稿只保存在绑定电脑，网页不显示草稿；请回到绑定电脑（本人待办）核对并发布。」；回执不明附「待人工核对，不会自动重发。」
- 网页界面 `apps/web/RoomReportPanel.tsx`（`section.rooms-panel.rooms-report[aria-label="汇报"]`，仅群房挂载在 `.rooms-panels` 的 `RoomOriginPanel` 之后、`SyncPanel` 之前）：三视角由数据源天然分开——本人看到自己 owner 的约定（模式/受众/触发/状态/版本/到期/待确认方案）与投递状态；参与者只看到受限 `authored` 字段与自己的作者上限；旁观者（含旁听）只看「最近公开内容」块。自然语言输入、回车与四个快捷按钮「先给我看」「做完只发结果」「今天同步进度」「先别发了，继续做」共用同一份解析、同一载荷与同一 `requestId`；Esc 或「取消」只清空本机输入、关闭确认卡片，永不发请求、永不代表确认；扩大时展示目标字段与六项核对清单（false 项标注不可确认），须勾选「我已核对以上变化」才可确认。`readOnly`（旁听/已结束）禁用输入与按钮但不隐藏公开内容。`GET /reports` 或 `/reports/public` 返回 404 时面板渲染 null（旧部署零影响）；401/403/410 走 `onRevoke`。无本人约定且无 authored 时只提示「暂无可汇报的工作：请先选择本人的工作（在本人待办或绑定电脑上处理）后再设置汇报」，不提供创建表单，也不读取/合并 `/invitations` 私有待办。
- 隐私与回退：飞书群内只回固定文案（`reportSwitchNotices`），不回显输入原文，不含工作、受众、版本、草稿或作者等私有细节。关闭 `WB_ROOM_COLLAB_V1`（或回退代码）即无两条新路由（404）、无面板（404→null）、无飞书切换（回走既有 legacy 路径）；已存约定、快照与待确认行保留，不写 down migration。
- 验证：`node node_modules/tsx/dist/cli.mjs tests/room-report-ui.ts`（离线纯函数、隔离 PostgreSQL 真实服务端路由、真实 feishu consume/worker 假适配器、playwright-core 1440/375 走查与截图 `docs/rooms-report-1440.png` / `docs/rooms-report-375.png`），并回归 `tests/room-report-delivery.ts`、`tests/room-intent.ts`、`tests/room-web-origin.ts`、`tests/rooms-ui.ts`、`tests/room-journey.ts`。
- 未覆盖项：真实飞书群外发与真实租户/设备、汇报约定的创建表单（属既有 `POST /rooms/:id/reports`）、C02 设备侧草稿展示、人工对账工具；离线浏览器与假适配器通过不代表真实群可见性验收。

# 网页接力入口与同页证据（D03 #164）

本单在 D01 有限次接力状态机之上补齐**网页入口**：从原话题的已投递消息发起接力，在同一个页面看授权（等待谁、有效期）、每轮证据（输入/交付版本、送达状态、验证依据、结果、责任人）和失败去向（转人工 / 调整范围后再申请）。底层状态机、轮次任务、成果、设备调度与汇报投递全部沿用 D01/T01/T03/T04/C02，本单不新增状态机、不新增迁移、不新增外呼。

## 开关与回退

- 只读证据（`GET /rooms/:id/relays`）沿用 D01 交集 `relayEnabled(env) = tasksEnabled(env)`：`WB_ROOM_ENABLED==="true"` 且 `WB_ROOM_COLLAB_V1==="true"` 且 `WB_ROOM_AGENTS_V2!=="false"`。
- **新增服务能力默认关闭**：`POST /rooms/:id/relays` 与 `POST /rooms/:id/relays/:relayId/actions` 还需 `WB_ROOM_RELAY_CREATE==="true"`（严格等于字符串 `true`），对应 `relayCreateEnabled(env)`。
- 回退：取消 `WB_ROOM_RELAY_CREATE` 即关闭网页接力创建与全部动作，列表退回只读证据，人工任务面板（T01/T03/T05）不受影响；D01 的设备 op、状态机与既有记录全部保留。
- 不新增数据库迁移：复用 D01 的 `room_relay` / `room_relay_party` / `room_relay_round` / `room_relay_event` / `room_relay_request` 五表；转人工复用 T01 `room_task` 创建事务（同一校验、账本与幂等）。

## 接口（网页，均为严格信封：未知键 400，空体 404）

| 路由                                              | 说明                                                                                                                                                  |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /rooms/:id/relays`                           | 只读证据。成员（含旁听）可见 `{ relays, inputs, create, serverNowMs }`；未登录/非成员/未接受邀请 404 空体；`create` 反映创建开关。                      |
| `POST /rooms/:id/relays`                          | 提议。载荷与 `task_relay_propose` 相同（去掉 `op/roomId/agentsV2/collabV1` 与 `expectedVersion`，服务端固定 `0`）：`requestId, topicId, sourceSeq, goal, acceptance, scope, participants, inputArtifactId, inputArtifactVersion, limit?, reportId?`。 |
| `POST /rooms/:id/relays/:relayId/actions`         | 动作：`{ requestId, expectedVersion, action }`，`action` ∈ `consent`（可带 `scope`，仅发起人变更范围）、`reject`（本人拒绝，仅未确认的非发起人角色）、`revoke`（发起人取消）、`resume`（发起人恢复已暂停接力）、`escalate`（发起人在 `limit_reached` 转人工）。 |

结果码复用 D01 `relayCodeStatus`：`ok`/`replayed` → 200；`invalid` → 400；`denied` → 403；`not_found` → 404；其余（`conflict`、`stale_revision`、`invalid_transition`、`confirm_required`、`reconfirm_required`、`blocked_reason`、`paused`、`limit_reached`、`expired`、`closed`、`version_mismatch`、`acceptance_pending`）→ 409。

### 动作语义

- **consent**：直接委托 D01 `task_relay_confirm`。每方只确认自己的 party 行；发起人可带 `scope` 变更范围：延后有效期、增删成员/步骤/设备等变宽动作使受影响方（`affected`）回到 `required`、`consent=false`、`scope_digest=NULL`，返回 `confirm_required`；收窄无需重新确认。
- **reject**：仅 `pending_consent` 且本人为尚未确认的 `tester`/`fixer`/`acceptor` 角色。按状态机 `stop` 事件落到 `stopped`（终态），保留全部历史行；发起人不能以拒绝代替撤销；已同意的一方再拒绝返回 `invalid_transition`。
- **revoke**：仅发起人，非终态（`pending_consent`/`check`/`fix`/`retest`/`paused`/`blocked`）。落到 `stopped`；不取消已运行的任务/租约、不虚报终止，只在接力上停止新创建与自动接续。
- **resume**：委托 D01 `task_relay_control` 的 `resume`（仅发起人、仅 `paused`、要求各方摘要仍有效、校验有效期）；未暂停/无权/过期按 D01 码返回。
- **escalate**：仅发起人、仅 `limit_reached`。通过 T01 `createInTx` 创建一条普通手动任务（`state='proposed'`），标题以「转人工：」开头，目标/验收取原接力，受派人=发起人（达上限时负责人），验收人=验收人（若与发起人同一人则取首测执行人）。旧接力保持 `limit_reached`、轮次行数不变（**不新增第三轮**），`room_relay_event.event_key='escalated'` 记录该任务 ID；重复请求或换 `requestId` 再次转人工返回 `replayed` 与同一 `taskId`，不多建任务。

## 页面与只读投影

- 入口：`apps/web/RoomsPage.tsx` 在已投递消息旁渲染「转接力 #seq」；只有 `GET /rooms/:id/relays` 返回 `create:true` 且本人在房间内且非旁听、房间未结束时才显示。面板 `apps/web/RoomRelayPanel.tsx` 挂在 `.rooms-panels`，切题后仍保留（等待时切题不丢草稿与已发记录），每张卡片提供「回到原话题 #seq」定位原消息。
- 草稿：点「转接力」或失败记录上的「调整范围后再申请」只在本页面保存草稿（`保存草稿` 仅提示，不发请求）；「确认发起」才 `POST /relays`。确认前一直保留原失败记录；「取消」丢弃草稿并回到原失败记录，不发任何请求。
- 新申请默认输入：`relayDraftDefaults(rounds, inputs, now, "renew")` 取该接力最后交付的复测轮版本（无复测轮则取最后已交付轮），显示「最后复测版本 vN」；确认后服务端新建 `relayId`（新 ID、`version=1`、四方 `required`），旧授权不复用，界面显示新 ID、版本与创建时间，不跳转。
- 自然语言分工：`packages/domain/room-intent.ts` 新增纯函数 `parseRelayInstruction(text, candidates)`（无新依赖、无 IO/时钟）：按「名字 + 首测/复核/测试/复现/验证」「修订/修复/修改/整改/改正/修正」「验收/核对/审核/把关」短句映射候选成员；同角色多名字判为歧义不采用，未知名只列缺项；`目标：` 之后作为目标建议。网页只用候选（房间内已绑定 Agent 的别名/角色文本与成员 uid）预填下拉框，例如「A 首测，B 修订，C 验收」，仍需本人在表单确认。
- 呈现：`relayStatusOf` 分桶 `pending/running/awaiting_retest/paused/blocked/passed/not_reproduced/failed/stopped`；轮次逐条列出输入版本、送达状态（`pending`/`delivered`/`version_mismatch`，单独显示）、结果（`passed`/`not_reproduced`/`defect_confirmed`/`failed`）、交付版本与时间、验证依据、责任人、关闭时间。达上限固定文案「复测未通过，已用完 N 次修复机会，待负责人决定」，并显示「两轮依据」（按 `attemptNo` 1..limit 分组，绝不显示第三轮）、「转人工」与「调整范围后再申请」入口。
- 终态提示：「接力终态是业务结论，不等于通知结果：通知送达成功不代表工作成功」；送达状态与业务结果分开显示，任何文案不出现「已通过/已核验/verified」等假通过字样。
- 投影白名单：`relayWebListTx` 只返回接力状态机字段、轮次的版本/时间/依据/结果/责任人、事件键与时间、转人工任务 ID、已验收任务标题作为输入选项；**不返回**成果 `ref`/`summary`/`handoff` 正文、草稿正文或任何成员私有材料。旁听与窄屏读取同一白名单投影，卡片只显示版本号与短 ID 引用。

## 文件与职责

| 文件                                            | 职责                                                                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `packages/domain/room-relay.ts`                 | 新增 `relayWebPropose`、`relayWebAction` 严格信封与 `RoomRelayResult.taskId`；其余 D01 合同不变。          |
| `packages/domain/room-intent.ts`                | 新增纯函数 `parseRelayInstruction` 及其类型（仅依赖既有导入，无 IO/时钟/随机）。                           |
| `packages/db/room-relay.ts`                     | 新增 `relayCreateEnabled`、`relayWebListTx`、`relayWebActTx`（consent/resume 委托 D01，reject/revoke/escalate 新事务并写 D01 账本与事件键）。 |
| `packages/db/room-relay-web.ts`                 | 新增网页服务 `RoomRelayWeb`：与 `RoomTasks` 相同的访问链（成员→来源锁→房间 FOR UPDATE→目录/名册校验→会话与目录 epoch），提供 list/propose/act。 |
| `packages/db/room-task.ts`                      | 仅底部追加导出 `taskCreateInTx`（原 `createInTx` 别名），供转人工复用 T01 创建事务。                        |
| `apps/server/room-web.ts`                       | 新增 3 条路由（GET/POST `/rooms/:id/relays`、POST `/rooms/:id/relays/:relayId/actions`），其余分支不变。     |
| `apps/web/RoomRelayPanel.tsx`                   | 新接力面板与导出纯函数/固定文案（界面、测试与文档共用）。                                                  |
| `apps/web/RoomsPage.tsx`                        | 消息旁「转接力」入口、来源引用状态与面板挂载；不改任务入口语义。                                           |
| `apps/web/rooms.css`                            | 仅追加 `.rooms-relay*` 规则（含 ≤760px 窄屏）。                                                            |
| `tests/room-relay-ui.ts`                        | A 离线纯函数；B 隔离 PostgreSQL + 真实 Fastify 接口；C 真实浏览器 1440/375 全流程与截图。                  |
| `docs/rooms-relay-1440.png`、`docs/rooms-relay-375.png` | 桌面（上限两轮依据/转人工/调整范围）与窄屏（复测通过）截图证据。                                          |

## 明确不改

未新增迁移、未改 `packages/db/store.ts`、未改 D01 状态机/设备 op/worker 消费者、未改 T01/T03/T04/T05 既有行为与测试、未改 `apps/web/RoomTasksPanel.tsx` 与 `RoomReportPanel.tsx` 的既有接口语义（汇报面板已区分结果与投递状态）。`RoomReportPanel.tsx` 仅在文档层面对齐「终态通知成功不显示为工作成功」的既有投递状态语义，无代码改动。

## 验证

Halo 根目录（Node ≥22.13，按锁文件 `npm ci`，隔离测试库）：

```powershell
npm run typecheck
npm run build
node node_modules/tsx/dist/cli.mjs tests/room-relay-ui.ts
node node_modules/tsx/dist/cli.mjs tests/room-tasks-ui.ts
node node_modules/tsx/dist/cli.mjs tests/room-relay.ts
node node_modules/tsx/dist/cli.mjs tests/room-report-ui.ts
```

## 未覆盖项与说明

- 网页动作不提供「登记接力结果（task_relay_result）」「暂停（pause）」「停止（stop）」：这些仍由 D01 设备 op 承担，界面只读取并展示结果；浏览器用例中由验收人测试设备登记每轮业务结果与发起人测试设备暂停，再验证网页恢复。
- 真实飞书群发信、真实模型/工具执行、跨机执行与现场验收不在本单范围（仅虚构数据与隔离测试库）。
- 转人工的手动任务由 T01/T05 既有面板处理（接单、交付、验收），本单不新增人工任务类型或自动改派。

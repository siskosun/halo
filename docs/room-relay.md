# 有限次接力状态机（D01 #163）

本单在 T01/T03 任务与成果、T04 设备调度/租约、C02 汇报投递之上，新增「有限次接力」服务端状态机：每条接力由**发起人**在一次已投递的公开事件上提议，四方（发起人、执行人、验收人）以各自设备**本人确认**授权范围后，按版本交接与**同版复测**推进首次检查与最多两次修复；确认缺陷才交修复，未复现直接结束，第二次修复仍失败则停在上限并指向发起人。错误版本、环境失败、失联、无授权只**阻塞**、不扣修复次数，恢复后回到原阶段。接力复用 T04 `task_claim`/`task_heartbeat`/`task_submit`/`task_release` 与 T03 网页 `approve`/`return`/`revise`/`resume`，**不新增执行、不自动改派、不自动外发**；状态机自身不写 `room_event`/`room_outbox`/`room_job`/`room_request`/`room_report*`，不改 `room.revision`/`room.next_seq`，不写 `room_task_lease` 的 `ended_at`/`stop_requested_at`。

开关复用既有交集 `tasksEnabled(env)`（`WB_ROOM_ENABLED==="true"` 且 `WB_ROOM_COLLAB_V1==="true"` 且 `WB_ROOM_AGENTS_V2!=="false"`），**不新增环境变量**；`relayEnabled(env) = tasksEnabled(env)`。关闭时五个 `task_relay_*` 设备 op 一律 400「协议不匹配」，`relayTick` 直接返回 0，迁移仅建表不写行，既有记录全部保留。

## 文件与职责

| 文件                                                    | 职责                                                                                                                                                                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/domain/room-relay.ts`                         | 纯函数 + Zod：枚举、通用名称与三套虚构样例、信封 schema、范围规范化/变宽/就绪、阻塞映射、状态机唯一事实源 `relayTransitions` 与 `relayAdvance`、C02 摘要 `relaySummary`、只读投影白名单 `relayViewKeys`/`relayViewSchema`。无 IO、无时钟、无环境变量。 |
| `packages/db/room-relay.ts`                             | 事务与消费：`relayOpTx`（五个 op）、`relayGetTx`（纯读）、`sweepRelayTx`（确定性消费）、`relayEnabled`。                                                                                                                                               |
| `apps/server/room-rpc.ts`                               | 在 T04 分支之后并列追加五个严格 op 的设备分支（设备 401、门控 400、非成员 404、旁听 403），未改 T04 既有分支。                                                                                                                                         |
| `apps/worker/room-tasks.ts`                             | 新增 `relayEnabled(env)` 与 `relayTick(db, nowMs, env)`，在既有 `roomTasksSweeper` 的 `sweep()` 末尾仅当 `relayEnabled(env)` 时调用；选主、2s 周期与 `startRoomTasks` 签名不变。                                                                       |
| `migrations/room_relay.sql`                             | 五表与索引、约束（纯追加、`IF NOT EXISTS`、无回填、无触发器、无 down）。                                                                                                                                                                               |
| `packages/db/store.ts`                                  | 迁移清单在 `"room_dispatch.sql"` 之后追加 1 行 `"room_relay.sql"`。                                                                                                                                                                                    |
| `tests/room-relay.ts`、`tests/fixtures/room-relay.json` | 验证与协议/矩阵/变宽/阻塞/摘要样例。                                                                                                                                                                                                                   |

明确不改：`packages/db/room-task.ts`、`packages/db/room-artifact.ts`、`packages/domain/room-task.ts`、`packages/domain/room-artifact.ts`、`apps/server/duet.ts`（`task_relay_` 前缀命中既有 `task_` 分发门）、`apps/server/room-web.ts`、`apps/worker/main.ts`、`apps/web/**`、`docs/room-web.md`、`tests/room-tasks-ui.ts`、`docs/room-collab.md`、既有 `migrations/*.sql`、`package.json` 脚本。

## 合同与枚举

- 阶段 `relayPhases`：`pending_consent`、`check`、`fix`、`retest`、`paused`、`blocked`、`passed`、`not_reproduced`、`limit_reached`、`stopped`。终态 `relayTerminalPhases`：`passed`、`not_reproduced`、`limit_reached`、`stopped`。活动阶段 `relayActivePhases`：`check`、`fix`、`retest`。
- 轮次 `relayRoundKinds`：`check`（首测，不计次数）、`fix`（修订）、`retest`（复核）。轮次结果 `relayRoundOutcomes`：`passed`、`not_reproduced`、`defect_confirmed`、`failed`。交付状态 `relayDeliveryStates`：`pending`、`delivered`、`version_mismatch`。
- 参与角色 `relayPartyRoles`：`proposer`、`tester`、`fixer`、`acceptor`；确认状态 `relayPartyStates`：`required`、`confirmed`。阻塞原因 `relayBlockReasons`：`version_mismatch`、`environment_failed`、`disconnected`、`unauthorized`。
- 事件 `relayEvents`：`consent_complete`、`round_task_claimed`、`round_submitted`、`round_delivery_returned`、`round_delivery_approved`、`result_passed`、`result_not_reproduced`、`result_defect_confirmed`、`result_failed`、`limit_reached`、`blocked`、`resume_from_block`、`pause`、`resume`、`stop`、`expired`。
- 结果码 `RoomRelayCode`：`ok`、`replayed`、`invalid`、`conflict`、`stale_revision`、`denied`、`not_found`、`invalid_transition`、`confirm_required`、`reconfirm_required`、`acceptance_pending`、`version_mismatch`、`blocked_reason`、`paused`、`limit_reached`、`expired`、`closed`。状态码映射 `relayCodeStatus`（与 `taskDispatchStatus` 同规则）：

| 结果码                                                                                                                                                                                                           | HTTP |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| `ok` / `replayed`                                                                                                                                                                                                | 200  |
| `invalid`                                                                                                                                                                                                        | 400  |
| `denied`                                                                                                                                                                                                         | 403  |
| `not_found`                                                                                                                                                                                                      | 404  |
| 其余（`conflict`、`stale_revision`、`invalid_transition`、`confirm_required`、`reconfirm_required`、`acceptance_pending`、`version_mismatch`、`blocked_reason`、`paused`、`limit_reached`、`expired`、`closed`） | 409  |

- 接力对象 `Relay { relayId, roomId, topicId, sourceSeq, goal, acceptance, scope, participants, inputArtifactId, inputArtifactVersion, limit, attempt, phase, blockReason?, blockedFrom?, pausedFrom?, reportId?, version }`。`participants = { proposerUid, testerUid, fixerUid, acceptorUid }`，`proposerUid` 取会话不接受请求体；执行人与验收人须不同（`testerUid`/`fixerUid` ≠ `acceptorUid`）。同一成员可同时担任 `tester` 与 `fixer`（两行 party 由同一设备一并确认）。
- 授权范围 `scope = { people: {role,uid}[4 角色各一人], devices?: {role,deviceId}[] ≤4（同角色至多一台）, deadlineMs, steps: {id,label,ownerRole?,artifactRef?}[1..12]（id 唯一） }`。`limit` 取值 1–2，缺省 2（`RELAY_MIN_LIMIT=1`、`RELAY_DEFAULT_LIMIT=2`、`RELAY_MAX_LIMIT=2`）。
- 文本规则：按 Unicode 码点计数，trim 后非空，禁止 NUL 与孤立代理码。`goal`/`acceptance`/`note` 1–2000，`requestId` 匹配 `^[A-Za-z0-9_-]{1,128}$`，`reportId` 匹配 `^[A-Za-z0-9_.:-]{1,128}$`（不透明引用：本单不创建、不读取、不修改任何 `room_report*` 行）。
- 通用名称：角色通用名「发起人（`proposer`）/ 执行人（`tester` 与 `fixer`）/ 验收人（`acceptor`）」；轮次通用名「首测」「修订」「复核」，`relayRoundName` 对 `check` 固定返回「首测（不计次数）」，对 `fix`/`retest` 返回「修订 第 N 轮」「复核 第 N 轮」。`relaySamples` 导出三套虚构样例题材 `software_fix`（研发样例）、`material_tidy`（资料整理样例：清点资料/整理归档/核对清单）、`evidence_review`（证据复核样例：初核证据/补充证据/复核证据）——名称与步骤只是数据，不进入任何条件分支，状态机、上限与代价对三题材完全相同。

### 设备信封（`apps/server/room-rpc.ts` 的强校验 `roomCommand` + domain 严格 schema）

五个 op 都必须带字面量 `agentsV2: true`、`collabV1: true`，未知键 400「协议不匹配」：

- `task_relay_propose`：`{op, roomId, agentsV2, collabV1, requestId, expectedVersion:0, topicId, sourceSeq≥1, goal, acceptance, scope, participants:{testerUid,fixerUid,acceptorUid}, inputArtifactId, inputArtifactVersion≥1, limit?, reportId?}`；`scope.people` 的 tester/fixer/acceptor 必须与 `participants` 一致。
- `task_relay_confirm`：`{op, roomId, agentsV2, collabV1, requestId, expectedVersion≥1, relayId, consent:true, scope?}`；带 `scope` 即请求变更，仅发起人可带。
- `task_relay_result`：`{op, roomId, agentsV2, collabV1, requestId, expectedVersion≥1, relayId, roundNo≥1, outcome, artifactId, artifactVersion≥1, note?}`。
- `task_relay_control`：`{op, roomId, agentsV2, collabV1, requestId, expectedVersion≥1, relayId, action:"pause"|"resume"|"stop"}`。
- `task_relay_get`：`{op, roomId, agentsV2, collabV1, relayId?}`；纯读，不写任何表。

## 状态机（唯一事实源 `relayTransitions` / `relayAdvance`）

`relayAdvance(state, event)` 确定性、无时钟：先按 `relayTransitions` 判定事件在来源阶段是否合法（否则 `invalid_transition`，无 `next`），再计算目标阶段与副作用。

| 事件                                     | 允许来源阶段                                                | 目标                       | 副作用                                                                                                                         |
| ---------------------------------------- | ----------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `consent_complete`                       | `pending_consent`                                           | `consentFrom ?? "check"`   | 仅当 `roundCount===0` 时创建首测轮 `{kind:"check", attemptNo:0}`；`attempt` 不变                                               |
| `round_task_claimed` / `round_submitted` | `check`/`fix`/`retest`                                      | 同阶段                     | 无（仅记录）                                                                                                                   |
| `round_delivery_returned`                | `check`/`fix`/`retest`                                      | 同阶段                     | `delivery:"returned"`，不推进、不扣次数                                                                                        |
| `round_delivery_approved`                | 任意活动阶段                                                | `fix → retest`，其余同阶段 | `fix → retest` 时 `createRound{kind:"retest", attemptNo:attempt}`、`delivery:"delivered"`；其他阶段只记 `delivery:"delivered"` |
| `result_passed`                          | `check`/`retest`                                            | `passed`（终态）           | `closeRound`、`roundOutcome:"passed"`                                                                                          |
| `result_not_reproduced`                  | `check`/`retest`                                            | `not_reproduced`（终态）   | `closeRound`、`roundOutcome:"not_reproduced"`                                                                                  |
| `result_defect_confirmed`                | `check`                                                     | `attempt < limit` → `fix`  | `attempt+1`、`createRound{kind:"fix", attemptNo:attempt}`、`closeRound`；`attempt ≥ limit` 时 `limit_reached`                  |
| `result_failed`                          | `retest`                                                    | `attempt < limit` → `fix`  | `attempt+1`、`createRound{kind:"fix", attemptNo:attempt}`、`closeRound`；`attempt ≥ limit` 时 `limit_reached` 终态             |
| `limit_reached`                          | `check`/`fix`/`retest`                                      | `limit_reached`（终态）    | `closeRound`                                                                                                                   |
| `blocked(reason)`                        | `check`/`fix`/`retest`                                      | `blocked`                  | 记录 `blockedFrom`（原活动阶段）与 `blockReason`；`attempt` 不变；`pending_consent` 不可直接阻塞                               |
| `resume_from_block`                      | `blocked`                                                   | `blockedFrom`              | 回到原阶段，`attempt` 不变，同一 `artifactId/version` 继续                                                                     |
| `pause`                                  | `pending_consent`/`check`/`fix`/`retest`/`blocked`          | `paused`                   | 记录 `pausedFrom`；`paused` 不可重复暂停                                                                                       |
| `resume`                                 | `paused`                                                    | `pausedFrom`               | 清 `pausedFrom`，`attempt` 不变                                                                                                |
| `stop` / `expired`                       | `pending_consent`/`check`/`fix`/`retest`/`paused`/`blocked` | `stopped`（终态）          | 保留全部历史行，不删不外发                                                                                                     |

终态上的任何事件均为 `invalid_transition`。`attempt` 只统计修复轮（0=未修复）：创建首测不计次，派发第 1/2 轮修订任务时各 +1；`attempt ≤ limit ≤ 2` 由纯函数、schema、DB CHECK 三处强制。**第三次修复请求**永远不能由旧 relay 产生：`attempt == limit` 时 `result_failed` 直接落 `limit_reached`，任何继续请求（`result`/`confirm`/`control`）返回 `limit_reached`，只能是**重新确认的新 relay**（新 `relayId`，重新 `propose` + 各方 `confirm`），旧 relay 保持终态只读。

### 阻塞映射（`relayBlockReasonFrom`，不扣次数）

| 来源                                                                                 | 阻塞原因                     |
| ------------------------------------------------------------------------------------ | ---------------------------- |
| relay 结论 `environment_failed`                                                      | `environment_failed`         |
| 任务阻塞 `stopped`（设备 `task_release` stopped / 任务被系统停止）                   | `environment_failed`         |
| 任务阻塞 `lease_expired` / `device_disconnected` / 租约 `end_reason='disconnected'`  | `disconnected`               |
| 任务阻塞 `revoked` / `permission_changed` / 授权到期                                 | `unauthorized`               |
| 任务阻塞 `artifact_changed` / `dependency` / 上游 `revise` 后下游阻塞 / 固定版本不符 | `version_mismatch`           |
| 未知或空来源                                                                         | `disconnected`（已记录兜底） |

任务被 `cancelled`/`declined`（计划未定义）：按 `environment_failed` 阻塞，不扣次数。`blocked` 阶段由 `sweepRelayTx` 在轮次任务不再 `blocked` 时（如 T03 `resume` 重确认成功后）以事件键 `resume:<roundNo>:<taskVersion>` 回到 `blockedFrom`。

## 权限矩阵（沿用既有链，不新建角色体系）

| 操作                                       | 访客/未授权设备 | 非成员/邀请未接受 | 旁听 observer | 本房有效成员（非参与人）     | 发起人 proposer                   | 执行人 tester/fixer      | 验收人 acceptor      | host 非参与人 |
| ------------------------------------------ | --------------- | ----------------- | ------------- | ---------------------------- | --------------------------------- | ------------------------ | -------------------- | ------------- |
| `task_relay_propose`                       | 401             | 404               | 403           | 200（成为该 relay 的发起人） | —                                 | —                        | —                    | 同普通成员    |
| `task_relay_confirm`（本人行、无 `scope`） | 401             | 404               | 403           | `denied`                     | 确认本人 proposer 行              | 确认本人 tester/fixer 行 | 确认本人 acceptor 行 | 不代行        |
| `task_relay_confirm`（带 `scope` 变更）    | 401             | 404               | 403           | `denied`                     | 仅发起人；变宽 `confirm_required` | `denied`                 | `denied`             | 不代行        |
| `task_relay_result`                        | 401             | 404               | 403           | `denied`                     | 允许（check/retest 业务结论）     | `denied`                 | 允许                 | 不代行        |
| `task_relay_control` pause/resume/stop     | 401             | 404               | 403           | `denied`                     | 仅发起人                          | `denied`                 | `denied`             | 不代行        |
| `task_relay_get`                           | 401             | 404               | 403           | 只读                         | 只读                              | 只读                     | 只读                 | 只读          |

设备 op 的鉴权/成员/旁听/房间授权链与 T04 `task_*` 完全一致：设备 401 → 开关/协商 400 → 成员 404 → 旁听 403 → 写路径取房锁（advisory `chat_id ?? web:<roomId>` → `room FOR UPDATE`）→ `verifyOriginRoom` 目录/名单/epoch 校验（漂移暂停房间并 404，先于账本与任何写入）→ `relay:<relayId>` advisory 锁 → `room_relay FOR UPDATE` → `expectedVersion == version` 否则 `stale_revision`。`task_relay_get` 同样过房锁与授权链，但自身不写任何表。host 不因身份获得代行权。

## 三权分离与授权范围

- **提议**只写 `room_relay`（`pending_consent`，`version=1`）与四行 `room_relay_party(required, consent=false, scope_digest=NULL)`；**不代他人确认**。
- **本人许可**：每条 party 行只能由该行 `uid` 本人的设备确认；确认写入该角色自己的 `scope_digest = hash(relayScopeDigestInput(context, role))` 并置 `state='confirmed', consent=true`。每方的摘要输入只包含自己的角色、自己角色的设备承诺（其他角色的 `devices` 不进入该方摘要）、`participants`、`goal`/`acceptance` 与输入版本。
- **汇报许可**：`reportId` 只是不透明引用；本单不创建、不修改 `room_report*`，汇报能否外发只由 C02 `decideReport`/`room_report_submit` 判定。任务提议、本人许可、汇报许可三者互不代替。
- **授权范围规范化** `relayScopeCanonical`：固定键顺序、`people`/`devices` 按 `role` 排序、`steps` 保持声明顺序（序列有意义）、可选字段归一为 `null`；输出确定性字符串，DB 侧 `hash()` 成 `scope_digest`。
- **范围扩大** `scopeWidens(prev, next)`（返回 `{widened, reasons, affected}`，`reasons ∈ relayWidenReasons: people/devices/deadline/steps/goal/acceptance/input`）：新增或替换参与人（影响四方）、新增或替换某角色设备（只影响该角色）、`deadlineMs` 后移（四方）、新增步骤或步骤 `id/label/ownerRole/artifactRef` 变化或顺序前移（四方）、`goal`/`acceptance`/输入 `inputArtifactId/Version` 变化（四方）→ 变宽。期限提前、删除步骤/设备、步骤不变 → 收窄或不变。变宽时 `task_relay_confirm` 只返回 `confirm_required`（409）并附 `affected`，把受影响方 party 行重置为 `required`、`consent=false`、`scope_digest=NULL`，relay 回到 `pending_consent` 并记 `consentFrom`（被打断的原活动阶段，首次同意前为 NULL），**不建任何任务**；收窄或不变但内容有变化时 `version+1` 并保留已确认行（重算摘要），无需重确认。
- **就绪** `relayReady(context, parties, digest)`：四个角色 party 行均 `confirmed`、`consent=true` 且 `scopeDigest === digest(relayScopeDigestInput(context, role))` 才就绪；`consent_complete` 后回到 `consentFrom ?? "check"`，仅首次（`roundCount===0`）创建首测轮；等待重确认期间 `relayTick` 不推进、不派发、不新建任务；暂停恢复时若 parties 不再就绪返回 `reconfirm_required`。

## 提议与确认校验链

`task_relay_propose`（`proposeTx`）：账本（同 `requestId` 同摘要 `replayed`、异摘要 `conflict`）→ `roomGate`（`expired`/`closed`）→ 调用人仍为有效成员（否则 `denied`）→ `expectedVersion===0`（否则 `stale_revision`）→ `participants` 与 `scope.people` 一致且 tester/fixer ≠ acceptor（`invalid` + `field`）→ 三名参与人均为有效成员 → `topicId` 属本房且 `sourceSeq` 是本房**已投递**公开事件且话题匹配（否则 `invalid` + `reason: source_not_delivered | source_topic_mismatch`）→ `inputArtifactId/Version` 必须是本房某 `accepted_done` 任务的**已批准成果**且版本一致 → `scope.deadlineMs > now` → 写 relay 与四个 required party 行（不写任务、事件、汇报表）→ 记入 `room_relay_request` 幂等账本（只记成功结果，拒绝不入账）。

`task_relay_confirm`（`confirmTx`）：账本 → `roomGate` → 成员有效 → `sweepRevoked` + `sweepArtifactPermissions` → 锁 relay → 版本 CAS → 终态（`limit_reached` 或 `invalid_transition`）/`paused`（`paused`）/`blocked`（`blocked_reason`）→ 调用人须为参与人（`denied`）→ 授权到期（转 `stopped` 返回 `expired`）→ 若带 `scope`：仅发起人；`resolveScope` 校验人员有效与期限；变宽走 `confirm_required`（见上），收窄/不变落库；随后只把 `uid === caller.uid` 的 party 行（可能两行）置 `confirmed`；若处于 `pending_consent` 且 `relayReady`：`relayAdvance(consent_complete)`，首次创建首测任务并写 `phase`、清 `consentFrom`；否则 `version+1`。首测任务创建失败（如执行人/验收人不再有效）返回 `reconfirm_required`，不建任务、不记成功账本。

## 业务结论 `task_relay_result`（交付检查与业务通过分开）

- 仅该轮验收人或发起人可调用（执行人 `denied`）；`pending_consent` → `reconfirm_required`；`paused`/`blocked`/终态 → `paused`/`blocked_reason`/`limit_reached`/`invalid_transition`。
- 取最新轮次：`roundNo` 必须等于最新轮且未关闭（否则 `invalid_transition` + `field:"roundNo"`）；阶段与轮次种类匹配（`check` 轮只允许 `passed`/`not_reproduced`/`defect_confirmed`，`retest` 轮只允许 `passed`/`failed`，否则 `invalid` + `field:"outcome"`）。
- **不绕开 T03 验收**：轮次任务必须已 `accepted_done` 且存在 `approved_artifact_id`，否则 `acceptance_pending`；请求的 `artifactId` 必须等于该已批准成果 id 且属于该轮次任务、`artifactVersion` 等于其版本，否则 `version_mismatch`。`task_relay_result` 自身不改任何 `room_task` 状态。
- 事件键 `result:<roundNo>:<outcome>:<artifactId>:v<version>` 写入 `room_relay_event`：重复同键返回 `replayed`（不二次推进），异摘要 `conflict`；被拒的结果不占用事件键（建轮失败会回滚刚认领的事件行）。
- 成功后：`relayAdvance(outcome)`；需要时创建下一轮修订任务；该轮写 `delivery_state='delivered'`、`delivered_artifact_id/version`、`delivered_at=nowMs`、`verification_basis = note ?? "task:<taskId>@v<ver>;artifact:<id>@v<ver>"`、`outcome`、`responsible_uid`（该轮执行人）、`closed_at=nowMs`；relay 写新 `phase`/`attempt` 并清空 block/paused/consent 字段。
- 交付检查与业务通过分开：`delivery_state` 只由成果是否存在与是否为本轮固定版本决定（由 `sweepRelayTx` 在任务 `accepted_done` 且批准成果存在时置 `delivered`；固定版本不符或上游修订阻塞时置 `version_mismatch`）；T03 `return`（退回）不推进、不扣次数、`delivery_state` 保持 `pending`；`outcome` 只由 `task_relay_result` 记录。

## 轮次任务与执行（复用 T01/T03/T04）

- 每轮 = 一个普通 `room_task`，在 relay 事务内以 `state='accepted'`、`version=2` 插入（`title` = `relayRoundName(kind, attemptNo)`、`objective/acceptance` = relay 的 `goal/acceptance`、`topic_id/source_seq` 取 relay、`proposer_uid` = 发起人、`owner_uid` = 执行人（`fix` 轮为 `fixerUid`，`check`/`retest` 轮为 `testerUid`）、`reviewer_uid` = `acceptorUid`、`depends_on` = 空（首测/修订）或 `[上一轮修订任务 id]`（复核）），并写不可变 `create`（actor=发起人，NULL→proposed）+ `accept`（actor=执行人，proposed→accepted）两条 `room_task_action`；不消耗客户端 `requestId`，不写通知/outbox/事件。
- 校验同 T01 口径：`owner ≠ reviewer`、执行人与验收人为有效成员（否则 `reconfirm_required`）、依赖同房且无环（`dependencyCycle`）。
- 执行完全复用 T04：设备 `task_claim`（返回的 `inputs` 即复核轮固定的修订成果 `artifactId`）→ `task_heartbeat` → `task_submit`（写不可变 `room_artifact`）→ `task_release`；验收完全复用 T03 网页动作：验收人 `approve`（必须带精确 `artifactVersion`）或 `return`（退回），发起人 `revise`/`resume`。`sweepRelayTx` 从不 claim、submit、approve、return、改派或删除任务。
- 每轮保存：`input_artifact_id/version`（本轮固定输入）、`delivery_state`、`delivered_artifact_id/version`、`delivered_at`（交付时间）、`verification_basis`（验证依据）、`outcome`（结果）、`responsible_uid`（责任人）、`closed_at`，另 `created_at`。

## 消费者 `sweepRelayTx` / `relayTick`

- `relayTick(db, nowMs = Date.now(), env = process.env)`：`relayEnabled(env)` 为假直接返回 0；否则取有非终态 relay 的房间（≤50），每房独立事务：`BEGIN READ COMMITTED` → `chat_id ?? web:<roomId>` advisory 锁 → `room FOR UPDATE` → `sweepRelayTx(tx, tenant, room, nowMs)` → `COMMIT`。不写 `room`/`room_job`/`room_outbox`/`room_request`/`room_task_lease`；在 `roomTasksSweeper.sweep()` 的租约扫描之后仅当 `relayEnabled(env)` 时调用，复用既有选主与 2s 周期（取消/停止最迟一个 tick 周期收敛；双实例由房锁 + relay 行锁 + 事件唯一键保证幂等）。
- `sweepRelayTx(tx, tenant, roomId, nowMs)`：锁定本房非终态 relay，逐个（幂等、事件键制导）：
  1. `paused`：跳过（不派发、不推进、不写任何行）。
  2. 授权到期（`scope.deadlineMs`、`room.expires`、scope 所列 `duet_device.expires` 三者最早；所列设备已不存在按到期）：认领 `expired` 事件 → 置 `stopped`（终态），保留全部行、不外发。
  3. `pending_consent`：跳过（等待各方本人确认或重确认）。
  4. 取最新轮任务与事件键：任务 `blocked` → 以 `blocked:<roundNo>:<reason>:<taskVersion>` 阻塞 relay（`version_mismatch` 时把该轮 `delivery_state` 记为 `version_mismatch`），`attempt` 不变；任务 `cancelled`/`declined` → 以 `environment_failed` 阻塞；relay 已 `blocked` 且任务不再是 `blocked` → 以 `resume:<roundNo>:<taskVersion>` 回到 `blockedFrom`。
  5. `retest` 阶段固定版本核对：只以依赖行 `room_task_dependency` 的 pin 为唯一事实源——依赖固定的 `artifact_id/version` 与本轮输入 `input_artifact_id/version` 不符 → `version_mismatch` 阻塞；依赖 `blocked` 且原因为 `permission_changed` → `unauthorized`，否则 `version_mismatch`。复核任务自身经 T03 批准的成果是复核结果（新的 `room_artifact`），不是本轮输入版本，不参与该核对。
  6. 任务 `accepted_done` 且批准成果存在：若该轮未记为已交付或交付版本不同 → 认领 `delivered:<roundNo>:<artifactId>:v<version>` 并写 `delivery_state='delivered'`、交付成果/版本、`delivered_at=nowMs`、`verification_basis`。
  7. 仅 `fix` 阶段继续：认领 `approved:<roundNo>:<artifactId>:v<version>` → `relayAdvance(round_delivery_approved)` → 创建复核轮任务（`depends_on=[修订任务]`，输入固定为修订成果准确版本）→ 写 `phase='retest'`（`attempt` 不变）。建轮失败（如成员失效）时释放该事件键，下一 tick 可重试。
- 重复事件/重复 tick/tick 在暂停或终态：零新增 `room_task`、零新增 `room_relay_round`、零新事件行。`room_relay_event` 主键 `(tenant,room,relay,event_key)` + `digest` 保证同键同摘要重放、异摘要冲突。
- 房间门（`roomGate`）：写路径在房间暂停（`closed`）或授权到期（`expired`）时拒绝；`closed` 时仅 `control.stop` 允许；`relayTick` 不因房间暂停而阻塞 relay（保持原位，等同暂停效果，由 T04 既有语义收敛）。

## 暂停、停止与到期语义

- `task_relay_control(action="pause")`（仅发起人）：写 `phase='paused'`、`pausedFrom=原阶段`、`version+1` 与账本；**只停新派发与新提交**：暂停期间 `relayTick` 不推进该 relay、不建任何 round 任务；`task_relay_result`/`task_relay_confirm` 返回 `paused`；重复 pause 返回 `paused`。**不写** `room_task`、`room_task_lease` 或任何在跑 attempt 的字段，绝不写 `ended_at`/`stop_requested_at`，不把在跑 attempt 标成已停止或已失败；已在跑的任务/设备由 T04 既有语义（心跳、`stop_requested`、设备 `task_release`、租约 120s 过期）自行收敛。
- `action="resume"`（仅发起人，须当前 `paused`）：到期 → 写 `stopped` 返回 `expired`；房间 `closed` → `closed`；parties 不再全部就绪（摘要不符）→ `reconfirm_required`；否则 `phase=pausedFrom`、清 `pausedFrom`、`attempt` 不变。
- `action="stop"`（仅发起人，任意非终态含 `paused`/`blocked`）：`phase='stopped'` 终态，清 block/paused/consent 字段；不写租约、不删行、不外发。终态 relay 上 `control`/`confirm`/`result` 返回 `invalid_transition`（`limit_reached` 时返回 `limit_reached`）。
- 授权到期：写路径检查到 `now ≥ expiry` 时直接把 relay 转 `stopped` 并返回 `expired`；`relayTick` 同样在到期时转 `stopped`。不删除任何行、不外发、不写汇报表。

## C02 摘要（`relaySummary`）

`relaySummary(relay, rounds, evidenceEventIds?)` 输出 `{ phase: relayReportPhases, terminalBasis?: relayReportTerminalBases, summary: relaySummarySchema }`，与 C02 `reportPhases`/`reportTerminalBases` 同值：

| relay 阶段                                                | C02 phase  | terminalBasis    |
| --------------------------------------------------------- | ---------- | ---------------- |
| `passed`                                                  | `terminal` | `result`         |
| `not_reproduced`                                          | `terminal` | `not_reproduced` |
| `limit_reached` / `stopped`                               | `terminal` | `failed`         |
| `blocked`                                                 | `blocked`  | —                |
| 其余（`pending_consent`/`check`/`fix`/`retest`/`paused`） | `progress` | —                |

- 摘要只使用已公开/已验收材料：标题形如「接力进展：<阶段>（已修复 a/l 次）」「接力结果：已通过（修复 n 次）」「接力结论：未复现（修复 n 次）」「接力结论：已达修复上限（a/l 次）」「接力结论：已停止（修复 n 次）」「接力进展：已阻塞（<阻塞名>）」「接力进展：已暂停（已修复 a/l 次）」；条目（≤6 条 × ≤280 码点）为阶段、轮次名称（≤6 个）、已修复 a/l 次、通过/未通过计数，另 `pending_consent` 加「需各方本人确认：发起人提议」、`blocked` 加「阻塞原因：…，不扣修复次数」、`limit_reached` 加「需发起人决定是否重新确认新任务」；`evidenceEventIds` 只保留合法 UUID 且 ≤6 个。标题 ≤120 码点。**不含**交接正文、ref、uid、设备、草稿。
- 成功与未通过走同一函数、同一 schema、同一 C02 提交规则，只差 `terminalBasis`。
- 接力自身不写 `room_event`/`room_outbox`/`room_report*`、不发飞书、不改 `room.revision`/`next_seq`。摘要在 `task_relay_get` 只读投影的 `summary` 字段交给报告 owner 的设备，由其经既有设备 op `room_report_submit` → `reportSubmitTx` → C02 outbox worker 按 `decideReport`（review/final/live、stopped/frozen/expired/stale_policy、回执、快照）投递，无旁路；报告 owner 设备离线时结论停在 relay 内不自动外发（有意边界，不在服务端伪造设备身份）。

## 只读投影（`task_relay_get`）

- 返回 `RelayView`（单条 `relay` 或最多 50 条 `relays`，按 `created_at,id`）：`Relay` 全部字段 + `parties`（按 proposer/tester/fixer/acceptor 顺序，仅 `role/uid/state/consent/scopeDigest?`）、`rounds`（按 `round_no`）、`responsibleRole`/`responsibleUid`、`summary`、`createdAtMs`/`updatedAtMs`。键集合恰好等于白名单 `relayViewKeys`，`relayViewSchema` 严格校验；不含事件日志、请求账本、令牌或其他设备信息。
- 负责人投影（未决项 1 的默认口径）：`limit_reached` → 发起人；`passed`/`not_reproduced`/`stopped` → 验收人；阻塞 → 对应被阻塞阶段（`blockedFrom`）；`fix` → 修订执行人；`check`/`retest` → 首测/复核执行人；`pending_consent`/`paused` → 发起人。
- 纯读：不写任何表（包括 relay 自身表），重复读结果一致；仍过房锁、目录/名单授权与成员校验。

## 存储与迁移（`migrations/room_relay.sql`）

五表纯追加，外键随 `room`/`room_task`/`room_artifact` 级联，无回填、无触发器、无 down；`packages/db/store.ts` 在 `"room_dispatch.sql"` 后登记 `"room_relay.sql"`，重复执行幂等。不改 `room_task*`/`room_artifact`/`room_report*` 任何列或约束。

- `room_relay`：`tenant, room, id uuid, topic_id, source_seq, goal, acceptance, scope jsonb, proposer_uid, tester_uid, fixer_uid, acceptor_uid, input_artifact_id, input_artifact_version, limit_max, attempt, phase, block_reason, blocked_from, paused_from, consent_from, report_id, version, created_at, updated_at`；主键 `(tenant,room,id)`；`tester_uid <> acceptor_uid AND fixer_uid <> acceptor_uid`；CHECK：`limit_max BETWEEN 1 AND 2`、`attempt >= 0`、`attempt <= limit_max`、`attempt <= 2`、phase 值集合、`(phase='blocked')=(block_reason IS NOT NULL)`、`(phase='blocked')=(blocked_from IS NOT NULL)`、`(phase='paused')=(paused_from IS NOT NULL)`、`consent_from IS NULL OR phase='pending_consent'`、各来源字段值集合、文本长度、`scope` 为对象且 `octet_length(scope::text) <= 8000`、`report_id` 正则。索引 `room_relay_room_phase(tenant,room,phase,created_at)`、`room_relay_topic(tenant,room,topic_id,created_at)`。
- `room_relay_party`：`tenant, room, relay, role, uid, scope_digest, state, consent, updated_at`；主键 `(tenant,room,relay,role)`；CHECK role 值集合、`(state='confirmed')=(consent AND scope_digest IS NOT NULL)`、`scope_digest` 长度 1–128。
- `room_relay_round`：`tenant, room, relay, round_no, kind, attempt_no, task, input_artifact_id, input_artifact_version, delivery_state, delivered_artifact_id, delivered_artifact_version, delivered_at, verification_basis, outcome, responsible_uid, closed_at, created_at`；主键 `(tenant,room,relay,round_no)`；`UNIQUE(tenant,room,task)`；CHECK `(kind='check')=(attempt_no=0)`、`attempt_no <= 2`、`(delivery_state='delivered')=(delivered_artifact_id、delivered_artifact_version、delivered_at 三者非空)`、三列成对 NULL、outcome 值集合、`verification_basis` ≤2000、`responsible_uid` 长度；索引 `room_relay_round_relay`、`room_relay_round_task`。
- `room_relay_event`：`tenant, room, relay, event_key, digest, result jsonb, created_at`；主键 `(tenant,room,relay,event_key)`；事件幂等键（同键同摘要重放、异摘要冲突，不二次应用）。
- `room_relay_request`：`tenant, room, uid, request_id, command, digest, result jsonb, created_at`；主键 `(tenant,room,uid,request_id)`；设备幂等账本，只记录带已落库副作用的成功结果，拒绝不入账（修正后重试可重新执行）；同 `requestId` 异载荷 `conflict`。

数据库事务顺序：`BEGIN READ COMMITTED` → 房间 advisory 锁 → `room FOR UPDATE` → 目录/名单授权 → `relay:<relayId>` advisory 锁 → `room_relay FOR UPDATE` → `version` CAS（`stale_revision`）→ 角色/状态/到期校验 → 写入 → `COMMIT`。写入失败以异常回滚、CAS 失败抛错回滚，避免部分写入。

## 验证

串行执行（隔离 embedded PostgreSQL，每测试独立 label；假时钟不 sleep；只使虚构材料）：

1. `npm run typecheck`
2. `node node_modules/tsx/dist/cli.mjs tests/room-relay.ts`（本单新增，覆盖：fixture 双向校验、`relayAdvance` 全矩阵与三题材七条纯路径、范围规范化/变宽/就绪、阻塞映射、`relaySummary` 与 C02 `reportSummarySchema`/`reportSubmitPayload` 一致、迁移空库/旧库/重复执行/约束反例/级联删除/既有表零触碰、开关关闭 400 与 `relayTick` 零写入、门控与鉴权 400/401/403/404、propose/confirm 三权分离与变宽/收窄、七条 DB 路径 `path.initial_pass`/`path.not_reproduced`/`path.fix1_pass`/`path.fix2_pass`/`path.limit_failed`/`path.wrong_version`/`path.replay`、四类阻塞不扣次数、暂停/恢复/停止/到期、C02 摘要经 `reportSubmitTx` 投递 progress 与 passed/failed 终态、`task_relay_get` 只读零写入与投影白名单、重放/冲突/并发/重复 tick 不多建任务、`fetch` 零调用与文档一致性）
3. `node node_modules/tsx/dist/cli.mjs tests/room-task.ts`
4. `node node_modules/tsx/dist/cli.mjs tests/room-artifact.ts`
5. `node node_modules/tsx/dist/cli.mjs tests/room-dispatch.ts`
6. `node node_modules/tsx/dist/cli.mjs tests/room-report-delivery.ts`
7. `npm run test:postgres`
8. 回归：`tests/room-rpc.ts`、`tests/room-web.ts`、`tests/room-report.ts`、`tests/room-report-ui.ts`、`npm run format:check`、`npm run lint`、`npm run test:production-config`（确认未新增环境变量键）

已知既有失败 `tests/room-collab-contract.ts:681`（`docs/room-collab.md` 边界行）不在本单范围，保持失败、不作为回归项。

## 回退

- 只关开关：关闭 `WB_ROOM_COLLAB_V1`（或 `WB_ROOM_AGENTS_V2=false`、`WB_ROOM_ENABLED` 非 `"true"`）→ `relayEnabled` 为假，`relayTick` 不再执行、五个 `task_relay_*` op 返回 400「协议不匹配」（`WB_ROOM_ENABLED` 关闭时由既有门拦为 404）；不再新建 round 任务、不再接受新的接力结论与确认。已存在的 relay、round、事件账本与幂等账本全部保留。
- 不虚报终止：relay 从不写 `room_task_lease.ended_at`、不把在跑 attempt 标成 stopped；回退后已在跑的任务/设备进程继续按 T04 既有语义（心跳、`stop_requested`、设备 `task_release`、租约 120s 过期转 `blocked`）收敛；运维需核实 `room_task`/`room_task_lease`/`room_artifact` 真实终态，再用既有 `resume`/`cancel` 处理未决 attempt。
- 不写 down migration：`room_relay.sql` 纯追加，relay 五表、事件与幂等行保留可审计；库中已有 relay 行时不建议回退到 T03/T04 之前代码，先只关开关并保留本单代码。
- 无自动外发残留：本单不写 `room_report_outbox`/`room_report_public`/`room_outbox`，关闭后无待发积压；C02 既有 pending 行按其自身规则处理。

## 未决项（默认口径，待产品确认）与已知边界

1. 终态「指向负责人」的身份：默认阻塞指向该阶段执行人/验收人、上限（`limit_reached`）指向发起人（由其决定是否重新确认新任务）；不同口径只改 `relayResponsible` 一处纯映射与 fixture。`stopped` 投影指向验收人，`pending_consent`/`paused` 指向发起人。
2. 授权到期自动转 `stopped`：默认 `relayTick` 与写路径到期均转 `stopped`，保留不删不外发。
3. 「只发结果」等汇报模式：默认不由 relay 选择，交 C02 `report.mode`/`trigger` 决定，relay 只交获准摘要。
4. 网页侧入口：归 D03 #164；本单只提供设备 op 与 `packages/db/room-relay.ts` 导出（`relayOpTx`/`relayGetTx`/`sweepRelayTx`/`relayEnabled`）。
5. 范围扩大判定中「步骤语义变化」的粒度：按步骤 `id/label/ownerRole/artifactRef` 结构化比较。
6. `task_relay_get` 对旁听 observer 与 T04 `task_*` 分支一致返回 403（PRECONDITIONS 5 规定的「旁听 403」），未另开旁听只读投影。
7. 轮次任务被 `cancelled`/`declined` 在计划中未定义：默认按 `environment_failed` 阻塞、不扣次数。
8. 失败事件不占用事件键；成功事件的 `room_relay_event.result` 保留空对象占位（结果以 relay/round 行为准）。
9. 阻塞原因映射依赖 T04/T03 既有 `end_reason`/阻塞原因枚举；后续新增枚举若未补映射将落入 `disconnected` 兜底。
10. 消费依赖 worker 单实例选主与 2s 周期（沿用 T04）：取消/停止后最迟一个 tick 周期收敛；`task_relay_get` 为纯读不触发任何收敛。

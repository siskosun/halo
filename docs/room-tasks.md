# 工作任务与指派（T01 #134）

本单为房间增加最小可用的「工作任务」模型：把一条已投递的公开事件转成任务（提议），由受派人本人接单、执行并提交，由验收人验收或退回。任务动作只改变任务自身的状态与历史，**不启动任何工具、不调用模型、不写公开时间线、outbox、job 或汇报表**；接单不等于开工调度，后续调度与成果归属由 T03/T04 承接。任务来源必须同房同话题，`taskId` 为 UUID 字符串，可作为 C01 汇报的可选 `taskId` 单向引用（C01 代码与文档不改，本单不读不写 `room_report*`）。

> **T03 (#135) 更新**：自 T03 起，`submit`/`approve` 在成功时同事务写入一条固定模板 `status` 通知（`room_event`+`room_outbox`，见[不可变成果引用](room-artifacts.md) 与下文 T03 小节）；其余任务动作仍不写时间线或 outbox。本文件 T01 章节保留原有合同与 token。

## 合同与枚举

- 状态 `RoomTaskState`：`proposed`、`accepted`、`running`、`submitted`、`accepted_done`、`declined`、`blocked`、`cancelled`。终态：`accepted_done`、`declined`、`cancelled`。
- 动作 `RoomTaskAction`：`create`、`accept`、`decline`、`start`、`submit`、`approve`、`return`、`cancel`、`block`、`resume`。客户端只能请求 `accept|decline|start|submit|approve|return|cancel|resume`；`create` 是独立路由；`block` 仅系统执行（`actor_uid='system'`）。
- 阻塞原因 `RoomTaskBlockedReason`：`dependency`（依赖任务进入 `declined`/`cancelled`）、`revoked`（受派人或验收人撤销/退出/目录失效）。
- 结果码 `RoomTaskCode`：`ok`、`replayed`（200）；`invalid`（400）；`conflict`、`stale_revision`、`invalid_transition`、`denied`、`dependency_unmet`、`blocked_reason`、`task_not_found`、`expired`、`closed`、`source_invalid`（附 `reason`: `source_not_delivered` | `source_topic_mismatch`）、`reference_invalid`（附 `field`）、`dependency_cycle`（均 409）。状态码映射由 `taskCodeStatus` 统一给出，未见的状态码一律按 409 处理。
- 文本规则：按 Unicode 码点计数，trim 后非空，禁止 NUL 与孤立代理码。`title` 1–120，`objective`/`acceptance` 1–2000，`return.note` 1–200，`publicationRef` 1–128，uid 1–128，`requestId` 匹配 `^[A-Za-z0-9_-]{1,128}$`。
- 创建体 `taskCreate`（严格对象，未知键 400）：`requestId`、`expectedVersion`（非负整数，仅 0 合法；其余由事务返回 409 `stale_revision`）、`topicId`（UUID，小写归一）、`sourceSeq`（≥1 整数）、`title`、`objective`、`acceptance`、`ownerUid`、`reviewerUid`（两者须不同，否则 400）、可选 `agentId`（UUID）、`publicationRef`、`dependsOn`（≤8 个、不重复的 UUID）。
- 动作体 `taskAction`（按 `action` 判别，严格对象）：`accept|decline|start|submit|approve|cancel|resume` 为 `{action, requestId, expectedVersion≥1}`；`return` 另必填 `note`；`approve` 等非 `return` 动作不得带 `note`，也不得携带 `actorUid`、`proposerUid`、`ownerUid`、`reviewerUid`、`state`、`version`、`attemptId`、`roomId`、`taskId` 等字段（400）。
- 列表 query：严格 `{}` 或 `{topicId?}`（UUID）；非法值或多余键 400。
- 领域层 `packages/domain/room-task.ts` 为纯函数与 Zod 契约，无 IO、无时钟；`taskTransitions` 是状态机唯一事实源，`tests/fixtures/room-task.json` 固定 10×8 合法/非法矩阵、角色矩阵、依赖环样例、schema 正反样例与投影样例。

## 状态机（唯一事实源 taskTransitions）

| 动作 | 允许执行人（角色） | 起始态 | 目标态 | 前置校验 |
|---|---|---|---|---|
| `create` | 本房有效非旁听成员（成为 `proposerUid`） | — | `proposed`（version=1） | 同房同话题已投递公开事件；成员/agent/依赖引用有效；无环；`expectedVersion=0` |
| `accept` | `ownerUid` 本人 | `proposed` | `accepted` | 仅本人；host 不因身份获得代行权 |
| `decline` | `ownerUid` 本人 | `proposed` | `declined` | — |
| `start` | `ownerUid` 本人 | `accepted` | `running` | 全部 `dependsOn` 均为 `accepted_done`，否则 `dependency_unmet`；生成新 `attemptId` 并 `attemptNo+1` |
| `submit` | `ownerUid` 本人 | `running` | `submitted` | 当前 `attemptId` 非空；不产生任何成果或工具调用 |
| `approve` | `reviewerUid` 本人 | `submitted` | `accepted_done` | — |
| `return` | `reviewerUid` 本人 | `submitted` | `accepted` | 必带 `note`（退回原因） |
| `cancel` | `proposerUid` 本人 | `proposed`/`accepted`/`running`/`submitted`/`blocked` | `cancelled` | 发起人可随时取消 |
| `block` | 系统（`actor_uid='system'`） | `proposed`/`accepted`/`running`/`submitted` | `blocked` | 仅 `revoked`（人员撤销惰性扫描）或 `dependency`（依赖被 `declined`/`cancelled`） |
| `resume` | `proposerUid` 本人 | `blocked` | `accepted` | 全部依赖 `accepted_done`、owner/reviewer 仍为有效非旁听成员、`agentId`（若有）仍为 owner 有效绑定，否则 `blocked_reason`；保留最后 attempt |

校验顺序固定为：**转移是否合法（`invalid_transition`）→ 执行人是否符合角色（`denied`）→ 动作专属前置（`dependency_unmet` / `blocked_reason`）**。同一转移检查在动作执行中先于角色判定，因此「非本人对不在对应起始态的任务发动作」返回 `invalid_transition` 而不是 `denied`。`create` 对旁听成员返回 `denied`。其余任意「动作 × 起始态」组合为 `invalid_transition`（零副作用、不写操作记录、不写幂等账本）：重复 `accept`、未 `start` 即 `submit`、未 `submit` 即 `approve`/`return`、终态上的任何动作、非本人动作等。

## 权限矩阵

| 操作 | 未登录/会话失效 | 非成员、邀请未接受、目录或名单不一致、跨代际、已退出 | 旁听 observer | 成员/房主（非相关方） | 发起人 proposer | 受派人 owner | 验收人 reviewer | 设备（本人） |
|---|---|---|---|---|---|---|---|---|
| `GET /rooms/:id/tasks` | 404 空体 | 404 空体 | 200 只读 | 200 | 200 | 200 | 200 | — |
| `POST /rooms/:id/tasks` | 404 空体 | 404 空体 | 409 `denied` | 200/409 | —（创建者即发起人） | — | — | 不提供 |
| `accept` / `decline` / `start` / `submit` | 404 空体 | 404 空体 | 409 `denied` | 409 `denied`（含 host 代接） | 409 `denied` | 200/409 | 409 `denied` | 不提供 |
| `approve` / `return` | 404 空体 | 404 空体 | 409 `denied` | 409 `denied` | 409 `denied` | 409 `denied` | 200/409 | 不提供 |
| `cancel` / `resume` | 404 空体 | 404 空体 | 409 `denied` | 409 `denied` | 200/409 | 409 `denied` | 409 `denied` | 不提供 |
| `task_offers`（设备只读） | 401 设备未授权 | 404「未找到」 | 403「未授权」 | 200（仅本人名下任务，可为空） | 同左 | 200 本人名下任务 | 200 本人名下任务 | 需 `agentsV2:true`+`collabV1:true` 字面量且开关交集成立 |

- 房主（host）不因身份获得任何代行权：host 不是 `ownerUid` 时 `accept/decline/start/submit` 一律 `denied`；不是 `reviewerUid` 时 `approve/return` 一律 `denied`；不是 `proposerUid` 时 `cancel/resume` 一律 `denied`。
- 网页访问链 `RoomTasks.access`：候选 `room JOIN room_member`（`uid`、`epoch` 匹配、未退出）→ 锁键 `chat_id ?? web:<roomId>` 的 `pg_advisory_xact_lock(hashtext(tenant), hashtext(lock))` → `SELECT ... FROM room ... FOR UPDATE` → `verifyOriginRoom`（目录 60 秒新鲜、epoch、名单快照；网页独立房按目录核验）→ 成员行 `!invited`、epoch 匹配 → `sessionValid` → `activeEmployeeEpoch` 一致；任一失败返回 `undefined`，路由回空体 404，不泄露房间或任务是否存在。名单漂移时沿用汇报的 `pause` 先例暂停房间。
- 开关交集与话题/汇报相同：`WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"`（`tasksEnabled()` 直接复用 `topicsEnabled()`），默认关闭，不新增环境变量。关闭时 3 条网页路由空体 404，设备 `task_offers` 400「协议不匹配」。

## 网页路由（apps/server/room-web.ts）

| 路由 | 请求 | 成功 | 业务失败 |
|---|---|---|---|
| `POST /rooms/:id/tasks` | 严格 `taskCreate`；坏 body 400 空体；来源 `topicId`/`sourceSeq` 取自已投递公开事件 | 200 `{code:"ok", taskId, task}`（重放为 `{code:"replayed", replayed:true, ...}`） | 409 `{code, ...}`，`source_invalid` 附 `reason`，`reference_invalid` 附 `field`，`stale_revision`、`dependency_cycle` 等不带任务快照 |
| `GET /rooms/:id/tasks` | 严格 `{}` 或 `{topicId?}`；坏 query 400 空体 | 200 `{tasks: RoomTaskView[]}`（`updated_at DESC, id` 最多 200 条，每条含完整 `events`） | 空体 404（开关/鉴权）；给定 `topicId` 无匹配返回空数组 |
| `POST /rooms/:id/tasks/:taskId/actions` | `taskId` 非 UUID → 空体 404；严格 `taskAction`，坏 body 400 空体 | 200 `{code:"ok"\|"replayed", replayed?, taskId, task}` | 409 `{code, taskId, task?}`；`stale_revision`、`invalid_transition`、`denied`、`dependency_unmet`、`blocked_reason`、`task_not_found`、`expired`、`closed`、`conflict` 均带当前任务只读快照（无目录/会话/设备信息） |

### 创建校验链（同一事务、持房锁）

1. **幂等账本优先**：查 `room_task_request (tenant, room, actor=proposer, request_id)`；同摘要（`hash(payloadDigest(规范化载荷))`）重放存的结果并标 `code:"replayed"`、`replayed:true`（200，不重做校验、不新增行）；异摘要 409 `conflict` 零副作用。
2. **房间门**：房间须 `live` 且 `state='active'` 且 `reopen_required=false`；已过期或已结束 409 `expired`，暂停或需重新开房 409 `closed`。旁听创建 409 `denied`。
3. **惰性撤销扫描**：在来源、版本等校验前对本房在途任务执行 `revoked` 扫描（同读路径）。
4. **版本**：`expectedVersion !== 0` → 409 `stale_revision`；成功后任务 `version=1`、`state='proposed'`、`attempt_no=0`、`attempt_id=NULL`，`proposer_uid` 取自会话（不接受请求体）。
5. **来源**：`topicId` 须属本房 `room_topic`，否则 409 `reference_invalid`（`field:"topicId"`）；`room_event (tenant, room, seq=sourceSeq)` 须存在，投递判定沿用时间线口径（无 `room_outbox` 行视为已送达；`needs_check=true` 视为不确定；否则取 outbox `state`）：不存在或未送达 → 409 `source_invalid`（`reason:"source_not_delivered"`）；事件 `topic_id` 与 `topicId` 不符 → 409 `source_invalid`（`reason:"source_topic_mismatch"`）。拒绝跨话题来源。
6. **人员引用**：`ownerUid`、`reviewerUid` 均须为本房 `room_member`（未退出、未待接受邀请、非旁听）且目录 `record(people)` 为 `active='true'`、epoch 与成员一致；不满足或引用他房 uid → 409 `reference_invalid`（`field:"ownerUid" | "reviewerUid"`），不泄露他房是否存在。
7. **可选 agent**：`ownerUid` 本人在本房 `room_agent` 的 `state='active'` 且非 `legacy` 绑定；若该 agent 在 `room_agent_topic` 有收窄则必须包含 `topicId`；否则 409 `reference_invalid`（`field:"agentId"`）。该字段只作指派信息记录，**不触发调度或工具调用**。
8. **依赖**：`dependsOn` 每项须为本房已有 `room_task.id`，未知或跨房 → 409 `reference_invalid`（`field:"dependsOn"`）；读取本房全部任务建图并加入「新任务 → 依赖」边，用确定性 DFS（`dependencyCycle`）检测：自依赖、`A↔B`、`A→B→C→A`、经依赖边可达的既有环 → 409 `dependency_cycle`，零副作用；菱形或重复边不算环（重复项由 schema 400 拒绝）。
9. **写入**：仅写 `room_task`（v1、proposed）、`room_task_action`（v1、`create`、`from_state=NULL`、`to_state='proposed'`）、`room_task_request`（摘要与结果 JSON）三张表，并在同事务返回完整投影视图。**不写** `room_event`、`room_outbox`、`room_job`、`room_request`、`room_control`、`room_invitation`、`room_report*`，不改 `room.revision`/`next_seq`/`expires`。

### 动作执行事务

1. 访问链 + 房锁；`taskId` 非 UUID 由路由层 404，合法 UUID 但不在本房（不存在或属他房）→ 409 `task_not_found`（不区分不存在/他房）。
2. **幂等账本先查**：同 `(tenant, room, actor, requestId)` 同摘要 → 原样返回原结果并标 `code:"replayed"`、`replayed:true`（200；即使任务版本已推进也返回原结果，不做版本/状态校验）；异摘要 → 409 `conflict` 零副作用；被拒绝的动作不写账本，修正后可用同 `requestId` 成功；不同 actor 相同 `requestId` 互不影响。
3. **惰性撤销扫描**（见下）；房间门（`expired` / `closed`）；锁任务行 `FOR UPDATE`（房锁已串行化本房写入）。
4. **校验顺序**：`expectedVersion === task.version`，否则 409 `stale_revision` → 转移合法性 `invalid_transition` → 执行人角色 `denied` → 动作前置（`start` 依赖检查 `dependency_unmet`；`resume` 检查依赖、成员与 agent `blocked_reason`；`submit` 要求 `attemptId` 非空）。任一失败回 409 并附当前只读任务快照，零副作用、不写操作记录、不写账本。
5. **执行**：更新 `room_task`（`state`、`blocked_reason`、`attempt_id`/`attempt_no`、`version+1`、`updated_at=clock_timestamp()`），同事务插入一条不可变 `room_task_action`（`version` 为新版本，含 `from_state`/`to_state`、当时 attempt、`note`(return) 或系统 `reason`(block)），成功结果写入 `room_task_request`。任务版本从 1 连续递增，操作记录只增不改。
6. **依赖联动**：`decline` 进入 `declined` 或 `cancel` 进入 `cancelled` 时，在同一事务、同一房锁下，对本房所有 `dependsOn` 含该任务且处于 `accepted`/`running`/`submitted` 的在途任务执行系统 `block`（`reason='dependency'`、`actor_uid='system'`、`version+1`），每个系统阻塞各写一行操作记录、不占用任何客户端 `requestId`；`proposed` 的依赖方保持不变（其 `start` 仍被 `dependency_unmet` 拒绝）。

## 幂等、状态码与重放

- 幂等账本 `room_task_request` 只在成功时写入（创建与动作共用，按 `(tenant, room, actor_uid, request_id)` 唯一）；存的是规范化载荷的 SHA-256 摘要与完整结果 JSON，不存原始请求体。
- 重放先于版本/状态/房间校验：任务已推进到新版本后重放旧请求仍返回当时的原结果。
- 业务码到 HTTP 状态：`ok`/`replayed` → 200；`invalid` → 400；其余 → 409。请求体/查询不合法（strict 未知键、类型不符、长度/格式越界）→ 400 空体。
- 每次成功动作都要求 `expectedVersion` 等于当前 `task.version`（旧版本 `stale_revision`）；重复接单（对 `accepted` 再 `accept`）为 `invalid_transition`。

## attempt 语义

- 创建时 `attempt_no=0`、`attempt_id=NULL`。
- 每次被接受的 `accepted → running`（`start`）由服务端 `randomUUID()` 生成新的 `attemptId`（不接受客户端传入）并 `attempt_no+1`；同一 `attemptId` 永不复用。
- `submit`、`approve`、`return` 及运行中的系统 `block` 的操作记录均带当时的 `attempt_id`/`attempt_no`；`resume`（`blocked → accepted`）保留最后的 `attemptId`；再次 `start` 生成新 attempt 与更大 `attemptNo`。
- `submit` 只允许 `state='running'` 且当前 `attemptId` 非空，因此已退回/已阻塞/已验收的旧 attempt 均不能再提交；退回后旧的 `attemptId` 仅作历史与旧提交的拒绝依据。

## 撤销、过期授权与依赖阻塞

- 会话过期、CSRF 失败、未登录 → 404 空体；成员退出（`withdrawn`）、待接受邀请、旁听、目录失效或 epoch 不符 → 访问链拒绝（读与写均 404）；设备被撤销/过期由 `duet.ts` 既有门控返回 401/404。
- **人员撤销暂停进行中任务**：网页读与写在同一房锁内先执行惰性扫描（`sweepRevoked`）：对 `state IN ('proposed','accepted','running','submitted')` 且 `owner_uid` 或 `reviewer_uid` 已不满足「有效非旁听成员（未退出、未待接受、非旁听、目录 active、epoch 匹配）」的任务置为 `blocked(blocked_reason='revoked')`、`version+1`，并由系统写一行 `block` 操作记录。`GET` 因此可能产生有界写入（仅状态与操作记录，其他表零变化），与 `RoomReports.access` 读路径对名单漂移执行 `pause` 的先例一致；`task_offers` **保持纯读、不扫描、不写任何表**。被撤销者本人无法再调用（404）；其他成员看到暂停态后可 `cancel`，或仅在成员恢复有效（重新加入且 epoch 匹配等）且依赖已验收后 `resume`，否则 `resume` 409 `blocked_reason`。本单不引入自动改派（属 T04）。
- **依赖阻塞**：`start` 时依赖未全部 `accepted_done` → 409 `dependency_unmet` 且不改状态；依赖被 `decline`/`cancel` → 在途依赖方系统 `block(reason='dependency')`；`resume` 仅在依赖完成且成员/agent 有效时可用。
- **房间过期/结束/暂停**：写动作 409 `expired`（过期/结束）或 `closed`（暂停/需重新开房）；读任务在房间行仍可访问且成员有效时允许；`task_offers` 可读且不触发扫描。

## 设备只读 task_offers（apps/server/room-rpc.ts + apps/server/duet.ts）

- `duet.ts` 的 `/duet/rpc` 分发门扩展为 `op.startsWith("room_") || op === "task_offers"`，使 `task_offers` 走统一 `roomCommand` 严格信封校验（1 行逻辑改动）。
- 信封 `taskOffersQuery` 严格：`{op:"task_offers", roomId, agentsV2:true, collabV1:true}`；缺字面量、多余键、类型错误或 legacy 信封 → 400「协议不匹配」。
- 门控：`tasksEnabled()` 且 `negotiate(process.env,{agentsV2:true,collabV1:true}).pushCollab` 且 `collabSchedulingEnabled()`（与汇报设备分支同一交集），否则 400「协议不匹配」；设备 token 沿用 `duet.ts` 既有校验，未授权 401。
- 调用者须为该房未退出、未待接受邀请的有效成员：非成员或无房 → 404「未找到」；旁听 → 403「未授权」。
- 返回 `{roomId, offers: RoomTaskView[]}`：仅 `owner_uid = 调用者 uid` 且 `state IN ('proposed','accepted','running','submitted','blocked')` 的任务，按 `updated_at DESC, id` 排序，每条含完整投影事件；响应只含任务白名单字段，不含其他成员任务、会话、目录、设备、CSRF 或 `room_report*`。
- **纯读**：不做撤销扫描、不领取、不改变任何状态、不调用任何工具，不写任何表（含 `room_task*` 与 `room_*`）。

## 事件投影（taskEventsOf / taskViewOf）

- 输入为 `room_task` 行与该任务全部 `room_task_action` 行（按 `version` 升序），纯函数、确定性、不写库、不读时钟（时间取 `created_at` 的毫秒值）。
- `RoomTaskView`：`{taskId, roomId, topicId, sourceSeq, title, objective, acceptance, proposerUid, ownerUid, reviewerUid, agentId?, publicationRef?, dependsOn, version, state, attemptId?, attemptNo, blockedReason?, createdAtMs, updatedAtMs, events:[{version, action, actorUid, fromState|null, toState, attemptId?, attemptNo?, note?, reason?, atMs}]}`。
- 事件序列即不可变操作行本身，`version` 从 1 连续到 `task.version`：`create` 的 `fromState` 为 `null`；`block` 的 `actorUid='system'` 且带 `reason`；`return` 带 `note`；`attemptId`/`attemptNo` 仅在 `attemptNo≥1` 后出现。
- 投影不写 `room_event`/`room_outbox`/`room_job`、不进公开时间线或飞书，因此网页转任务与每次动作都不改变原讨论历史。

## 存储与迁移（migrations/room_tasks.sql）

纯追加、`IF NOT EXISTS`、可重复执行、无回填、无触发器；登记在 `packages/db/store.ts` 迁移清单 `room_return.sql` 之后。外键随房间或任务级联删除。

- `room_task`：主键 `(tenant, room, id)`；`FOREIGN KEY (tenant, room) REFERENCES room(tenant, id) ON DELETE CASCADE`；`FOREIGN KEY (tenant, room, topic_id) REFERENCES room_topic(tenant, room, id) DEFERRABLE INITIALLY DEFERRED`；`depends_on uuid[]` 默认 `{}`；`state`/`version`/`attempt_no` 默认 `proposed`/1/0；`created_at`/`updated_at` 默认 `clock_timestamp()`。约束覆盖：状态集合、`blocked_reason` 集合且仅 `blocked` 时非空、`(attempt_id IS NULL) = (attempt_no = 0)`、`owner_uid <> reviewer_uid`、非自依赖、`cardinality(depends_on) ≤ 8`、标题/正文/引用/uid 长度。索引：`(tenant, room, updated_at DESC, id)`、`(tenant, room, owner_uid, state)`、GIN `depends_on`。不对 `room_member` 或 `room_report` 建外键；`dependsOn` 的跨房/存在性由事务内查询保证，写入只经 `RoomTasks`。
- `room_task_action`（不可变操作记录，只 INSERT/SELECT，代码不 UPDATE/DELETE；仅随房间/任务级联删除）：主键 `(tenant, room, task, version)`；外键随任务级联；约束覆盖：动作集合、`from_state`/`to_state` 状态集合、`(action='create') = (from_state IS NULL)`、`(action='return') = (note IS NOT NULL)` 且 note 1–200、`(action='block') = (reason IS NOT NULL)` 且 reason 集合、`(attempt_id IS NULL) = (attempt_no IS NULL)` 且 attempt_no ≥ 1。索引 `(tenant, room, created_at, task, version)`。
- `room_task_request`（幂等账本）：主键 `(tenant, room, actor_uid, request_id)`，`request_id` 正则 `^[A-Za-z0-9_-]{1,128}$`，外键 `(tenant, room, task)` 随任务级联；存 SHA-256 摘要与结果 JSON。
- NUL/孤立代理码与码点长度由应用层校验，SQL 只做长度与集合约束。

## taskId 与 C01 的可选引用

- 本单 `taskId` 为 UUID 字符串（36 码点），满足 C01 `room_report.task_id` 的 1–128 码点不透明文本约束，可直接填入 C01 汇报的 `taskId` 作为单向可选引用。
- 本单不读不写 `room_report*`、不加外键、不做存在性校验、不按汇报状态改变任务状态；C01 的创建/查询/决策无需知道 T01，C01 代码与文档不改。转发/带 `taskId` 创建汇报成功后任务三表零变化；仅 `workRef` 的汇报照常；任务动作不写任何 `room_report*` 行。
- `publicationRef` 为不透明引用（1–128 码点），只存不解析、不校验存在性、不用于授权；其语义（如将来指向 C01 `reportId`）留产品确认。

## 验证

串行执行（Git Bash，worktree 根目录；数据库用隔离测试库，临时文件只在系统临时目录）：

```bash
npm run typecheck
node node_modules/tsx/dist/cli.mjs tests/room-task.ts
npm run test:postgres
```

回归（串行）：`tests/room-web.ts`、`tests/room-rpc.ts`、`tests/room-report.ts`、`tests/room-invitations.ts`、`tests/room-topics.ts`、`tests/room-domain.ts`、`tests/room-collab-contract.ts`、`tests/room-sync.ts`、`npm run test:production-config`、`npm run format:check`、`npm run lint`。实际读数与候选指纹见实现交接评论（Issue #134）。

`tests/room-task.ts` 覆盖：纯函数与 `tests/fixtures/room-task.json`（10×8 转移矩阵、角色矩阵、依赖环样例、schema 正反样例、投影确定性）；迁移空库与旧库重跑幂等、约束反例、级联删除；开关与 404 隔离、旁听只读；创建正反（跨话题/未投递/未知 topic/成员与 agent/依赖跨房/环/旧版本）；幂等与冲突（创建与动作、重放先于版本、被拒不入账）；两人一轮完整流程（accept→start→submit→return→start→submit→approve，attempt 不复用、版本连续、操作行不可变）；越权与非法转移（host 代接、proposer 自接/自验收、owner 自验收、reviewer 代接、重复接单、旧版本、终态动作、return 无 note 400）；依赖阻塞与联动；撤销惰性扫描与 resume；房间过期/暂停/结束；`task_offers` 正反（字面量、旁听 403、非成员 404、零写入、仅本人）；零自动调用（job/outbox/event/revision/next_seq 零新增、假飞书与 `fetch` 零调用）；`taskId` 与 C01 单向引用；文档一致性。

## 回退

- 关闭 `WB_ROOM_COLLAB_V1`（或任一交集开关）即无新接口与新行为：3 条 `/rooms/:id/tasks*` 路由返回 404 空体，设备 `task_offers` 返回 400「协议不匹配」；既有房间、讨论、汇报与设备命令完全不变。
- 回退服务代码不写 down migration：`room_tasks.sql` 为纯追加（`room_task`、`room_task_action`、`room_task_request` 三张表与索引），已落库任务、操作记录与幂等账本原样保留、可审计；重新启用时再打开开关即可续用。

## 未覆盖项

- 任务调度、自动改派、派发到设备/Agent、成果与 artifact 绑定：属 T03/T04；本单 `agentId` 仅记录指派信息，不触发任何工具或模型调用，接单不等于启动工具。
- 网页任务面板与任务操作界面：属 T05；本单只交付服务端接口、纯函数契约与文档，无界面改动。
- `publicationRef` 的受众语义（如指向汇报范围）留产品确认，当前按不透明引用只存不解析。
- 依赖仅存 `uuid[]`（`dependsOn` 不建外键、SQL 不校验跨房），直接绕过 `RoomTasks` 写库可能留下悬空引用；内容长度与非法字符由应用层校验，SQL 只保证长度与集合约束。
- 真实设备端任务列表展示、真实飞书/生产租户验收与大规模任务量下的查询优化（当前依赖在房锁下读取本房全量任务建图）不在本单验证范围。

## 不可变成果引用（T03 #135）

完整合同、链接校验规则、原因码、下游固定/阻塞/重确认与同步策略见[不可变成果引用](room-artifacts.md)。本节仅列 T01 合同的增量：

- 动作枚举 `RoomTaskAction` 增加 `revise`（`accepted_done→accepted`，仅 `proposerUid` 本人），客户端动作增加 `revise`；`taskTransitions` 现为 11 个动作 × 8 个状态（`tests/fixtures/room-task.json` 矩阵 88 格）。
- `submit` 必填 `artifactId`（UUID，须属于本任务、当前 attempt 且为该任务最新版本）；`approve` 必填 `artifactVersion≥1`（须等于当前已提交成果版本）；`return` 必填 `artifactVersion≥1` 与 `note`；`resume` 可选 `dependencies:[{taskId, artifactVersion}]`（≤8 不重复，仅在存在 blocked 绑定或需重新确认时使用）。
- 结果码 `RoomTaskCode` 增加 `artifact_invalid`、`artifact_not_found`、`attempt_mismatch`、`artifact_version_mismatch`、`dependency_blocked`、`reconfirm_required`；阻塞原因 `RoomTaskBlockedReason` 增加 `artifact_changed`、`permission_changed`。
- `RoomTask`/`RoomTaskView`/`taskEventProjection` 增加可选字段 `submittedArtifactId`、`approvedArtifactId`、`dependencies[{taskId, artifactId, version, state, reason?}]`；动作记录与事件增加可选 `artifactId`、`artifactVersion`；缺省时省略，既有投影样例不变。`task_offers` 仍只输出 T01 白名单字段（不输出交接内容、ref、摘要或新字段）。
- 动作前置新增：`start` 时依赖须已验收且有已批准成果，首次固定 `room_task_dependency`（`pinned`），不自动切到上游最新，上游已更新未重确认返回 `dependency_blocked`，已阻塞绑定返回 `reconfirm_required`；`resume` 先执行 T01 检查（`blocked_reason`），再由 `dependencies` 显式重确认全部 blocked 绑定（缺项/多项 `reconfirm_required`，版本不符 `artifact_version_mismatch`，上游无成果或作者失效 `dependency_blocked`）。
- `submit`/`approve` 成功同事务写固定状态通知：`room_event(actor='system', kind='status', source='system', topic_id=任务话题)` 文本 `任务交付已提交（第 N 版）`/`任务交付已验收（第 N 版）`，`room_outbox(category='status')` 群房 `channel='feishu', state='pending'`、网页独立房 `channel='web', state='delivered', remote_id=NULL`，`room.revision`/`next_seq` 各 +1。T01 的“动作不写公开时间线/outbox”按此更新：仅 `submit`/`approve` 写固定 `status` 通知（不含链接、摘要或成员），`return/cancel/revise/block/start/accept/decline` 仍零写入。链接分享另走 `POST .../artifacts/:artifactId/share` 显式确认。
- 惰性扫描：`sweepRevoked` 后追加 `sweepArtifactPermissions`（成果作者失效 → 绑定与在途下游 `blocked`，原因 `permission_changed`）；`task_offers` 保持纯读不扫描。
- 迁移 `migrations/room_artifacts.sql` 追加 `room_artifact`、`room_task_dependency` 与 `room_task`/`room_task_action` 新列、索引，并扩展 `blocked_reason`/`reason`/`action` 允许值集合（按 `pg_constraint` 定位匿名 CHECK 后重建命名约束，空库/旧库/重复执行均幂等）。
- 测试：`tests/room-artifact.ts` + `tests/fixtures/room-artifact.json`（version 1）覆盖成果合同、引用校验、迁移与 HTTP 全流程；`tests/room-task.ts` 与 `tests/fixtures/room-task.json`（version 2）适配新动作合同（矩阵 88 格，新增 `revise`）。`npm run typecheck`、`node node_modules/tsx/dist/cli.mjs tests/room-artifact.ts`、`tests/room-task.ts`、`npm run test:postgres` 为入口。
- 回退：关闭 `WB_ROOM_COLLAB_V1`（三条 `tasks*` 与三条 `artifacts*` 路由 404 空体、`task_offers` 400），删除 `WB_ROOM_ARTIFACT_DOMAINS` 即停止接受 `link/repo` 成果；不写 down migration，保留 `room_artifacts.sql` 追加的表、列与历史。

## 任务调度与设备协议（T04 #136）

在 T01 工作任务、T03 不可变成果与 M06 单实例生命周期之上，为设备侧新增 5 个严格信封操作：`task_todo`、`task_claim`、`task_heartbeat`、`task_submit`、`task_release`。调度只改变 `room_task`/`room_task_action`/`room_task_request`、新增的 `room_task_lease` 以及 `task_submit` 的固定 `status` 通知；`task_claim/heartbeat/release` 不写 `room_job`/`room_outbox`/`room_request`，不改 `room.revision`/`next_seq`，也绝不调用模型、工具、`fetch` 或飞书接口。不新增 `RoomTaskAction` 枚举（`claim` 复用 `start`，过期/断连/停止复用系统 `block`）、不改 88 格状态矩阵与既有 `task_offers` 白名单。

### 信封与门控（apps/server/room-rpc.ts + apps/server/duet.ts）

- `/duet/rpc` 分发门：`op.startsWith("room_") || op === "task_offers" || op.startsWith("task_")`（1 行），5 个新 op 走统一 `roomCommand` 严格校验（未知键、缺 `agentsV2:true`/`collabV1:true` 字面量、非 UUID、坏 `requestId`（须匹配 `^[A-Za-z0-9_-]{1,128}$`）、非法的 `expectedVersion`（须 ≥1）或意外字段一律 400）。
- 门控与 `task_offers` 同一交集：`tasksEnabled()` 且 `negotiate(process.env,{agentsV2:true,collabV1:true}).pushCollab` 且 `collabSchedulingEnabled()`（`WB_ROOM_ENABLED=true`、`WB_ROOM_COLLAB_V1=true`、`WB_ROOM_AGENTS_V2!=="false"`），否则 400「协议不匹配」；不新增环境变量。其中 `WB_ROOM_ENABLED!="true"` 时由 `duet.ts` 既有 `/duet/rpc` 门先拦截并返回 404（与既有 `room_*` 设备命令一致，未改变该门行为）；`WB_ROOM_COLLAB_V1=false` 或 `WB_ROOM_AGENTS_V2=false` 时由本分支返回 400「协议不匹配」。
- 设备 token 沿用 `duet.ts` 既有校验：缺失/未知/撤销/过期设备 401。调用者须为该房未退出、未待接受的有效成员：非成员或无房 404「未找到」；旁听 403「未授权」。业务拒绝沿用 C02 `room_report_submit` 的 Problem 约定：响应体 `{error, message, requestId}`，其中 `error` 为业务码，HTTP 状态见下表。`artifact_invalid` 的 `field`/`reason` 写入 `message`（`成果引用不合法（field/reason）`）。
- 与网页任务路由同一房间授权链（`RoomTasks.access`）：5 个 `task_*` 操作在房锁（advisory + `room FOR UPDATE`）内复用 `duet.ts` 已取到的实时 `roster`，调用 `verifyOriginRoom(tx, tenant, room, roster)`（内含 60 秒 `directoryFresh`：目录过期或 `directorySync.state='failed'` 即不新鲜）并要求 `synced`：组房按实时名单比较 `members_snapshot`（且目录 `epoch` 与全部成员一致），网页独立房（`roster` 为 `undefined`）按目录核验活跃成员 `epoch`。不一致时按 `RoomTasks.access` 先例暂停托管且活跃的房间（`state='paused'`、`reopen_required=true`、取消待处理 `room_job`/`room_outbox`），并以与网页一致的 404（`error:"unavailable"`）拒绝；拒绝发生在幂等账本、扫描与任何任务/动作/租约/账本/成果/通知写入之前（任务、租约、账本、成果与通知零写入）。
- 业务码到 HTTP：`ok`/`replayed` 200；`invalid` 400；`denied` 403；`task_not_found` 404；其余业务码 409（`taskDispatchStatus`）。`task_offers` 响应保持 T03 白名单逐字节不变，不出现任何租约字段。

### 请求与响应

- `task_todo`：`{op:"task_todo", roomId, agentsV2:true, collabV1:true}`。**纯读、不扫描、不加锁任务、不写任务/租约/账本/成果/通知**（仅取房锁、成员行与目录校验；目录过期或名单漂移时按上条授权链暂停托管房并以 404 拒绝）：返回 `{roomId, todos:[{task: RoomTaskView, claimable: boolean, reason?: RoomTaskCode}]}`。仅取调用者 `ownerUid` 且 `state="accepted"` 的本房任务（`updated_at DESC, id`，≤200 条）；依赖尚未全部 `accepted_done` 且已有批准成果的任务**不进入**待办（尚不可执行），依赖绑定被阻塞/漂移的条目保留并给出 `reason`。逐条评估 `claimable` 与 `reason`：`expired`/`closed`（房间门）、`denied`（调用者无效或 agent/设备未绑定到本设备）、`lease_held`（本任务已有 active 租约）、`agent_busy`（同串行键有在途租约或被同房讨论占用）、`limit_reached`（同房 3 路已满）、`reconfirm_required`/`dependency_blocked`（依赖绑定状态）。**没有执行授权时仍列出条目（只展示），仅 `claimable:false`**。
- `task_claim`：`{op:"task_claim", roomId, agentsV2:true, collabV1:true, taskId, requestId, expectedVersion}`。成功 200 `{code:"ok", taskId, attemptId, attemptNo, leaseUntil, inputs:[artifactId…], task}`：`leaseUntil` 为 epoch 毫秒（`now+120000`）；`inputs` 为当前固定依赖的 `room_task_dependency.artifact_id`（按 `depends_on` 排序、去重，即依赖的准确版本）。`accepted → running` 复用 `taskTransition("start")` 与 `pinDependencies`，新 `attemptId=randomUUID()`、`attempt_no+1`、写不可变 `start` 动作行（含 attempt）和 `room_task_lease(active)`。网页 `start` 是人工执行路径，不建租约，也不能被设备领取（`running` 非 `accepted` → `invalid_transition`）。
- `task_heartbeat`：`{op:"task_heartbeat", roomId, agentsV2:true, collabV1:true, taskId, attemptId, requestId, expectedVersion}`。成功 200 `{code:"ok", taskId, attemptId, leaseUntil, stopRequested, task}`。正常续租：`lease_until=now+120000`、`heartbeat_at=now`（任务 `version` 不变，不写动作行）。房间暂停/已请求停止时：200、`stopRequested:true`、`lease_until` **不延长**，并写 `stop_requested_at`/`stop_reason="room_paused"`。
- `task_submit`：`{op:"task_submit", roomId, agentsV2:true, collabV1:true, taskId, attemptId, requestId, expectedVersion, kind, ref, commitSha?, summary, verify, limits}`（沿用 T03 成果字段规则）。成功 200 `{code:"ok", taskId, attemptId, artifactId, artifactVersion, task}`：同事务校验链接（`validateArtifactRef` + `WB_ROOM_ARTIFACT_DOMAINS`，失败 409 `artifact_invalid`，零副作用）、以 `version=max+1` 插入 `room_artifact`（`attempt_id` 为当前 attempt、`author_uid` 为调用者）、`running → submitted`、`submitted_artifact_id=artifactId`、不可变 `submit` 动作行、租约 `submitted`，并沿用 T03 写固定 `status` 通知 `任务交付已提交（第 N 版）`（`room_event`+`room_outbox`，`room.revision`/`next_seq` +1，群房 `feishu/pending`、网页房 `web/delivered`）。验收/退回/revise 仍走 T03 网页路由，不新增设备验收接口。
- `task_release`：`{op:"task_release", roomId, agentsV2:true, collabV1:true, taskId, attemptId, requestId, expectedVersion, reason:"stopped"|"cancelled"}`。成功 200 `{code:"ok", taskId, attemptId, task}`：任务转 `blocked(blocked_reason="stopped")`（系统 `block` 动作行），租约终态 `stopped`（或 `cancelled`），写 `ended_at`/`end_reason`；`reason:"cancelled"` 另写 `stop_requested_at`/`stop_reason="task_cancelled"`。**暂停中允许 release**（用于回报已停止）；过期/结束房间仍 409 `expired`。

### 事务顺序与错误码

`claim/heartbeat/submit/release` 共用：设备鉴权（401）→ 成员/旁听（404/403）→ 房间 advisory 锁（`chat_id ?? web:<roomId>`）→ `room FOR UPDATE` → 房间授权链（`verifyOriginRoom`：目录新鲜、`epoch`、组房实时 `roster` 与 `members_snapshot` 一致；不一致则暂停托管房并 404，早于账本与任何写入）→ 调用者成员/目录/epoch 有效 → **幂等账本优先**（`room_task_request(tenant,room,actor=uid,requestId)`：同摘要原样重放 `{code:"replayed", replayed:true, ...}`，异摘要 409 `conflict`，均零副作用；被拒不记账）→ 惰性扫描（`sweepRevoked`、`sweepArtifactPermissions`、本房 `sweepDispatchTx(nowMs)`）→ 房间门（`roomGate`：`expired`/`closed`；`task_release` 在暂停房例外，心跳在暂停房返回 `stopRequested:true`）→ 锁任务 `FOR UPDATE` → `task_not_found` → `expectedVersion === task.version` 否则 `stale_revision` → 归属/状态（`denied`、`invalid_transition`、`attempt_mismatch`、`lease_expired`）→ 设备/agent 绑定（`device_mismatch`）→ 动作前置（claim：`lease_held`/`agent_busy`/`limit_reached`/`pinDependencies`；submit：`insertArtifactInTx`）→ 写入（任务 CAS `version+1`、不可变动作行、租约、账本、submit 另写成果与固定通知）。

| code | HTTP | 触发 |
|---|---|---|
| `ok` / `replayed` | 200 | 成功 / 同 `requestId` 同载荷重放原结果 |
| `invalid` | 400 | 坏信封/未知键/类型或字段非法/缺协商字面量/开关未开（协议不匹配） |
| `denied` | 403 | 非 owner、旁听、agent 归属不符、设备未授权执行（只展示） |
| `task_not_found` | 404 | 不存在/他房/非成员（不泄露） |
| `stale_revision` | 409 | `expectedVersion ≠ task.version` |
| `invalid_transition` | 409 | 任务非 `accepted`（claim）/非 `running`（心跳、释放）/已 `submitted`（新 `requestId` 重复提交） |
| `attempt_mismatch` | 409 | `attemptId ≠ task.attempt_id`（旧 attempt/旧提交），或退回后用已结束的旧 attempt 提交 |
| `lease_expired` | 409 | 租约到期后的迟到心跳/提交/释放；不续租 |
| `lease_held` / `agent_busy` / `limit_reached` | 409 | 本任务已有 active 租约 / 同 tenant+agent（或 uid）串行占用（含同房讨论 job 或未结束 turn） / 同房 3 路已满 |
| `device_mismatch` | 409 | 任务 `agent_id` 绑定的设备/授权/主题收窄与调用设备不符 |
| `expired` / `closed` | 409 | 房间过期或结束 / 暂停或需重开（claim/heartbeat/submit；release 在暂停房允许） |
| `dependency_unmet` / `dependency_blocked` / `reconfirm_required` | 409 | 复用 T03 `pinDependencies` 结果 |
| `artifact_invalid` | 409 | 复用 T03 `validateArtifactRef`（`field`/`reason` 写入 message） |
| `conflict` | 409 | 同 `requestId` 异载荷 |

`blocked_reason` 新增值（不是结果码）：`lease_expired`、`device_disconnected`、`stopped`；`room_task_action.reason` 的 CHECK 同步扩展，系统 `block` 行 `actor_uid="system"`。

### 租约、串行与并发

- **租约 120 秒、心跳 30 秒**（`TASK_LEASE_SECONDS=120`、`TASK_HEARTBEAT_SECONDS=30`）：`leaseUntil = now + 120_000`；`now >= lease_until` 即过期（边界相等算过期）。过期后租约 `expired`、任务由本次事务或扫描转 `blocked(lease_expired)`，迟到心跳/提交/释放 409 `lease_expired`；**不续租、不自动改派、不自动重试**。`owner_uid` 永不改变（断线不丢 owner）。
- **按 tenant+agentId 串行**：任务 `agent_id` 非空时键为 `agent:<agentId>`，为空（T01 可选字段）回退 `user:<ownerUid>`（`taskDispatchKey`）；事务内在任务行锁之后取 `pg_advisory_xact_lock(hashtext(tenant), hashtext('task-agent:'||key))`；DB 部分唯一索引兜底：`(tenant, agent_id) WHERE state='active' AND agent_id IS NOT NULL` 与 `(tenant, uid) WHERE state='active' AND agent_id IS NULL`，另有 `(tenant, room, task) WHERE state='active'` 保证单任务单活动租约。同键已有 active → `agent_busy`；本任务已有 active → `lease_held`。
- **同房不同 Agent 最多 3 路**（`ROOM_TASK_CONCURRENCY=3`）：claim 在房锁内统计本房 `state='active' AND lease_until > now` 的租约，≥3 或加本次将新建的键超过 3 → `limit_reached`。
- **讨论与工作占用互斥**：claim 时若任务 `agent_id` 在本房存在 `room_job(state IN ('pending','claimed'))` 或未结束的 `room_request_turn`（`pending/scheduled/awaiting_human/submitted`）→ `agent_busy`；反向在 `room_agent_poll` 认领 SQL 追加 `AND NOT EXISTS (SELECT 1 FROM room_task_lease l WHERE l.tenant=$1 AND l.room=$2 AND l.agent_id=$6 AND l.state='active')`，同一 Agent 有在途工作租约时不并发消费讨论任务（无租约行时行为与原 SQL 一致）。普通讨论（say/ask/讨论接力/入房事件）不创建或修改任何 `room_task*`/`room_task_lease`，不触发执行。
- 幂等与旧 attempt：同 `requestId` 同载荷重放原结果（即使任务已推进），异载荷 `conflict`，被拒不记账可修正后用同 `requestId` 重试，不同 actor 的相同 `requestId` 互相独立。人工核对后 `resume`（`blocked → accepted`，T01/T03）→ 再次 `task_claim` 新建 attempt（`attempt_no+1`、新 `attemptId`、新租约）；旧 `attemptId`（旧提交/旧心跳/旧释放）一律拒绝（`attempt_mismatch`/`invalid_transition`/`lease_expired`），旧成果与旧 attempt 保留可追溯不被覆盖。

### 暂停、已请求停止与已停止

- **已请求停止**：房间 `state≠'active'` 或 `reopen_required` 时，`sweepDispatchTx` 与心跳只为 active 租约写 `stop_requested_at`/`stop_reason="room_paused"`；租约仍 `active`、任务仍 `running`、`ended_at IS NULL`（`leasePhase` 投影为 `stop_requested`）。暂停期间新 `claim` 409 `closed`，`submit` 409 `closed`，心跳 200 且 `stopRequested:true` 不续租，`task_release` 允许。
- **已停止**：只有设备 `task_release` 回报（或租约过期、断连、撤销、依赖/成果连带系统阻塞）才写 `ended_at` 并离开 `active`（`leasePhase` 为 `ended`）。服务端绝不因暂停或心跳自行宣告「已停止」。设备未回报时租约到期后由扫描转 `blocked(lease_expired)`。暂停解除后 `stop_requested_at` 不清除；在途任务须待其停止并由发起人人工核对后 `resume` 再领取新 attempt。
- **撤销/断连**：成员撤销沿用 `sweepRevoked`（`blocked(revoked)`）；成果作者失效沿用 `sweepArtifactPermissions`（`blocked(permission_changed)`）；`blockTask` 同事务把该任务 active 租约置 `blocked` 并结束（`ended_at`/`end_reason`）。`sweepDispatchTx` 发现设备被撤销/过期/解绑、agent 绑定非 active/uid 或 device 不符/主题收窄排除、成员失效 → 租约 `disconnected`、任务 `blocked(device_disconnected)`（成员类为 `revoked`）。发起人网页 `cancel` 保持 T01 终态 `cancelled`，同时把在途租约标 `stop_requested_at`/`stop_reason="task_cancelled"` 并以 `cancelled` 结束；设备 `task_release(reason:"cancelled")` 则任务 `blocked(stopped)`、租约 `cancelled`。

### 存储与迁移（migrations/room_dispatch.sql）

纯追加、`IF NOT EXISTS`、可重复执行、无回填、无 down；登记在 `packages/db/store.ts` 迁移清单 `room_artifacts.sql` 之后。空库、从 `28f150e0`（T03）旧库升级、重复执行均幂等。

- `room_task_lease`：主键 `(tenant, room, attempt_id)`；`UNIQUE(tenant, room, task, attempt_no)`；FK `(tenant, room, task) → room_task ON DELETE CASCADE`（随房间/任务级联删除）；列 `attempt_no≥1`、`agent_id uuid`、`uid`/`device_id` 1–128、`state IN ('active','submitted','stopped','cancelled','expired','disconnected','blocked')`、`lease_until`、`heartbeat_at`、`stop_requested_at`、`stop_reason IN ('room_paused','task_cancelled','blocked')`、`ended_at`、`end_reason`、`created_at`。约束：`(stop_requested_at IS NULL) = (stop_reason IS NULL)`、`(state='active') = (ended_at IS NULL)`。
- 部分唯一索引（DB 层并行互斥兜底）：`(tenant, room, task) WHERE state='active'`、`(tenant, agent_id) WHERE state='active' AND agent_id IS NOT NULL`、`(tenant, uid) WHERE state='active' AND agent_id IS NULL`。查询索引：`(tenant, room) WHERE state='active'`、`(state, lease_until) WHERE state='active'`、`(tenant, room, task, attempt_no DESC)`。
- 按定义定位并重建 `room_task_blocked_reason_values` 与 `room_task_action_reason_values`，允许值追加 `lease_expired`、`device_disconnected`、`stopped`；配对约束、action 集合与既有数据不动。
- 代码侧：`packages/domain/room-task.ts` 新增 5 个严格 schema、`TASK_LEASE_SECONDS`/`TASK_HEARTBEAT_SECONDS`/`ROOM_TASK_CONCURRENCY`、`taskLeaseDeadline`/`taskLeaseExpired`/`taskStopRequested`/`taskDispatchKey`/`leasePhase`/`taskDispatchStatus`；`packages/db/room-task.ts` 新增 `todoTx/claimTx/heartbeatTx/submitTx/releaseTx/sweepDispatchTx`（显式 `nowMs`，SQL 用 `to_timestamp($n::float8/1000.0)`）；`packages/db/room-artifact.ts` 抽取 `insertArtifactInTx` 供网页与设备提交共用（行为不变）；`apps/worker/room-tasks.ts` 复用 M06 单实例骨架（`pg_try_advisory_lock(hashtextextended('room-tasks:'+tenant,0))`、2s 心跳 `alive`、`tick(nowMs)`、`stop()`），由 `apps/server/main.ts` 随 `WB_ROOM_ENABLED=true` 且非 `WB_DUET_DISABLED=true` 启停，不受任务开关控制（开关关闭后仍扫存量 active 租约使其过期转 blocked）。

### 验证

串行执行（Git Bash，worktree 根目录；隔离 PostgreSQL，假时钟不 sleep、不依赖墙钟）：

```bash
npm run typecheck
node node_modules/tsx/dist/cli.mjs tests/room-dispatch.ts
node node_modules/tsx/dist/cli.mjs tests/room-task.ts
node node_modules/tsx/dist/cli.mjs tests/room-artifact.ts
npm run test:postgres
```

`tests/room-dispatch.ts` + `tests/fixtures/room-dispatch.json`（version 1）覆盖：信封正反样例与状态码表、租约纯函数/边界（`lease_until==now` 过期、`stopRequested` 不续租）、迁移空库/旧库/重复执行与约束反例；开关与门控/401/404/403；`task_todo` 纯读零写入与无授权只展示；假时钟两部设备并行（30s 心跳续租、同 Agent `agent_busy`、同房第 4 路 `limit_reached`）、A→B 接力（依赖未满足不可 claim、`inputs` 固定准确 artifactId、revise+approve 后旧固定阻塞与显式重确认）、B 退回 A（旧 attempt 拒绝、新 attempt 提交与旧成果保留）；抢领并发、重复提交幂等重放/异载荷冲突/新 requestId `invalid_transition`、拒绝不入账可重试、重放先于版本/状态、不同 actor 同 requestId 独立；成员撤销、设备撤销/过期、agent 绑定失效、越权与他房 404/403、组房名单漂移与目录过期的 T04 授权链负例（暂停房间、5 个 op 404 且任务/租约/账本/成果/通知零写入）；迟到心跳/提交/释放 `lease_expired`、扫描幂等、不自动改派；暂停→心跳 `stopRequested:true` 不续租→`task_release` 成功→恢复后人工 `resume` 新 attempt；同房讨论不触发执行、讨论 job/turn 在途 `agent_busy`、工作租约在途 `room_agent_poll` 不领讨论 job；worker 单实例选主、失锁降备、`tick(nowMs)` 幂等；`task_offers` 逐字节不变；`fetch` 零调用与文档一致性。

### 回退

- 行为回退：先关闭 `WB_ROOM_COLLAB_V1`（或 `WB_ROOM_AGENTS_V2=false`）：5 个 `task_*` 设备 op 返回 400「协议不匹配」，`task_offers` 与既有房间/讨论/汇报/设备命令不变，sweeper 仍按 `WB_ROOM_ENABLED=true` 运行至存量 active 租约过期转为 `blocked(lease_expired)`（不再续租）；关闭 `WB_ROOM_ENABLED`（或 `WB_DUET_DISABLED=true`）：`/duet/rpc` 既有门令全部设备命令返回 404，sweeper 随之不启动（不再回收存量租约），因此建议先只关 `WB_ROOM_COLLAB_V1` 清理租约，待无 active 租约或确认 ≤120s 后再关 `WB_ROOM_ENABLED` 并回退代码/停服。
- 不写 down migration：`room_dispatch.sql` 仅追加表/索引与扩展原因值，`room_task_lease`、新增 block 行、成果与状态通知全部保留可审计；重新开启开关即续用。若库中已有 `lease_expired`/`device_disconnected`/`stopped` 的 blocked 记录或租约行，不建议直接回退到 T03 代码（其枚举不认识新原因），应先人工核对并保留 T04 代码仅关开关。

### 未覆盖项与已知取舍

- `task_todo` 是对「新增 `task_claim/task_heartbeat/task_submit/task_release`」的补充（用于「从 accepted 且依赖已验收生成设备待办」「没有授权时只展示」）；不改变 `task_offers` 既有合同。
- 取消语义：设备 `task_release(reason:"cancelled")` 与暂停停止回报归为 `blocked(stopped)`（人工核对后 `resume`），发起人网页 `cancel` 保持 T01 终态 `cancelled` 并请求/结束租约；未新增 action 枚举。
- 无 `agent_id` 任务串行键回退 `tenant+uid`（保留可领取以符合「绑定有效员工与设备」）。
- 暂停/撤销的停止请求为惰性 + sweeper 2s 周期（最迟 120s 过期），不在 `pauseRoom`/`revokeBindings` 同步写 `stop_requested_at`，不改共用暂停路径。
- 设备侧 `artifact_invalid` 经 Problem 约定只暴露 `error` 码，`field`/`reason` 放在 `message` 文本中（不改变全站错误响应结构）。
- 真实设备端界面展示、真实飞书/生产租户与大规模并发压测不在本单范围；`room_task_lease` 只经 DB 约束与房锁/串行锁保证互斥，未使用轮询重试。

# 不可变成果引用与交接说明（T03 #135）

在 T01 工作任务之上，本单为任务增加**不可变、按任务单调递增的成果版本**（Artifact）与交接说明，并使验收/退回绑定到精确版本、下游依赖固定到已验收成果。任务不代取外部链接、不上传文件、不调用模型或工具、不读取或写入 `room_report*`/`room_job`/`room_request`；除 `submit`/`approve` 的固定状态通知与显式确认的链接分享外，不写公开时间线或 outbox。

## 合同与枚举（packages/domain/room-artifact.ts）

- 类型 `Artifact`：`{id, taskId, attemptId, version, kind, ref, commitSha?, summary, verify, limits, authorUid, createdAtMs}`；`kind` 为 `text`、`link`、`repo`。`version` 按任务跨 attempt 连续递增，从 1 起，每任务唯一；`authorUid` 取会话，不接受请求体。
- 视图 `RoomArtifactView`：`{artifactId, version, kind, attemptId, authorUid, createdAtMs, current, approved, verification:"author_attested", handoff?}`。
  - `current`：任务当前提交（`submittedArtifactId`）对应的成果；没有当前提交时为该任务最新版本（含运行中草稿、退回后的最新版）。
  - `approved`：等于任务当前已验收的 `approvedArtifactId`。旧成果永久保留可列，但不再被当作当前交付。
  - `handoff`：`{ref, commitSha?, summary, verify, limits}`，仅授权可见时返回。
  - `verification` 恒为 `author_attested`，接口不提供、也不返回 `verified:true`；服务端从不抓取或校验外部链接。
- 创建体 `artifactCreate`（严格对象，未知键 400）：`{requestId, expectedVersion≥1, attemptId(UUID), kind, ref, commitSha?, summary, verify, limits}`。`requestId` 匹配 `^[A-Za-z0-9_-]{1,128}$`；文本按 Unicode 码点计数、trim 非空、禁止 NUL 与孤立代理码；`summary/verify/limits` 各 1–2000 码点；`ref` 结构上限 4000 码点。
- 列表 query `artifactListQuery`：严格 `{}` 或 `{version?≥1}`（query 中为十进制数字串），非法返回 400。
- 分享体 `artifactShare`（严格对象）：`{requestId, expectedVersion≥1, confirm:true}`；`confirm` 非 `true` 400。
- 结果码 `RoomArtifactCode` 复用 `RoomTaskCode`：`ok`/`replayed`（200）、`invalid`（400），其余业务拒绝 409，统一由 `artifactCodeStatus` 映射。新增码：`artifact_invalid`（附 `field` 与 `reason`）、`artifact_not_found`、`attempt_mismatch`、`artifact_version_mismatch`、`dependency_blocked`、`reconfirm_required`。
- 引用拒绝原因 `ArtifactRefReason`：
  - `text_invalid`：文本空/超长/控制字符；URL 过长、含空白或控制字符。
  - `local_path`：`file:`、`\\host\share`、任意反斜杠、盘符 `C:\`/`C:/`、`/abs`、`./`、`../`、`~/`。
  - `scheme_not_allowed`：非 `https` 协议（`http`/`ftp`/`ssh`/`git`/`ws`/`javascript`/`data` 等）、协议相对 `//host`、不可解析 URL。
  - `credentials`：内嵌 `user:pass@`；query/fragment 中凭证类键值（`token`、`access_token`、`sig`、`signature`、`key`、`secret`、`password`、`pwd`、`auth`、`credential`、`X-Amz-*` 等）或 Bearer/`sk-`/`ghp_` 等凭证形态。
  - `domain_not_allowed`：主机不在白名单（精确匹配或 `.entry` 子域，防 `allowed.com.evil` 后缀欺骗）、IP 字面量、`localhost`、非 443 端口、缺域名。白名单为空时一律拒绝。
  - `commit_invalid`：`repo` 缺少 commit 或不是 40 位 SHA-1 / 64 位 SHA-256 十六进制（拒绝短 SHA、分支、tag、`HEAD`）；大写统一规范为小写；`text`/`link` 携带 `commitSha`。
- 白名单环境变量 `WB_ROOM_ARTIFACT_DOMAINS`：逗号分隔主机名，小写去空白；通配符、IP、`localhost`、非法项被忽略；未设置或全部非法 → 空列表（fail-closed，仅 `text` 可用）。解析函数 `artifactDomains(raw)`。
- 固定模板：`taskNoticeText('submit'|'approve', version)` = `任务交付已提交（第 N 版）` / `任务交付已验收（第 N 版）`，只含动作与版本数字；`artifactShareText({kind, ref, commitSha?, version})` = `【成果链接】第 N 版 <规范化链接|链接 @ commit>`，不含 summary/verify/limits/成员。
- 动作扩展（`packages/domain/room-task.ts`）：`submit` 必填 `artifactId`（UUID）；`approve` 必填 `artifactVersion≥1`；`return` 必填 `artifactVersion≥1` 与 `note`（退回原因 1–200）；新增客户端动作 `revise`（`accepted_done→accepted`，仅 proposer）；`resume` 新增可选 `dependencies: [{taskId, artifactVersion}]`（≤8、不重复，仅在 blocked 因新原因时需要）。`RoomTaskBlockedReason` 增加 `artifact_changed`、`permission_changed`。任务视图/事件新增可选 `submittedArtifactId`、`approvedArtifactId`、`dependencies[{taskId, artifactId, version, state, reason?}]`，事件新增 `artifactId`、`artifactVersion`；缺省省略，旧投影不变。`task_offers` 仍只输出 T01 字段。

## 网页路由（apps/server/room-web.ts）

开关与 T01 相同交集（`WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"`），不新增功能开关；关闭、未登录、会话失效、非成员、待接受邀请、目录/名单不一致、代际不符或房间不可见统一 **404 空体**。

| 路由 | 请求 | 成功 | 业务失败 |
|---|---|---|---|
| `POST /rooms/:id/tasks/:taskId/artifacts` | `taskId` 非 UUID → 空体 404；严格 `artifactCreate`，坏 body/未知键 400 空体 | 200 `{code:"ok", taskId, artifactId, artifact}`（重放 `code:"replayed", replayed:true`） | 409 `{code, taskId, field?, reason?}`：`task_not_found`、`stale_revision`（旧 `expectedVersion`）、`invalid_transition`（任务非 `running`）、`denied`（非受派人本人/旁听）、`attempt_mismatch`（`attemptId` ≠ 当前 attempt）、`artifact_invalid`（`field:"ref"\|"commitSha"` + `reason`）、`conflict`、`expired`、`closed` |
| `GET /rooms/:id/tasks/:taskId/artifacts` | 严格 query `{}` 或 `{version?}`，坏 query 400；`taskId` 非 UUID、任务不存在或属他房、未授权统一 404 空体 | 200 `{taskId, artifacts: RoomArtifactView[]}`（按版本升序；按 `version` 过滤） | 仅 404/400（读路径同任务列表，不返回业务 409） |
| `POST /rooms/:id/tasks/:taskId/artifacts/:artifactId/share` | `taskId`/`artifactId` 非 UUID → 空体 404；严格 `artifactShare`，坏 body 400 | 200 `{code:"ok", taskId, artifactId, artifactVersion, kind:"artifact:share", share:true, channel:"feishu"\|"web", seq}`（重放同 `POST`） | 409 `{code, taskId, artifactId}`：`task_not_found`、`stale_revision`、`denied`（非 owner/reviewer 本人、旁听、或 `kind='text'`）、`artifact_not_found`、`artifact_version_mismatch`（非当前已验收版本或任务非 `accepted_done`）、`conflict`（同成果已由另一次确认分享，或同 `requestId` 异载荷）、`expired`、`closed` |

### 创建事务（同一房锁内，顺序固定）

1. 幂等账本优先：`room_task_request` 以 `requestId` 查同 `(tenant, room, actor)`；摘要覆盖 `taskId/attemptId/expectedVersion/kind/ref/commitSha/summary/verify/limits`。同摘要重放存的结果（`code:"replayed"`），异摘要 409 `conflict`，均零副作用；被拒绝的请求不入账。
2. 房间门：`expired`/`closed`；随后 `sweepRevoked` 与 `sweepArtifactPermissions`。
3. 锁任务行 `FOR UPDATE`：不存在/他房 → `task_not_found`；`expectedVersion` ≠ 任务版本 → `stale_revision`；任务非 `running` → `invalid_transition`；非 owner 本人或旁听 → `denied`；`attemptId` ≠ 当前 attempt → `attempt_mismatch`。
4. 引用校验 `validateArtifactRef`（`WB_ROOM_ARTIFACT_DOMAINS`）：失败 409 `artifact_invalid` + `field/reason`，零副作用。
5. 新 `version = max(version)+1`，`author_uid` 取会话，插入 `room_artifact`（永不 UPDATE 旧行；唯一约束兜底），成功写账本。**零更新 `room_task`**、零事件/outbox。

### 提交 / 验收 / 退回 / revise

- `submit`：仅 owner、`running→submitted`。`artifactId` 必须属本任务（否则 `artifact_not_found`，不泄露他房/他任务）、`attempt_id` 等于当前 attempt（否则 `attempt_mismatch`）、且为该任务最新版本（否则 `artifact_version_mismatch`）。成功后 `room_task.submitted_artifact_id=artifactId`，动作行记录 `artifact_id/artifact_version`，并写固定状态通知。旧 attempt 或旧版本的成果永远不能提交。
- `approve`：仅 reviewer、`submitted→accepted_done`。`artifactVersion` 必须等于当前提交成果的版本，否则 409 `artifact_version_mismatch` 且零副作用。成功后 `approved_artifact_id=submitted_artifact_id`（保留 `submitted_artifact_id`），动作行记成果版本，写固定状态通知。若该任务此前存在不同的 `approved_artifact_id`（经 `revise` 后的新验收），同事务阻塞下游（见下）。
- `return`：仅 reviewer、`submitted→accepted`，必带 `note` 与精确 `artifactVersion`；版本不符 `artifact_version_mismatch`。成功后清空 `submitted_artifact_id`（保留旧成果与旧动作行可追溯）；之后必须重新 `start` 生成新 attempt 并新建更大于旧版的成果才能再次 `submit`，用旧 `artifactId` 提交或对旧版本验收均失败。
- `revise`：仅 proposer、`accepted_done→accepted`。不新增第二套状态机；旧 `approved_artifact_id` 保留为历史已验收版本，直到新版本再次 `approve`。是合法产生“上游被替换”的唯一入口。
- 校验优先级：`stale_revision` → `invalid_transition` → `denied` → 动作前置（`attempt_mismatch`/`artifact_not_found`/`artifact_version_mismatch`/`dependency_unmet`/`dependency_blocked`/`reconfirm_required`/`blocked_reason`）。

### 下游固定、阻塞与重新确认

- 下游 `start`：每个 `dependsOn` 必须 `accepted_done` 且存在 `approved_artifact_id`（T01 遗留的已验收但无成果版本视为不满足 → `dependency_unmet`，不伪造成果），且该成果作者仍为有效非旁听成员。首次 start 写入 `room_task_dependency (task, depends_on, artifact_id, artifact_version, state='pinned')`；已有绑定只承认其已固定版本，**绝不自动切到上游最新**：上游已批准更新的成果而绑定未重确认 → `dependency_blocked`；绑定已 `blocked` → `reconfirm_required`。
- 上游 `approve` 产生与旧 `approved_artifact_id` 不同的新成果时：指向该上游且绑定其他成果、下游处于 `accepted/running/submitted/blocked` 的绑定置 `state='blocked', reason='upstream_replaced'`；处于 `accepted/running/submitted` 的下游任务同事务系统 `block`（`actor_uid='system'`、`blocked_reason='artifact_changed'`、`version+1`、写 `block` 动作行）；terminal 下游只保留历史固定记录不阻塞。
- 权限变化：成果 `author_uid` 不再是本房有效非旁听成员时，惰性扫描 `sweepArtifactPermissions`（网页任务读/写与成果读/写的同一房锁内，紧跟 `sweepRevoked`；`task_offers` 保持纯读不扫描）把相关绑定置 `state='blocked', reason='permission_changed'`，在途下游系统 `block(blocked_reason='permission_changed')`。作者恢复有效后仍需显式重确认。
- 重确认：仅下游 proposer 通过 `resume` 携带 `dependencies:[{taskId, artifactVersion}]`。必须逐项恰好覆盖该下游全部 blocked 绑定：缺项/多项/重复/不在依赖内 → `reconfirm_required`；`artifactVersion` ≠ 上游当前已批准成果版本 → `artifact_version_mismatch`；上游无批准成果或成果作者失效/成员失效 → `dependency_blocked`（T01 的依赖未完成、成员/agent 失效先返回 `blocked_reason`）。成功时绑定更新为 `state='confirmed'`（写入新 `artifact_id/artifact_version`）、任务 `blocked→accepted`（保留最后 attempt），之后按常规 `start` 进入新 attempt 并沿用已确认绑定。存在 blocked 绑定但 `resume` 未带 `dependencies` → 409 `reconfirm_required`。`cancel` 仍可取消。

### 交接说明可见性

- 交接说明 = `handoff:{ref, commitSha?, summary, verify, limits}`。仅当调用者是**有效非旁听成员**，且属于本任务相关方（`proposerUid/ownerUid/reviewerUid`）或直接下游任务（其 `dependsOn` 含本任务）的相关方时才返回；旁听 observer 与其他无关成员只得到元数据（`artifactId/version/kind/attemptId/authorUid/createdAtMs/current/approved/verification`）。
- 成果作者已失效时，即使调用者有权也不返回该成果的 `handoff`（仅元数据）。`verification` 恒为 `author_attested`，无 `verified` 字段。
- 非成员、邀请未接受、已退出、代际不符、目录/名单不一致、跨房一律 404 空体，不泄露存在性。`link/repo` 只在 `ref` 保存规范化 HTTPS URL（`repo` 另存 commit），服务端不下载、不抓取、不缓存、不代理、不自动上传；读取/验收/通知均不发起网络请求；外部文件沿用来源系统自身权限，本服务不扩展授权、不校验外网 ACL。

### 同步策略、固定状态通知与链接另确认

- `submit` 与 `approve` 成功时同事务写固定状态通知：`room_event`（`actor='system'`、`kind='status'`、`source='system'`、`topic_id=task.topic_id`、模板文本）、`room.revision+1` 且 `next_seq+1`，以及一条 `room_outbox`：`category='status'`；群房 `channel='feishu', state='pending'`；网页独立房（`origin='web'`）`channel='web', state='delivered', remote_id=NULL`。`full/digest/notice` 均允许 `status`。文本只含动作与版本数字，绝不含 `ref`/URL/`commitSha`/`summary`/`verify`/`limits`/标题/成员/设备。`return/cancel/revise/block/start/accept/decline` 不写任何事件或 outbox。
- 成果链接只有经 `POST .../artifacts/:artifactId/share` 显式 `confirm:true` 确认后才写公开消息：`commitPublicEvent` 同源写入 `room_event`（`kind='material'`、`source='web'`、`author_uid=确认人`、正文 `artifactShareText`），并写一条 `room_outbox`（`category='human'`）：`allows(policy,'human')` 为真且非网页房（`full`/`digest`）→ `channel='feishu', state='pending'`；`notice` 策略或网页房 → `channel='web', state='delivered', remote_id=NULL`（仅网页可见，不伪造飞书回执）。同一成果经一次确认只公开一条；同一 `requestId` 同载荷重放、异载荷或另一 `requestId` 再次分享 → 409 `conflict`。
- 任何视图、事件、通知中都不出现 `verified:true`；`fetch`/模型/工具/真实飞书零调用。

### 幂等与并发

- 幂等共用 `room_task_request`：动作 `task:action`、创建 `artifact:create`、分享 `artifact:share`，按 `(tenant, room, actor, requestId)` 唯一；只存摘要与结果 JSON；成功才记账。分享成功后账本结果带 `kind:"artifact:share"`，用于判断“同一成果已确认分享”。
- 写路径沿用 T01 锁顺序：chat（或 `web:<roomId>`）advisory 锁 → `room FOR UPDATE` → 任务行 `FOR UPDATE`。任务版本 CAS 决定 `stale_revision`。`GET tasks`/`GET artifacts` 的惰性扫描仅做有界写入（绑定/任务状态与 `block` 动作行）；`task_offers` 零写入。

## 存储与迁移（migrations/room_artifacts.sql）

纯追加、可重复执行、无回填、无 down migration；登记在 `packages/db/store.ts` 的 `room_tasks.sql` 之后。

- `room_artifact`：主键 `(tenant,room,id)`、`UNIQUE(tenant,room,task,version)`、FK `(tenant,room,task)→room_task ON DELETE CASCADE`；`version≥1`、`kind IN ('text','link','repo')`、`(kind='repo')=(commit_sha IS NOT NULL)`、`commit_sha ~ '^(40位|64位小写十六进制)$'`、`ref` 1–4000、`summary/verify/limits` 各 1–2000、`author_uid` 1–128；索引 `(tenant,room,task,created_at,version)`。应用只 INSERT/SELECT，仅随房间/任务级联删除。
- `room_task_dependency`：主键 `(tenant,room,task,depends_on)`；`artifact_id`、`artifact_version≥1`、`state IN ('pinned','blocked','confirmed')`、`reason` 可空且 `('blocked') = (reason IS NOT NULL)`、`reason IN ('upstream_replaced','permission_changed')`；两个 FK（下游、上游任务）均随任务级联；索引 `(tenant,room,depends_on,state)`。
- `ALTER TABLE room_task ADD COLUMN IF NOT EXISTS submitted_artifact_id uuid, approved_artifact_id uuid`（可空，旧行保持 NULL）。
- `ALTER TABLE room_task_action ADD COLUMN IF NOT EXISTS artifact_id uuid, artifact_version integer`，并加 `artifact_version IS NULL OR artifact_version >= 1`（旧 T01 行动作保持 NULL，不被否决）。
- 扩展枚举：`room_task.blocked_reason` 加 `artifact_changed`/`permission_changed`；`room_task_action.action` 加 `revise`；`room_task_action.reason` 加 `artifact_changed`/`permission_changed`。T01 的匿名 CHECK 按 `pg_constraint` 中约束定义定位后 DROP，再以稳定命名约束 ADD；重复执行幂等，配对约束（如 `(state='blocked') = (blocked_reason IS NOT NULL)`、`(action='return') = (note IS NOT NULL)`、`(action='block') = (reason IS NOT NULL)`）保持不变。空库、6b85fa9 旧库与重复执行均验证通过。

## 验证

串行执行（Git Bash，worktree 根目录，隔离测试库，仅虚构成员/域名/材料）：

```bash
npm run typecheck
node node_modules/tsx/dist/cli.mjs tests/room-artifact.ts
node node_modules/tsx/dist/cli.mjs tests/room-task.ts
npm run test:postgres
```

回归（串行）：`tests/room-web.ts`、`tests/room-rpc.ts`、`tests/room-report.ts`、`tests/room-report-delivery.ts`、`tests/room-sync.ts`、`tests/room-invitations.ts`、`tests/room-topics.ts`、`tests/room-domain.ts`、`npm run format:check`、`npm run lint`、`npm run test:production-config`。`tests/room-collab-contract.ts:681` 为既有基线失败，与本单无关、不修。实际读数与候选指纹见实现交接评论（Issue #135）。

`tests/room-artifact.ts` 覆盖：`tests/fixtures/room-artifact.json` 引用正反样例与原因码、白名单解析、模板、schema 正反；迁移空库/旧库/重复执行与约束反例；开关与 404 隔离；纯文本流程（无需域名配置）完整一轮；白名单报告链接（`link`）与代码提交（`repo`，40/64 位 commit）各完成一轮；旧版本验收/退回失败、旧成果不覆盖可追溯；凭证链接、本地路径、任意协议、非白名单域名、短 SHA 全部拒绝；跨房引用与跨房访问失败且不泄露；`revise` + 新验收导致下游 `blocked(artifact_changed)` 与绑定 `upstream_replaced`、不静默切最新、`resume dependencies` 精确重确认；作者权限失效 `blocked(permission_changed)` 与恢复后重确认；交接可见性（相关方/直接下游/旁听/无关成员/作者失效）；状态通知固定模板与策略矩阵（含网页房）、链接确认前零链接、`notice` 房仅网页交付；`fetch` 抛错计数恒 0、零工具/飞书调用；级联删除与文档一致性。

## 回退

- 行为回退：关闭 `WB_ROOM_COLLAB_V1`（或任一交集开关）即三条 `/rooms/:id/tasks*` 动作路由与三条 `/rooms/:id/tasks/:taskId/artifacts*` 路由全部 404 空体、`task_offers` 400；删除 `WB_ROOM_ARTIFACT_DOMAINS` 即停止接受新 `link/repo` 成果（只剩纯文本能力）。
- 数据回退：不写 down migration；`room_artifacts.sql` 仅追加表、列、索引与扩展后的 CHECK 允许值，历史成果、绑定、动作行与状态通知保留可审计，不删除任何数据。
- 服务回退：先关闭开关停止新写入（含状态通知与分享），再回退代码；若库中已存在 `blocked_reason='artifact_changed'/'permission_changed'` 或 `revise` 动作行，旧 T01 代码无法按原语义恢复，建议保留 T03 代码仅关开关或人工核对，不手工改历史 action 行。既有房间、讨论、汇报与设备命令不受影响。

## 未覆盖项

- 外部链接内容的下载、抓取、预览、上传与来源系统 ACL 核验不在本单：离线环境只校验房间成员/目录/epoch 与作者有效态，`verification` 恒为 `author_attested`，外部文件沿用来源权限。
- 网页任务/成果面板与界面属 T05；任务调度的自动改派与调度属 T04；本单只交付服务端接口、纯函数契约、迁移与文档。
- 真实的允许域名列表（公司文档/wiki/代码托管域）需上线前由运营/产品确认后写入 `WB_ROOM_ARTIFACT_DOMAINS`；测试只用虚构域名（`*.example.test`）。
- 真实飞书发送与回执由既有桥接队列消费 `category='status'/'human'` 行完成，本单只验证入库与策略分流，不连接真实飞书。
- 分享后删除/撤回已公开的群消息不在本单范围（沿用既有时间线不撤回先例）。

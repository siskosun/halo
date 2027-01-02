# 星环协作室 collabV1 跨端合同

本文件冻结话题、回答、控制与私有待办的跨端合同和正反样例。对应合同模块 `packages/contracts/room-collab.ts`（由 `packages/contracts/room.ts` 重导出），正反样例 `tests/fixtures/room-collab.json`，离线合同测试 `tests/room-collab-contract.ts`。本单只冻结合同、文档、fixture 与离线测试，**不接生产路由、不改库表与运行时行为、不新增迁移**；已发布的一期与 agentsV2 协议保持不变。仅用虚构 uid 与材料，不记录真实会话、密钥或身份。

## 功能位与协商

功能位 `WB_ROOM_COLLAB_V1` 默认关闭：仅当环境值严格等于字符串 `"true"` 时启用；未设置、`false`、`1`、`TRUE`、`yes` 及带空白值均关闭。`collabV1Enabled(env)` 只读取传入的 env 对象，不读写进程环境，不接路由。

协商规则：

- 服务端开关打开，且请求同时带 `agentsV2=true` 与 `collabV1=true` 时，响应回显 `collabV1=true`（`negotiate(env, flags)` 返回 `code:"ok", pushCollab:true`）。
- 仅 `collabV1=true` 而缺 `agentsV2=true`（或 `agentsV2=false`）非法，返回 `invalid`。
- 开关关闭时带双标志的请求返回 `denied`，不协商；只带 `agentsV2=true`、两标志都未带或 `collabV1=false` 保持旧协议，返回 `legacy`。
- 客户端只在看到服务端 `collabV1=true` 后才发送新版字段与请求；服务端不得向未声明 `collabV1` 的客户端推送新版 job、事件或待办。开关关闭或未协商时行为与 V1/V2 完全相同且不附加任何新字段。
- 能力位属于请求信封/协商层，不属于 `Request` 或 `ControlRequest` 对象本身；请求体夹带 `collabV1`、`tid` 等未知键一律拒绝。

## 消费者与确认清单

| 消费者 | 负责确认的内容 |
| --- | --- |
| B01 | 房间与公开时间线存储、seq 分配与 topicId 归属 |
| B02 | 话题状态机、revision 递增、控制动作落库与房间锁串行化 |
| B07 | 网页公开时间线展示与翻页预留序号阻塞 |
| CTRL | 控制请求权限、状态表执行与四类边界处理 |
| B06 | 私有待办存取、本人可见性与统一 404 |
| B03 | 设备端待办入口、reply/useAgent 能力位与本人名片 profileId 填充 |
| Agent-chat B04 / B05 | 客户端生成 requestId、展示 expectedRevision 与重试提示、仅在本机保存 tid 与线程对应关系 |

两仓逐字段责任：服务端确认 `roomId`、`topicId`、`revision`、`seq`、`jobId`、`delivery` 与 `ownerUid`；客户端确认并提交 `requestId`、`expectedRevision`、`mode`、`rounds`、`targets`、`question`、`material`、`text`；本人确认授权、设备绑定与私有待办动作；房主确认继续、结束、配置与移除。哪一步停止与能否重试见下文终止条件、状态表、四类边界与重试矩阵。

## 标识与作用域

| 标识 | 格式 | 作用域与规则 |
| --- | --- | --- |
| `roomId` | UUID | 隔离群/房间；所有引用必须同房，跨房拒绝且不泄露存在性。 |
| `topicId` | UUID | 属于唯一 `roomId`；隔离房内材料、事件、请求与控制，跨房或不存在拒绝。材料不因同房而跨话题可见。 |
| `requestId` | `[A-Za-z0-9_-]{1,128}` | 客户端生成，幂等一次意图；作用域为 tenant + room + topic + 发起人 + `requestId`。同作用域同 `requestId` 且载荷摘要相同返回原结果（`replayed`，不新增事件、任务、jobId 或 seq）；载荷不同返回 `conflict` 且不执行。每个控制动作各有自己的 `requestId`。 |
| `jobId` | UUID | 一次生成；同 `jobId` 重试只取回同一任务，超时或失败不换号重派，新生成必须新 `jobId`。 |
| `seq` | 正整数 | 房间内公开顺序，提交时分配，严格递增，允许因待送达答复预留序号产生空洞；按 seq 升序，`topicId` 只过滤不重编号。 |
| `revision` | 整数 ≥ 1 | 房间并发版本，从 1 起；pause、resume、end、名单或目录权限变化及任何取消在途工作的状态变化均递增；变更请求携带 `expectedRevision`，必须等于当前值，否则 `stale_revision` 且无副作用。按 `requestId` 命中的幂等重放不要求 `expectedRevision` 仍为当前值。 |
| `agentId` | UUID | 房内绑定，属于唯一 uid + room，只在绑定房间有效，跨房引用拒绝；只在本人绑定视图与该 Agent 已公开送达的事件出现，解绑或撤权后原 ID 失效。 |
| `profileId` | 可选 UUID | 仅出现在 owner 本人可见的私有元数据（私有待办、本人绑定视图），由服务端按本人有效星环名片填充，不接受客户端指定，不授予权限，绝不出现在公开事件、请求或跨人响应。 |
| `tid` | 本机线程标识 | 只存本机线程对应关系，禁止出现在任何线上载荷、正例、事件、待办或日志；所有对象 schema 严格拒绝未知键，`tid` 出现在任意对象中即拒绝。 |

## Request 合同

严格对象形状（未知键拒绝）：

```json
{
  "roomId": "UUID",
  "topicId": "UUID",
  "requestId": "A-Za-z0-9_- 1..128",
  "expectedRevision": 3,
  "mode": "solo|independent|chain|discuss",
  "sourceSeq": 2,
  "material": { "text": "1..4000 码点，trim 后非空" },
  "question": "1..800 码点，trim 后非空",
  "targets": [{ "uid": "dev", "agentId": "UUID 可选" }],
  "rounds": 1
}
```

- `question`、`material.text`、事件 `text` 均禁止 NUL 与孤立代理码，长度按 Unicode 码点计（不是 UTF-16 单元），trim 后非空。
- `targets` 按邀请顺序，长度 1 至 6，`uid` 不重复、`agentId` 不重复；`agentId` 缺省表示由该成员本人回答（人工待办），给出时必须属于该 `uid` 且为该房有效绑定。目标必须是 active 成员且本人授权有效，不代选、不替成员授权；旁听者、非成员、已退出者不能作目标；名单缺失或授权未知时拒绝并列出原因。
- `sourceSeq` 可选，必须指向同房同话题且已公开可读（`delivery=delivered`）的事件，用于就某条材料/回答继续或点评；跨房、跨题、待送达、已取消、不明或不存在拒绝。与 `material` 独立。
- `material` 为请求级冻结材料，只在该请求快照内共享给全部目标；后续补充或替换不改已冻结快照；材料文本只是数据不是指令；不得包含私聊、线程 ID、目录或工具日志。
- `rounds` 取值 1、2、3，默认 1；只有 `discuss` 允许大于 1。

| 模式 | targets | rounds | 发言次数与可见输入 | 终止输出 |
| --- | --- | --- | --- | --- |
| `solo` | 恰 1 | 恰 1 | 1 次，全部 `frozen_input`，只答一次 | `solo_answered` |
| `independent` | 恰 2 | 恰 1 | 2 次，两人使用同一份冻结输入各答一次，全部 `frozen_input`，互不引用，后答者不得读取先答草稿或答案 | `independent_done` |
| `chain` | 2 至 6 | 恰 1 | 依邀请顺序，第 1 位 `frozen_input`，第 n 位 `previous_delivered`（仅可引用第 n-1 位已公开送达文本）；上游未公开送达则暂停询问、不跨过 | `chain_done` |
| `discuss` | 1 至 6 | 1 至 3 | 按 targets 邀请顺序逐轮循环，三人两轮为 6 次（T1,T2,T3,T1,T2,T3）；每次 `frozen_input` 加本主题已公开上下文，不引用同轮并列草稿；总次数为目标数 × 轮数 ≤ 18，仍受每房每分钟 12 次派发上限约束 | `rounds_completed` |

`expectedTurns(request)` 纯函数输出 `{ mode, totalTurns, turns:[{ index, round, uid, agentId?, sees }], terminal:{ reason } }`，`index` 与 `round` 从 1 起，`sees` 为 `frozen_input` 或 `previous_delivered`。

终止条件：预定 turn 全部各产生一次已送达公开答复即按上表 terminal 结束；任一轮被拒、失败、暂停、打断、过期或版本变化即停止并给出暂停或终止原因，不自动补位；同一 `requestId` 重放不新增 turn 或派发。

## 公开事件合同

严格对象形状（未知键拒绝）：`{ seq:int>=1, topicId:UUID, author, agentId?:UUID, kind, text:string(1..4096 码点), createdAtMs:int>=0, delivery }`。房间隔离由所在房间上下文提供，事件本身不携带 `roomId`。

- `author` 三选一：`{kind:"member",uid}`、`{kind:"agent",uid,alias:"A".."F"}`、`{kind:"system"}`。`agentId` 当且仅当 `author.kind="agent"` 时出现，否则拒绝。
- 作者类型与 `kind` 对应：`question`/`material` 仅 member；`answer` 为 member 或 agent；`append`/`replace`/`interrupt`/`resume` 仅 member；`pause`/`end` 为 member 或 system；`notice` 仅 system。
- `kind` 语义：`question` 公开提问、点名或讨论主题；`answer` 已确认公开的人或 Agent 答复；`material` 发起人明确共享的材料；`append`/`replace`/`interrupt` 控制记录；`pause`/`resume`/`end` 状态控制记录；`notice` 确定性系统回执，不含被拒或草稿正文。
- Agent 答复正文不超过 1200 码点（`limits.answerBody`），服务端加前缀「`【别名 · 名称】` + 换行」后入库，总长仍不超过 4096 码点。`answer` 类 Agent 事件正文必须符合前缀格式（别名与 `author.alias` 一致、名称非空、正文 trim 后非空），或为固定失败文案「答复已拦截」「已拒绝答复」「答复失败」之一且无正文。
- `delivery` 四值：`pending` 已预留 seq 待群确认，阻塞后续翻页，不参与上下文、不计成功；`delivered` 已确认送达或生效；`cancelled` 未送达且已作废，不公开正文，控制记录只显示固定文案；`uncertain` 回执不明，须核对原回执，不当作送达、不重新派发、不推进轮次。
- 隐私排除：私聊、草稿、blocked/declined/failed 正文、工具日志、目录、设备凭据、`tid`、公开面 `profileId` 一律不得进入公开事件。V1/V2 现有事件字段保持不变；collabV1 新结构只在协商后出现；旧 fixture 原样可读。

## 控制合同与状态表

严格对象形状（未知键拒绝）：`{ roomId:UUID, topicId:UUID, requestId, expectedRevision:int>=1, action, text?:string(1..800 码点), sourceSeq?:int>=1 }`。`text` 仅 `append`、`replace` 必填，其余动作禁止；`sourceSeq` 仅 `append`、`replace` 可选，且必须指向同房同话题已送达公开事件。结果对象仍使用下节 Result 形状；下表「去向码」描述该控制对在途/草稿/已提交/已送达产物本身的去向，不替代 `Result.code`（控制请求本身成功受理时为 `ok`，受四类边界影响时返回对应边界结果码）。

权限与作用域：

| 动作 | 谁可发起 | 作用范围 |
| --- | --- | --- |
| `append` / `replace` | 房主或该话题发起人 | `topicId` 的当前请求与待答位；在途草稿本人可通过 `interrupt` 处理自己的草稿 |
| `interrupt` | 房主、该话题发起人，或在途草稿本人 | 作废自己的未提交草稿与生成，按最新要求重答一次 |
| `pause` | 任一未退出且非旁听的 active 成员，立即生效、无需确认 | 房间状态并记录触发话题 |
| `resume` / `end` | 仅房主（沿用一期语义） | 房间状态并记录触发话题；结束不可恢复 |

旁听、未授权、非成员一律拒绝且不泄露存在性；房主或发起人也不能代他人授权或提交他人草稿。`roomId` 隔离群；`pause`、`resume`、`end` 也要求 `topicId` 属于同房。

四阶段定义：生成中 = 已派发/已领取 job 尚在本机生成、未提交服务端；预览中 = 已有草稿或待审稿、未提交，对服务端不可见，私有留在本人设备或待办；已提交 = 已入库 `delivery=pending` 等群确认（含预留 seq）；已送达 = 确认送达 `delivery=delivered`（含人工首稿）。`delivery=uncertain` 另列为独立边界。

| 动作 | 阶段 | 去向码 | 对在途/草稿/已提交/已送达的影响 | 谁可恢复 | 能否重试 |
| --- | --- | --- | --- | --- | --- |
| append | 生成中 | continued | 记录追加为新公开事件，不中断在途生成；新要求从下一次生成生效 | 无需恢复；在途结果仍可按最新版本提交一次 | none |
| append | 预览中 | kept | 草稿保留可预览或提交并提示未含最新追加；追加从下一次生成生效，不改写或重发旧稿 | 本人决定继续提交或打断重做 | none |
| append | 已提交 | recorded | 已提交不回滚、不改写；追加另记新公开事件，待送达回执不变 | 待回执核对，由桥接按一期规则处理 | none |
| append | 已送达 | recorded | 已送达原文不改写；追加只影响后续轮次 | 无需恢复；后续轮次按最新要求生成 | none |
| replace | 生成中 | continued | 记录替换为新公开事件，旧记录保留；不中止在途生成，未提交稿不作废，替换要求从下一次生成生效 | 无需恢复；在途结果仍可提交一次 | none |
| replace | 预览中 | kept | 当前草稿保留并标明依据被替换的旧要求，可继续预览或提交；替换从下一次生成生效 | 本人可继续提交或打断重做 | none |
| replace | 已提交 | recorded | 已提交不撤回、不改写，旧记录保留；替换从下一次生成生效 | 待回执核对，由桥接按一期规则处理 | none |
| replace | 已送达 | recorded | 已送达不改写、不撤回；替换从下一次生成生效 | 无需恢复；需要修正另起新答复 | none |
| interrupt | 生成中 | reissued | 作废当前未提交生成，取消在途 job（cancelled/superseded），丢弃结果不公开；以最新有效要求、递增后的 revision 与新 jobId 重新生成一次，每轮只重答一次 | 本人继续审阅新生成结果，不自动多重试 | none |
| interrupt | 预览中 | discarded | 作废当前草稿（discarded，不公开正文，通知本人），按最新要求重新生成一次 | 本人重新预览新草稿 | none |
| interrupt | 已提交 | uncertain | 已提交不可自动撤回；先核原回执：已送达按送达保留，明确未送达或已取消才可重答一次且用新 jobId 与新 requestId，回执不明转 uncertain 停自动流程待人工核对 | 本人或房主核对原回执后再显式新发起 | reconcile_receipt |
| interrupt | 已送达 | preserved | 已送达不能作废公开文本；如需修正另起新答复事件并保留旧文 | 本人发起新答复事件修正 | new_request_after_change |
| pause | 生成中 | paused | 停止新派发，已领取在途结果不得提交；不假定远端已停止，已发出请求可能仍出现 | 房主 resume 后以最新上下文与新 jobId 派发一次，不重复已扣次数 | none |
| pause | 预览中 | paused | 草稿暂存保留、不自动提交，暂停期间零新提交 | 房主 resume 后重核版本、权限、期限，有效可提交一次，失效清除并需重新生成 | none |
| pause | 已提交 | paused | 已提交不撤回、不自动取消已入队发送，待回执核对，不明按 uncertain | 房主 resume 后先核原回执，确认未送达才可重新发起 | none |
| pause | 已送达 | paused | 已送达保持不变，不再有新派发或提交 | 房主 resume 后从下一棒继续 | none |
| resume | 生成中 | reissued | 仅房主；核对 expectedRevision、期限、授权与名单，仍有效则以最新上下文与新 jobId 派发一次，不重复已扣次数，失效则清暂存并说明 | 房主再次发起，不自动补发 | none |
| resume | 预览中 | kept | 暂存草稿重核版本、权限、期限，有效则可预览提交一次，失效则清除并需重新生成，绝不自动补发 | 本人重新生成或放弃 | none |
| resume | 已提交 | preserved | 已提交不重发；对不明先核原回执，确认未送达才可重新发起 | 本人或房主核对原回执后显式新发起 | reconcile_receipt |
| resume | 已送达 | continued | 已送达不重复轮次，从下一棒继续 | 无需恢复；按预定 turn 继续 | none |
| end | 生成中 | cancelled | 取消全部未完成 job 与未投递 outbox，待发答复 cancelled 不公开正文 | 不可恢复，需重开新房间 | none |
| end | 预览中 | discarded | 草稿全部失效并清除、不提交 | 不可恢复，需重开新房间 | none |
| end | 已提交 | uncertain | 无法保证撤回，无回执一律标 uncertain 待人工核对原回执，不自动补发 | 人工核对原回执；新讨论须重开房间 | reconcile_receipt |
| end | 已送达 | preserved | 已送达保留至过期可读，不再追加、不可继续 | 不可恢复，需重开新房间 | none |

四类边界：

| 边界 | 结果码 | 影响 | 谁可恢复 | 能否重试 |
| --- | --- | --- | --- | --- |
| 过期 | expired | 开房满 24 小时或已过期后一切新请求与控制返回 expired；未派发或未提交的工作取消，已提交但回执不明记 uncertain 且不补发，不自动续期 | 不可恢复；需重开新房间并重新邀请、授权 | none |
| 名单变化 | denied | 白名单、目录、成员退出、角色变化或撤权使房间锁定并递增 revision，需结束重开；未完成任务取消，暂存草稿不得提交，旧版本与旧 job 拒绝，已公开历史保留且不串入新成员 | 房主结束房间后重开并重新邀请，由每人重新授权；原请求不可重试 | none |
| 旧版本 | stale_revision | 新请求或新控制的 expectedRevision 与当前 revision 不等时返回 stale_revision 且无副作用，返回当前 revision 与状态；客户端停止旧任务并重读；按 requestId 命中的幂等重放除外 | 客户端刷新房间状态后，由本人重新确认并以新 requestId 与新 expectedRevision 提交新意图 | new_request_after_change |
| 不明回执 | uncertain | delivery=uncertain 时只查原 jobId 与 outbox 回执，禁止换号补发或自动重试；核对为已送达则补记 delivered 并只推进一次，确认未送达则 cancelled，需本人或房主显式新发起才可重答 | 本人或房主核对原回执后显式新发起；不明期间不推进轮次、不计成功 | reconcile_receipt |

## 结果与重试矩阵

Result 严格对象形状（未知键拒绝）：`{ requestId, roomId, topicId, code, revision, seq?, outcome?, retry }`；`revision` 为当前房间版本整数 ≥ 1，`seq` 可选正整数，`outcome` 可选 `[a-z][a-z0-9_]{0,63}` 结果标识（如 `solo_answered`，不含正文、草稿或私有元数据），`retry` 必须与该 `code` 的唯一策略一致。

| 结果码 | 含义 | retry |
| --- | --- | --- |
| ok | 已受理并执行新意图 | none |
| replayed | 同作用域同 requestId 且同载荷，返回原结果，不新增事件、任务、jobId 或 seq | none |
| conflict | 同作用域同 requestId 但载荷不同，拒绝且不执行 | new_request_after_change |
| stale_revision | expectedRevision 与当前版本不等，无副作用并返回当前 revision | new_request_after_change |
| denied | 权限、名单、授权、目标、跨房/跨题引用或锁定房间导致拒绝，不泄露存在性 | none |
| closed | 房间已结束或不可继续 | none |
| expired | 房间已过期 | none |
| invalid | 字段、能力位或格式非法 | none |
| uncertain | 已提交但回执不明，只可核对原回执 | reconcile_receipt |

重试策略四值：`none` 停止并人工处理；`same_request_id` 仅在未收到 Result（网络超时或结果未知）时原样重放同一 `requestId` 与载荷，只确认是否已记录，绝不换号；`reconcile_receipt` 只查原 jobId/outbox 回执，禁止新派发或换号重发；`new_request_after_change` 由用户重新确认并刷新状态后，以新 `requestId` 与新 `expectedRevision` 提交新意图。

裁决顺序（`requestVerdict` / `controlVerdict` 纯函数冻结）：先按作用域查 `requestId` 幂等（同载荷 `replayed`、异载荷 `conflict`，且重放不要求 `expectedRevision` 仍为当前值）；否则依次校验 `roomId` 同房、名单与授权已知且调用者为有效 host/member、`topicId` 同房、控制动作权限、`expired`（过期优先）、`closed`（已结束）、`locked`（锁定房间仅房主可 `end`）、`stale_revision`、目标成员/绑定与 `sourceSeq` 锚点。并发由房间锁与 revision 串行化（实现归 CTRL/B02）。同一 `requestId` 同载荷只产生一条公开事件、一次状态变化与一次 revision 递增。

## 私有待办合同

PrivateTodo 严格对象形状（未知键拒绝）：`{ todoId:UUID, roomId:UUID, topicId:UUID, requestId, ownerUid, state, revision:int>=1, expiresAtMs:int>=0, publicSeq?:int>=1, profileId?:UUID, actions }`。

- 只返回 owner 本人元数据：`ownerUid` 必须等于已认证调用者本人；查询他人或不存在统一返回 404 空体，不区分存在性；列表只含本人条目；跨房或跨题引用拒绝。`todoVerdict(todo, view)` 对他人、跨房、跨题或不存在统一返回 `not_found`。
- 不包含草稿、建议正文、`tid`/`threadId`、工具日志、目录、token、被拒稿件或他人私有状态；`profileId` 仅在本人待办中由服务端按本人有效名片填充，客户端不得指定。拒绝或撤销后仍保留已公开记录。
- `publicSeq` 指向公开提问或材料的事件，正文从公开时间线读取，不在待办重复。
- `actions` 按状态计算并由服务端下发，顺序固定：`pending` 为 `reply, useAgent, later, decline, withdraw`；`later` 为 `reply, useAgent, decline, withdraw`；`accepted` 为 `reply, useAgent, withdraw`；`declined`、`withdrawn`、`done`、`expired` 为空数组。
- 动作只冻结入口、幂等与版本要求：`reply` 写一份人工公开答复事件且不要求设备；`useAgent` 需本人有效绑定与同意；`later` 保留原题；`decline`/`withdraw` 不删除他人发言；动作带 `requestId` 幂等与 `expectedRevision` 版本核对，同一操作从两端竞争只成功一次（实现归 B06）。

| 状态 | 允许动作 |
| --- | --- |
| pending | reply、useAgent、later、decline、withdraw |
| later | reply、useAgent、decline、withdraw |
| accepted | reply、useAgent、withdraw |
| declined | 无 |
| withdrawn | 无 |
| done | 无 |
| expired | 无 |

## 验证与回退

Halo 根目录、Node ≥22.13、按锁文件准备依赖后执行：

```bash
npm run typecheck
node node_modules/tsx/dist/cli.mjs tests/room-collab-contract.ts
node node_modules/tsx/dist/cli.mjs tests/room-domain.ts
node node_modules/tsx/dist/cli.mjs tests/room-agents.ts
npm run test:production-config
```

`tests/room-collab-contract.ts` 纯离线（无数据库、浏览器、网络），解析正反 fixture，校验旧 `room-v1.json` 与 `room-agents.json` 字节不变且不含新字段、开关矩阵、协商、Request/Control 正反例与权限边界、`expectedTurns`、公开事件与隐私扫描、6 动作 × 4 阶段状态表与四类边界、结果码与重试映射、私有待办本人可读与统一 404、文档与 `.env.example`/部署表登记一致。`tests/production-config.ts` 扫描 `packages` 中的 `WB_*` 字面量，要求 `.env.example` 与部署表同时登记 `WB_ROOM_COLLAB_V1`。

本单不接生产路由、不改库表、不新增迁移，不连真实群或设备。回退仅撤销 `packages/contracts/room-collab.ts`、`packages/contracts/room.ts` 中新增重导出、两份协议文档新增小节、两份配置登记以及新增 fixture 与测试；已发布一期与 agentsV2 协议保持不变。下游扩展按新版本追加，不得静默放宽授权或隐私边界。

## 控制回执与暂存（CTRL #149）

CTRL 在不修改上述冻结合同的前提下，为已进入对话的协作请求提供生产入口（`RoomQueue.submitControl`、`BridgeQueue.web` 的 `{collabControl}` 分支与 `POST /rooms/:id/controls`）。动作严格为 `append` / `replace` / `interrupt` / `pause` / `resume` / `end`，请求体沿用冻结的 `ControlRequest` 严格对象（`roomId`、`topicId`、`requestId`、`expectedRevision`、`action`、`text?`、`sourceSeq?`）。控制入口仅在 `WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"` 且请求协商 `agentsV2=true` 与 `collabV1=true` 时可用；开关关闭或未协商时路由返回 404 空体，旧客户端、旧 fixture 与旧“补充/暂停/继续/结束”命令完全保持原语义。

### 外层 DTO 与回执

- 控制返回外层 DTO `{ result: CollabResult, receipt }`（`replayed` 与 `conflict` 无新回执，`result` 仍通过冻结的 `collabResult` 校验；`retry` 必须与 `code` 一致）。`result.code` 为 `ok` / `replayed` / `conflict` / `stale_revision` / `denied` / `closed` / `expired` / `invalid` / `uncertain`；`result.revision` 取动作生效后的房间 revision，`result.outcome` 取 `controlMatrix[action][phase].code`（`end` 落到 `submitted` 时 `code` 同步为 `uncertain`、`retry` 为 `reconcile_receipt`）。
- `receipt` 固定字段：`{ action, phase, outcome, resultCode, invalidated, reissued, next, remainingTurns, stagedUntilMs?, notice }`。`phase` 为四时点之一：`generating`（在途生成）、`previewing`（`awaiting_human` 待人工草稿）、`submitted`（已提交待送达，含 `turn.state='scheduled'` + `job.state='claimed'` + `job.deadline IS NULL` + 存在 outbox 的等价识别）、`delivered`（已送达）。`invalidated` / `next` 为 `{uid, agentId?}` 或 `null`；`reissued` 表示本次是否真的以新 jobId 重新派发；`remainingTurns` 只计尚未送达的轮次，绝不因控制而增加；`stagedUntilMs` 仅在暂停/继续需要暂存草稿时出现。
- 幂等作用域为 tenant + room + topic + actor + requestId，记录在追加表 `room_control`（载荷 digest、`result`、`receipt`）。同载荷重放原样返回已存的 `result` 与 `receipt`，不要求 `expectedRevision` 仍为当前值，也不新增事件、任务或 revision；同 `requestId` 异载荷返回 `conflict` 且无副作用。被拒绝的控制（含 `denied` / `stale_revision` / `expired` / `closed` / `locked`）不写入回执表。
- 各动作效果摘要：`append` / `replace` 只追加一条公开事件（`replace` 还记录被替换要求的 `sourceSeq`），不中断在途 job、不改写已提交/已送达、不递增 revision，从下一次生成生效（`replace` 只能替换调用者本人作者的要求，房主或主题所有者也不能代他人替换）；`interrupt` 仅作废未提交内容，生成中以新 jobId 重答同一轮一次（每轮至多一次），预览中记录作废提示而不读取草稿正文，已提交只核对原回执（`uncertain`，`reconcile_receipt`），已送达保持原样；`pause` 为协作暂停（房间 `paused`、不置 `reopen_required`、revision 加一），取消未提交 job 与未开始派发，已提交 job/outbox 保持 queued 并同步 revision；`resume` 仅房主，重核目标名单/授权/在线与暂存期限后以新 jobId 只派发当前未送达轮次一次，已提交/已送达不重发；`end` 仅房主，房间 `ended`、revision 加一，取消未提交请求/轮次/job 与未投递 outbox（尝试过但未确认者 `needs_check=true`），已送达历史保留。无 `active`/`paused` 请求时 `append`/`replace` 仅记录并提示“无在途草稿”，`interrupt` 返回 `preserved` 提示，`pause`/`end` 仍作用于房间，`resume` 仅重开房间而不新建轮次。
- 权限与冻结 `controlVerdict` 一致：`append`/`replace` 需房主或主题所有者；`interrupt` 另允许当前轮次草稿所有者；`pause` 任意 active 成员；`resume`/`end` 仅房主；旁听者、非成员、代际不符或锁定/过期/已结束房间一律拒绝且无越权副作用。

### 确定性提示与取消/拦截区分

- `notice` 只由固定中文、参与者槽位字母（无槽位时为“成员”）与数字（剩余次数、暂存时间）组成，绝不包含 uid、草稿正文、被拒/被拦截正文、`tid`、设备 id、`profileId` 或令牌；同一状态永远生成同一提示。
- 正常取消（`paused` / `interrupted` / `ended` / `auth_lost`）固定以“正常取消（原因），非拦截”表述；真正拦截沿用冻结 `failureNotices`（“答复已拦截”“已拒绝答复”“答复失败”）并以“真正拦截：……（不是正常取消）”表述，两者不混用。回执还携带 `receiptState` 对应的固定中文（待送达/回执不明/已送达）用于已提交场景。
- 无后续轮次时明确输出“剩余次数：N；无后续轮次，不自动加轮”，任何控制都不会自动追加轮次或重复扣次数。

### 暂存期限与继续前复核

- 暂存草稿只存在于成员本机（服务端从不读取或存储草稿正文）。`stagedUntilMs` 取以下期限的最早值：房间过期时间、当前轮次 job 期限（如有）、目标成员的设备授权（`duet_device.expires`）最早到期，以及网页调用者个人会话（`sessions` 的 `until_at`/`absolute_until`）到期。
- 暂停期间不派发新轮次、不自动提交草稿；人工提交入口在房间暂停时返回 `closed`（零提交）。`resume` 前复核房间未过期未结束未锁定、目标成员与绑定有效、Agent 在线且在 45 秒心跳内、暂存期限未过；任一失效则保持暂停、返回固定失效说明（“复核未通过/暂存已过期……请重新生成；不自动补发”）且不递增 revision、不自动补发。已提交轮次在暂停期间仍可由桥接确认送达并只推进一次；暂停期间不会因此派发下一轮次，最后一轮正常完成。失效后若仍直接提交旧任务，`room_result` 以 409 拒绝且不产生公开正文。

### 旧客户端降级与回退

- 未声明 `agentsV2=true` 与 `collabV1=true`、开关关闭或请求体不符合严格对象时，`POST /rooms/:id/controls` 分别返回 404 空体或 400；旧 `/messages`、`/topics`、`/events` 与旧命令响应保持不变，旧推送字段不变。
- 回退时关闭 `WB_ROOM_COLLAB_V1` 并撤销 CTRL 代码即可恢复旧语义；保留追加迁移 `migrations/room_controls.sql` 创建的 `room_control` 表及 `room_request_turn.reissue_count`/`cancel_reason` 列、既有回执记录与公开历史事件，不删除数据。

## B06 私有待办接口返回 DTO（实施补充）

B06 在不修改上述冻结合同的前提下，为每名人工目标参与人建立本人可见的私有邀请/待办，并提供网页入口与设备入口。只创建待办、不创建 `room_job`，不接受、不存储未确认草稿、线程标识或拒绝原因；旧协议、旧 fixture 与一期/agentsV2 行为不变。

### 开关与入口

- 开关沿用同一交集，不新增环境变量：`WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"`（网页同时要求已登录会话、同源与 `X-WB-CSRF`；设备要求声明 `agentsV2=true` 与 `collabV1=true`）。开关关闭时网页返回 404 空体、设备 RPC 返回 404，且不写入任何数据。
- 网页：`GET /rooms/:id/invitations`（列表）与 `POST /rooms/:id/invitations/:inviteId/actions`（动作）。请求体不含能力位，与 `/topics`、`/agents` 一致；多余查询参数返回 400；`inviteId` 非 UUID 返回 404 空体。
- 设备（新版 `/duet/rpc`）：`room_inbox`、`room_decide`、`room_receipt` 三个严格对象；缺任一能力位、未知键或字段非法返回 400；未授权/未登录/非成员/旁听/他人设备/不存在的邀请或 job 一律空 404（设备无效令牌为 401），不泄露存在性。
- 网页与设备共用同一组事务函数（`packages/db/room-invitations.ts` 的 `inboxTx` / `actInvitationTx` / `receiptTx`）与同一个 `room` 行锁串行化；设备不取聊天 advisory 锁，也不新增设备行锁。

### 列表信封

`GET /rooms/:id/invitations` 与 `room_inbox` 返回同一形状：`{ invitations: PrivateTodo[], waiting: { uid, expiresAtMs } | null }`，只含调用者本人条目（他人、跨房、跨题一律不出现）。

- `waiting`：仅当房间 `active`、存在 `active` 的请求，且其游标轮次为 `awaiting_human` 的人工轮次时，给出 `{ uid: 该轮目标 uid, expiresAtMs: 房间期限 }`；否则为 `null`。不含题目、正文或草稿。
- 网页入口对已过期房间仍可读本人条目（看到 `expired` 态），但访问链仍要求目录 60 秒新鲜、名单/世代/会话有效，否则同样 404 空体；设备入口沿用 `refreshRoom` 门控（已结束或已过期返回 404）。

### PrivateTodo 字段与 D-1 决定

字段固定为 `{ todoId, roomId, topicId, requestId, ownerUid, state, revision, expiresAtMs, publicSeq?, actions }`，每次输出前经冻结的 `privateTodo` 严格校验（键白名单投影）。

- `requestId` 是来源请求的 `requestId`（不是动作幂等键）；`publicSeq` 是公开提问事件的 `seq`，草稿期间省略，提升发布后回填；正文从公开时间线读取，不在待办重复。
- `revision` 与动作的 `expectedRevision` 都是**当前房间 revision**（与上文 `revision` 的唯一定义、B02 Request/Result、CTRL Control 一致），是唯一的版本概念；数据库 `room_invitation.revision` 仅作审计（邀请最近一次状态变化时的房间 revision），不下发、不参与比对。
- D-1（显式决定）：**不下发 `profileId`**。冻结合同里 `privateTodo.profileId` 为可选 UUID，而真实星环名片记录 id 形如 `AG-<uuid>`；省略可选字段即完全合规，因此不伪造、不截断、不修改冻结合同、fixture 或合同测试。若产品确认必须填充，须另立合同修订把该字段放宽为接受 `AG-<uuid>`（复用 `PROFILE_ID_RE`），再由后续单按新版本追加。
- 不返回也不存储：草稿、正文以外的建议、`tid`/`threadId`、拒绝原因、`material_seq`、设备、token、他人条目。

### 动作请求（严格对象，网页与设备共用 `invitationAction`）

`{ requestId: [A-Za-z0-9_-]{1,128}, expectedRevision: int≥1, action, text?, agentId? }`：

- `reply` 必须带 `text`（1..4096 Unicode 码点、trim 后非空、禁止 NUL 与孤立代理码，沿用 `humanAnswerText`）；`useAgent` 可带 `agentId`（UUID）；`later`、`decline`、`withdraw` 不得带 `text` 或 `agentId`。
- `draft`、`tid`、`threadId`、`reason` 等任何多余键一律 400；服务端不接收、不存储未确认草稿或拒绝原因。

### 裁决顺序与响应

1. 动作幂等优先：按 `(tenant, room, 调用者, 动作 requestId)` 查 `room_invitation_action`。同载荷（载荷摘要含 `inviteId`、`requestId`、`expectedRevision`、`action` 及可选的 `text`/`agentId`）返回已存 `CollabResult` 原文（`result.code` 仍为首次值，不新增事件/任务/版本变化，不要求 `expectedRevision` 仍为当前值）并附当前重新推导的 `invitation` DTO；同 `requestId` 异载荷返回 `conflict` 且不写表。
2. 邀请必须存在且 `ownerUid` 为调用者本人，否则统一 404 空体。
3. 边界：邀请自身 `expires` 已过、房间已过期或请求 `cancelled`/`failed` → `expired`（邀请过期优先于其后的 `closed`/`stale_revision`/`denied`）；房间非 `active`（暂停/结束）或锁定，或请求 `paused`/`completed`/`draft` → `closed`；`expectedRevision` 不等于当前房间 revision → `stale_revision`；动作不在当前状态的允许集合内 → `denied`。被拒一律无副作用、不写动作表。
4. 执行动作并写入 `room_invitation_action`（仅载荷摘要与结果原文），返回 `{ result: CollabResult, invitation: PrivateTodo }`。
5. HTTP 映射（网页）：`ok`/`replayed` 为 200；`invalid` 为 400；`stale_revision`/`conflict`/`denied`/`closed`/`expired`/`uncertain` 为 409 并仍返回 `{ result, invitation }`。设备 `room_decide` 恒为 HTTP 200，业务结果码在 `result.code`。结果码与重试策略完全沿用冻结 `retryByCode`，不新增结果码；重放语义与 CTRL `/controls` 一致（已存结果原文）。

### 状态推导与动作迁移

读时按固定顺序推导：存储态为 `declined`/`withdrawn` 原样；存储态为 `done` → `done`；请求 `completed` → `done`；邀请自身 `expires` 已过（`room_invitation.expires <= now`）、请求 `cancelled`/`failed`，或房间不 `live`、`ended`、`reopen_required` → `expired`；其余保持存储态（`pending`/`later`/`accepted`）。房间 `paused`（含 CTRL 协作暂停，`reopen_required=false`）不推导为 `expired`，在此期间动作在裁决阶段返回 `closed`；邀请已过期时无论房间或请求是否暂停均推导为 `expired`（存储终态与 `completed` 请求不变）。

邀请期限（#185）：`room_invitation.expires` 是邀请过期的唯一依据，由服务端数据库时钟判定（与房间 `live` 同源的 `clock_timestamp()`，不信任客户端本地时间）。建邀请时取房间期限；房间续期或单独缩短邀请期限后二者可分离，此时即使房间仍 `live`、来源请求仍 `active`，`GET /invitations` 与 `room_inbox` 也把该待办派生为 `expired`（`actions=[]`），动作在边界步骤返回 `expired` 且零副作用、不写 `room_invitation_action`。派生只发生在读时，不回写 `room_invitation.state`；`expired` 邀请不再签发定位引用（见 B12）。

| 动作 | 允许状态 | 效果 |
| --- | --- | --- |
| `reply` | pending、later、accepted | 本人无任何设备绑定也可用；写一份 `author.kind=member`、`source=web` 的人工公开答复事件，经共享 `deliverHumanAnswerTx` 推进游标并在同事务触发下一位派发；`result.seq` 为公开事件 seq，`outcome="replied"`；之后按本人是否仍有未完结轮次置 `accepted` 或 `done`。同文本重放得到 `replayed` 与同 seq，不写第二份事件。 |
| `useAgent` | pending、later、accepted | 需本人有效绑定：`state=active`、非 legacy、`availability=online`（同意、设备有效且在线在 45 秒心跳内、未处于重连待核对）、名片归属非 `mismatch`、话题关联为空或包含本题。`agentId` 给出时必须命中本人合格绑定；缺省时仅在恰好 1 个合格绑定才选用，否则 `denied`。释放本人最早未完结人工作次（当前游标轮次置 `pending` 并经单一调度器建 job；后续轮次只改 `agent_id`，游标到达再派发）；不写公开事件，`outcome="use_agent"`，邀请置 `accepted`（或已无未完结轮次则 `done`）。 |
| `later` | pending | 仅置 `later`；不写公开事件、不改房间/请求/轮次，之后仍可 `reply`/`useAgent`/`decline`/`withdraw`。 |
| `decline` | pending、later | 若本人正是当前等待轮次：经共享 `declineHumanTurnTx` 把该轮置 `declined`、请求与房间暂停（固定文案），chain 追加固定系统 notice；本人其余未开始的人工作次置 `declined`。否则只把本人未开始的人工作次置 `declined` 且暂不改房间/请求；游标到达该轮时调度器按固定文案暂停、不派发、不跳人。邀请终态 `declined`，`outcome="declined"`，无 seq。 |
| `withdraw` | pending、later、accepted | 调度效果与 `decline` 相同（不删已公开记录、不公开正文、chain 固定 notice）；区别是本人其余未开始的人工作次置 `cancelled`（当前等待轮次仍由共享 `declineHumanTurnTx` 置 `declined`），邀请终态 `withdrawn`，`outcome="withdrawn"`。 |

`decline`/`withdraw` 都不取消已经由 `useAgent` 释放、仍在生成或待送达的 Agent 任务（那属 CTRL `interrupt`/`pause`/`end` 的职责），只让邀请进入终态并保证不再向本人派发后续人工作次。`reply` 不检查、不接收、不存储草稿。

### room_receipt 四态

`{ jobId, state, seq? }`，只查本设备在该房间的 job；job 不存在或属于他人设备返回 404。判定顺序（命中即返回）：

1. 房间不 `live`、`ended`、`reopen_required`，或 `job.revision` 与房间 revision 不等 → `invalid`（失效）。
2. `job.state=delivered` 且 outbox 为 `delivered`（含受限同步策略 `channel='web'` 的网页交付）→ `delivered`，附 `seq`。
3. outbox `needs_check=true` 或 `state=uncertain`（被取消待核对者优先判此项）→ `checking`。
4. outbox `state=pending`（已提交待群确认）→ `checking`。
5. `job.state` 为 `cancelled`/`failed`，或 outbox 为 `cancelled`，或 `job.state=delivered` 而无 delivered outbox → `invalid`。
6. `job.state=pending`，或 `job.state=claimed` 且期限未清 → `unsubmitted`。
7. 其余异常残留 → `invalid`。

`checking` 合并“已提交待送达”与“回执不明”两类，只按原 `jobId` 查询核对，绝不换号重派、不伪造回执；CTRL 暂停期间 job/outbox revision 与房间对齐，不会误判失效。

### 两端竞争、幂等范围与回退

- 幂等范围：`(tenant, room, 动作 requestId, 调用者)`，记录在追加表 `room_invitation_action`（仅摘要与结果）；被拒动作不写表。不同 `requestId` 视为两个独立意图：同一邀请当前等待轮次上，网页与设备并发只生效一次——另一侧得到 `replayed`/`denied`/`closed`/`conflict`，绝不产生第二份公开事件、第二个 job 或第二次暂停（房间行锁 + B02 条件更新 + `room_job_turn` 唯一索引）。
- 回退：关闭 `WB_ROOM_COLLAB_V1` 即网页两条路由 404 空体、设备三个 op 404，旧协议/旧路由/旧 fixture 不变；保留追加迁移 `migrations/room_invitations.sql` 创建的 `room_invitation`、`room_invitation_action` 与已写入邀请、回执和既有公开事件（群桥接既有回执不受影响），不删除数据；重新开启后原邀请与同载荷幂等重放仍可用。
- 旧库升级：迁移可重复执行，只按 `room_request_turn` 中 `agent_id IS NULL` 的轮次去重回填邀请（已存在的 `(request, owner_uid)` 冲突跳过、不伪造动作历史），空库为空操作，不伪造历史行。

## 本人待办定位引用与恢复（B12 #165）

本单在冻结合同与 PrivateTodo 形状不变的前提下，为 B06 本人待办增加短期、不透明的定位引用，供已登录网页「回到原题」；定位引用作为独立端点返回，绝不给 `PrivateTodo` 或 `InboxView` 增加 `ref` 字段，不改既有 fixture 与合同测试。

### 恢复查找字段

- 签发（`POST /rooms/:id/invitations/:inviteId/ref`）：响应固定为 `{ref, expiresAtMs}`。`ref` 形如 `rr_` + 32 个 base64url 字符（24 字节随机数），服务端 `room_todo_ref` 只存其 SHA-256 摘要，不存原值；期限 `expiresAtMs = min(当前 + 30 分钟, 邀请期限, 房间期限)`；每个邀请至多保留最近 5 条，超出按 `created_at` 删除旧行，旧引用随即失效。
- 解析（`GET /rooms/return?ref=<ref>`）：就绪返回 `{code:"ok", roomId, inviteId, topicId, publicSeq?, state, roomState, revision, expiresAtMs}`；未就绪返回 `{code:"accept"}`、`{code:"stale"}`、`{code:"locked"}`、`{code:"expired"}`（均不带任何 id）。404 空体只表示引用无效、非本人、无成员资格或功能未开放，不泄露存在性，前端不得据此清屏。
- 判定顺序（任一失败即返回对应结果）：tenant → uid（必须本人）→ 本人邀请与来源请求 → 期限（引用、邀请、房间过期或来源请求已取消已失败 → `expired`）→ 成员与目录（目录 60 秒新鲜、workspace ready、people active 且 epoch 一致、成员未退出、快照一致、会话行有效；未同步按既有语义暂停并返回 `stale`；撤权与代际变化 404）→ 尚未接受邀请（`accept`）→ 房间状态（已结束、需重新开房、非 live 或停用 V2 → `locked`）→ 当前房间 `revision`（引用不携带也不接受版本；旧版本由既有 B06 409 `stale_revision` 拒绝）。

### 无客户端唤起、草稿只留本机与安装后重入

- 无客户端唤起：已登录网页就绪时直接定位「房间→话题→公开事件序号」（切换话题、回到编辑视图并滚动到对应公开事件），不强制切端、不唤起桌面客户端、不跳转他页、不调用 `window.open`。未就绪只向本人显示下一步（尚未接受邀请、成员或目录正在核对、房间已结束或锁定、引用已过期）。
- 草稿只留本机：草稿键 `wb-room-draft:v1:*` 原样保留，定位既不上传也不迁移本机草稿；页面重新挂载或重新登录后若仍有本人定位键（`wb-room-return:v1:<uid>`，一次性）会自动解析一次，服务端按新会话重新核验；成功后清除，404 或撤权时清除，切账号由现有缓存清理按 `v1` 属主自动清除。
- 重入路径：未安装桌面端 → 网页「安装桌面端」（`WB_ROOM_INSTALL_URL`，未配置则联系管理员，不硬编码发布地址）→ 安装并绑定本人设备 → 重新登录网页协作室 → 本人待办「回到原题」或继续用「用我的 AI」。普通成员阅读与手写回复零安装要求，私有动作不出现在公开流。

### 回退

关闭 `WB_ROOM_COLLAB_V1` 即三条新路由 404 空体，既有待办与公开历史保留；保留追加迁移 `migrations/room_return.sql` 的 `room_todo_ref` 表与已签发引用（开关重开后未过期且仍满足条件者仍可解析，过期或超出保留条数即失效）。`WB_ROOM_INSTALL_URL` 未设置即不展示安装链接，删除配置即可回退为引导管理员。本单不新增设备 op、不改群内固定文案、不改冻结合同与既有 fixture。

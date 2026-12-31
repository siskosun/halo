# 飞书群房间 v1

## 服务端接口

由受信服务为一个本地组织和一个飞书 tenant_key 创建 `new RoomQueue(store, tenantKey)`。两者分别配置，禁止从消息选择 Store。只接收 [飞书适配器](room-feishu.md) 验过白名单、租户、真实提及和人类发送者的文本，普通群聊、机器人回复和设备输出均不得调用命令入口。成员与发送者使用同一 FEISHU_ID_FIELD，按员工 ID 原值匹配。

1. `await queue.enqueue(input)` 独立提交。新入队返回 true，租户、群、messageId 重复返回 false。异常须交上游重试。按群锁内分配的 ordinal 消费 pending 原件，不按事件时间排序。
2. 在事务外获取完整成员名单和已核验员工。调用 `queue.transaction(tx => queue.apply(tx,input,verifiedSender,members))`。tx 为同一库中已开启 READ COMMITTED 事务的 PoolClient，一次只处理一条。持有群事务锁时先执行与定时清理相同的过期处理，再依次锁定 inbox 行、房间行、目录及成员设备行。后续设备操作须先按 tenant 和 id 锁房间行。验证失败不派发，成员变化拒绝普通操作，仍允许有效参与者停止。成员服务故障不得以缓存冒充已核验名单。
3. 返回 `{code,roomId?,seq?}`。wait 表示尚未轮到，保留原件待重试。异常整体回滚。done 重放只返回既有无正文结果，不重新发消息。denied、closed、expired 不创建回复。其余回执随事件在同一事务写入 outbox，queued 同时新增一条 pending job。

开房输入示例

```json
{"tenantKey":"sample","chatId":"group","messageId":"msg1","eventId":"evt1","senderId":"dev","text":"开房","createdAtMs":1700000000000}
```

点名调用参数示例（本地组织 fixture，A 已在本机授权）

```json
{
  "input":{"tenantKey":"sample","chatId":"group","messageId":"msg2","eventId":"evt2","senderId":"dev","text":"A 给活动取个名字","createdAtMs":1700000010000},
  "verifiedSender":{"tenant":"fixture","uid":"dev","epoch":1},
  "members":{"tenantKey":"sample","chatId":"group","uids":["dev","qa"]}
}
```

## 状态图

```text
无房 ──开房──> active ──暂停 / 退出──> paused
                 ↑                     │
                 └────发起人继续────────┘
active / paused ──发起人结束──> ended
active / paused / ended ──开房满 24 小时──> 清除
```

发起人占 A，可单独使用。另一名基线成员在 active 时用「加入」占 B。参与者用「状态」查看两个槽位就绪情况。点名为 A 或 B 后接空格（半角空格、全角空格或制表符均可）及 1–800 个 Unicode 码点。未知命令给出通用帮助；格式错误按下方「点名格式提示」给出针对性提示。本人退出撤回授权并保留原槽位，不能借继续恢复，已退出的发起人仍可结束。暂停、退出和结束递增 revision，取消 pending/claimed 任务与未投递消息，仅留下新版本固定回执，不保证撤回已经发出的请求。

绑定数据由设备端接口提供。room_member.device 和 job.device 保存设备编号快照，Duet 可独立清理设备。派发时按组织、本人、epoch、有效期和撤销状态重查 duet_device，要求 consent 且房间心跳 seen 距今不超过 45 秒。未绑定、离线或忙均不积压。job.events 仅含选取的公开 question 和 answer，按 seq 正序，最多 8 条、合计 4000 码点。answer 只能由后续投递流程确认送达后写入，禁止将待发回复加入上下文。

## 群内讨论

每条命令都要真实 @星环。主题、问题、补充各限 1–800 个 Unicode 码点。只有已加入的有效成员能发起讨论或插话。

| 命令 | 效果 |
| --- | --- |
| 讨论 主题 | A 先答，B 看见 A 的公开回复后再答一次。 |
| 讨论 2轮 主题 | 可选 1–3 轮。例中共四次，依次 A、B、A、B。忙时拒绝重复开始。 |
| A 问题 / B 问题 | 空闲时只答一次。讨论中指定下一位，替换当前待答位，答完换对方，剩余次数不增加。 |
| 补充 内容 | 空闲或暂停时仅记录。回答中作废原任务及待发结果，用新版本让当前槽重答。 |
| 暂停 / 继续 | 任一参与者可暂停，保留讨论位置。仅开房人可继续，以最新上下文创建新 jobId。单独点名暂停后需重新提问。 |
| 结束 | 仅开房人可结束，原房间不能再继续。 |

讨论开始、换人、重答和恢复都检查双方已授权、在线。每个房间滚动一分钟最多新建 12 个任务，包括点名、替换和恢复。超限、掉线、授权失效、领取超时或提交拒绝、拦截、失败结果时暂停，待条件恢复由开房人继续。成员变化或投递结果无法确认时按桥接规则核对并结束重开。暂停不强杀本机进程，已发出的远端请求可能仍在群里出现。

## 点名格式提示

命令由飞书适配器在验过真实提及后交给服务端，`A`、`B` 等槽位只是普通文本。用户只需用飞书提及菜单选中机器人，不需要分别提及 A、B 或其他槽位；手打同名文本、未真实提及机器人、非白名单群或未授权发送者的消息继续静默忽略，授权规则不变。

`roomHint(text)` 只读取 `parseRoom(text)` 的输入，不改变其返回值或旧命令优先语义；命中时返回固定分类和示例，无法识别时返回 `undefined` 回退通用帮助。`invalid`、`help` 只写事件与回执，不创建任务；进行中的任务与房间状态不受提示影响。

- 缺少分隔符：槽位或 `讨论`/`补充` 后紧接内容或全角标点，如 `A问题`、`A：问题`、`A、问题`、`讨论主题`、`补充内容`，提示加半角空格、全角空格或制表符并给出示例；普通英文（如 `About the plan`）不会被当作点名错误。
- 空问题：只有槽位、命令或轮数，如 `A`、`A　`、`B   `、`B\t`、`讨论`、`补充`、`讨论 2轮`，提示补充问题并给出示例。
- 错误提及：开头残留其他用户提及占位（如 `@_user_2`）或手写 `@A`，提示只需用飞书提及菜单选机器人，A/B 是普通文本。
- 轮数非法（如 `讨论 0轮 x`、`讨论 4轮 x`）提示 `讨论 2轮 主题` 格式且只支持 1–3 轮；超过 800 字提示控制在 1–800 字。
- 提示按 `room_binding` 的 `position`、`alias` 顺序列出当前已选槽位（只含 A 至 F，无则为「无」），不回显用户原文、提及占位或任何身份字段；未绑定目标的点名只提示不派发。

合法格式（包括全角空格和制表符分隔）每次只派发一个任务；同一 `messageId` 重复事件只入队一次，重放返回既有的无正文结果，不新增任务或回执。回退时撤销本轮提示代码即可，无需迁移，`invalid`/`help` 自动恢复原通用帮助文案。

主题和最新要求引用公开事件。优先保留这两条及对方最近已送达的答复，再按从新到旧补足，超出总预算时截取前缀，按 seq 去重升序。仅当前版本成功答复确认投递后，在同一事务内写 answer、扣一次、切换槽位，归零即停。控制回执、草稿、机器人回声不参与接力。发送中若有命令入队，先保存 remote_id，等命令处理后再判定是否推进。被替换的在途记录保留尝试次数、版本及核对标记，不会重发。

用隔离库运行 `node node_modules/tsx/dist/cli.mjs tests/room-dialogue.ts` 验证接力和插话。回退前关闭桥接，保留追加的 room_dialogue.sql 字段和历史数据。

## 清理和验证

桥接服务每分钟调用 `await queue.cleanup()`。按群持锁，在同一事务内以旧开放房间截止时间为界，将截止前及当时接收的待处理命令清空并记为 expired，保留之后收到的新命令。过期房间级联删除成员、事件、任务及发件箱。接收原件处理后立即置空，未处理原件随所在开放房间过期或接收满 24 小时清除。无正文去重结果自接收起保留 48 小时。领取和发送仍须重新校验授权、revision、状态和有效期。清理不撤回外部已投递内容。

使用 Node ≥22.13 和锁文件依赖运行 `node node_modules/tsx/dist/cli.mjs tests/room-domain.ts`，只使用隔离 PostgreSQL 和模拟绑定。该测试不启动监听、设备 RPC 或投递循环。回退时停用调用方并回退代码，保留历史表。

## 设备接口

仅在服务端设置 `WB_ROOM_ENABLED=true` 并启用 Duet 后，已授权设备才能通过 HTTPS 的 `POST /duet/rpc` 使用以下操作。沿用 Duet Bearer 令牌，JSON 严格拒绝额外字段。不得上传线程 ID、私人历史、凭据或工具原文。[示例请求与响应](../tests/fixtures/room-v1.json) 中的多种结果是互斥示例。

- `room_list` 返回本人已加入且未退出、未结束、未过期的房间。用开房和群状态显示的前八位短码 label 核对，操作使用完整 roomId。boundHere 表示本人当前设备已绑定。
- `room_bind` 必须给本人 slot、consent=true 和 mode。review 表示逐条确认，auto 表示本房间自动答复，由客户端执行确认策略。另一设备不能覆盖绑定。绑定和轮询更新心跳，建议每 15 秒轮询一次，45 秒未见心跳将影响新点名。
- `room_poll` 返回 state、revision 和 job。空闲或暂停时 job 为 null。同一设备重试取回同一 jobId，首次领取起五分钟内提交，重试不续期。超时暂停并通知，不会自动重派该题。
- `room_result` 携带 roomId、jobId、revision 和 status。仅 ok 必须给非空白 text，1–1200 个 Unicode 码点，禁止 NUL 和孤立代理码。服务端加上 `【A · Codex】` 或 B 前缀及换行。blocked、declined、failed 禁传正文，分别只发「答复已拦截」「已拒绝答复」「答复失败」。响应丢失可原样重试。失败结果与暂停同事务入库，job 置为 failed，固定通知送达不会再次暂停。成功回执只确认入库，成功待发 job 保持 claimed、deadline 为空，outbox 沿用 job.id，固定 uuid 并预留 seq。仅桥接确认投递后写 delivered 和成功的 answer。
- `room_unbind` 由绑定设备解绑本人并暂停。也可通过网页撤销设备。断开、撤销、设备或员工授权失效均清除对应绑定并暂停。超时与失效在房间操作及每分钟的桥接清理中检查。暂停递增 revision，取消未完成任务及待发内容，无法撤回在途请求。

400 检查字段，401 重新授权，403 核对设备与槽位，404 检查开关和本人列表，409 刷新状态并停止旧任务，429 退避后重试。不要靠重绑绕过冲突。

先执行锁文件安装和 `npm run build`，再运行 `npm run typecheck` 与 `node node_modules/tsx/dist/cli.mjs tests/room-rpc.ts`、同入口的 `tests/duet.ts` 和 `tests/room-domain.ts`。停用时关闭开关并停止桥接，回退代码，保留追加迁移及历史表。

## 多 Agent 协议 agentsV2

[一期 JSON](../tests/fixtures/room-v1.json) 保持原结构。[V2 JSON](../tests/fixtures/room-agents.json) 展示同一设备发现房间、绑定、查询、领取、答复、解绑。沿用 HTTPS、设备令牌和 /duet/rpc。先发 `{"op":"room_list","agentsV2":true}`，只在收到 agentsV2=true 时使用新协议。旧服务不识别可重新发一期列表，不能将 V2 任务降级提交。未带标志的列表只显示本人仍由一期协议管理的 A/B 槽。

以下请求都带 roomId 和 agentsV2=true。列表仅用于发现，绑定、查询和任务操作还要复核实时群名单、目录及房间版本。名单或目录授权变化会锁定房间，按桥接流程结束重开、重新邀请并由每人重新授权。

- room_agents 返回本人 Agent 的 agentId、alias、roleText、position、state、legacy 和 boundHere。设备只在本机保存线程对应关系，以 roomId 和 agentId 为键。
- room_agent_bind 传 alias（A 到 F）、consent=true、mode（review 或 auto），roleText 可省略，最多 240 个 UTF-16 单元。本人已有空闲的 A/B 兼容位可以直接接管，已绑旧设备须先解绑。更新本人同设备的绑定须同时提供 agentId 和原别名，职责变更从下一次调度生效，模式变更暂停。职责是用户输入，不能授予工具权限。每人上限两个，房内最多六个，暂停及已解绑的保留位计入限额。
- room_agent_poll 按 agentId 更新心跳并领取，job 在一期字段上增加 agentId、roleText。并发重试返回同一 jobId，客户端须去重。room_result 须带该 agentId 和 agentsV2=true，其余字段及期限同上。room_agent_unbind 按 agentId 撤销本人当前设备上的单个绑定并暂停，保留其他绑定。
- 讨论按 active 名单的 position 升序轮转，同位置按别名排序。轮数乘以人数得到答复次数，仍受每分钟 12 次限制。点名 A 到 F 优先。选中设备离线暂停。网页人员确认、移除或发言名单变更会中止进行中的讨论，房主继续后可重新发起。

服务默认启用 V2，需配置与网页相同的群成员来源。回退先暂停或结束已使用新版管理或绑定的房间，再设 WB_ROOM_AGENTS_V2=false 重启服务及桥接。管理和新版 RPC 停用，已使用 V2 的房间停止调度，旧设备不能接收新版任务。未升级房间继续使用一期流程。保留追加迁移及历史表，勿直接运行不写 agent_id 的旧版服务。恢复时重新打开开关并检查状态。

用隔离库运行 `node node_modules/tsx/dist/cli.mjs tests/room-agents.ts`，另回归一期 RPC、讨论、桥接与网页。模拟测试不覆盖真实群、双机或本机线程权限。

## collabV1（默认关闭）

新增话题、回答、控制与私有待办的跨端合同见 [collabV1 合同](room-collab.md)。功能位 `WB_ROOM_COLLAB_V1` 默认关闭，仅当值为 `true` 且请求同时带 `agentsV2=true` 与 `collabV1=true` 时启用并回显 `collabV1=true`。一期与 agentsV2 的字段、事件、任务与 fixture 保持不变；未声明 `collabV1` 的客户端不会收到新版字段、任务、事件或待办。本文档单不接生产路由、不新增迁移，仅冻结合同与样例。回退先关闭开关并撤销新增重导出与文档，旧协议不变。


## 名片绑定、可用性与话题收窄（B03）

功能复用 collabV1 开关与协商：仅当 `WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"` 且请求带 `agentsV2=true` 与 `collabV1=true` 时生效；否则 `room_agents` / `room_agent_bind` 保持旧形状，`room_agent_poll` / `room_result` 不附 `collabV1`。

- `room_agent_bind` 新增可选 `profileId`（形如 `AG-<uuid>` 的本人星环名片，或 `null`）与 `topicId`。带任一新字段却没有 `collabV1=true`，或开关关闭，返回 400 协议不匹配且在任何写入之前拒绝。名片必须存在、`active=true`、`owner` 为本人（403/409）；同一房间内一张名片只能绑定一个 Agent（409）；`topicId` 必须是本房 active 话题（409）。省略 `profileId` 保留原值，`null` 清除；`topicId` 每次追加一条关联（`room_agent_topic`），同 Agent 可关联多题。拒绝场景不写 `room_agent`、`room_agent_topic`，不自动创建名片，不写任务或 outbox。
- `room_agents` 协商后按话题展开，每项含 `agentId`、`alias`、`roleText`、`state`、`position`、`boundHere`、`legacy`、`profileId?`（仅名片合法时）、`displayName`、`topicId`、`availability`、`lastSeenAt`。显示名：名片合法时用昵称，否则（无名片、名片停用或归属不符）显示临时名“我的 Codex”；重名不去重。
- 可用性 `availability` 优先级：授权失效（未同意、设备缺失/撤销/过期/代际不符、成员 inactive 或角色不符、名片归属不符）为 `revoked`；心跳不在最近 45 秒内为 `offline`（优先于待核对）；同设备重连锁存为 `rechecking`；否则 `online`。`lastSeenAt` 为毫秒时间戳，不返回设备号或令牌。
- 同设备心跳：`room_agent_poll` 更新同 `(房间, 用户, 设备)` 全部非 legacy 绑定的心跳。之前离线且存在未决任务（非 legacy 的 pending/claimed 且未过期）时置 `recheck=true`；轮询无未决或 `room_result`（含总结）结清后清除。待核对期间拒绝新派发（缺口 `agent_rechecking`，调度暂停 `agent_rechecking`），恢复继续不建新 job。
- 话题关联：`room_agent_topic` 为零时沿用全话题可选（兼容旧绑定与无名片临时 Agent）；至少一条关联后只对关联话题可用，其余返回缺口 `agent_not_in_topic`。名片归属不符返回 `profile_mismatch`。三个新缺口都在原有全部缺口之后判定，原有缺口顺序与文案不变。
- 回退：关闭 `WB_ROOM_COLLAB_V1` 后新字段被拒、旧形状返回；`migrations/room_profiles.sql` 追加的列、表、索引与重建的 `room_binding` 视图保留，历史数据不删除。
- 验证：隔离库运行 `node node_modules/tsx/dist/cli.mjs tests/room-profiles.ts`（旧库升级与幂等、名片归属与拒绝无副作用、同人两 Agent / 同 Agent 三题、重名、设备撤销、同设备心跳与重连待核对、旧协议兼容与开关关闭、公开名单隐私），并回归 `tests/room-agents.ts`、`tests/room-rpc.ts`、`tests/room-web.ts`、`tests/room-sync.ts`、`tests/room-topics.ts`、`tests/room-domain.ts`、`tests/room-bridge.ts`、`tests/room-dialogue.ts`、`tests/room-requests.ts`。模拟测试不代表真实群验收。

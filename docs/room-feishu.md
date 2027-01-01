# 飞书群适配器与自检

默认不监听。仅 `serve` 可启用监听，独立 `worker` 不订阅。现有定向通知沿用原流程。群适配器只接受白名单群中人类通过飞书提及本应用机器人的文本，不读取群历史。

## 先离线验证

在 Halo 仓库根目录使用 Node.js ≥ 22.13。下列命令不需要飞书凭据。自检使用本地假客户端、合成事件和模拟回执。

```powershell
npm ci
npm run typecheck
node node_modules/tsx/dist/cli.mjs tests/room-feishu.ts
node node_modules/tsx/dist/cli.mjs ops/room-probe.ts
```

最后应显示“离线自检通过，未连接飞书”。测试使用锁定版本的 [Node SDK](https://github.com/larksuite/node-sdk)，在本机向事件分发器和 WS 帧处理函数输入合成数据，检查持久接收完成后才确认，接收失败时返回失败确认。离线通过无法证明飞书权限、网络和实际群消息可见性。

## 实群前检查

- [ ] 获得测试授权，指定一个同租户隔离群，通知群成员本次测试会向群内发送一条固定回复。使用企业自建应用，开启机器人能力，发布范围覆盖测试人员，审批发布后将机器人加入测试群。优先使用专用测试应用。
- [ ] 在飞书开发者后台选择[长连接接收事件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/server-side-sdk/nodejs-sdk/handling-events)，订阅[接收消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive) `im.message.receive_v1`。按[官方机器人配置](https://open.feishu.cn/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/quick-start)核对群内提及权限 `im:message.group_at_msg:readonly` 和应用发信权限 `im:message:send_as_bot`。无需申请全群消息或私聊权限。
- [ ] 按[获取群成员列表](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-members/get)开通查看群成员的权限。核对所选员工 ID 在事件和群成员接口中均可用。采用 `user_id` 时还需[获取用户 ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-user-id)权限 `contact:user.employee_id:readonly`。
- [ ] 允许测试进程出站 HTTPS 访问飞书开放平台，以及出站 WSS 连接平台分配的长连接地址。无需对外开放 HTTP 回调。若后台要求先建立连接再保存订阅，应在确定独占后启动下方测试命令，在等待窗口内保存。
- [ ] 确认同一应用在所有机器上的正式消费者、其他自检和调试客户端都已停止。运行中的其他客户端可能分走事件。无法确认独占时保持离线。命令行确认只代表操作人员已经完成检查，程序不能发现其他主机上的客户端。

通过受控环境注入下列配置，避免把真实值写入代码、命令行或工单。工具不会自动读取 `.env`。

| 变量 | 含义 |
|---|---|
| `FEISHU_APP_ID`、`FEISHU_APP_SECRET` | 同一自建应用的 ID 和密钥 |
| `FEISHU_API_BASE` | 可选，默认 `https://open.feishu.cn`，只使用受信任的 HTTPS 地址 |
| `FEISHU_ID_FIELD` | 显式指定 `user_id`、`union_id` 或 `open_id`，须与 Halo 员工 ID 一致。缺失时拒收，不按姓名匹配，不跨应用复用 open_id |
| `WB_ROOM_TENANT_KEY` | 飞书事件头中的 tenant_key，与本地组织编号分别配置 |
| `WB_ROOM_CHAT_IDS` | 允许的 chat_id，多个以英文逗号分隔。实群自检只允许一个隔离群 |
| `WB_ROOM_BOT_OPEN_ID` | 当前应用机器人自己的 open_id，以同应用可信记录为准 |

## 授权实群自检与停用

只在以上检查全部完成后执行。缺少任一确认参数、配置多群，或本进程设置 `WB_ROOM_ENABLED=true` 时拒绝实群启动。

```powershell
node node_modules/tsx/dist/cli.mjs ops/room-probe.ts --live-test --confirm-isolated --confirm-exclusive
```

1. 在 120 秒内，在测试群用飞书的提及菜单选中机器人，再输入“自检”。例如机器人名为星环，消息显示为“@星环 自检”。手打同名文本无效。
2. 仅第一条匹配的命令触发群成员核验。核验通过后，机器人向原群发送一次“【星环自检】已收到测试指令，回群正常。”，取得发送回执后断开并退出。请另在群内核实可见且只有一条回复。仅记录测试版本、结果和数量，不记录正文、标识、密钥或 token。
3. 到时或按 Ctrl+C 会停止监听。已经发出的请求可能仍抵达。若结果不明，先人工检查群消息，避免盲目重复运行。进程退出并确认连接释放后才能恢复其他消费者。回退时停用自检，撤回本次代码和依赖改动，无需数据库迁移或清理历史数据。

## 服务接入

`roomFeishu(receive, options)` 返回 `start()`、`stop()`、`listMembers(chatId)`、`sendText(chatId, text, uuid)`、`inChat(chatId)` 和 `sendDirect(uid, text, uuid)`。第一次握手成功后 `start()` 完成，SDK 自动重连并复用订阅。`stop()` 释放当前连接并使旧回调失效。可通过 `onReconnecting`、`onReconnected` 和 `onFailure` 观察连接状态。`inChat` 只查白名单群内本机器人是否仍在群（群不可用或权限不足时抛错，由调用方区分移除与暂时不可用）；`sendDirect` 向单个员工发同样只含 text 的最小消息（沿用同一转义、同一 uuid 规则，不读群历史），权限不足时抛出 `denied`。

只有真实提及机器人且去掉该提及后正文非空的消息才会进入 `receive`；普通文本（如 `A 问题`）、只提及其他用户、手打 `@星环` 等同名文本均静默忽略，不产生输入或回复。其他用户的提及占位保留在文本中，由服务端给出格式提示（只需用飞书提及菜单选机器人，A/B 是普通文本）。适配器的接收与过滤行为不因该提示改变。

- `receive` 只等待持久接收，入参为 `{tenantKey, chatId, messageId, eventId, senderId, text, createdAtMs}`。SDK 将 v2 事件头和事件内容展开为一层。适配器根据机器人 open_id 和正文中的提及占位符去除本机器人提及。持久接收失败应抛错。服务将事件持久去重并按群消费，桌面设备承担模型调用。自检只在本进程内限制一次回复。
- `listMembers` 按指定 ID 类型逐页返回成员 ID，权限不足、成员信息缺失或翻页中断时整次失败。收发和查成员均检查群白名单。
- 调用方将可信来源前缀（如“【A】”）和公开答复一起传给 `sendText`，目标使用原始输入的 chatId。[发消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create)只发送 text，替换可能触发[提及标签](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/guide/faq)的字符，成功返回 message_id。适配器不自动重试。调用方若在飞书去重窗口内重试同一逻辑消息，须沿用同一个 uuid。
- `RoomFeishuError.kind` 区分配置错误 `config`、拒绝 `denied`、限流 `rate_limit`、超时 `timeout`、服务或网络不可用 `unavailable`、不完整回执 `invalid_response`、连接失败 `connection` 和持久接收失败 `receive`。排查时只记录类别和计数。

## 服务预检与停发

1. 先按上表核对配置，使用 HTTPS、飞书登录、同应用且同字段的员工 ID、可用的目录同步和同一 PostgreSQL 库。确认应用没有其他消费者（包括自检）后设置 `WB_ROOM_EXCLUSIVE=true`。跨库和第三方消费者无法自动检测。不要用事务池代理代替 PostgreSQL 会话。
2. 保持 Duet 启用，设置 `WB_ROOM_ENABLED=true` 后启动服务。多实例按应用竞争数据库会话锁。每群按入库顺序处理，拒绝超过五分钟或早于已接受指令的普通消息，停止类命令优先保障。群名单变化、目录超过一分钟未刷新、核验失败或答复授权失效时暂停，排查后由房主结束并重新开房授权。
3. 发送沿用同一 uuid，短暂错误分别等待 1、3、10、30 秒，限流时可更长。最多五次。[发送消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create)的去重窗口为一小时，服务在首次尝试后 59 分钟停止重试。重启前检查待发送量及 `room_outbox.needs_check` 数量，恢复后按原记录重试。待核对消息人工对照原群，勿重置计数或用新 uuid 补发。
4. 紧急停发时停止所有 serve 实例，关闭开关并重启，确认没有其他监听者。必要时回退代码并保留表。外发请求与本地事务无法原子提交，已发请求可能仍抵达。服务监听期间每分钟清理，房间及关联记录保留 24 小时，入库原文处理后清空，未处理原文最长 24 小时，去重键保留 48 小时。停机期间清理顺延至恢复。清理本地记录不会撤回飞书消息。

## 已有群发起协作（一起看看）

在已准入的已有飞书群里，成员真实提及机器人后用确定性的「一起看看」入口发起一次群内协作。全程不调用模型：建房间、建请求与邀请、发固定回执和查进度都只用纯函数解析和 PostgreSQL。

### 三步启用

1. 已有群加机器人并准入：把测试应用机器人加入目标群，群 `chat_id` 填入 `WB_ROOM_CHAT_IDS`（见上表）。群成员变化、机器人被移出或群不可用时立即停发，见下文。
2. 群成员发起：成员用飞书提及菜单选中机器人，正文以「一起看看」开头。默认不写群 ID、模式、轮次、A/B 或分工，按当前群成员（连同发起人）自动定：两人为 `independent`、每人各答一次共 2 次回答（回答次数取自 B02 的 `expectedTurns`，不手写）；一人为 `solo`。默认问题为固定文案「请各自看完这份材料后回答一次：你的判断、依据与建议。」。示例（材料全部虚构）：

   ```text
   @星环 一起看看 材料：虚构活动方案：预算一万元，分两期执行。
   @星环 一起看看 陈屿、林澄 各自看看 这条
   材料：虚构活动方案：预算一万元，分两期执行。
   @星环 一起看看 确认
   @星环 一起看看 取消
   @星环 一起看看 进度
   ```

   「确认一起看看」「取消一起看看」也可作为整句使用；旧 `@` 房间命令（加入、状态等）仍优先，永远按旧行为处理。群内普通聊天即使包含这些字，只要不是以「一起看看」开头整句或整句确认/取消，都不触发入口。
3. 本人处理待办：确认后只建本群唯一房间（本群已有入口房间且条件满足时发现并复用，不建第二间）和本次请求，给每名人工目标建一条本人待办（`room_invitation`），不建 `room_job`、不代答。发起人在群里只会看到固定回执，提示相关同事本人到星环桌面端（或已登录的星环网页端）「待办」查看并自行处理；他人不能代看、代答。入口待发与回执记录在 `room_entry` / `room_entry_outbox`。

### 材料来源与不能核验时

- 只接受两种来源：① 本人主动粘贴的原文（行首「材料：/引用：/原文：」标记，或围栏代码块，≤ 4000 码点）；② 用飞书回复引用本群当前房间已公开、已送达且对本人可见的公开消息（其 `seq` 作为 `sourceSeq` 提交，确认时由既有校验复核，材料取该公开事件正文）。
- 其他来源（未公开、待送达、不确定、已取消、早于本人可见范围、跨房、普通群消息、历史群消息）一律不读取、不猜测。此时回执固定提示「无法核验你引用的来源，请把原文粘贴成本条」，并把已解析的问题（目标、模式、轮次）保留为草稿；同一人随后只发 `@星环 一起看看 材料：〈原文〉` 即可续填材料并转入待确认提案。

### 会展示什么、绝不展示什么

- 提案回执只展示：材料预览（粘贴原文的前 300 码点，超过时注明总字数，确认后冻结共享全文）、参与者人数、回答次数（如「2 次（每人 1 次，各答一次后自动停止）」）、是否有临时分工、「材料与回答全群可见」与确认/取消时限（10 分钟）。确认回执只固定说明人数、回答次数、可见范围与去待办处理，并提示可用「一起看看 进度」查看。
- 群内任何回执、私聊提示和日志都不出现：邀请 ID、房间 ID、草稿、答复正文、token、链接或 `/rooms/` 路径、材料之外的个人身份信息。私聊提示只有固定最小文案（说明有 1 条本人待办、请看桌面端或网页端「待办」、不要转发），不含具体房间或邀请。
- 进度回执（只读）：只报房间短码（房间 ID 前 8 位）、状态、已回答次数/总次数、等待人数与过期人数；已完成时报「已完成（d/total），已停止，不再派发」；本群无可用房间或本人不在房内时只回固定提示。

### 个人私聊提示与降级

- 有投递能力且通过校验时，确认后除群内回执外，另外给每名待办本人发一条上述最小私聊提示；首次尝试遇到拒绝即视为该能力不可用：本进程此后不再尝试私聊（只发群内回执），并取消该群剩余待发的私聊提示。
- 单聊提示与群回执共用同一退避与去重规则：短暂错误按 1、3、10、30 秒退避且沿用同一 uuid，最多五次，首次尝试 59 分钟后不再重试。重启前检查 `room_entry_outbox` 中未送达与 `needs_check` 的行。

### 立即停发条件

- 成员名单变化（目录或实时群成员与房间不一致）、目录超过一分钟未刷新或成员不再活跃核验失败：取消该群全部入口待发（已尝试过的行标 `needs_check`）、暂停房间并标记需重新开房，不向群里继续发送。
- 机器人被移出群或群接口明确拒绝（`is_in_chat` 返回不在群或拒绝）：除上述取消与暂停外，本进程在此群保持停发直到选主变化。
- 群暂时不可用（超时、限流、服务错误）：本轮不发送，也不取消，按退避重试；期间不改变房间状态。
- 入口待发行与既有房间外发共用同一把群锁与同一套存活/选主校验，提交前的修改也不可能漏发。

### 开关与回退

- 复用现有开关交集：`WB_ROOM_COLLAB_V1=true`、`WB_ROOM_ENABLED=true` 且 `WB_ROOM_AGENTS_V2` 不为 `false` 时入口才生效，默认关闭，不新增任何环境变量。
- 关闭时同一段文本按旧路径处理（回落到旧通用帮助/旧命令），不写 `room_entry` / `room_entry_outbox`，旧 `@` 语法与旧群范围不变；已建房间、请求、邀请保留，回退只需关闭开关并重启，无需迁移或删表。迁移只在 `room_group_entry.sql` 中追加两张表，可重复执行，也适用于从旧库升级。

## 群内私有操作能力核对与安装入口（B12 #165）

本人待办（B06）只在已登录网页与桌面待办由本人处理；群内不提供私有按钮，也不放任何可消费的私人令牌、链接或 `rr_` 引用。本单逐项核对飞书私有操作能力，未验证的能力全部默认关闭。

### 已用 SDK 与已授能力（离线可核对）

- 已用 SDK：`@larksuiteoapi/node-sdk@1.78.0`。只使用长连接（`WSClient`）与 `EventDispatcher` 注册 `im.message.receive_v1`；出站只用 `im/v1/messages` 的 `msg_type:"text"`（群内固定回执 `sendText`、一条固定最小私聊提示 `sendDirect`）、`chats/:id/members` 与 `members/is_in_chat`。SDK 类型里虽有 `CardActionHandler` 与 `card.action.trigger`，本工程未接入，也没有 HTTP 卡片回调端点。
- 已授能力（见上文实群前检查）：`im:message.group_at_msg:readonly`、`im:message:send_as_bot`、查看群成员权限、可选 `contact:user.employee_id:readonly`。未申请全群消息读取、私聊读取或卡片回调所需权限。

### 逐项结论（均未验证 → 默认关闭）

适配器导出只读常量 `FEISHU_PRIVATE_CAPABILITIES = Object.freeze({ groupCardPrivate:false, cardCallbackIdentity:false, quotedBodyRead:false })`，三项恒为 `false` 且不可修改，不提供启用开关；启用任一项须另立单并按实群授权重新验证。

| 能力 | 核对结论 | 未具备时的行为 |
|---|---|---|
| 群卡片私有可见性 | 未验证。适配器不构造卡片消息，不发送任何群内私有卡片。 | 群内只发送 B08 既有固定文本回执与一条固定最小私聊提示（不含房间/邀请 ID、正文、链接、引用或令牌）；私人内容只出现在已登录网页与桌面待办。 |
| 回调身份 | 未验证。`card.action.trigger` 的 operator 与 Halo 员工 uid 的可信映射尚未验证（`FEISHU_ID_FIELD` 可为 `user_id`/`union_id`/`open_id`，事件与接口字段必须一致）。适配器不注册卡片回调，不信任卡片回传的任何身份字段，不做 open_id/user_id 互推。 | 群内不提供「本人接收/拒绝/转待办」按钮；私有动作（本人待办、回复、拒绝、转待办）只在已登录网页或桌面待办由本人完成，不请他人代按。 |
| 引用正文可取性 | 未验证且未授权。适配器只用 `parent_id`/`root_id` 作为 `selection.messageId` 定位，不向飞书读取被引用或历史消息正文。 | 引用来源仍只接受本房间已公开、已送达且本人可见的公开事件（B08 既有口径），否则固定提示粘贴原文。 |
| 可信本人交互路径（已具备，非新增能力） | 群内固定回执与一条固定最小私聊提示（`sendDirect`）；已登录星环网页（Cookie + 同源 + `X-WB-CSRF` + 成员/目录/会话核验）；桌面本人待办。 | 群内任何文案都不放可消费的私人令牌；`rr_` 定位引用只在本人已登录网页签发与解析，不进群消息或私聊提示。 |

### 安装入口（WB_ROOM_INSTALL_URL）与回退

- 普通成员阅读与手写回复零安装要求；未安装桌面端时，本人待办（存在「用我的 AI」动作）在无可用在线 AI 的分支展示单个可配置的员工可访问 HTTPS 安装入口。
- `GET /rooms/return/entry` 与 `WB_ROOM_INSTALL_URL` 沿用 B06 同一开关交集（`WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"` 且协商通过）；关闭或未登录返回 404 空体。已配置返回 `{install:url}`，未配置返回 `{}`。
- `WB_ROOM_INSTALL_URL` 可选、默认未配置：只接受绝对 `https` 地址，不含用户名密码、空白与控制字符、长度不超过 512；未设置、空串或任何非法值都按未配置处理，绝不回显原值。未配置时网页只提示「未配置安装入口，请联系管理员获取员工可访问的安装方式」，不硬编码发布地址；配置后只展示链接（`target="_blank" rel="noreferrer"`），不校验可达性、不代理安装包、不发布任何产物。登记见 `.env.example` 与[部署与恢复](部署与恢复.md)变量表。
- 安装后重入路径：未安装 → 网页「安装桌面端」→ 安装并绑定本人设备 → 重新登录网页协作室 → 本人待办「回到原题」或继续用「用我的 AI」。
- 回退：删除 `WB_ROOM_INSTALL_URL` 即不再展示链接（回到引导管理员）；关闭 `WB_ROOM_COLLAB_V1` 即三条 B12 路由 404 空体，既有待办与公开历史保留。
- 离线边界：本单所有测试只用假客户端与合成材料，断言运行期无卡片、回调或引用正文读取调用；模拟测试不代表真实群的私有卡片可见性、回调身份或权限验收。


## 群内自然语言切换汇报（C04 #162）

群成员在群内明确 @机器人 并说出整句模板时，可在既有入站消费事务内切换**本人**的汇报约定（不新建、不替他人、不确认扩大）。沿用 B08 群入口同一开关交集（`WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"` 且协商通过），默认关闭；不新增环境变量或迁移，`room_report_change.source` 约束不变（变更记录归入既有 `instruction`）。

### 触发条件（全部满足才处理）

- 适配器只接收白名单群内人类 @机器人 的文本（`sender_type:"user"`，已丢弃机器人消息与未提及消息，机器人回声不会进入 `room_inbox`）；
- consume 中房间存在且未结束未过期、目录/名单新鲜（`fresh`、`valid`）且发送者 epoch 匹配；
- 先判 B08 群入口（`parseGroupEntry`）：只有其结果为 `none` 时才尝试汇报切换；
- `parseReportSwitch({text, source:"member_mention"})` 非 `none`（普通群发言、旧命令「暂停/继续/结束/补充」、含材料/引用/代码块的消息、致谢与疑问句均返回 `none`，零副作用，原样落入既有 legacy 路径，SQL 与返回值逐字不变）。

### 固定群回执（`reportSwitchNotices`，不回显输入原文）

- `stopped`：「【星环】已按你的指令暂停自动汇报；工作继续，原进度与已公开内容保留。」
- `review_required`：「【星环】已按你的指令收紧为：自动外发前先由本人审核。」
- `replace_review`：「【星环】已按你的指令收紧为：先由本人审核，且不自动发到群。」
- `confirm_required`：「【星环】这次调整会扩大可见范围或自动外发强度，需要你本人核对确认；请在星环网页房间的「汇报」面板或本人绑定设备上确认，确认前不生效。」
- `no_report`：「【星环】本群没有你本人的汇报约定；创建约定后才能在这里切换。」
- `ambiguous_report`：「【星环】你本人在本群有多条汇报约定，请到星环网页房间的「汇报」面板选择具体工作后切换。」
- 缺项（`ambiguous_switch` / `text_too_long`）：`reportSwitchPrompts` 文案加【星环】前缀（只问缺项，不转发、不冻结、不改版本）。
- `ok`：「【星环】已是该设置，未做任何变更。」；其余结果（`denied`/`stale_revision`/`expired`/`frozen`/`conflict`/`invalid` 等）：「【星环】当前房间或汇报状态不允许这次切换；未做任何变更，请到星环网页房间查看。」

### 执行与边界

- 接线：`packages/db/room-report-switch.ts`（`applyReportSwitchTx`：解析 → `controlReportActTx` → 固定回执入既有 `room_entry_outbox`）与 `packages/db/room-bridge.ts`（`BridgeQueue.consume` 在群入口之后、legacy `apply` 之前只调用一次）；`packages/db/room-report.ts` 新增 `controlReportActTx`，在调用方已持锁事务内只取本人（`owner_uid=actorUid`）在本房的有效约定（`state IN (active,frozen)` 且未过期）：0 条 `no_report`、多条 `ambiguous_report`、唯一一条则用其当前 `policy_version` 组装既有 `reportAct` 后走 `actInTx(entry:"control")` → `decideReport`。
- `requestId = "fs_" + hash(messageId)`：同一条入站消息重放返回原结果，不重复 +1 版本；命中后 `room_inbox` 同事务置 `state=done, input=NULL, result={code}` 并按既有规则推进 `command_ms`。
- 群内永不确认扩大：解析器不产出 `confirm`，`controlReportActTx` 也不接受 `confirm`；`widen` 与变宽 `update` 只产生 `widen_auto` 待确认方案，回执只给指引。停发与收紧不暂停房间、不取消工作、不改 `room.revision`，`room_report_public` 只在 C02 送达确认时写入（关闭汇报后任务继续，原进度与最后公开内容保留）。
- 开关关闭时 `consume` 不调用切换层，legacy 路径逐字一致；回退只需关闭 `WB_ROOM_COLLAB_V1` 或回退代码，既有约定、快照与待确认行保留。
- 验证：`tests/room-report-ui.ts`（真实隔离 PostgreSQL + `BridgeQueue`/假适配器，不连真实飞书）覆盖：成员 @机器人「先给我看」→ `mode=review`、版本 +1、`change.source=instruction`、`room_entry_outbox` 新增 1 条固定文案且不含输入原文；「先别发了，继续做」→ `mode=off` 且房间/任务/已公开快照不变；「做完只发结果」在 review 下 → `confirm_required` + 待确认方案；「可以直接发群」只产生 pending、零外发；「群里先不发」只回缺项且不冻结；无本人约定 / 多条本人约定 → 固定提示且不改任何约定；他人约定不受影响；同 `messageId` 重放幂等；普通群发言与机器人回声不触发；开关关闭时 legacy 结果逐字一致。

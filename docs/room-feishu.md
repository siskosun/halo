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

`roomFeishu(receive, options)` 返回 `start()`、`stop()`、`listMembers(chatId)` 和 `sendText(chatId, text, uuid)`。第一次握手成功后 `start()` 完成，SDK 自动重连并复用订阅。`stop()` 释放当前连接并使旧回调失效。可通过 `onReconnecting`、`onReconnected` 和 `onFailure` 观察连接状态。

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

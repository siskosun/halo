# 星环网页房间接口

沿用[群桥接配置](room-feishu.md)和[一期命令](room-v1.md)。生产只在 HTTPS、飞书登录、WB_ROOM_ENABLED=true、WB_ROOM_EXCLUSIVE=true 且未停用 Duet 时注册。网页复用浏览器登录 Cookie，拒绝 Authorization 头和代理身份。每次请求重新读取白名单群成员，核对租户、开房快照、最近 60 秒目录同步、有效员工 epoch 和未退出成员身份。成员服务失败时不使用历史名单。响应禁止缓存。未授权读返回空体 404，列表过滤无权访问的房间。

## 阅读

- GET /rooms 返回 `{rooms:[{roomId,label,state,revision,expiresAtMs,members:[{uid,slot}]}]}`。label 是房间短码。结束后仍可读至过期。有效期自开房起默认 24 小时，读写不续期。
- GET /rooms/:id/events?after=0&limit=50 返回 `{items:[{seq,actor,source,kind,text,delivery}],nextAfter,hasMore}`。after 默认 0，limit 默认 50，允许 1 到 100。按 seq 升序读取大于游标的事件。下一页使用 nextAfter，空页保持游标。答复预留序号在群确认前阻挡后续翻页，hasMore=false 时仍需轮询。刷新待送达状态时重读该页，按 seq 合并。
- actor 是 A、B 或 system，source 是 feishu、web、agent 或 system。人类发言保留公开指令，含补充、点名和讨论前缀，沿用事件 kind=question。Agent 只公开已确认的 answer。delivery 反映关联群回执，pending 待发，delivered 已确认，cancelled 已取消，uncertain 待人工核对。普通闲聊、私聊、设备凭据、草稿、被拒绝的答复和工具输出不进入时间线。
- 一期只展示已保存事件。未保存的原文与历史不可恢复，不拉取群历史补齐。

## 发言与控制

POST /rooms/:id/messages 使用同源 Origin、X-WB-CSRF 和 JSON。clientMessageId 必填，1 到 128 个英文字母、数字、下划线或连字符。例如

```json
{"clientMessageId":"example-1","kind":"ask","target":"B","text":"请核对结论"}
```

say 携带 text 表示补充。ask 还需 target 为 A 或 B。discuss 携带 text，可用「2轮 主题」指定轮数，默认 1，最多 3。正文限 1 到 800 字。pause、resume、end 无额外参数，继续与结束限房主。状态、设备就绪和抢占规则与群相同。

响应为 `{code,roomId?,seq?}`。queued 或 recorded 表示已入库，群回显以「网页用户」标明发言人，确认后才可领取任务。群原文不回送。桥接沿用同一 UUID 重试，最终投递不明时暂停并标记待核对，按一期流程重新开房。房间、员工与客户端 ID 相同时，重试同一命令返回原结果，异载荷返回 409 conflict。409 wait 表示有更早群命令，可稍后原样重试。409 closed 或 denied 表示当前不可执行。参数错误返回 400。

## 验证与回退

隔离环境运行 npm run typecheck，再用 node node_modules/tsx/dist/cli.mjs tests/room-web.ts 测试，按相同入口回归 room-dialogue、room-bridge 和 room-rpc。模拟测试不代表真实群验收。回退先关闭房间开关并停止桥接，再回退服务代码，保留 room_web.sql 的追加字段、表与历史。

## 多人房间

GET /rooms 的成员增加 role（host、member、observer），非一期成员的 slot 可为空。agents 数组提供 uid、alias、agentId、roleText、position、state、legacy、consent 和心跳 online。新成员发言使用 member 标记，Agent 别名和 ask.target 可为 A 到 F。未确认的邀请单独列入 invitations，只含 roomId、role 和 invited=true。

POST /rooms/:id/members 沿用发言接口的身份、同源和 CSRF 验证。成功返回 `{"code":"ok"}`。以下 JSON 操作都要在当前群基线和员工目录有效时执行。

| 请求 | 限制及效果 |
| --- | --- |
| `{"action":"invite","uid":"qa","role":"member"}` | 房主邀请 member 或 observer。含待确认者最多 12 人。启用新版管理后不再开放一期群指令自助加入。 |
| `{"action":"accept"}` | 本人确认。旁听者可读、退出或同意共享，不能发言、派发、控制或绑定。 |
| `{"action":"leave"}` 或 `{"action":"remove","uid":"qa"}` | 本人退出或房主移除，立即撤销读取与未完成任务。房主用结束命令。已退出者本房不再邀请。 |
| `{"action":"configure","agentId":"12345678-1234-4123-a123-123456789abc","position":2,"state":"paused"}` | 房主选择发言顺序 1 到 6，active 参与接力，paused 排除。 |
| `{"action":"removeAgent","agentId":"12345678-1234-4123-a123-123456789abc"}` | 房主释放别名，旧 ID 失效。房主不能代绑或更改他人的职责、设备和权限。 |
| `{"action":"shareHistory"}` | 本人同意后续 Agent 使用较早的公开上下文。新成员确认时重置同意，所有已加入者重新同意前按最晚加入序号截断。已退出者无法再同意，可结束重开。 |

网页历史始终从本人加入序号起读，共享上下文不会扩大网页翻页范围。已投递的飞书历史由群策略控制。授权与回退见[设备协议](room-v1.md)。

## collabV1

话题、控制与私有待办跨端合同见 [collabV1 合同](room-collab.md)。网页接口沿用现有登录 Cookie、同源 Origin、X-WB-CSRF 与 /rooms 路由；仅当服务端开关 `WB_ROOM_COLLAB_V1` 打开（默认关闭）且请求同时声明 `agentsV2=true` 与 `collabV1=true` 时返回新版字段并回显 `collabV1=true`。未协商或开关关闭时响应与现有接口完全一致，不附加新字段，不推送新版任务、事件或待办。公开时间线不得出现 `tid`、草稿、目录、工具日志与公开面 `profileId`；私有待办只返回本人元数据，查询他人与不存在统一 404 空体。本单只冻结合同，不注册生产路由、不新增迁移。

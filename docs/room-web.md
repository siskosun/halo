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

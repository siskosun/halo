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

发起人占 A，可单独使用。另一名基线成员在 active 时用「加入」占 B。参与者用「状态」查看两个槽位就绪情况。点名为 A 或 B 后接空格及 1–800 个 Unicode 码点。未知命令给出帮助。本人退出撤回授权并保留原槽位，不能借继续恢复，已退出的发起人仍可结束。暂停、退出和结束递增 revision，取消 pending/claimed 任务与未投递消息，仅留下新版本固定回执，不保证撤回已经发出的请求。

绑定数据由设备端接口后续提供。room_member.device 和 job.device 保存设备编号快照，Duet 可独立清理设备。派发时按组织、本人、epoch、有效期和撤销状态重查 duet_device，要求 consent 且房间心跳 seen 距今不超过 45 秒。未绑定、离线或忙均不积压。job.events 仅含公开 question 和 answer 的连续后缀，按 seq 正序，最多 8 条、合计 4000 码点。answer 只能由后续投递流程确认送达后写入，禁止将待发回复加入上下文。

## 清理和验证

后续桥接服务每分钟调用 `await queue.cleanup()`。按群持锁，在同一事务内以旧开放房间截止时间为界，将截止前及当时接收的待处理命令清空并记为 expired，保留之后收到的新命令。过期房间级联删除成员、事件、任务及发件箱。接收原件处理后立即置空，未处理原件随所在开放房间过期或接收满 24 小时清除。无正文去重结果自接收起保留 48 小时。领取和发送仍须重新校验授权、revision、状态和有效期。清理不撤回外部已投递内容。

使用 Node ≥22.13 和锁文件依赖运行 `node node_modules/tsx/dist/cli.mjs tests/room-domain.ts`，只使用隔离 PostgreSQL 和模拟绑定。本阶段不启动监听、设备 RPC 或投递循环。回退时停用调用方并回退代码，保留历史表。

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
{
  "clientMessageId": "example-1",
  "kind": "ask",
  "target": "B",
  "text": "请核对结论"
}
```

say 携带 text 表示补充。ask 还需 target 为 A 或 B。discuss 携带 text，可用「2轮 主题」指定轮数，默认 1，最多 3。正文限 1 到 800 字。pause、resume、end 无额外参数，继续与结束限房主。状态、设备就绪和抢占规则与群相同。

响应为 `{code,roomId?,seq?}`。queued 或 recorded 表示已入库，群回显以「网页用户」标明发言人，确认后才可领取任务。群原文不回送。桥接沿用同一 UUID 重试，最终投递不明时暂停并标记待核对，按一期流程重新开房。房间、员工与客户端 ID 相同时，重试同一命令返回原结果，异载荷返回 409 conflict。409 wait 表示有更早群命令，可稍后原样重试。409 closed 或 denied 表示当前不可执行。参数错误返回 400。

## 验证与回退

隔离环境运行 npm run typecheck，再用 node node_modules/tsx/dist/cli.mjs tests/room-web.ts 测试，按相同入口回归 room-dialogue、room-bridge 和 room-rpc。模拟测试不代表真实群验收。回退先关闭房间开关并停止桥接，再回退服务代码，保留 room_web.sql 的追加字段、表与历史。

## 多人房间

GET /rooms 的成员增加 role（host、member、observer），非一期成员的 slot 可为空。agents 数组提供 uid、alias、agentId、roleText、position、state、legacy、consent 和心跳 online。新成员发言使用 member 标记，Agent 别名和 ask.target 可为 A 到 F。未确认的邀请单独列入 invitations，只含 roomId、role 和 invited=true。

POST /rooms/:id/members 沿用发言接口的身份、同源和 CSRF 验证。成功返回 `{"code":"ok"}`。以下 JSON 操作都要在当前群基线和员工目录有效时执行。

| 请求                                                                                                    | 限制及效果                                                                                                                                |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `{"action":"invite","uid":"qa","role":"member"}`                                                        | 房主邀请 member 或 observer。含待确认者最多 12 人。启用新版管理后不再开放一期群指令自助加入。                                             |
| `{"action":"accept"}`                                                                                   | 本人确认。旁听者可读、退出或同意共享，不能发言、派发、控制或绑定。                                                                        |
| `{"action":"leave"}` 或 `{"action":"remove","uid":"qa"}`                                                | 本人退出或房主移除，立即撤销读取与未完成任务。房主用结束命令。已退出者本房不再邀请。                                                      |
| `{"action":"configure","agentId":"12345678-1234-4123-a123-123456789abc","position":2,"state":"paused"}` | 房主选择发言顺序 1 到 6，active 参与接力，paused 排除。                                                                                   |
| `{"action":"removeAgent","agentId":"12345678-1234-4123-a123-123456789abc"}`                             | 房主释放别名，旧 ID 失效。房主不能代绑或更改他人的职责、设备和权限。                                                                      |
| `{"action":"shareHistory"}`                                                                             | 本人同意后续 Agent 使用较早的公开上下文。新成员确认时重置同意，所有已加入者重新同意前按最晚加入序号截断。已退出者无法再同意，可结束重开。 |

网页历史始终从本人加入序号起读，共享上下文不会扩大网页翻页范围。已投递的飞书历史由群策略控制。授权与回退见[设备协议](room-v1.md)。

## 同步范围与阶段总结

本组能力沿用网页房间的登录、同源、CSRF 与成员校验，仅当 `WB_ROOM_ENABLED=true` 且未停用 `WB_ROOM_AGENTS_V2` 时开放，不新增开关。每次访问照常核对白名单群成员、目录同步与有效成员，未授权与不存在统一返回 404 空体。旁听（observer）可读取策略与自己的草稿列表，但不能修改策略、提案、确认或派发总结；房主与成员可派发和确认自己的草稿。

### 同步策略

房间字段 `sync_policy` 取 `full`（默认，完整同步）、`digest`（摘要同步）或 `notice`（仅通知）。出站类别：`status`（固定状态通知，如暂停、继续、排期失败回执）、`human`（网页人类公开发言）、`answer`（Agent 普通答复）、`summary`（已确认公开的阶段总结）。

| 策略   | status                       | human  | answer               | summary                |
| ------ | ---------------------------- | ------ | -------------------- | ---------------------- |
| full   | 飞书                         | 飞书   | 飞书（群确认后公开） | 飞书（确认公开后入队） |
| digest | 飞书                         | 飞书   | 仅网页               | 飞书                   |
| notice | 飞书（固定状态通知，无正文） | 仅网页 | 仅网页               | 仅网页                 |

未列入矩阵的类别（含未来新增类别）一律按仅网页处理。“仅网页”不是丢弃：受限策略下 Agent 答复在 `room_result` 同一事务内写入公开时间线，并把 outbox 记为 `state='delivered', channel='web', remote_id=NULL`；网页人类发言在发言同一事务内同样记为网页交付。这些行不进入飞书发送队列，不调用飞书，也不伪造飞书回执。`full` 保持一期路径：答复先待发飞书，群回执确认后才公开。

- `GET /rooms/:id/sync` 返回 `{policy,revision,pending?}`。`revision` 与房间同源。`pending` 为待确认的扩大提案：`{id,policy,baseRevision,createdBy,createdAtMs,required,confirmed}`。
- `POST /rooms/:id/sync` 需 `requestId` 与 `expectedRevision`，严格对象，多余字段返回 400。成功返回 `{code:"ok",policy,revision,pending?,applied?}`，业务拒绝返回 409 并在 `code` 中给出原因：`denied`、`closed`、`expired`、`stale_revision`、`no_proposal`、`requires_proposal`、`not_widening`、`conflict`。失败结果不记入幂等表；同 `requestId` 同载荷重放原结果，异载荷返回 `conflict`。

| 请求                                   | 限制及效果                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"action":"set","policy":"digest"}`   | 房主执行。收紧或同级变更立即生效：`revision` 加一，同事务取消超范围的待发行（未尝试发送者 `needs_check=false`，已尝试发送者 `needs_check=true` 待人工核对），其对应任务一并取消；仍在范围内的待发行沿用新 `revision` 继续发送。不撤回、不删除已写入飞书群的历史消息，也不回填被取消的历史。扩大到更宽策略返回 `requires_proposal`，必须走提案。 |
| `{"action":"propose","policy":"full"}` | 房主发起扩大提案并写入房间的待确认状态；提案本身不改策略和 `revision`。`required` 为当前活跃成员快照：host 与 member，不含待接受邀请、已退出者与旁听。非扩大返回 `not_widening`。                                                                                                                                                               |
| `{"action":"confirm"}`                 | `required` 内成员确认，按当前 `revision` 校验，过期返回 `stale_revision`；无提案返回 `no_proposal`，不在 `required` 中返回 `denied`。全员确认后同一事务应用新策略、清空提案并使 `revision` 加一（`applied=true`）；部分确认只记录，不生效、不外发。                                                                                             |
| `{"action":"withdraw"}`                | 房主撤回提案；无提案时幂等成功。                                                                                                                                                                                                                                                                                                                |

成员插入、接受邀请、角色变化、退出、被移除，以及房间结束时，均由数据库触发器清空待确认提案；暂停、继续等无关的 `revision` 变化不清空，确认时以当前 `revision` 校验。收紧后若队列中已有已领取（claim）但尚未确认发送的飞书行，桥接在 check 阶段按最新策略复核，不允许时返回失败让 worker 中止，适配器零发送，该行记为 `cancelled` 且 `needs_check=true`。放宽策略不会重新发放历史上被取消的答复。旧写入方未提供类别时由数据库触发器按事件与任务来源派生类别，不依据文本内容猜测。

### 阶段总结

- `GET /rooms/:id/summaries` 返回 `{revision,summaries:[{draftId,agentId,floorSeq,fromSeq,toSeq,state,text,citations,createdAtMs}]}`，只列出请求人本人的草稿与无效草稿，`citations` 为正文中 `#数字` 引用去重升序。
- `POST /rooms/:id/summaries` 需 `requestId` 与 `expectedRevision`，严格对象，多余字段返回 400。

| 请求                                                        | 限制及效果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"action":"request","agentId":"…","fromSeq":3,"toSeq":20}` | 房主或成员向指定 Agent 派发总结任务。`floorSeq` 取所有未退出、非待邀请成员（含旁听与请求人）、请求人网页可见下限与目标 Agent 主人可见下限的最大值；`fromSeq` 默认等于 `floorSeq` 且不得早于它，`toSeq` 默认当前最大公开序号且不得早于 `floorSeq`，区间无可用公开内容返回 `out_of_scope`。材料只含 `[floorSeq,toSeq]` 内公开的 question、answer、material 文本（每条 `#seq actor：` 前缀，至多 40 条 / 3000 码点），另附序号 0 的总结指令。任务 `purpose='summary'`，占用房间唯一在途位并受每房每分钟 12 次派发限速，冲突或限速返回 409 `busy`，不暂停房间。目标 Agent 离线、未授权、已撤销或代际不符返回 409 `offline`，此时不改房间状态、不写事件、不建任务、不写草稿，稍后可用同一 `requestId` 重试。                                                                    |
| `{"action":"confirm","draftId":"…"}`                        | 草稿所有者确认公开。要求房间未过期未结束且处于 active（否则 `expired`、`closed` 或 `busy`）、`expectedRevision` 匹配（否则 `stale_revision`）、草稿仍为 `draft`（无效草稿返回 `invalid`，已公开或已丢弃返回 `conflict`）、当前重算的 `floorSeq` 与草稿一致且 `toSeq` 不早于 floor、`toSeq` 对应公开事件仍存在（否则 `stale_scope`），以及草稿全部 `#数字` 引用均落在 `[floorSeq,toSeq]` 的公开事件内（越界或非公开引用返回 `invalid`）。通过后同一事务以 `kind='answer'`、`source='web'`、`authorUid=确认人` 写入新公开事件，正文为 `【阶段总结】` 换行加草稿正文（草稿正文上限 4089 码点，加前缀共 4096）；outbox 类别 `summary`，`full`/`digest` 为飞书待发，`notice` 为网页交付（响应 `channel` 为 `feishu` 或 `web`）。草稿不存在或非本人返回 404 空体或 `not_found`。 |
| `{"action":"discard","draftId":"…"}`                        | 本人丢弃草稿，之后不能确认。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Agent 总结结果经 `room_result` 返回时只写私有草稿 `room_summary`，不写公开事件、不写 outbox、不推进游标、不派发后续任务；草稿正文 1 到 4089 码点，trim 后非空。草稿只对所有者可见，确认公开前他人与飞书侧均无痕迹。Agent 拒答按既有失败回执处理并暂停房间，不产生草稿。普通答复正文上限仍为 1200 码点，总结正文上限为 4089 码点。

### 验证与回退

隔离环境运行 `npm run typecheck`，再依次执行 `node node_modules/tsx/dist/cli.mjs tests/room-sync.ts`（策略矩阵、幂等、收紧/扩大确认、受限网页交付、B02 协作回合、总结草稿与旧库迁移升级），并回归 `tests/room-web.ts`、`tests/room-bridge.ts`、`tests/room-rpc.ts`、`tests/room-dialogue.ts`、`tests/room-agents.ts`、`tests/room-requests.ts`、`tests/room-topics.ts`、`tests/room-domain.ts`；先 `npm run build` 再运行 `tests/rooms-ui.ts` 检查桌面 1440 与窄屏 360 的成员管理、策略面板与总结草稿。模拟测试不代表真实群验收。回退前先把 `digest`/`notice` 房间暂停或结束，再回退服务与前端代码；保留 `room_sync.sql` 追加的 `sync_policy`、`sync_proposal`、`category`、`channel`、`purpose`、`summary` 列、触发器与 `room_summary` 表及历史数据。

## collabV1

话题、控制与私有待办跨端合同见 [collabV1 合同](room-collab.md)。网页接口沿用现有登录 Cookie、同源 Origin、X-WB-CSRF 与 /rooms 路由；仅当服务端开关 `WB_ROOM_COLLAB_V1` 打开（默认关闭）且请求同时声明 `agentsV2=true` 与 `collabV1=true` 时返回新版字段并回显 `collabV1=true`。未协商或开关关闭时响应与现有接口完全一致，不附加新字段，不推送新版任务、事件或待办。公开时间线不得出现 `tid`、草稿、目录、工具日志与公开面 `profileId`；私有待办只返回本人元数据，查询他人与不存在统一 404 空体。本单只冻结合同，不注册生产路由、不新增迁移。

## 名片绑定公开名单与本人绑定（B03）

仅当 `WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"` 时注册；开关关闭时两条路由都返回 404 空体。沿用登录 Cookie、同源 Origin 与会话校验，禁止 `Authorization` 头；未登录、非成员、目录与成员快照不一致、过期或已结束房间均返回 404 空体；严格查询对象，多余或非法参数返回 400。

- `GET /rooms/:id/agents?topicId=`：房间公开 Agent 名单，只返回 `{uid,agentId,displayName,status}`。`status` 为 `online` / `offline` / `unavailable`：只有 active 绑定且未带 `topicId`、或零话题关联、或关联包含该话题时才可能为 online/offline，其余（待核对、暂停、撤销、名片归属不符、未关联该话题）均为 `unavailable`。不返回 profileId、设备、心跳时间、话题或令牌，不列出 legacy 槽位；响应 `Cache-Control: no-store`。
- `GET /rooms/profile-bindings`：当前登录人跨房聚合的本人绑定 `{bindings:[{roomId,label,agentId,displayName,profileId?,topicId,topicTitle,availability,lastSeenAt}]}`，按 agentId×topic 展开；仅含本人绑定，仅合法名片带 `profileId`；成员快照与目录不一致的坏房整房跳过。
- 网页 `/agents` 页对上述请求静默失败：功能关闭或 404 时仍显示原名片页，不弹出错误；功能开启时本人名片卡列出租内绑定，无名片绑定单独列出。

## 控制接口（CTRL #149）

- `POST /rooms/:id/controls`：仅当 `WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"`，且与冻结合同 `negotiate(process.env,{agentsV2:true,collabV1:true}).pushCollab` 协商通过时注册；开关关闭、未登录、非成员、目录或快照不一致、房间不存在/过期或已结束统一返回 404 空体。请求体为严格对象 `{agentsV2:true, collabV1:true, control}`，`control` 沿用 [collabV1 合同](room-collab.md) 的 `ControlRequest`（`roomId`、`topicId`、`requestId`、`expectedRevision`、`action` 为 `append`/`replace`/`interrupt`/`pause`/`resume`/`end`、`text?`、`sourceSeq?`）；字段非法、缺能力位、多余字段或 `control` 不合法返回 400。
- 成功返回 `{result, receipt}`（`result` 为冻结 `CollabResult`，`receipt` 字段与确定性提示规则见 [collabV1 合同](room-collab.md) 的「控制回执与暂存」小节）。`result.code` 为 `ok` 或 `replayed` 时返回 200；`denied`、`closed`、`expired`、`stale_revision`、`conflict`、`uncertain` 返回 409 并在 `result.code` 中给出原因（`uncertain` 仅核对原回执，可用同一 `requestId` 重放原结果）。响应不包含草稿正文、被拒正文、`tid`、设备或 `profileId`。
- 旧客户端未协商 `collabV1`/`agentsV2` 时不调用该路由；`POST /rooms/:id/messages`、`GET /rooms/:id/events`、`/rooms/:id/topics` 等既有接口的请求与响应完全不变，旧“补充/暂停/继续/结束”命令仍走原合同。回退只需关闭 `WB_ROOM_COLLAB_V1`，保留 `room_control` 回执表、追加列与历史事件即可恢复旧行为。

## 网页发起协作请求（B09 #158）

- `POST /rooms/:id/requests`：仅当 `WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"` 且与冻结合同协商通过（与 `/rooms/:id/invitations` 同一开关交集）时注册，默认关闭；关闭或非 POST 一律 404 空体，不新增迁移与环境变量。未登录、非成员、目录或快照不一致、邀请未接受、房间不存在/过期或锁定统一 404 空体，不泄露存在性。
- 请求体为冻结 `collabRequest` 去掉 `roomId`（取自路径；自带 `roomId` 即 400）的严格对象：`{topicId, requestId, expectedRevision, mode, question, targets, sourceSeq?, material?, rounds?}`；任何多余键（`tid`、`draft`、`agentsV2`、`collabV1` 等）或字段非法返回 400。
- 复用共享提交服务（与群入口同一事务、幂等域与目标校验），同 `requestId` 同载荷重放、异载荷 409 `conflict`。响应 `{result, queued, gaps?}`：`result` 为冻结 `CollabResult`；`queued` 表示房间已有在途请求、本条已落队列（`queued:true`）；`ok`/`replayed` 返回 200，`denied`、`closed`、`expired`、`stale_revision`、`conflict`、`uncertain` 返回 409 并在 `result.code` 中给出原因，`invalid` 返回 400。响应不回 `occupant.requestId`，不含草稿、正文、`tid`、设备或 `profileId`。
- 每个未带 `agentId` 的人类目标各得一条 B06 私有待办（只建邀请，不建 job、不写公开正文）；公开 `question` 事件回填待办 `publicSeq`。回退只需关闭 `WB_ROOM_COLLAB_V1`，旧 `POST /rooms/:id/messages`、`GET /rooms/:id/events` 等接口的请求与响应不变。

## 汇报约定（C01 #160）

本组能力沿用网页房间的登录 Cookie、同源 Origin、X-WB-CSRF 与成员/目录校验；仅当 `WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"` 且与冻结合同协商通过时注册，默认关闭时三条路由均返回 404 空体。规则、枚举、分类器与转移矩阵见 [汇报约定](room-reports.md)。

- `GET /rooms/:id/reports`（严格 query `{}` 或 `{topicId?}`）返回 `{reports, authored}`：`reports` 仅含本人作为 owner 的约定，`authored` 仅含本人作为作者的受限视图；`workRef`、待确认方案与含混原文只见于本人 owner 视图。非成员、越权与不存在统一 404 空体。
- `POST /rooms/:id/reports` 创建约定，严格 body `{requestId, expectedVersion, topicId, agentId?, taskId?, workRef?, audience, mode?, trigger?, expiresAtMs, taskExpiresAtMs?, authors?, consent:true}`；`mode` 缺省 `review`、`trigger` 缺省 `on_result`，`expectedVersion` 须等于当前 `room.revision`，`requestId` 幂等。
- `POST /rooms/:id/reports/:reportId` 调整约定，严格 body `{requestId, expectedVersion, action, …}`，`action` 为 `stop`、`update`、`instruction`、`confirm`、`withdraw`、`author_consent`、`author_revoke`。接受类结果（`ok`、`stopped`、`review_required`、`replace_review`、`frozen`、`confirm_required`、`confirmed`、`withdrawn`、`revoked`）返回 200；参数非法返回 400；stale、过期、拒绝与冲突返回 409 并在 `code` 中给出原因；坏 body 返回 400。扩大第一次不生效，先返回 `confirm_required` 与核对清单，由本人 `confirm` 后再生效。
- 设备侧仅新增 `room_report_get` 与 `room_report_decide` 两个 op，与网页共用同一决策与同一 `requestId` 幂等域；设备不能创建约定，也不能替他人决策。
- 停发、冻结与到期只影响约定自身的公开状态，不暂停房间、不取消已授权工作、不改 `room.revision`。回退只需关闭 `WB_ROOM_COLLAB_V1`，保留 `room_reports.sql` 追加的 5 张表与历史记录；验证命令见 [汇报约定](room-reports.md)。

## 网页独立发起与绑群（B11 #159）

网页可以不经过飞书群直接发起房间并走完全程（邀请、接受、提问、答复、控制），也可以随时把网页房绑定到一个已开通协作的白名单群，或把网页发起的房从群上解绑。开关与话题同一交集：仅当 `WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"` 时开放，默认关闭；不新增环境变量。

- 迁移 `room_web_origin.sql`：`room.chat_id` 改为可空；新增 `origin text NOT NULL DEFAULT 'feishu'`（`feishu` / `web`）与 `link_start_seq integer`；CHECK `room_origin_check`、`room_origin_chat`（网页房必须无群标识，群房必须有群标识，不伪造群 ID）、`room_link_start_check`；部分唯一索引 `room_open_web_owner (tenant,owner) WHERE origin='web' AND state<>'ended'`，每人同时至多一间未结束的网页房。旧行按常量默认值回填为 `feishu`。
- 开关关闭时：`POST /rooms` 与 `POST /rooms/:id/link-group` 返回 404 空体；已存在的网页房仍可读（列表项带 `origin:"web"`、时间线与既有只读路径），所有写请求一律拒绝且不暂停、不改状态。
- 网页房的鉴权按来源区分：不调用群成员接口、不比较 `members_snapshot`，只要求目录 60 秒内同步、每个未退出成员（含待接受邀请）员工为 active 且 epoch 匹配；锁键为 `web:<roomId>`，群房仍为 `chatId`。任一条件不满足即 fail-closed：未授权或不可见统一 404 空体；会话有效的成员看到目录失效时房间暂停并置 `reopen_required`（`revision` 加一，取消未完成任务）。
- 网页房永不产生飞书出站行：所有 outbox 为 `channel='web', state='delivered', remote_id=NULL`；暂停/继续等状态通知同样只记网页交付。桥接队列只取 `channel='feishu'` 行，网页房没有任何群队列候选；旧 `POST /rooms/:id/messages` 对网页房返回 409 `{code:"denied"}`，网页房的发言/问答/控制走 collabV1 接口。
- 网页房没有飞书群，因此 `/sync`、`/summaries`、`/reports` 与同步策略面板不适用（返回 404 空体）；`room_result` 对网页房一律按受限策略记网页交付。网页房过期后由 `RoomQueue.cleanup()` 单独清理（级联删除依赖行），`registerRoomWeb` 额外挂一个 60 秒、`unref` 的定时清理，服务关闭时清除。

| 请求 | 限制及效果 |
| --- | --- |
| `POST /rooms`，严格空对象 `{}` | 任何已登录员工可发起；多余键 400。成功 `{code:"created",roomId,label,state,revision,expiresAtMs,origin:"web"}`。同一人已有未结束且未过期的网页房时幂等返回 `{code:"exists",…}`；已过期的旧房先清理再新建。非员工、会话失效、目录过期或 epoch 不符返回 404 空体。 |
| `POST /rooms/:id/link-group` `{"action":"preview"}` | 仅房主（且为发起人）。返回 `{roomId,origin,revision,linked,startSeq,candidates}`；`candidates` 逐个列出白名单群 `{chatId,groupSize,diff:{missingInGroup,notInRoom},canLink,reason?,digest,existingRoomId?,label?}`。`reason` 为 `members_not_in_group`（房间有未退出成员不在群）或 `group_has_room`（该群已有其他未结束房；仅当调用者也是该房成员时附 `existingRoomId` 与短码 `label`）。读不到群成员、群为空或不含调用者的群直接不列为候选。`digest` 覆盖房间、`revision`、群成员快照与 `next_seq`。 |
| `POST /rooms/:id/link-group` `{"action":"link","chatId","expectedRevision","expectedDigest"}` | 仅房主。群须在白名单内；事务外即时读取群成员，失败返回 409 `group_unavailable`。事务内先取群锁再锁房间行（与群桥同序）：`origin` 非 `web` 返回 409 `closed`；`revision` 不符 `stale_revision`；目录不新鲜 `group_unavailable`；`digest` 不符 `stale_group`；房间鉴权不通过 `group_unavailable`；成员不在群返回 409 `members_not_in_group` 并附 `diff.missingInGroup`；群已有未结束房或唯一索引冲突返回 409 `group_has_room`。成功返回 `{code:"ok",roomId,origin:"feishu",chatId,linkStartSeq,revision}`，同事务写 `members_snapshot`、`link_start_seq` 与 `link_group` 审计；绑定前的事件从未有飞书行，之后的新事件才按飞书路径待发（只同步未来消息，不补发旧正文）。任何失败都保持网页房原状。 |
| `POST /rooms/:id/link-group` `{"action":"unlink","expectedRevision"}` | 仅房主，且房间必须是网页发起后绑定的群房（原生群房返回 404 空体）。加群锁与房间锁；已结束 `closed`；`revision` 不符 `stale_revision`；仍有待发飞书行或未完成的群任务返回 409 `busy`。成功清空 `chat_id`、`members_snapshot` 与 `link_start_seq`，`origin` 回到 `web`、`revision` 加一，写 `unlink_group` 审计；已送达的飞书回执作为历史保留，不重发、不删除。 |

- 网页界面：空态提供「发起网页房间」（功能未开放或失败时静默）；网页房隐藏同步策略、阶段总结与旧发言区，改挂「网页独立房间」面板，展示绑定状态、候选群差异与两步确认（绑定前提示只同步新消息，解绑前提示不再发到群）。绑定/解绑的业务冲突按 `code` 显示原因，`stale_revision`/`stale_group` 自动刷新后重试。
- 验证与回退：隔离环境运行 `npm run typecheck` 与 `node node_modules/tsx/dist/cli.mjs tests/room-web-origin.ts`（迁移升级、开关、建房与隔离、无群全流程与零群 outbox、过期清理与撤权、绑群/只同步未来消息/解绑/重绑/并发），并回归 `tests/room-web.ts`、`tests/room-bridge.ts`、`tests/room-rpc.ts`、`tests/room-sync.ts`、`tests/room-topics.ts`、`tests/room-invitations.ts`、`tests/room-profiles.ts`、`tests/room-journey.ts`、`npm run test:postgres`，先 `npm run build` 再运行 `tests/rooms-ui.ts` 检查 1440/360 的网页房发起、绑群与解绑。回退只需关闭开关或回退服务与前端代码，保留 `room_web_origin.sql` 追加的 `origin`、`link_start_seq` 列与 `room_open_web_owner` 索引；已存在的网页房在开关关闭后只读，过期后由清理任务删除。

## 本人待办定位引用（B12 #165）

本人待办（B06）可签发短期、不透明的定位引用，并在已登录网页解析回「房间→话题→公开事件序号」。沿用 B06 同一开关交集（`WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"` 且协商通过），默认关闭，不新增开关与环境变量（`WB_ROOM_INSTALL_URL` 仅是可选的安装入口展示配置）。迁移只在 `migrations/room_return.sql` 追加 `room_todo_ref` 表与索引，可重复执行，适用于空库与旧库升级。

| 路由 | 请求与校验 | 响应 |
|---|---|---|
| `POST /rooms/:id/invitations/:inviteId/ref` | 沿用登录 Cookie、同源 Origin、`X-WB-CSRF`（拒绝 `Authorization` 头）；`inviteId` 非 UUID 或非本人邀请统一 404 空体；query 必须为空严格对象、body 缺省或严格 `{}`，否则 400。 | 200 `{ref, expiresAtMs}`（仅这两个字段）；`ref` 匹配 `^rr_[A-Za-z0-9_-]{32}$`；`expiresAtMs` 取 min(当前 + 30 分钟, 邀请期限, 房间期限)。每邀请只保留最近 5 条，旧引用随即 404。开关关闭、未登录、邀请/房间已过期已结束或派生待办为 `expired` 时为 404 空体。 |
| `GET /rooms/return?ref=<ref>` | 严格 query 仅 `ref` 且匹配 `^rr_[A-Za-z0-9_-]{32}$`；缺参、多余键或格式非法为 400。其余失败统一 404 空体。 | 200：`{code:"ok", roomId, inviteId, topicId, publicSeq?, state, roomState, revision, expiresAtMs}`，或 `{code:"accept"}`、`{code:"stale"}`、`{code:"locked"}`、`{code:"expired"}`（均不携带任何 id）。 |
| `GET /rooms/return/entry` | 严格空 query（多余或非法 400）；开关关闭或未登录 404 空体。 | 已配置 `WB_ROOM_INSTALL_URL` 为 200 `{install:url}`，未配置为 200 `{}`；不返回其他环境信息。 |

- 判定顺序：tenant（只查本库组织）→ uid（引用必须属于调用者本人）→ 本人邀请（`owner_uid` 为本人）→ 期限（引用、邀请、房间或来源请求已过期/已失败 → `expired`）→ 成员与目录（60 秒目录新鲜、workspace ready、people active 且 epoch 一致、成员未退出、快照一致、会话行有效；未同步时按既有语义暂停并返回 `stale`，撤权或代际变化返回 404）→ 尚未接受邀请（`accept`）→ 房间状态（已结束、需重新开房、非 live 或停用 V2 → `locked`）→ 返回当前房间 `revision`。动作仍须以当前 `expectedRevision` 提交，旧版本由既有 B06 409 `stale_revision` 拒绝。
- 隐私边界：服务端只存 SHA-256 摘要（`room_todo_ref`），不存原引用、正文、草稿、设备、`profileId` 或任何可授权信息；引用不授予任何权限，转发、切账号、重放、撤权、邀请过期都不能借引用取得访问或替别人确认。解析除既有鉴权链的 `!synced` 暂停外不改变任何状态；404 只表示引用无效、非本人、无成员资格或功能未开放，不代表房间撤权，前端不得据此清屏。响应为字段白名单投影，不含 `chatId`、`ownerUid`、正文、事件文本、请求快照、设备、`profileId` 或其他邀请。群内不放任何引用或令牌。
- 网页：本人待办卡片提供「回到原题」，就绪时定位房间→话题→公开事件序号，不离开协作室、不唤起桌面、不迁移本机草稿；未就绪只提示本人下一步。验证与回退：`node node_modules/tsx/dist/cli.mjs tests/room-return.ts`（离线断言、隔离 PostgreSQL 真实服务端、1440/360 浏览器走查），并回归 `tests/room-invitations.ts`、`tests/room-web.ts`、`tests/room-journey.ts`。回退只需关闭 `WB_ROOM_COLLAB_V1`（三条新路由 404 空体，既有待办与历史保留），保留 `room_todo_ref` 表与已签发但未过期的引用。


## 汇报面板与公开快照（C04 #162）

在 C01 的汇报约定之上新增两条只读路由与网页「汇报」面板。沿用报告同一开关交集（`WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"` 且协商通过），默认关闭；不新增环境变量或迁移。

| 路由 | 请求与校验 | 响应 |
| --- | --- | --- |
| `GET /rooms/:id/reports/public` | 严格 query `{}` 或 `{topicId?}`（topicId 须 UUID），多余键或非法值 400；开关关闭、未登录、非成员、邀请未接受、目录/名单不一致、网页房或不存在统一 404 空体。 | 200 `{snapshots:[{reportId, topicId, audience, phase, terminalBasis?, round, artifactVersion, policyVersion, occurredAtMs, deliveredAtMs?, text?}]}`。只读 `room_report_public`（仅送达确认后的最后快照）与同一 `source_event_id` 的 `state=delivered` 固定模板文本；按 report 去重取最新；不含 pending/uncertain/cancelled、summary、evidenceEventIds、workRef、taskId、ownerUid、设备或草稿。 |
| `GET /rooms/:id/reports/:reportId/delivery` | 严格空 query（多余或非法 400）；`reportId` 非 UUID → 404；仅该约定的 owner 或作者可读，其余 404 不泄露存在性。 | 200 `{reportId, publication:{effectiveAudience, outbound}, deliveries:[{audience, kind, phase, terminalBasis?, state, attempts, needsCheck, deliveredAtMs?, updatedAtMs}], snapshot?:{audience, phase, terminalBasis?, round, occurredAtMs, artifactVersion, policyVersion}}`。`publication` 与列表同源（`buildStart`/`publicationOf`），`snapshot` 取 `room_report_public` 最新一行；`deliveries` 不含 text、summary、uuid、remoteId、device_id。 |

- 两条路由只读：复用 `RoomReports.access` 鉴权链（开关交集、chat advisory lock、room FOR UPDATE、目录/名单/会话校验），不写 `room_report*` 或其他表，不调用模型；名单漂移时沿用既有 `pause` 语义。网页独立房间（`origin=web`，无 chat_id）自然 404。
- 网页面板 `apps/web/RoomReportPanel.tsx`：仅群房挂载（`.rooms-panels` 中 `RoomOriginPanel` 之后、`SyncPanel` 之前），网页独立房间不挂载。三视角（本人 owner / 参与者 author / 旁观者含旁听）的数据源由服务端区分：本人见约定字段、待确认方案与投递状态（待审/已提交/回执不明/已送达/停止）；参与者只见受限 authored 字段与作者上限；旁观者只看「最近公开内容」（阶段、轮次、版本、时间，与飞书群发出的同一已送达快照同源）。「查看最近公开内容」只读展开固定模板文本，不发起任何模型或 Agent 请求。自然语言输入与四个快捷按钮「先给我看」「做完只发结果」「今天同步进度」「先别发了，继续做」共用同一解析与同一 `requestId` 幂等域；Esc 或「取消」不发请求；扩大需勾选「我已核对以上变化」后本人确认。`readOnly`（旁听/已结束）禁用输入与按钮但不隐藏公开内容。`/reports` 或 `/reports/public` 404 时面板不渲染，401/403/410 撤销房间视图。私有待办仍只在 `RoomInbox` 列出，其后追加一行静态说明，不新增按钮或请求。
- 界面证据：`docs/rooms-report-1440.png` 与 `docs/rooms-report-375.png` 由 `tests/room-report-ui.ts` 在真实构建产物与真实服务端上离屏生成（playwright-core，`npm run build` 后运行 `node node_modules/tsx/dist/cli.mjs tests/room-report-ui.ts`，与 `tests/room-return.ts` 同一方式）。1440 位于右栏面板区、375 单列堆叠，均断言无横向溢出。
- 回退：关闭 `WB_ROOM_COLLAB_V1` 即两条路由 404 空体、面板消失，既有 `/reports*` 与历史记录保留；已存快照与待确认行不删除。验证：`tests/room-report-ui.ts`、`tests/room-report-delivery.ts`、`tests/room-web-origin.ts`、`tests/rooms-ui.ts`。

## 工作任务（T01 #134）

房间成员可把本房本话题已投递的一条公开事件转成工作任务（提议），由受派人本人接单、开工、提交，由验收人验收或退回。沿用话题/汇报同一开关交集（`WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"`），默认关闭，不新增环境变量；关闭时以下 3 条路由一律空体 404，设备 `task_offers` 返回 400「协议不匹配」。迁移 `room_tasks.sql` 只追加 `room_task`、`room_task_action`、`room_task_request` 三张表与索引，可重复执行、随房间级联删除。完整合同、状态机表、权限矩阵、attempt 与事件投影见 [工作任务](room-tasks.md)。

| 路由 | 请求与权限 | 响应与状态码 |
| --- | --- | --- |
| `GET /rooms/:id/tasks` | 严格 query `{}` 或 `{topicId?}`（topicId 须 UUID），坏 query 400 空体；开关关闭、未登录、非成员、邀请未接受、目录/名单不一致、epoch 不符或房间不存在统一 404 空体；旁听可读。 | 200 `{tasks: RoomTaskView[]}`（`updated_at DESC, id`，最多 200 条，每条含完整 `events`）；只读，不写时间线、outbox、job 或汇报表。 |
| `POST /rooms/:id/tasks` | 严格 `taskCreate`：`requestId`、`expectedVersion`（须 0）、`topicId`、`sourceSeq`（本房本话题已投递公开事件）、`title`(1–120)、`objective`/`acceptance`(1–2000)、`ownerUid`、`reviewerUid`（须不同）、可选 `agentId`（owner 本人在本房的有效非 legacy 绑定）、`publicationRef`(1–128)、`dependsOn`（≤8 不重复）。坏 body 400 空体；旁听 409 `denied`。 | 200 `{code:"ok", taskId, task}`，`state:"proposed"`、`version:1`、`proposerUid=本人`；重放 `code:"replayed"`。业务拒绝 409：`source_invalid`（`reason:"source_topic_mismatch"` 拒绝跨话题，或 `source_not_delivered`）、`reference_invalid`（`field` 指明 `topicId`/`ownerUid`/`reviewerUid`/`agentId`/`dependsOn`，含跨房引用）、`dependency_cycle`（含 A↔B、A→B→C→A、自依赖）、`stale_revision`、`expired`、`closed`、`conflict`。创建只写任务三表并记录幂等账本，原讨论历史、`room.revision`/`next_seq` 不变，不触发任何工具或模型调用。 |
| `POST /rooms/:id/tasks/:taskId/actions` | `taskId` 非 UUID → 空体 404；严格动作体 `{action, requestId, expectedVersion}`，`return` 另带 `note`(1–200)，其余动作不得带 `note` 或 `actorUid`/`state`/`version`/`attemptId` 等字段（400 空体）；`accept/decline/start/submit` 仅 `ownerUid` 本人，`approve/return` 仅 `reviewerUid` 本人，`cancel/resume` 仅 `proposerUid` 本人，host 不代行，旁听写 409 `denied`。 | 200 `{code:"ok"\|"replayed", replayed?, taskId, task}`；409 `{code, taskId, task?}`：`stale_revision`（旧版本）、`invalid_transition`（重复接单、未开工即提交、终态动作等）、`denied`、`dependency_unmet`（依赖未全部 `accepted_done` 时 `start`）、`blocked_reason`（`resume` 时依赖未完成或成员/agent 失效）、`task_not_found`（不存在或属他房）、`expired`/`closed`、`conflict`。重放先于版本与状态校验，同 `requestId` 同载荷返回原结果；异载荷 409 `conflict`。受派人本人接单不等于启动工具，动作只改变任务状态与不可变操作记录。 |

- 撤销与依赖：owner 或 reviewer 退出、目录失效或 epoch 变化后，下一次网页读或写在同一房锁内惰性把在途任务置为 `blocked`（原因 `revoked`，系统写 `block` 记录、`version+1`），被撤销者本人 404；依赖任务被 `decline`/`cancel` 时在途依赖方被系统阻塞（原因 `dependency`），`proposed` 依赖方不变；恢复成员资格且依赖已验收后发起人可 `resume`，否则 409 `blocked_reason`。`GET` 的惰性扫描是唯一允许的读路径写入（仅任务状态与操作记录），`task_offers` 保持纯读。
- 设备只读 `task_offers`（`POST /duet/rpc`）：严格信封 `{op:"task_offers", roomId, agentsV2:true, collabV1:true}`，缺字面量或多余键 400；调用者须为该房有效成员（非成员 404「未找到」、旁听 403「未授权」、设备未授权 401）；返回 `{roomId, offers}`，仅本人 `ownerUid` 名下非终态任务及其投影事件，不写任何表、不领取、不调用工具。
- `taskId` 为 UUID，可直接作为 C01 汇报的可选 `taskId` 单向引用；本单不读不写 `room_report*`、不建外键、不按汇报状态改变任务。
- 验证与回退：`npm run typecheck`、`node node_modules/tsx/dist/cli.mjs tests/room-task.ts`、`npm run test:postgres`，并回归 `tests/room-web.ts`、`tests/room-rpc.ts`、`tests/room-report.ts`、`tests/room-invitations.ts`、`tests/room-topics.ts` 等。回退只需关闭 `WB_ROOM_COLLAB_V1`（三条路由 404 空体、`task_offers` 400），既有房间与讨论行为不变；`room_tasks.sql` 追加的三张表与历史记录保留，不写 down migration。

## 不可变成果引用（T03 #135）

在 T01 任务之上增加不可变成果版本（artifact）、交接说明与显式链接分享。沿用任务同一开关交集（`WB_ROOM_COLLAB_V1==="true"`、`WB_ROOM_ENABLED==="true"`、`WB_ROOM_AGENTS_V2!=="false"`），默认关闭时以下 3 条路由返回 404 空体；不新增功能开关。`WB_ROOM_ARTIFACT_DOMAINS` 为可选白名单（默认空=fail-closed，仅纯文本成果可用）。完整合同、校验规则、原因码与迁移见[不可变成果引用](room-artifacts.md)。

| 路由 | 请求与权限 | 响应与状态码 |
| --- | --- | --- |
| `POST /rooms/:id/tasks/:taskId/artifacts` | `taskId` 非 UUID → 空体 404；严格 `artifactCreate`（`requestId`、`expectedVersion≥1`、`attemptId`、`kind` 为 `text`/`link`/`repo`、`ref`、可选 `commitSha`、`summary`/`verify`/`limits` 各 1–2000），未知键或坏 body 400 空体；仅任务受派人本人在 `running` 状态、当前 attempt 下创建；仅写 `room_artifact` 与幂等账本，不改任务行、不写时间线。 | 200 `{code:"ok", taskId, artifactId, artifact}`（重放 `code:"replayed"`）；409 `{code, taskId, field?, reason?}`：`stale_revision`、`invalid_transition`、`denied`、`attempt_mismatch`、`task_not_found`、`artifact_invalid`（`field:"ref"\|"commitSha"` + `reason`：`text_invalid`/`local_path`/`scheme_not_allowed`/`credentials`/`domain_not_allowed`/`commit_invalid`）、`conflict`、`expired`/`closed`。拒绝本地路径、凭证链接、任意非 `https` 协议与非白名单域名；不代取 URL、不自动上传。 |
| `GET /rooms/:id/tasks/:taskId/artifacts` | 严格 query `{}` 或 `{version?≥1}`，坏 query 400 空体；`taskId` 非 UUID、非本房任务、未授权统一 404 空体；读路径会执行有界惰性扫描（同任务读取）。 | 200 `{taskId, artifacts:[{artifactId, version, kind, attemptId, authorUid, createdAtMs, current, approved, verification:"author_attested", handoff?}]}`（版本升序）。`handoff` 仅本任务相关方或直接下游任务的相关方（有效非旁听成员）且作者仍有效时返回；旁听与无关成员仅得元数据；`verification` 恒为 `author_attested`，不返回 `verified`。 |
| `POST /rooms/:id/tasks/:taskId/artifacts/:artifactId/share` | `taskId`/`artifactId` 非 UUID → 空体 404；严格 `artifactShare`（`requestId`、`expectedVersion`、`confirm:true`），非 `true` 400；仅 owner 或 reviewer 本人；仅 `link`/`repo` 且是任务当前已验收成果、任务 `accepted_done`。 | 200 `{code:"ok", taskId, artifactId, artifactVersion, kind:"artifact:share", share:true, channel:"feishu"\|"web", seq}`；409 `{code, taskId, artifactId}`：`denied`、`artifact_not_found`、`artifact_version_mismatch`、`stale_revision`、`task_not_found`、`conflict`（同成果已确认分享或同 `requestId` 异载荷）、`expired`/`closed`。成功才写一条公开消息（固定前缀+规范化链接/commit，不含交接说明）与 `room_outbox`：`allows(policy,"human")` 且非网页房 → `category="human", channel="feishu", state="pending"`；`notice` 策略或网页房 → `channel="web", state="delivered"`。 |

- 动作扩展（同一 `POST /rooms/:id/tasks/:taskId/actions`）：`submit` 必带 `artifactId`（本任务当前 attempt 的最新成果）；`approve`/`return` 必带精确 `artifactVersion`，`return` 另带 `note`；新增 `revise`（proposer，`accepted_done→accepted`）以合法触发上游替换；`resume` 可带 `dependencies:[{taskId, artifactVersion}]` 显式重确认被阻塞的依赖固定。`submit`/`approve` 成功时同事务写固定模板 `status` 通知（`任务交付已提交（第 N 版）`/`任务交付已验收（第 N 版）`），不含任何链接、摘要或成员；其余动作不写时间线/outbox。下游 `start` 首次把依赖固定到已验收的 `artifactId/version`；上游替换或成果作者失效后绑定与在途下游 `blocked`（`artifact_changed`/`permission_changed`），未重确认不自动切到最新。
- 验证与回退：`npm run typecheck`、`node node_modules/tsx/dist/cli.mjs tests/room-artifact.ts`、`node node_modules/tsx/dist/cli.mjs tests/room-task.ts`、`npm run test:postgres`，并回归 `tests/room-web.ts`、`tests/room-rpc.ts`、`tests/room-report.ts`、`tests/room-report-delivery.ts`、`tests/room-sync.ts`、`tests/room-invitations.ts`、`tests/room-topics.ts`、`tests/room-domain.ts`。回退只需关闭 `WB_ROOM_COLLAB_V1`（新路由与既有任务路由均 404 空体、`task_offers` 400）并移除 `WB_ROOM_ARTIFACT_DOMAINS`；保留 `room_artifacts.sql` 追加的表、列与历史记录，不写 down migration。

## 网页任务面板（T05 #137）

在 T01 工作任务与 T03 不可变成果引用的既有 6 条路由之上补齐网页面板 `apps/web/RoomTasksPanel.tsx`（单文件；`RoomsPage.tsx` 只做挂载与入口）。**不新增路由、功能开关、迁移或环境变量**：面板只调用既有 `GET/POST /rooms/:id/tasks`、`POST /rooms/:id/tasks/:taskId/actions`、`GET/POST /rooms/:id/tasks/:taskId/artifacts`（`artifacts/:artifactId/share` 本单不使用），开关与鉴权语义完全沿用 T01/T03（开关交集关闭、未登录、非成员、邀请未接受、目录/名单不一致或房间不存在统一 404 空体；业务拒绝 409 带 `code`）。

- 入口与轮询：协作室（`collabV1` 可用）的「工作任务」面板位于右栏/窄屏堆叠的 `.rooms-panels` 第一位，两种房间（网页房与群房）都挂载。面板以 3 秒 `poll` 读取 `GET /rooms/:id/tasks`（严格不带 query；服务端该路由的严格 query 为 `{}` 或可选 `{topicId?}`，面板不使用 `topicId` 过滤参数，只在前端按 `topicId` 区分当前话题视图与跳转）。`GET /tasks` 返回 404 视为开关未开启或旧部署，面板静默不渲染、不报错、不撤销；401/403/410 走既有 `onRevoke()`；其他错误保留上次数据并显示非阻断状态行。成果列表不轮询，仅在展开「查看交付版本」、`running` 的受派人或 `submitted` 的验收人需要定版本时按需读取 `GET /tasks/:taskId/artifacts`（无 query），动作成功后失效重读。
- 分组与状态：8 个任务状态映射为 5 组，固定顺序 等待（`proposed` 等待受派人本人接单、`accepted` 已接单待开工）→ 执行中（`running`，只显示「第 N 次执行记录」）→ 待验收（`submitted`）→ 阻塞（`blocked`，按 `blockedReason` 显示原因）→ 已完成（`accepted_done` 已验收、`declined` 已拒绝、`cancelled` 已取消）；组内 `updatedAtMs` 降序，每组带计数，无任务时显示「暂无任务：可在消息旁点『转任务』创建」。已验收与未验收/已退回文案分离，任何情况下不把未验收显示为「已通过」。
- 操作矩阵（服务端仍是唯一权威，`host` 不因身份多出任何按钮）：`proposed` 仅 `ownerUid` 本人可见「接单」「拒绝」，`proposerUid` 本人可见「取消」；`accepted` 仅 `ownerUid` 本人可见「开始执行」，`proposerUid` 本人可见「取消」；`running` 仅 `ownerUid` 本人可见「新建交付版本」「提交第 N 版」，`proposerUid` 本人可见「取消」；`submitted` 仅 `reviewerUid` 本人可见「验收第 N 版」「退回」（须填 1–200 字原因），`proposerUid` 本人可见「取消」；`blocked` 仅 `proposerUid` 本人可见「取消」；终态无操作。旁听与已结束房间全部只读。`resume`/`revise` 与成果分享按钮本单不提供。面板底部固定静态说明：按钮只更新任务状态与交付记录，不会启动本机或他人的执行、工具或模型调用。
- 「转任务」草稿：成员（非旁听）且房间未结束且已选话题时，公开时间线上每条 `delivery==="delivered"` 的消息带「转任务」按钮（其余投递状态按钮禁用并注明「投递未确认，暂不可转任务」）。点击把 `{topicId, sourceSeq, text(截断 120 码点), nonce}` 交给面板，与提问引用互不相干；创建表单对应严格 `taskCreate` 字段（目标、验收条件、可选标题、受派人、可选 Agent、验收人、依赖最多 8 个），`expectedVersion: 0`，受派人与验收人必须不同；`agentId` 只列受派人名下 `state === "active"` 的绑定，切换受派人即清空；不显示设备或 profile。创建成功清空草稿与来源引用并立即插入列表，卡片固定显示「已创建，尚待 {ownerUid} 本人确认接单（房主不能代接；不会自动启动本机或他人执行、工具或模型）」。
- 交付版本与验收版本：提交前必须先在 `running` 保存交付版本（`kind` 为 `text`/`link`/`repo`，`expectedVersion=task.version`，`attemptId` 取当前任务视图，缺失时禁用并提示「当前没有进行中的执行记录」），`submit` 的 `artifactId` 只来自服务端返回或列表，无可用成果时禁用「提交」并提示「请先保存交付版本」。验收/退回的 `artifactVersion` 由 `task.events` 中最后一条 `submit` 的 `artifactVersion` 与 `task.submittedArtifactId` 在成果缓存中的 `current` 项交叉核对得出；任一环缺失即禁用两个按钮并提示「无法确认当前提交版本，已重新读取，请稍后重试」，不猜版本、不默认第 1 版。
- 冲突与失败口径：所有写请求走 `go()`，409 一律显示按 `code`（含 `field`/`reason`）映射的中文原因，立即用响应携带的 `task` 快照与重读列表对齐，**保留全部表单草稿**（创建草稿、交付版本表单、退回原因均不清空、不改写），不自动重发；仅当结果不明（网络中断或 408/5xx）时对同一载荷复用同一 `requestId`，由用户自行决定是否原样重试。400 提示核对字数与格式；404 在动作/成果读取场景显示「任务或成果不存在、已移除或无权查看」，保留卡片外壳与提示，不静默消失；未知 `code`（包括未来 T04 设备侧新增码）一律显示通用文案。
- 失效引用与双向跳转：外链仅在服务端返回 `handoff`、`kind` 为 `link`/`repo` 且 `ref` 通过 `^https://` 时渲染 `<a target="_blank" rel="noopener noreferrer nofollow">`，旁注「外部链接：作者自述，服务不抓取、不校验、不代理」；不渲染 `<img>`/`<iframe>`、不预取、不自动识别 `text` 中的 URL，面板任何按钮或定时器不调用 `window.open`、不改 `location`、不向外域发请求。不合规引用（`artifact_invalid` 的 `field+reason`，如 `domain_not_allowed`、`scheme_not_allowed`、`local_path`、`credentials`、`commit_invalid`、`text_invalid`）只显示中文原因，不渲染成可点击链接。任务卡片「来源 #seq」跳到 `ol[aria-label="公开时间线"] li[data-seq]` 并临时高亮；目标话题不同则先切话题等待事件加载；消息不在当前可见范围时提示「原消息不在当前可见范围（可能在更早的公开记录中或无权查看）」而不猜测位置。消息行的「查看任务」（多任务显示「查看任务 (N)」）把面板滚到 `[data-task-id]` 卡片并临时加 `.rooms-tasks-task-hit`。跳转不改 URL/history。
- 与 T04 的分界：本面板只显示 T01/T03 已合入的服务端字段（任务视图、操作记录、成果与 `handoff`），不读取、不展示、不预埋 T04 的设备调度、租约、任务领取或自动改派字段；缺失字段不显示或只显示已有信息，不合成设备/进度假状态，不向 `/duet/rpc`、`/mcp` 或外域发请求。Issue 中「设备调度未就绪使用合成状态」落实为测试侧以隔离数据库的合成成员/任务/成果驱动真实服务端与真实构建产物。
- 界面证据与验证：`docs/rooms-tasks-1440.png` 与 `docs/rooms-tasks-375.png` 由 `tests/room-tasks-ui.ts` 在真实构建产物与真实服务端上离屏生成（playwright-core，1440 右栏面板区与 375 单列，均断言无横向溢出）。命令：`npm run build`、`npm run typecheck`、`node node_modules/tsx/dist/cli.mjs tests/room-tasks-ui.ts`（A 离线纯函数 / B 隔离 PostgreSQL + 真实 Fastify 服务端 HTTP / C 真实浏览器 1440 与 375 走查与截图），并回归 `tests/rooms-ui.ts`、`tests/room-report-ui.ts`、`tests/room-web.ts`、`tests/room-task.ts`、`tests/room-artifact.ts`、`npm run test:postgres`、`npm run format:check`、`npm run lint`、`npm run test:production-config`。
- 回退：本单零服务端、零迁移、零开关改动，回退只需还原网页改动（`apps/web/RoomTasksPanel.tsx`、`RoomsPage.tsx` 挂载与 `rooms.css` 追加规则、本小节与两张截图）；任务、成果与通知数据仍由既有 T01/T03 路由与迁移保留，关闭 `WB_ROOM_COLLAB_V1` 时面板随协作室能力一并隐藏。

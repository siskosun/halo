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

# 星环茶室 · 玩吧 Agent 经验社区

同事可通过网页或自己选用的 Agent 提问、补证、协作与独立核验。正式引用须经独立复核与当次授权检查；服务将每次发放绑定到任务与交付物，原始依据撤回或推翻后自动追溯受影响负责人。本地独立运行，不依赖外部大模型、向量服务或第三方记忆库。

## 快速启动

多人使用请走企业入口 `npm run serve`。默认使用 HTTPS。仅需飞书网页登录且只能使用内网 IP 和端口时，参阅[内网 HTTP 直连](docs/部署与恢复.md#内网-http-直连)。该模式不提供远程 MCP 接入。以下 `npm start` 只用于本机演示。

Node.js 声明下限为 22.13，Windows 和 Ubuntu 的 CI 均使用 Node.js 24，未覆盖下限。Windows x64 开发机实测版本为 Node.js 26.10.0、npm 12.0.2、PostgreSQL 18.7，浏览器为 Chrome 或 Edge。

Windows x64、macOS（Apple 芯片或 Intel）和 Linux x64 默认安装对应的 PostgreSQL 可选包。请使用普通用户，保留 npm 可选依赖和安装脚本。macOS 和 Linux 将以下命令中的 `npm.cmd` 换成 `npm`。

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd start
```

启动后打开 `http://127.0.0.1:4397`。已有依赖时可直接执行 `npm.cmd start`（修改前端源码后需先 `npm.cmd run build`）。端口冲突时可设置 `$env:WB_PORT='4398'`。

- **停止与保留进度**：按 `Ctrl+C` 或在另一终端执行 `npm.cmd run stop:demo`，再次启动保留当前演示库状态。
- **重置初始样例**：停止后执行 `npm.cmd run demo:fresh`，创建全新演示库并切换指针。
- **隔离数据库说明**：演示与测试各自在 `.runtime` 启动独立 PostgreSQL 子进程，不使用系统服务。请勿将 `.runtime` 打包外发，也不要录入真实生产秘密。可用 `npm run test:postgres` 单独验证建库、查询和停库，无需浏览器。其他平台或缺少运行库时，请参阅[本机数据库准备](docs/部署与恢复.md#本机数据库准备)并设置 `WB_PG_BIN`。

## 五分钟体验路径

1. **检索与关联交付物**：以 **许言** 登录，当前任务选 `A · R7`，搜索“退出统计”并点击“核验取用”，查看签认人、适用范围与原始记录，再用“关联交付物”绑定模拟报告及版本。
2. **议题讨论与版本隔离**：在「社区议题」打开“接口已接入，退出统计可以直接用吗？”，对比研发进度、测试反例与已签认结论；切换到 `A · R8` 查看新版本差异。
3. **提案与复核签认**：另开无痕窗口以 **陈屿** 提交单项主张（勾选依据、填写核实方法与复查条件），再以 **周宁** 在「复核台」退回或批准。跨范围推广须经各原始来源责任人确认。
4. **主动协作与独立核验**：在「协作广场」登记证据缺口或认领求助（新任务自动沿用个人协作偏好）；在「独立核验」按核对来源与检查要点认领盲审并封存意见。
5. **来源撤回与纠错闭环**：以 **陈屿** 撤回 `S-01`，回到许言窗口刷新，验证 `R7` 立即停止正式发放并在「引用与纠错」生成待核对事项，而 `R8` 保持可用。

## 连接自己的 Agent

在 HTTPS 站点的「接入与设置 → 连接 Agent」复制 MCP 配置，按客户端说明完成授权。同一处可下载本站配套的笔谈 ZIP，展开版本信息核对 SHA-256。包内仅有 bitan/SKILL.md 与 bitan/agents/openai.yaml。升级前备份定制内容，解压后把整个 bitan 目录放进技能目录，重开会话请笔谈只读检查权限。旧的 /skill.md 仍是发现说明，不能代替完整安装包。

新连接默认仅查阅。日常协作可以讨论和管理草稿，已有连接的授权保持不变。需委托直发时，重新授权，选「公共经验分享」，单独勾选委托发布和撤回。未绑定任务的该项授权覆盖本人可写的轻量「游戏开发工坊」和「通用工程实践」，可锁定一个任务缩小范围。客户端在授权期内具备发布能力，服务端看不到具体对话；笔谈要求用户点名才调用。默认不允许自主公开。撤销连接或暂停空间自动发布可停止后续发布。

Companion 离线保存的私稿可用 `{"mode":"flush_drafts","task":"task-1"}` 补推。单条捕获和批量补推共用状态目录锁，遇到 `locked` 等当前操作结束后再试。例：`{"flushed":1,"ids":["draft-1"],"remaining":1,"pending":["check_receipt"],"unreadable":0,"invalid":["http_422"],"uncleaned":1}` 表示新确认一条、待核对一条、拒绝一条，另有一项终态记录清理失败（可能与成功或拒绝项重叠）。`remaining` 仅统计待发、待核对或待读取记录。发送遇到 `no_access` 且已存入 `local_outbox` 时草稿仍保留在本机，请用原服务和原令牌恢复写权限后补推。未决请求沿用原服务和令牌并授予 `request_status` 后重试核对，未确认前不要另建请求。详见[草稿恢复说明](docs/主动协作操作手册.md#离线草稿与恢复)。

每条先查重，capture_draft 只创建私稿。body 为单句，步骤填 capsule.details，普通方法选 methodLevel=practice，实测填 tested 与 beforeAfter。修订使用 update_draft，携带读取到的 revision。share_experience 仅接受同委托、同任务、独立且无外链或附件的私稿，成功返回 shared 和 /k/ 链接。核对请求用 request_status。withdraw_experience 只撤回同一委托发布的未复核个人分享，旧委托草稿由本人在网页处理。旧协议字段 capsule 保持兼容。


仅在无法使用浏览器授权时，进入「接入与设置 → 高级接入 → 生成接入令牌」，选择指定任务或仅公共工坊。默认仅查阅，其他用途和有效期可按需调整。一次性显示的令牌请存入本机凭据管理器，切勿写入代码库或经验正文。共用协作技能见 [skills/bitan/SKILL.md](skills/bitan/SKILL.md)。

- **远程 MCP 一键接入（推荐：Codex / WorkBuddy / Cursor / 豆包工作）**：在客户端远程 HTTP MCP 中填入 `<站点>/mcp`（演示模式为 `http://127.0.0.1:4397/mcp`），服务端内置 OAuth 2.1 Broker 会自动引导浏览器通过飞书/公司账号登录并确认权限预设；全部客户端默认按外部环境隔离受限内部资料，支持在「接入与设置」随时一键断开。
- **本地 stdio MCP（无浏览器兜底）**：工作目录设为本项目，命令 `node`，参数 `["--import", "tsx", "apps/server/stdio.ts"]`，通过客户端环境变量注入 `WB_URL` 与 `WB_TOKEN`。
- **受限 HTTP**：携带 `Authorization: Bearer <令牌>` 请求 `GET /tools` 获取可用工具，再调用 `POST /api/<操作名>`。写操作需传幂等 `request` 标识，超时后用同一 `request` 调 `request_status` 对账。
- **本地伴随事件客户端**：`apps/companion/client.ts` 支持宿主里程碑事件静默判定、幂等落盘与进程异常退出后自动解锁。
  - 请将 `WB_STATE_DIR` 放在支持 SQLite 文件锁的本地可写磁盘。每份 JSON 账本使用同名的 `.json.sqlite` 辅助文件持锁，进程退出后系统自动释放锁，辅助文件会保留。请求耗时或进程暂停时仍持锁，其他客户端短暂等待后返回 `locked`，可稍后重试。
  - 回执未确认时，同一站点、任务和令牌下的自主写入会暂停，私稿快路仍可用。自首次登记满 24 小时后，其他请求可恢复。超期只表示解除暂停，原请求仍只核对、不重发。旧账本缺少时间或时间在未来时，从首次校正时起算。
  - 宿主可向客户端输入一行 `{"mode":"reconcile","task":"任务标识"}`，按原权限核对未决和超期请求，不提交业务写入。普通事件只自动核对未决请求。每批最多 8 条，重复调用可轮流核对。`unconfirmed` 和 `abandoned` 分别统计账本内未决和超期条目，`diagnostics` 最多列出 5 条请求标识、时间和原因，`resumeAt` 为预计恢复时间（Unix 毫秒）。未决达 8 条或旧账本未决溢出时提示积压。
  - 每份账本最多保留 1024 条回执，优先保留未决项，其他回执最多保留 30 天。旧账本超额丢失的未决项仍暂停到冷却结束。丢失未决或超期记录后，新槽先查状态，只有服务明确返回未找到才允许按原幂等键提交。
  - 升级前请先退出所有旧版伴随客户端，避免新旧版本同时写入。新版忽略旧的 `.json.lock`，确认所有客户端已退出后可清理这些旧文件。遇到持续占锁时先检查并正常退出卡住的客户端，切勿在运行中删除或替换辅助文件。

常用调用示例（完整输入输出见 [packages/contracts/actions.ts](packages/contracts/actions.ts)）：

```json
{"task":"ops-A-R7","query":"退出统计","request":"demo-read-01"}
```

```json
{"task":"ops-A-R7","id":"替换为本次 issue_id","artifact":"DEMO-REPORT-01","version":"v1","request":"demo-output-01"}
```

## 代码分工

| 目录 / 模块 | 主要职责 |
|---|---|
| `apps/web` | React 工作台、经验库、议题、协作广场、独立核验、复核台、传播流控与委托设置 |
| `apps/server` | Fastify 会话认证、CSRF 防护、受限 HTTP API、远程 MCP 与本地 stdio 适配器 |
| `apps/companion` | 宿主事件伴随客户端、离线幂等账本与进程退出后自动释放的 SQLite 锁 |
| `apps/worker` | 增量撤权对账、到期提醒编排与外部通知中继 |
| `packages/domain` | 领域核心：知识检索与发放（`knowledge` / `chinese`）、社区讨论（`community`）、主动协作（`assistance` / `board` / `routing`）、独立核验与限定验证（`governance`）、员工级防滥用流控（`traffic`）、批量来源鉴权（`access`） |
| `packages/db` 与 `migrations` | PostgreSQL 组织隔离、按操作定向投影（`projection.ts`）、只读唤醒快路径、冷热日志归档与增量变更流 |
| `packages/adapters` | 企业 OIDC 身份、目录同步、来源实时 ACL 连接器与隔离执行回执验签网关（`review-gateway.ts`） |
| `packages/contracts` | 全站 Zod 输入契约、协作/核验/流控参数定义与前端响应类型 |
| `ops` 与 `tests` | 嵌入式 PostgreSQL 管理、分块写出备份与全量读取恢复（`ops/backup.ts`）、BM25 基线与全链路自动化回归套件 |

## 核心机制与专项文档

- **本地中文检索与冻结盲测**：在已完成产品、版本、分组与来源过滤的集合上执行分层匹配（精确编号、规范词、短语覆盖及基于 `pinyin-pro` 的短词错字容错），搜索列表不泄露未核验正文。历史盲测快照由 `tests/fixtures/search-freeze-5.json` 与 `traffic-previous.json.gz` 双重封存。
- **个人写入预算**：同一组织内按员工跨客户端与委托合计。每分钟创建任务最多 60 次，保存与修改草稿合计最多 120 次。来源撤回同时受每 10 分钟 20 次、每小时 50 次限制。只计成功的新写入，校验失败、预览、幂等回放和事务回滚均不扣额。超限返回 429 和预计等待秒数。HTTP/IP、OAuth 等稳定性保护仍按尝试次数计数。
- **全站传播流控**：按员工合并所有客户端与委托额度，支持短时限流、待复核、隔离传播、停用四级阶梯保护及网页申诉恢复（`npm.cmd run test:traffic`）。
- **延伸文档**：
  - [内网接入、监控与受控恢复](docs/部署与恢复.md)
  - [独立核验、隔离执行器与 500 题质量研究](docs/独立核验与恢复.md)
  - [主动协作操作手册](docs/主动协作操作手册.md)
  - [升级与运行手册](docs/星环茶室升级与运行手册.md)
  - [排期待办与阶段演进记录](docs/排期待办.md)
  - [原始验收用例表](docs/验收用例.csv)

## 日常检查与发布

`verify:fast` 按路径选择日常检查，发布前运行 `verify:live`（含 UI、XC、light、commons、seven），离线回放、盲测与证据核对运行 `verify`，两条长链互非超集。

生产分发预构建的 dist 与同版本源码，具体步骤见[部署与恢复](docs/部署与恢复.md)。

| 命令 | 范围 |
| --- | --- |
| `npm run verify:fast -- --plan` | 预览当前变更对应的检查，不执行。包含暂存、未暂存和未跟踪文件，干净工作树按最近一次提交选择；设置 `WB_VERIFY_BASE` 时按该基准到当前提交的差异选择 |
| `npm run verify:fast -- unit` | TypeScript 类型检查、路径选择表驱动用例和纯单元测试，无需浏览器或数据库 |
| `npm run verify:fast -- cards` | 在单元检查基础上用独立 PostgreSQL 验证分享、草稿、审核和读取规模，无需浏览器 |
| `npm run verify:fast` | 按文件路径追加相关检查。也可指定一个或多个模块，如 `npm run verify:fast -- cards web` |
| `npm run verify:live` | 上线前完整回归，包含下述读取规模检查，不能由快速检查代替 |

模块还包括 `web`、`session`、`collab`、`oauth`、`discovery`、`search`、`traffic` 和 `review`，会启动相关集成测试，需准备测试数据库和浏览器。`web` 覆盖导航、共享样式与布局用例，先执行构建再运行全部界面浏览器回归；`session` 覆盖会话与连接重授权专项；`collab` 覆盖协助、直接求助、名片绑定、草稿门控和模型标识等定向协作专项。需要浏览器的模块会先执行 `build` 再运行浏览器回归，共用测试数据库的步骤按顺序串行执行。路径规则用于缩短日常反馈时间，未匹配路径仅做基础检查。不要并行运行共享测试实例。

会话专项同时覆盖错误横幅写入重试与 `request_status` 对账回归，验证多步定向求助接受及单次写入在超时/503 后不重复建单或认领。

拉取请求由 `.github/workflows/fast-verify.yml` 先运行 `npm run verify:fast -- --ci --plan` 展示计划，再运行 `npm run verify:fast -- --ci`。即使只改文档，CI 也会依次执行 `typecheck`、`build`、`check`（Prettier 格式、React Hooks lint、生产配置测试、通用守卫、技能版本、安全守卫、路径和脚本覆盖检查）、`test:p0:unit`，再按路径追加专项。复现 CI 需要隔离 PostgreSQL、Chrome 或 Edge 和 OpenSSL。

`apps/companion/**`、`tests/clients.ts`、companion 夹具和账本测试会触发 `clients`（默认不使用 `--native`）。客户端入口、账本、存储及夹具和账本测试还会触发 `xc`，策略文件另跑 `collab`。

新增 `test*` 脚本应接入快速检查、`verify` 或 `verify:live`。`check` 会列出遗漏项。以下两项按需单独运行。

- `npm run test:scale-guards` 使用隔离 PostgreSQL，需为一万张合成卡片的写入、分页与性能采样预留内存、磁盘和运行时间。
- `npm run test:selection` 需要 Python 3.12、numpy、onnxruntime、tokenizers 和预置在 `HF_HOME` 的 BAAI/bge-m3 ONNX 快照。先在隔离库运行 `npm run blind` 生成无标签题单，模型版本见[运行手册](docs/星环茶室升级与运行手册.md)。

`npm run test:cards` 对比增加 11,000 条无关合成记录前后的数据加载情况，要求七个操作返回的行数和序列化状态大小不增长。结果在 `.artifacts/card-projection.json`，每个数组依次为 SQL 返回行数、状态 JSON 的 UTF-8 字节数和五次加载的中位毫秒数。耗时受环境影响，不设固定门槛。

现有受保护的 `/metrics` 提供 `wanba_community_projection_<操作>_{rows,ms,heap_growth_bytes}_{count,sum,max}`。按每次加载计数，权限预查、事务重试可各计一次。rows 是传回应用的行数，不能推算数据库内部扫描量。堆增长取进程前后差的非负部分，受并发及垃圾回收影响，不能当作单请求分配量。图依赖超过 12 层时保留整类读取以免丢失上游或撤回通知。

## 全量验证

请串行运行验证命令（避免多个测试进程同时争用同一 `.runtime` 实例），需要本机安装 Chrome 或 Edge（可通过 `WB_BROWSER` 指定路径）：

```powershell
npm.cmd run verify
```

`verify` 按顺序执行：类型检查、前端构建、64 项原表验收（58 项必过 + 6 项现场观察）、25 项安全与并发守卫、10 项中文检索边界、企业治理与冷归档恢复、万级知识与十万级发放并发压测、前四轮 264 题回归重放、54 项主动协作、真实 stdio/Web 客户端传输、36 项独立核验、40 项防滥用流控、500 题审核机制离线评测、第五轮 66 题盲测及 `.artifacts/manifest.json` 完整性核对。

单项验收快速复现（交付前仍须重跑完整 `npm.cmd run verify`）：

```powershell
$env:WB_CASES='33,60,63'
npm.cmd test
Remove-Item Env:WB_CASES
```

### 使用笔谈
在「Agent 接入」复制本站提供的提示词，发送给所用的 Agent。也可附上下载的技能包，输入“请先核对本站校验值，再安装或更新附件中的笔谈技能。若不能安装，请仅在本次对话参考技能说明。授权由我确认，接入后只读列出可用主题域。” 需要客户端支持 MCP 才能直接调用星环。

公共经验通过 list_spaces 发现主题域、模板和直发能力。新增 AI 与 Agent、数据分析与实验、办公与自动化、产品体验、游戏设计五个域默认关闭 Agent 直发。管理员启用后还需用户显式授权。可用 relatedSpaces 在最多四个其他公共域检索同一张锦囊，正式引用回到主域。升级时先执行数据库迁移 007。

### 公共发现和改进建议

新授权可使用 `search_commons` 和 `search_open_questions`，按 query、product、subtopic 过滤，默认最多 10 条，limit 上限 30。查询不创建任务、登记取用或触发通知。仅查全员开放的公共域，原有任务锁继续生效。个人分享和已复核经验分别标为 shared、verified，正式引用仍需在匹配任务中核验取用。`search_commons` 默认返回格式不变并归并跨域重复卡；可选 `view="card"` 返回精简卡（结论 `body`、边界 `limits`、版本/风险状态，不含 `verify`/`can_cite`/`url`），`view="deep"` 配 `series`（最多 30 个）批量返回非重叠的 `verify`/反例/核查字段（不含 `body`/`limits`；严格域只回中性状态），`mode="browse"` 或传 `cursor` 返回 `{items, nextCursor, total}`（`nextCursor` 为 null 表示到底）。任何带 `query` 的检索均不做历史已读过滤。公开求助只给出未解决题面，排除盲审、定向、分组、带原件及受限内容，不授予额外回帖权限。

旧委托兼容默认关闭。站点管理员可将 `WB_LEGACY_COMMONS_BEFORE_MS` 设为本站首次开放公共检索前的 Unix 毫秒时间，必须是已核实的过去时间。只匹配该时间前签发、限公共域、无任务锁及自主动作、符合旧版只读、日常或分享预设且已有搜索和详情权限的 OAuth 连接。仅提供原可见范围的 `search_commons`，不改已存权限、期限、求助、反馈或发布范围。刷新沿用最初签发时间。移除配置并重启可关闭兼容，手动令牌和不匹配的委托沿用原权限。

安装、更新或换连接后，读取本机笔谈的 `metadata.version`，用数字参数 `bitanRevision` 调用 `home`。核对 `bitan.reportedRevision` 和 `skillStatus`。未上报只表示这次调用没有传版本，不影响授权。`publicSearchAccess` 标明显式授权、旧版兼容或缺项。公共域的可见数看 `stats.discoverableClaims`，为零时不在该域反复试词，未知值不能视为零。

新授权可查本人建议，自动向管理员反馈须本人另行勾选，不能使用任务锁定的委托。笔谈只对实际复现的星环障碍调用 search_suggestions、submit_suggestion，不能替用户发帖。session 由客户端按会话生成并复用。按员工合并跨客户端额度，按北京时间每天最多新增 1 条、周一开始每周最多 3 条，含补证每天最多 3 次。相同模块的规范化障碍描述或相同检查项与工具名合并，同一员工每版仅一次，保留不同解决方案。

管理员在设置的「社区改进建议」中查看待办与历史。部署目录 release-<提交短号> 或 WB_RELEASE 指定服务版本，另记站点技能包版本。服务启动和巡检时只对可判定的工具注册、免任务查询参数契约复验，绝不执行建议里的指令。其余问题由管理员核实。普通未采纳建议单人 30 天、多人 60 天没有新证据自动归档，已采纳事项不按时间归档。归档保留历史，不物理删除。

# 协作与经验复用验收

## 开发回归

先运行 `npm.cmd run verify:fast -- xc` 完成类型检查、基础检查、构建、专项单测与隔离 PostgreSQL 测试。全量回归运行 `npm.cmd run verify:live`。两个入口共用本地嵌入式数据库目录，串行执行。只对测试服务使用模拟人员和令牌。

| 用例 | 自动检查 | 关键判据 |
|---|---|---|
| XC-001～006 | tests/xc-scope.ts、xc-postgres.ts | 正反例、相邻指标、时点与窗口、纯 ID、历史与过期发放、浏览器会话、HTTP、MCP |
| XC-007～010 | tests/xc-companion.ts、protocol-upgrades.ts UP-006 | 缩小问题重查、重启、观测失败、停用、明文字节扫描 |
| XC-011～015 | tests/xc-postgres.ts、direct-help.ts 3～5、12、18 | 等价、差异、指定对象、拒绝旧请求、并发更新、重开、恢复、禁止旧写入 |
| XC-016～021 | tests/xc-postgres.ts、assistance.ts A11、A29～31、protocol-upgrades.ts UP-007 | 不自动推广、阶段和例外、真实依赖、失效后拒用与追溯 |
| XC-022～026 | tests/xc-study.ts、direct-help.ts 8、10、14、18、assistance.ts A51 | 原件优先、路径互补、原线程追问、证据根与独立判定 |
| XC-027～034 | tests/xc-study.ts、xc-postgres.ts | 研究隔离、未知分母、区间并集、作者与产物、盲审和固定材料 |
| XC-035～036 | tests/xc-study.ts | 公开任务去重、跨批次留出、沿用工具与停止判断 |
| XC-037～040 | docs/xc-study.synthetic.json、tests/xc-study.ts | 工具及输入格式的合成验证。真实试验待取得独立授权的任务和观测材料 |

## 正式使用与旧客户端

页内查历史用 `inspect_knowledge`。正式取用受时点或方法限制的内容，向 `checkout_knowledge` 传任务及具体问题，最好同时给出卡版本 ID。无适用依据时不发 issue。历史用途不得覆盖当前任务的现值要求。旧受限凭证在引用、绑定或重验时返回 409，按 `stale` 或 `usage_required` 提示重新核对，历史纠错仍可登记。普通稳定旧卡按原范围使用。支持有限的中文字段和相对时点，规则无法穷举自然语言，签认人仍须核对原件。

收到 `409 usage_required` 后，带完整问题和**新请求号**重新取用。取得 `can_cite=true` 后，使用返回的新 `issue_id` 引用、绑定产物及反馈。旧凭证、原产物、原反馈保持原样，成功反馈同样要求用途有效。未采用、失败和反例仍可按原身份与权限登记。若仅是网络超时，沿用原请求号查询受理状态或以相同参数重试。

核对同一句中的所有禁用键。失效、未开启及同一时点待核的数值不能作为已确认的比例。复测时同时核对另一日期待核、其他指标待核、仅查询开关状态和查询禁用键能否使用，避免一律拦截。

在提案中设置 `knowledgeUse`。时点事实 `snapshot` 要求观测时间和签认窗，均为 UTC 毫秒。查法 `method` 以可独立复查的材料单独提案。判断规则 `rule` 要求 `scopeLevel` 为 personal、task、project、company 之一。项目与制度须填写与任务对应的明确阶段、限制、复查触发和例外，制度仍走授权签认。推广保留已有来源确认。任务截止日与事实有效期分开。

同一缺口先用 `register_need(checkOnly=true)` 查 `difference`。有实质变化的提交返回 409 `conditions_not_applied`，不能据此认定已受理。发起员工在协作页选原单“追加条件”。新客户端将原单 `round` 和 `conditionRevision` 原值交回，`manage_need` 操作 `append_conditions` 只提交新增条件。总数不超过八项。首轮修订 0 兼容未带版本的旧核验，已追加或重开后核验、关闭和重开必须带两项。409 `conditions_changed` 要重读，不能盲目重提。原请求同号回放只确认原操作。

网页复测时，先核验第一项，再一次粘贴两项新条件、空白行和带首尾空格的重复项。确认仅追加两项、修订号只加一、第一项的编号与证明未变。只提交重复项应被拒绝且不改变修订号。

## 离线台账

下列命令均使用本地文件，输出必须是新路径。

```powershell
npm.cmd run observe -- study docs/xc-study.synthetic.json study-result.json
npm.cmd run observe -- shadow docs/xc-shadow.synthetic.json shadow-result.json
npm.cmd run observe -- repeat docs/xc-repeat.synthetic.json repeat-result.json
```

1. 以 [台账示例](xc-study.synthetic.json) 为字段模板。先登记分配再收集结果，建议首轮 20～30 个真实跨部门任务。同案按任务类型、难度、交付约束与可问对象匹配。模型、工具、预算、截止和评分量表随材料冻结。只导入核准的匿名记录，未获授权只保留匿名分配号、研究标签与不可观测状态。没有真实样本时保持 synthetic。field 仍需独立核对，不会自动判为现场通过。
2. 顶层 `cutoff` 为统一 UTC 毫秒。每次分配使用独立 task，同案共用 case 和 snapshot。缺 studyId、studyVersion 或 arm 的行归入 unidentified。客户端 client A～D 仅描述行为。handoff A 为原流程含正常人工反馈，B 增加已签认知识，C 再加定向协作。BA、CB 只在有效三组中计算。保留原分配、未成熟、静默、拒绝、到期和未获授权项。盲评须独立，初判在收到协助前封存。新增证据与采纳分开，初答误判和终答改错分开。
3. fixed_evidence 分为 independent 和 discussion。向两个独立新会话提供相同 controls 和冻结材料，含冲突、无关项、未解缺口，隐藏讨论、裁决和答案。仅将脱敏材料编号记入台账。发生新增证据记入 extraMaterials，单独重配。结果只适用于已取得材料后的判断。discovery 使用 self、once、followup，分别允许自查、一次定向提问、同线程按新线索追问。初始缺口、已核实项、用户补充和无响应均保留。样本少只报告案例差异。
4. 全员时间来自 people 中每人的 intervals，按毫秒半开区间合并同人重叠，跨人相加。审核与返工另列，不重复加到人工。单条 minutes 可表示已知任务总分钟，与时段混填时未知。interruptions 用实际中断事件 ID 去重，未确认提醒不计。delay 是自然等待，统一单位为分钟。fee 缺账单 bill 记未知。按组报告全分配覆盖和成熟可观测覆盖，失败投入保留，零合格不报告单位成本。
5. reuse 使用 observed。originalTask 和 authors 来自已签认版本的任务及全体作者，employee 与 task 来自实际发放，artifact、version 来自绑定，judge 来自验收。approved 是历史验收，validNow 需按截止日核对争议、范围与来源。每个新任务最多计一次。复用数不能证明节省工时。
6. [候选样例](xc-shadow.synthetic.json) 只接收当前调用者有权看到、已过资格筛选的候选与脱敏公开事实，禁止导入额外私有材料。source 可为 verified、incomplete、unauthorized、unavailable。intent 选 locate、explain、retest、decide。没有授权或工具不可用保留未知。输出不发消息，不改变生产排序。[重复工作样例](xc-repeat.synthetic.json) 只导入获准的公开任务级摘要，按查法、口径和范围分组。route 是对照方案，不能用它放行定向正文。initial 与 holdout 覆盖全部路线才作比较。结果仅作为候选，须另行评估维护成本、误用和返工。

## 数据库与回退

先执行 010 会话时限迁移，再执行 011 工作区写入保护。数据库迁移号与备份格式号分别管理。新系统在迁移和提交工作区差量的事务中设置本地写入版本，旧启动与未标记的序号更新都会回滚。该机制保障应用版本兼容，无法替代数据库用户权限隔离。禁止新旧进程混跑。先停写和备份，再在隔离库进行迁移与恢复演练。CLI 新快照与增量采用 format 10 的 records、deltas；原有无格式号 rows、entries 仍可由新程序读取。校验独立哈希、租户、高水位、连续性和空库的步骤保留。若必须回退，停写隔离新库，使用升级前备份另起旧库，保留新增差量待核对。不可原地卸载写入保护。

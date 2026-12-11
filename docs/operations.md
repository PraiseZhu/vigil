# 运维指南

本文档说明如何在自己的环境里跑起 Vigil 的两个 watcher,以及一些排障场景。两套 watcher
(`mivo`/`cindy`)操作方式几乎一致,仅在"同仓分支"与"cross-repo fork"的部分有差异,见各自
README 的对比表。

## 1. 准备配置

每个 watcher 需要一个 "watcher home" 目录,用来存放运行态数据(`state/`、`deployments/`、
`config/profile.json`)。这个目录**不随代码仓库发布**,需要你自己创建。

```sh
mkdir -p /path/to/your/mivo-watcher-home/config
cp config/examples/mivo.profile.example.json /path/to/your/mivo-watcher-home/config/profile.json
# 编辑 profile.json,把占位值换成真实的仓库名、本地仓路径
```

cindy watcher 同理,用 `config/examples/cindy.profile.example.json`。

必填/可选字段的完整说明见 [`watchers/mivo/README.md`](../watchers/mivo/README.md#配置profilemjs-的-fail-closed-机制)
与 [`watchers/cindy/README.md`](../watchers/cindy/README.md#配置profilemjs-的-fail-closed-机制)。

## 2. 调度:在 Cindy 里创建发现器调度

Vigil 的两个 watcher **不是**可以配进任意 cron 的无状态脚本——discover 模式必须跑在 Cindy
桌面端的调度器之下,通过"script 模式"schedule 触发,原因见
[`docs/architecture.md`](architecture.md#调度依赖-cindy-桌面端的-script-模式调度器)。

### 前置条件

- 已安装并登录 Cindy 桌面端,且该账号的调度器可用。
- `gh` CLI 已登录,watcher 通过它调用 GitHub API。
- `node` ≥ 22、`python3` 已安装(discover 的入口是 Python 脚本,内部再 spawn Node watcher)。
- 已完成「1. 准备配置」,`<watcher home>/config/profile.json` 存在且字段齐全。

### 创建发现器调度:完整参数表

在 Cindy 里新建一条调度,各字段取值如下(字段名与类型取自 Cindy 调度器自身的
`schedule_create` 参数 schema,不是 Vigil 自定义的):

| 字段 | 取值 | 说明 |
|---|---|---|
| `executionMode` | `"script"` | 零 token 模式:宿主不起 agent,直接执行 `scriptConfig.command` |
| `cronExpr` | `"* * * * *"` | 每分钟触发;5 字段 cron(minute hour day-of-month month day-of-week)。一轮最多跑 165 秒(超时 180 秒减 15 秒余量),轮内与全量处理并行、每 15 秒用一次批量查询(含最新提交的 CI 汇总 state)复查全部 open PR,慢采集不挡节拍,一直查到整轮预算(上限 165 秒)末尾:节拍从启动后的基线算起,gh 的真实延迟会把最后一拍推到约 150–156 秒,整轮约 150–160 秒结束,所以两轮之间的检测空档约 20–30 秒。下一次触发要等本轮结束后才按 cron 排定(同一 schedule 不会重叠,也不会积压),所以选每分钟:一轮约 155 秒结束,下一次在 180 秒触发;若选 `*/2`,约 155 秒结束的一轮要等到 240 秒才再触发,中间约 85 秒无人检测。整轮预算须小于调度 timeoutMs(180 秒,留 15 秒余量)。上一轮没结束时新的触发不会出现;若手工另起进程,拿不到 `discover` 锁会直接返回 `lock-held` |
| `timezone` | 你所在时区的 IANA id,如 `"Asia/Shanghai"` | 必填 |
| `recurring` | `true` | discover 是常驻轮询,不是一次性任务 |
| `scriptConfig.command` | `python3 <watcher home>/bin/mivo-watch-script.py --mode discover`(cindy watcher 换成 `cindy-watch-script.py`) | 经系统 shell 执行,cwd 为 `workingDir`;该命令必须实现 `cindy-script/1` 协议(stdout 只能是协议帧,调试输出走 stderr) |
| `scriptConfig.capabilities` | `["sessions.dispatch"]` | 能力白名单,默认全拒;discover 只需要唤醒/派发修复 session 这一项能力,不要多授予 |
| `scriptConfig.timeoutMs` | 按需,可省略 | 整轮脚本超时;超时会杀进程树,run 记 failed |
| `workingDir` | `<watcher home>` 的绝对路径 | script 模式下作为 `scriptConfig.command` 的 cwd |
| `useWorktree` | `false` | script 模式不支持 ephemeral worktree |
| `notify` | `{"desktop": false, "feishu": false}` | discover 建议静默;失败轮仍会记进调度日志 |
| `agentKind` / `model` / `providerId` / `effort` / `fastMode` | 修复会话要用的 Agent、模型、模型来源、推理档和速度 | script 模式本身不调模型,但 discover 用 `sessions.dispatch` 新建的修复会话不带模型参数,直接沿用这几项;不填就落到宿主默认模型。`agentKind` 填 `codex` 或 `pi`:派发消息对两者通用,Pi 会话经 `cindy_mcp_*` 网关调用其中的 Cindy 工具,审查、e2e、裁决 Worker 路由固定按 codex 主控解析,换执行框架不换 Worker 模型。从 `codex` 换成 `pi` 时一次带上 `model` / `providerId` / `effort` / `fastMode`(换 `agentKind` 会丢掉旧引擎的 `model`)。改这几项只影响之后新建的会话,已存在的修复会话要逐个改(Cindy 的 `set_session_runtime`,带 `harness` 与 `model`) |

discover 一次调用会扫描 `targetRepo` 下你自己的所有 open PR,不需要"每个 PR 一个调度项"。

### 通知调度

需要人处理的事件(首次可合并、同因 blocked 升级、Keel 台账读不到导致派发暂停、needs-human / 三次补投无结果 / `missing-result-reset-limit`（自动复位次数用尽，仍无结果）/ 结果无效 / 派发无回执)写进 watcher home 的 `state/notices/pending.json`。另建一条 script 调度,前置检查有未发事件才跑,并把通知发到飞书:

| 字段 | 取值 |
|---|---|
| `executionMode` | `"script"` |
| `cronExpr` | `"* * * * *"` |
| `scriptConfig.command` | `node <watcher home>/bin/notify.mjs emit --home <watcher home>` |
| `preRunHook` | `node <watcher home>/bin/notify.mjs check --home <watcher home>`（检查完整成功都打印 `CINDY_PRECHECK_OK`；有未发事件 exit 0，空队列 exit 2。宿主字段是 `preRunHook` / `schedule_set_pre_run_hook`，不是 `scriptConfig.precheck`） |
| `scriptConfig.capabilities` | `[]` |
| `notify` | `{"desktop": false, "feishu": true}` |
| `workingDir` | `<watcher home>` |

`emit` 按 `cindy-script/1` 输出一个 complete 帧,`resultText` 用简体中文写清 PR 号、链接、发生了什么、需要做什么(可合并就写可以点合并了),然后把这些事件标为已发,重复运行不重复发。

### poll 模式

`poll` 模式(`--mode poll --pr <N> --node-id <id>`)用于手动单独排障某一个 PR,不建议配进
常规调度,通常是你本地手动跑一次来看某个 PR 的详细判断过程。

### Keel 重装或迁移后的处理

Keel 插件重装到企业命名空间（如 `xd`）后，台账目录和调用方式都会变。按下面三步让盯梢跟上：

1. 在 profile（或环境变量）里更新 `keelLedgerRoot` 为新的台账目录，并设置 `keelNamespace`
   （mivo 用 `MIVO_KEEL_NAMESPACE`，cindy 用 `CINDY_KEEL_NAMESPACE`）。未配置 `keelNamespace` 时，派工消息要求修复会话
   省略 `namespace` 参数，不得传 `null`。值不合法（含点、空格、以 `-` 开头、超过 128 位等）会直接报配置错误，不会被当作未配置。
2. 重新部署（`deploy.mjs`）。派工消息变了，规则版本随之变化，卡在 `external` 的 PR 会被重开一次。
3. 不用手工清理状态：
   - `keelLedgerRoot` 没配置或目录读不到时，盯梢不向修复会话派发、不扣轮次、不发 `blocked` 阻塞播报，只写一条 `keel-unavailable` 通知（每个 PR 每天一条）；配置好或目录恢复后下一轮自动派发。这道门禁只拦「派发修复会话」，与 Keel 无关的确定性处理（如 P3 线程的自动回复与 resolve）照常执行。
   - `prepare` 对 Keel 流程任务在建 worktree 前也会核对台账根（未配置、不存在、不可读），不满足就以 `keel-unavailable:` 开头的原因报 blocked。
   - 以 `keel-` 开头原因阻塞的任务，距离阻塞满 30 分钟且台账目录此时可读，才自动重开（台账仍读不到时不消耗重开次数），同一 PR 同一次准入最多 3 次；重开时交回该任务的反馈，只有修复会话真正派发出去（拿到回执）才计入次数并退还轮次，因预算推迟等原因本轮没派发则什么都不消耗，下一轮继续重开。
   - Jev 缺 key（`JEV_NOT_CONFIGURED`）时，`finalize` 门禁照旧要求被引用的决策行带 Jev 结论；修复会话应立即以 `keel-jev-unavailable:` 报 blocked，再按上一条退避重开。补上 Jev 配置后无需其他操作。

## 3. 运行锁排障

如果怀疑一个 PR 的处理被卡住(比如进程异常退出没释放锁),用 `lock-doctor` 子命令查看:

```sh
node watchers/<mivo|cindy>/bin/<mivo|cindy>-repair.mjs lock-doctor --home "$WATCHER_HOME"
```

它会列出当前所有锁和"接管守卫"(reclaim guard),以及哪些守卫的持有进程已经不存在
(`orphanGuards`)。只有 owner 进程确实已死、且文件修改时间超过 10 分钟的守卫才能被
`--clear-guard <lockName>` 清除——这是故意保守的设计,避免误删一个仍在工作的进程的锁。

### GitHub 读请求与缓存

发现器每轮最多 165 秒,每分钟排一次触发(上一轮结束后才排下一次)。采集有硬上限:每次 gh 调用前检查「整轮截止 − 派发预留」,到了就中止该 PR 的采集(标 `collectRetry`,下一轮最先处理),所以一轮不会跑过约 165 秒;整轮最后约 40 秒(派发预留 25 秒 + 最小采集 15 秒)内才出现的变化不再启动采集,同样留到下一轮开头——「新反馈通常 30 秒内派发」只在其余时段成立,最坏情况下一轮开头才处理。下面这类读请求只能用 `gh` 登录的个人账号发(读分支保护要管理权限),所以跨轮缓存在 `state/kept-reads.json`:

- 分支规则、分支对象、分支保护:10 分钟。改了必需检查,watcher 最多晚 10 分钟看到。

watcher 以哪个 GitHub 账号运行不再问 `gh api user`,而是显式配置:`VIGIL_GH_LOGIN`(默认 `PraiseZhu`)、提交邮箱用的 `VIGIL_GH_USER_ID`(默认账号自带 id);判断「自己的」PR head 时同时认 `praise-qa[bot]`。

想立即重读分支规则时,删掉这个文件即可,下一轮自动重建。

mivo 的发现器每轮用一次 search 读全部在盯 PR 的 `mergeStateStatus` 与 base 提交（分流器会按个人账号回答这类读请求，逐 PR 读会把个人账号限流用光），`gh pr view --json` 也不再请求 `mergeStateStatus`。排障看 discover 返回里的 `mergeStates`：`batched` 是命中的 PR 数，`error` 非空表示这一轮批量读失败：限流类错误时需要合并状态的 PR 本轮不处理（`merge-state-unavailable`），其他错误时各 PR 回退为自己读。

两个 watcher 读 PR 时都不请求 `headRepository` / `headRepositoryOwner`,这样经 GitHub App
分流时整条读请求可以走 App。mivo 只用 `isCrossRepository` 区分同仓分支与 fork;cindy 要知道
fork 的归属,头仓改从 REST `repos/<repo>/pulls/<n>` 读,读不到(fork 已删)时按原来一样不放行。

## 4. 部署脚本

`deploy.mjs` 校验哈希、原子安装、失败回滚，不改 `state/`、配置和调度。两个 watcher 的子命令不完全相同：

```sh
node watchers/<mivo|cindy>/deploy.mjs verify --home <dir>      # mivo 必须带 --home
node watchers/cindy/deploy.mjs bootstrap --home <dir>          # 只有 cindy 有；mivo 第一次安装先手动建 <dir>/bin/ 和 <dir>/state/prs/
node watchers/<mivo|cindy>/deploy.mjs preview --home <dir> --database <Cindy 的 .db 文件> --id <id> --plan <绝对路径> && \
node watchers/<mivo|cindy>/deploy.mjs apply --plan <file>
```

`--database` 指向 Cindy 的本地数据库，用来确认修复会话都空闲（`idle()`，需要 `sqlite3`）；有会话在跑时 `preview` / `apply` 会拒绝，等它跑完再试。Mivo 预览输出会列出当前已安装提交到本次提交之间的提交标题。状态可能在预览后变化，因此应把 `preview && apply` 连着执行；若仍报 `state changed since preview`，重新预览并立即应用。完整步骤见根目录 [`README.md`](../README.md#安装与部署)。

## 5. 停止盯梢某个 PR

- Mivo:给 PR 打标签 `mivo-watch:off`。
- Cindy(fork 场景,你可能没有打标签权限):在 watcher home 的 `config/optout.json` 里加入
  PR 号,或让 PR 作者本人发一条正文恰为 `/cindy-watch off` 的 issue comment。

## 6. 机器生成的 PR（Mivo 每日更新日志）

分支名以 `chore/changelog-` 开头的 PR 由每日更新日志工作流生成，只改 `public/changelog.json`。这个工作流开完 PR 就结束，不看 CI、不合并。盯梢对它的处理和普通 PR 不同：

- CI 红不派修复会话：改动只有数据文件，会话只能去「修」与它无关的测试。
- 有没处理的审查讨论（例如 Greptile 指出某条更新日志写得不准）时，交给这个 PR 唯一的一个修复会话，只许改 `public/changelog.json` 里被指出的文字，推上去后逐条回复并 resolve。讨论按页读全，单条讨论评论超过 100 条时派活消息会标出，让会话自己读全。同一批讨论（head + 讨论 id）一小时内不重复派，最多派 3 次。补派和新一批讨论都发回同一个会话，不另开会话，所以不会有两个会话同时改同一个工作树。首次派发没收到回执（不知道会话开没开出来）时，盯梢不另开会话：通知一次（`changelog-dispatch-unknown`），24 小时内不再派；这个拿不到 id 的会话在讨论关掉后（或 24 小时后重派前）按标题和派发时间进待归档名单，扫地僧按标题在 Cindy 会话列表里找到它再归档；能确定没送到的错误（如 `HOST_NOT_READY`）一小时后照常重试。下一天的更新换了 head 后重新计算。讨论都关掉后，这个会话进待归档名单。状态记在该 PR 条目的 `excludedThreads` 字段。
- 必需检查变红时，对每个失败检查所在的 Actions run 调一次 `rerun-failed-jobs`；同一个 head、同一个 run 只重跑一次。只等上游的门（如 `pr-ci-freshness`）在上游没跑完时按分诊暂缓，不计入。
- 重跑后的新一轮尝试仍然红，或失败的必需检查不是 Actions（没法重跑），就通知一次（通知类型 `excluded-head-ci-red`，按 PR 号和 head 去重）。
- PR 被下一天的更新覆盖（head 变化）后重新计算。状态记在该 PR 条目的 `excludedHead` 字段。

### 修复会话的生命周期与归档

- 一个任务一个会话：任务完成（`complete`）后，watcher 在下一轮就把这个会话写进 `state/retired-sessions.json`（PR 没有新动静、走指纹跳过的轮次也一样，这时不再给它发规则刷新），下一批反馈开新会话，消息开头带一段前情摘要（上一会话、上一轮 SC、已处理的意见）。任务还没完成（`blocked`、`waiting-ci`）时，后续反馈仍发回原会话。同一个 PR 同一时间只有一个任务在跑，所有会话共用该 PR 的 watch 工作树。
- watcher 自己不能归档会话（调度脚本只有 `sessions.dispatch`）。归档由清理伙伴的例行任务读这份名单完成，工作树和分支仍在 PR 合并后清理。

## 7. 本地 validate 的并发、日志与收据

两个 watcher 的 `validate` 由异步命令执行，证据都在 watcher home 的 `state/validations/` 下：

| 目录 | 内容 |
|---|---|
| `slots/` | 并发槽位（`slot-<n>.json`，记录 pid 与进程组）；持有进程已死会被下一个申请者回收，并终止遗留进程组（命令经 `sh` 先落盘进程组号到 `slot-<n>.json.pgid` 再 `exec`，持有者在 spawn 后任意时刻崩溃都能回收） |
| `logs/` | 每次运行的流式日志，0600、不可变；收据里有 `logSha256` |
| `<dispatchId>/` | 验证收据与按 head 的指针（既有结构） |
| `pass-cache/` | 通过收据的复用索引（不可信，每次复用都重新校验收据、日志与全部键） |
| `baseline-cache/`、`baseline-locks/`、`baseline/`、`baseline-worktrees/` | 仅 Mivo：基线结果缓存、同键锁、基线收据、基线临时 worktree（用完即清） |

配置键（默认值与非法值行为见各 watcher README）：`validateConcurrency`（默认 2）、`validateStallMinutes`（默认 10）、`preflightTimeoutMinutes`（默认 60）。改小并发后只影响新申请的 validate，已有的合法任务不会被杀。

运维要点：

- 日志与收据按「不可变证据」保留，本版本不做自动清理；磁盘紧张时由人工清理已结束派发的目录。
- 排队的 validate 不是故障：心跳仍在写，不要因为它没产出结果就补投。
- `validate-stalled`（长时间无输出）与 `validate-timeout`（总超时）是环境/卡死问题，不是测试失败；它们的失败集合记 `unparsed`，不会参与基线比较。
- Mivo 的 `baseline-only-failure` 是机器判定的状态，需要 `git merge-base` 能解析（validate 会有界地 fetch 目标 base 分支）；它不放宽远端必需 CI。Cindy 不实现该状态，原因见 Cindy README。
- validate 类阻塞的重开改为按证据判断（head、merge-base、policy、运行指纹、失败集合；base 分支 tip 前进而 merge-base 不变不算变化）；升级前留下的、没有 `validationBlock` 的旧阻塞只在远端 head 变化时才会重开。带 `validationBlock` 但原因是 pathspec、submodule、worktree HEAD 等环境/配置故障的阻塞，按原有 infra 规则重开，不套五要素。当前 base 随每轮采集写进 PR 状态条目（`baseRefOid`/`baseRefName`）；升级前的旧条目没有这两个字段，首轮 merge-base 为未知，下一轮写入后才能比较。validate 类 = 原因不属于环境/配置故障，且（带 `validationBlock` 或原因含 preflight/validat）；原因不必命中 infra 关键词，infra 重开与 external 的 `rulesVersion` 重开共用这一判定。部署新版（`rulesVersion` 变化）不会重投 validate 类阻塞，也不会与五要素判据重复退还轮次。

## 8. 测试环境变量

`watchers/mivo/test.env` 与 `watchers/cindy/test.env` 是跑测试时用的占位环境变量
(`node --env-file=...`),指向 `/tmp/...` 之类的不存在路径——这些路径仅用于触发 fail-closed
分支的断言,不需要真实存在。不要把真实路径写进这两个文件。

## 9. 工作树残留的自动保全

准备修复工作树（`prepare`）时，如果 watch 工作树里还有没推上去的本地提交、分叉，或未提交的改动，watcher 不再拒绝、也不再等人手工处理。它先把这些内容存进本地保留引用，再把工作树重置到任务 PR 的 head，然后继续返回 `prepared`：

- 备份引用：`refs/vigil/preserved/<dispatchId>`。新派发的 `dispatchId` 已经是 ref-safe 的；升级前带冒号、点的旧 ID 会分别编码成 `%3A`、`%2E`，任务文件和会话绑定里的旧 ID 不变。
- Mivo 的 watch 工作树是配置插件仓的 linked worktree，引用和对象本来就在插件仓的 Git common dir。
- Cindy 的 watch 工作树是独立 clone。备份引用会同时复制到配置插件仓（`CINDY_WATCHER_REPO` / `pluginRepoPath`）的同一引用名下；正常清理删除 clone 后，仍可从插件仓恢复。
- 未提交内容先提交到备份上：staged 版本和 worktree 里的最终版本各有一个提交，普通未跟踪文件也进入快照提交。快照使用固定服务身份 `Vigil Preservation <vigil@localhost>`，不触发个人签名或 commit hook。
- 同一 dispatch 再次遇到新残留时，新快照的父链保留上一份备份；旧备份不会因为引用更新而不可达。
- 保留引用只在本地，永不 push、不自动过期、不自动回放。watcher 不会替你把备份合并回任务分支。

`prepare` 的 JSON 输出现有字段不变，并新增：

```json
{
  "preservation": {
    "dispatchId": "live-7-...",
    "backupRef": "refs/vigil/preserved/live-7-...",
    "originalHead": "<原 HEAD>",
    "backupHead": "<备份提交>",
    "backupRepo": "<配置插件仓路径>",
    "hadUncommitted": true,
    "reasons": ["head-mismatch", "dirty"],
    "previousBackupHead": null
  },
  "realigned": { "from": "<原 HEAD>", "to": "<PR head>", "backupRef": "refs/vigil/preserved/live-7-..." }
}
```

没有残留时两个字段都是 `null`。恢复示例（把占位符换成实际仓库路径和引用名）：

```sh
git -C <配置插件仓> log --oneline <backupRef>
git -C <配置插件仓> show <backupRef>:<file>
```

需要完整编辑时，另开恢复分支或 worktree 检出该引用，不要直接重置正在被盯梢的 `watch/pr-N` 分支。以下内容无法完整快照，watcher 会明确报错并保持原状：unmerged index、dirty submodule、嵌套 Git 仓库，以及 reset 会覆盖 ignored 文件的冲突。普通 tracked、staged、未跟踪文件和 symlink 可以恢复。

## 10. PR 结束后的任务处理

- **派活前重新确认状态。** 每轮采集到准备派发之间，watcher 会确认 PR 仍是 OPEN。采集结果已经带状态时用该状态；采集结果没有 PR 状态时，再读一次 `gh pr view --json id,state`。MERGED、CLOSED、读失败、非法 JSON、身份不一致或未知状态都不派发，也不扣反馈游标、派发次数、重试次数或轮次。原因写在 PR 条目的 `lastDispatchGuard`，下一轮按现有 closedown 流程处理。
- **已派出任务的 PR 已合并/关闭时，允许 no-change 收口。** 任务的所有 SC 都是 `no-change`、SC 证据和 feedback 覆盖完整，并且 `validatedHead` 等于派发时的 head 时，`finalize` 可以读 MERGED/CLOSED 的 PR 并写出完成结果。结果带 `completionKind: "pr-terminal-no-change"`、`terminalPr`（实际状态、head、读取时间、工作树是已校验干净还是关闭后已清理）和 `ci.status: "not-run"`；它不 push、不重跑 CI、不评论、不 resolve，也不声称 CI 通过。
- 有 SC 为 `pass`、head 变过、SC 证据不完整、工作树脏、任务/会话/dispatch 身份不匹配、handoff 被撤回或 Keel 证据无效时，不走这个例外，仍按原来的 OPEN 校验处理。
- 正常 complete 仍要求当前 head 的绿 CI。只有严格校验通过的 terminal no-change 回执可以跳过该条件；它也不会写入 feedback ledger，不会把审查意见标成已裁定。PR 重开后，旧终态回执只作为历史完成，原反馈可以重新派发。
- **没改代码、必需检查失败时的那一次重跑。** `finalize` / `recheck` 对同一个 head 只重跑一次失败的 Actions run（`gh run rerun --failed`），结果先记 `waiting-ci`。之后再调用时先读这次重跑的 run：还在排队或运行中，或已经成功结束（手上的检查快照是旧的），继续记 `waiting-ci`（原因 `waiting for the one no-change CI rerun to finish`），不通知；run 已结束且不是成功、run 读不到、或重跑发起超过 2 小时，才记 `blocked external`（`required CI still failed after one no-change retrigger`）。
- 已在派发队列里的任务不受影响；派发后 PR 才关闭时，finalize 的终态分支就是正常收口路径。watcher 在 closedown 时也会消费关闭后晚到的合法终态回执。

## 11. PR 总管：扩大巡检与合并后归档

1. 合入后由上线负责人备份仓外的总管配置、状态及伙伴说明。用 `owners` 配置自己负责的账号，用 `botScopes` 只允许自己负责的个人或点名仓里的机器人；不要给仅巡检个人作者的上游组织开整仓机器人范围。保留原有 `authors`、`repos`、排除清单和杂活策略。把 `guard.stopAfter` 设为 11 或沿用默认，核对仓级覆盖；移除已废弃的三个守门字段。轮次日志和历史指令不需要迁移，已停手的 PR 要逐个核对后用 `steward-resume.mjs` 恢复。
2. 核对常驻机 GitHub 插件设置了「跟进模型」，并确认新发现的目标仓已在该机登记对应项目。先跑 `steward.mjs scan` 和 `steward.mjs tick --dry-run`，核对 `discoveryErrors` 里未读完的范围和原因、范围内外的机器人判定、`plannedOrders` 不包含无登记或关闭未合并的 PR。个别范围发现失败不挡收尾：对未发现的已知 PR 单独查状态，确认终态才处理，查不到或仍开放则保留登记。
3. 部署时让巡检脚本和伙伴说明一起更新。首轮确认旧检查点、换人指令不再投递，达阈值的停手通知包含跟进方的卡点；用一条合规测试 PR 核对开工消息、实际跟进模型、合并后的归档回执和登记清理。另核对置顶或仍跟进其他开放 PR 的会话不会被归档。归档超时看巡检日志。
4. 回滚时先暂停巡检，按部署前备份恢复脚本、伙伴说明及兼容状态后再启用旧版。旧版不识别新归档指令；不要把新版 outbox 直接交还旧版。保留新版状态与回执备查，已归档的会话不会随代码回滚自动恢复。

### 出新旧修复度量对比报告

1. 在常驻机取同一目标仓的旧版结果目录和新版总管配置，分别确认旧版基线与新版观察时段。切换满 7 天且累计 50 次修复推送后，按[新旧修复度量对比](../watchers/steward/README.md#新旧修复度量对比)两条带 `--github` 的命令生成旧版 JSON 和匿名 Markdown 报告（两条命令分别为 `baseline-legacy.mjs ... --github` 与 `steward-metrics.mjs ... --github --baseline ...`）。
2. 新旧改红率均按「推送前、推送后两个提交在 GitHub 上的最终检查结果」判定（同一提交只读一次，最多 2000 个提交；缺证据、未跑完或读失败记未知、不进分母）。对比报告另列的实时快照改红率仅供参考，不参与达标判断。
3. 核对报告的两个时段、修复推送样本数和三项达标判断，并记录两边改红率未知数。任一边读取失败或达到上限时，先核对 GitHub 读取权限和时段，再复算受影响的报告。
4. 同时核对报告里单列的同步和停手推送。两类标签从新版本开始采集，历史观察缺字段时可能仍按修复推送计。

### 在线离线接管与恢复暂停（探测与配置）

1. **在线判断方式**：是否真正离线或恢复在线，始终以伙伴调用机器列表（`list_machines`）核实的结果为准，不再把 SSH 可达等同于 Cindy 在线。巡检脚本运行在受限脚本模式下读不到机器列表，因此通过 `presence.commands` 做不耗模型的本机触发探测，再由伙伴确认状态。
2. **探测命令写法**：在常驻机仓外配置文件的 `presence.commands` 中，为每个需要监控离线与恢复暂停的设备改用拆分对象写法，分别检查主机可达与 Cindy 进程是否在跑：

```json
"presence": {
  "commands": {
    "ExampleDevice": {
      "host": "ssh -o BatchMode=yes -o ConnectTimeout=3 <ssh-host> true",
      "cindy": "ssh -o BatchMode=yes -o ConnectTimeout=3 <ssh-host> 'pgrep -x Cindy >/dev/null'"
    }
  }
}
```

- 主机探测失败直接判 `offline`（不执行 `cindy` 命令、不唤醒伙伴发 `pause_original`）；主机通而 `cindy` 失败判 `cindy_offline`（在线跟进方立即触发 `check_follower`，恢复暂停保持静默不唤醒伙伴）；两项均退出 0 判 `online`。
- 仅写旧式单字符串或省略 `cindy` 时，成功判 `host_only`：在线跟进方在要修且非等待期间每 `onlineRecheckMinutes`（默认 5 分钟）复核一次；恢复暂停发出后若伙伴查机器列表仍离线并回 `offline`，总管在 `pauseRetryMinutes`（默认 2 分钟）后重试，直到伙伴确认暂停（回执 `delivered`）。

3. **时间预算、伙伴辅助闹钟规则与唤醒频率上限**：
   - **离线接管（第 15–20 分钟）**：默认 `takeoverLeadMinutes = 5`，在 `offline_at + 10 分钟` 发出 `takeover` 并携带 `takeover_due_at = offline_at + 15 分钟`；经巡检间隔 3.0 分钟 + 单轮巡检耗时 ≤ 2.0 分钟，最晚在确认离线后第 15.0 分钟送达伙伴。未到 `takeover_due_at` 时绝不提前建会话，先完成项目、`follow_model`、本机更新稳定技能目录 `<skill-dir>`、时区与 PR 事实预查，并按秒设定一次性到点闹钟。到点后伙伴在同一轮内并行建会话、核对运行设置、直接按 GitHub 插件认可形式绑定跟进定时任务（不靠新会话搜文件、不设每分钟轮询闹钟）、回读确认激活后回 `created` 并删除该闹钟；新会话随后在 `pr_card` 认领该任务。到点后四段最坏耗时：
     1. **到点闹钟触发**：≤ 0.5 分钟（用 `intervalMs` 按秒对齐 `takeover_due_at + 2 秒`，不按分钟取整）；
     2. **伙伴建会话**：≤ 1.5 分钟（同轮复核机器列表、并行 `send_to_session` 建专属会话并 `get_session_runtime` 核对运行设置）；
     3. **跟进激活**：≤ 0.5 分钟（伙伴同轮 `schedule_list` 去重后直接 `schedule_create` 绑定新会话）；
     4. **伙伴核实回 `created`**：≤ 0.5 分钟（伙伴同轮 `schedule_get` 回读确认 `active`、写 `steward-ack.mjs --result created` 并删除辅助闹钟）。
     到点后合计 ≤ 3.0 分钟，确认离线后最坏在第 **18.0 分钟**（≤ 第 19.0 分钟，留至少 1 分钟余量）完成接管；同电脑多个 PR 同时接管时同轮并行处理，互不拖慢；15 分钟内恢复在线则取消接管。
   - **伙伴辅助闹钟规则**：伙伴自己创建的到点复核等一次性辅助闹钟（`recurring: false`，绑定伙伴会话），其名称、提示词、前置检查命令（不设）与 `prTrigger`（不设）中**严禁出现** `https://github.com/<owner>/<repo>/pull/<号>` 形式的 PR 链接（改用指令 ID `order <ID>` 指代，触发后从指令文件读取 PR 与载荷），防止被 GitHub 插件的本机定时任务核对误判为多条跟进任务；闹钟须用 `intervalMs` 按秒设定并将 `cronExpr` 对齐 `ceil(takeover_due_at)` 分钟作安全兜底（回读 `nextFireAt` 异常时立即修正），触发处理已到点指令后由伙伴立即调用 `schedule_delete` 删除旧闹钟，若同批仍有未到点指令则同轮为剩余 `order` 续建下一条按秒闹钟，不留 `expired` 残留。
   - **在线后离线发现（≤ 10 分钟）**：配置 `{ host, cindy }` 时在线期间零唤醒，进程或主机掉线后在下一轮巡检（≤ 5.0 分钟）内发 `check_follower`；探测与机器列表短暂不一致时，在 `check_follower` 回执 `online` 后按 `onlineRecheckMinutes`（默认 5 分钟）限频。仅配置单字符串探测或未配置时，每 5 分钟最多唤醒伙伴一次（最坏发现延迟 `5.0 + 5.0 = 10.0` 分钟）。`nudge`、`forward_blocker` 遇到离线可直接回 `offline` 立即转入接管计时。
   - **恢复后暂停原跟进（≤ 10 分钟）**：整机离线或确认 Cindy 未跑时零唤醒；主机可达而 Cindy 尚未上线时按 `pauseRetryMinutes`（默认 2 分钟，受巡检周期约束约每 4 分钟一次）重试，直到 `delivered`。从 Cindy 在机器列表上线起，最坏耗时为重试等待 2 分钟 + 巡检周期 4.5–5.0 分钟 + 伙伴执行 ≤ 2 分钟 ≤ 8.5–9.0 分钟 < 10 分钟。已接管开放 PR 在非「要修」状态或单轮发现局部出错缺席时仍会触发暂停检查。

4. **常驻机上线变更清单**：
   - 更新常驻机仓外 `profile.json`：将 `presence.commands` 中各受监控设备从单条 SSH 命令升级为 `{"host": ..., "cindy": ...}`；`coverage` 可保持默认值（`onlineRecheckMinutes: 5`、`takeoverLeadMinutes: 5`、`pauseRetryMinutes: 2`），或按需显式写入顶层 `coverage`（仓级 `policies.<repo>.coverage` 可覆写）。
   - 同步更新常驻机上的总管源码、巡检脚本（`watchers/steward/bin/steward-script.py`）和伙伴说明（`watchers/steward/companion/PROMPT.md`）。
   - 清理常驻机上历史遗留的旧版伙伴一次性辅助闹钟：先用 `schedule_list`（`device: "local"`）筛选绑定 PR 总管伙伴会话且 `recurring: false` 的条目，核对形态为名称形如「到点复核 PR #<号> ...」或「1分钟复查 PR #<号> ...」、提示词含 `https://github.com/<owner>/<repo>/pull/<号>` 链接、状态多为 `expired`（或旧版待触发 `active`）的残留闹钟；逐条确认不是任何 PR 的循环跟进定时任务后，用 `schedule_delete` 删除，避免干扰 GitHub 插件归属核对。
   - 先跑 `STEWARD_PROFILE=<仓外配置> node watchers/steward/bin/steward.mjs tick --dry-run` 核对配置解析和探测结果无误，再恢复巡检并做离线演练验收。

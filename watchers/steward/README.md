# PR 总管：巡检与跟进指令

需要 Node.js 24+、GitHub CLI 和能读取目标仓的 GitHub 身份。总管发现 PR、分类、记本地轮次并发出跟进指令；策略打开且身份获授权时会回复、关闭讨论串或重跑检查。覆盖阶段不直接控制跟进会话。

```sh
STEWARD_PROFILE=path/to/local-profile.json node watchers/steward/bin/steward.mjs scan
STEWARD_PROFILE=path/to/local-profile.json node watchers/steward/bin/steward.mjs tick --dry-run
STEWARD_PROFILE=path/to/local-profile.json node watchers/steward/bin/steward.mjs tick
```

从 `config/examples/steward.profile.example.json` 复制样例到仓库外再填写真实值。标准输出是一行 JSON：`prs` 是候选及分类，`unknown` 是读不到事实的 PR 数，`discoveryErrors` 是未读完的发现范围，非空时不要把结果当成完整清单。阶段进度走标准错误。配置或命令无效时非零退出；单个有效范围的读取失败不会阻断其他范围。 `scan` 和 `tick --dry-run` 不写本地状态；`tick` 记本地已确认事实。

## 配置

| 键 | 含义 |
|---|---|
| `authors` | 必填，非空列表。用户用 GitHub 登录名，App 用 `app/<slug>`，不区分大小写。 |
| `repos` | 显式仓清单；启用作者搜索或配置 `owners` 时可为空。 |
| `owners` | 可选的非空 GitHub 登录名数组。每轮按仓库所属账号搜索开放 PR，新仓不必逐个填入 `repos`。搜索未读全或请求失败会记录为 `owner:<登录名>`。已知但未发现的 PR 仍逐个核实：确认合并或关闭才收尾，仍开放或查不到则保留登记。 |
| `botScopes` | 可选，如 `["ExampleUser/*", "example-org/example-repo"]`。只接管命中仓中的机器人 PR，不区分大小写，不扩大真人作者范围；`authors` 中明确列出的作者仍适用于所有发现的仓。只把自己负责的仓加入此列表。 |
| `excludeRepos`、`discoverByAuthor` | 排除清单默认空；作者搜索默认关。重复发现按仓名和 PR 号去重，优先标 `explicit`，否则标 `search`。草稿和不在范围内的候选标「不管」，不再读取其详细事实；关闭的 PR 不列出。 |
| `stateDir` | 必填，本机状态目录。相对路径以配置文件所在目录为准。不要在多个设备间共用或同步。 |
| `github` | 默认 `{"mode":"gh"}`，用本机 GitHub CLI 身份。旧的 `mode: "app"` 仍用单一安装做所有读取和 App 杂活。多账号用 `mode: "by-owner"`，在 `installations` 中按仓库所属账号或组织配置安装（不区分大小写）。每组安装必填 `appId`、`installationId` 和 `privateKeyFile`；密钥路径可相对配置文件，短期 installation token 不落盘。 |
| `policies` | 以 `owner/repo` 为键。未配置的仓不信任任何机器人、不标基建、不读取代码扫描。 |
| `policies.*.trustedReviewers`、`severityPatterns` | 可信机器人登录名或 `app/<slug>`；每级 `P0` 到 `P3` 是不区分大小写的正则数组，按严重等级从高到低命中，未命中为未分级。按讨论串首条评论判断，已过期但未解决的串仍纳入。 |
| `policies.*.infraPatterns` | 在失败检查的标题、摘要、正文、状态描述及失败级别注释中匹配的不区分大小写正则。没有明确匹配不当作基建错误。失败检查的注释超过读取上限时，该 PR 判「未知」，不当成没有注释。 |
| `policies.*.infraRequiresAllAnnotations` | 布尔值，默认 `false`。为真且失败检查有失败级别注释时，每条注释都命中 `infraPatterns` 才算基建错误；没有失败注释时仍按标题、摘要等文字判断。 |
| `policies.*.optionalChecks` | `block` 布尔值，默认 `false`。为真时，每个非必需 GitHub Actions 检查同名只看最新一次；结论为 `FAILURE`、`TIMED_OUT` 或 `STARTUP_FAILURE` 时记要修原因 `optional_check_failed` 并带检查名，命中 `infraPatterns` 的记为等待中的基建错误。`ignorePatterns` 是不区分大小写的正则数组，名称命中的检查不计。 |
| `policies.*.chores.syncBase` | 分支同步，默认关。`enabled` 布尔值；`bases` 是 base 分支名的不区分大小写正则数组，启用时不能为空；`minBehind` 正整数，默认 10；`maxAgeHours` 正数，默认 48。正式、可合并无冲突、不是「要修」、base 命中名单的 PR，落后提交数达到 `minBehind`、merge base 早于 `maxAgeHours` 或 GitHub 报 `BEHIND` 时，用 App 调用 update-branch 并带当前 head；同一 head 和 base 末端只调用一次。以下情况不调用，标准错误写明原因：本机记录里覆盖状态仍为活动（`repair_in_progress`）、有未回执的指令（`pending_dispatch`）、当前 head 上有已出现但没跑完的检查（`checks_running`；从未出现、只是按规则预期的必需检查不算）；只是登记过跟进方不拦。head 分支规则要求走 PR 或规则读不到。GitHub 回报 head 已变时记 `held`，不重试；其他失败（如 403、其他 422）按同一 head 记 `failed` 和时间，1 小时内不再调用。开启后 `BEHIND` 判「等待中」，未开启判「要修」，原因都是 `behind_base`。 |
| `policies.*.chores.reverifiedSeverities`、`reverifiedKeyPattern` | 已复核关闭（`resolveReverified`）处理的等级，默认 `["P3"]`，可选 `P0` 到 `P3`。P0–P2 讨论串还需全部满足：最后回复与首条评论出自同一审查 App 且命中 `reverifiedPatterns`；回复至少写出一个提交号，且全部等于当前 head；用 `reverifiedKeyPattern`（恰好含一个捕获组的正则）从回复取出的全部 key 都等于首条评论里的最后一个 key。取不到 key 不关闭。 |
| `policies.*.codeScanning` | `enabled` 默认关；`threshold` 默认 `high`，可选 `low/medium/high/critical`。非安全告警的 `note/warning/error` 折算为前三档。只采纳当前 PR 开放实例，若扫描的是合并提交，验证其头部父提交。 |
| `policies.*.chores.followerLogin` | 可选，与杂活策略共用的 GitHub 登录名。该账号在 PR 讨论串里的新回复会重置停滞和在线催办计时；不配置就不按回复计时。 |
| `presence.commands` | 可选，按原设备标识设置本机可信探测命令。退出 0 表示设备可能已恢复，覆盖阶段才发 `pause_original`；未配置、超时或非零退出均视为不可达。示例里的 `false` 不会触发暂停，请在仓外本机配置中替换成部署用探测命令。 |
| `guard.stopAfter`、`policies.<repo>.guard.stopAfter` | 修复推送仍未解决时的停手阈值，默认 11，仓级覆盖全局；须为正整数。旧 `checkpointAfter`、`swapAfterRedPushes`、`ignoreChecks` 只记一行废弃日志，不再生效。 |
| `policies.<repo>.coverage` | `nudgeMinutes`、`notifyMinutes`、`waitNudgeMinutes` 都须为正整数，默认分别为 30、60、180 分钟。不改变离线满 15 分钟的接管门槛。 |

在线跟进方有三种可核实的等待理由：PR 正文写了「合并顺序：等 #12 合入后」（跨仓可写 `example-org/example-repo#12`）且依赖 PR 尚未关闭；当前提交上已有必需检查排队或运行；失败的必需检查在基础分支最新提交上也失败。等待期间不发在线停滞通知，满等待提醒时间只提醒一次；最后一个理由消失后重新计算普通提醒和通知。等待期间仍会探查状态未确认的跟进方：满 5 分钟发探活，重试、无回执超时、离线满 15 分钟接管或会话消失后重新寻找跟进方都不受等待抑制。读取等待事实失败时记录原因，按没有等待理由处理。尚未出现的检查不算已排队。

修复由跟进会话按 GitHub 插件的 `pr` 流程处理。默认第 11 次修复推送后仍要修才停手并通知，不发中途检查点、不换人。同一段只通知一次；只有明确运行 `node watchers/steward/bin/steward-resume.mjs --pr 'owner/repo#号'` 才恢复修复并重新计数。修复推送的耗时、检查结果和讨论观察继续用于度量，不参与停手判断。

回复时间下界按顺序取第一个有效值：上一拍看到旧 head 的时间（与本轮相差不超过 30 分钟）、新 head 最早的 GitHub 检查时间（检查套件创建、检查开始或状态创建）、本轮观察到推送的时间。走后两条时每拍记录使用哪一条及原因。用上一拍时间可能把实际推送前、最多一拍间隔内的回复算进来。

按账号或组织选身份时，有安装的仓用对应 App 读取事实、关闭讨论串和重跑检查；没有安装的仓仍用本机 `gh` 读取，启用的杂活会跳过并在标准错误说明原因。已配置的 App 若读取失败，不会回退到 `gh`。跨仓按作者搜索没有指定仓，仍用本机 `gh`；若私有仓只对 App 可见，把它明确加入 `repos`。P3 固定回帖仍由本机跟进方的 `gh` 身份发送。

客户端方法名记在 `client.calls`，供测试核对。GitHub 规则或事实读取失败、连接截断、提交不一致或无法解释的合并状态不会判为没事。规则集或旧式分支保护要求解决讨论串、且已读事实只剩 P3 或其他机器人讨论串时，即使 GitHub 报 `BLOCKED`，也判「没事」并保留讨论串。未出现的已声明必需检查视为等待；只将真正的 `SKIPPED` 计入假绿灯。代码扫描开启时需要告警读取权限。发现读取使用分页；超过 GitHub 搜索上限或搜索返回不完整时显示范围错误。单 PR 超过 GraphQL 读取上限时显式标未知。无界面改动。

## 试点仓的本地审查检查

只在部署机的仓外配置中，为试点仓添加 `policies.<repo>.reviewTiers`。不从 PR 或被审仓读取规则。对应的 GitHub App 安装需要 PR 与 issue 读取权限、Checks 写权限；不回退到个人 `gh` 身份。改完先运行 `node watchers/steward/deploy.mjs --check`，无效清单会指出仓与配置字段。

```json
{
  "reviewTiers": {
    "none": ["**/*.md", "docs/**"],
    "single": ["scripts/**", "**/*.test.mjs"],
    "labelActor": "ExampleUser"
  }
}
```

- `none`、`single` 都是必填的 glob 字符串数组，可为空。glob 区分大小写，以仓根为起点，路径用 `/`；`*` 和 `?` 不跨目录，独立的 `**` 段跨目录。字符组和花括号不支持。
- 同时命中两组取单审；只命中 `none` 免审；其余和空改动列表都走单审 + e2e。PR 取所有文件中的最高档，文件重命名会同时检查新、旧路径。
- `labelActor` 填唯一受信任的 GitHub 用户登录名，不区分大小写。只认该用户打的、目前仍存在的 `审查:免审`、`审查:单审`、`审查:单审+e2e`；多个有效标签取最后打的。未配时不接受标签改档。
- `tick` 只处理配置了该项、未被排除的仓，覆盖开放 PR（含草稿和不在跟进作者清单中的 PR）；`scan` 和 `tick --dry-run` 不写检查。

检查名为 `local-review`，写在当前 head，`external_id` 是 `tier=none`、`tier=single` 或 `tier=full`。免审为 `completed/success`，标题以「免审：」开头。其余为 `queued`，标题为「等待本地审查：单审」或「等待本地审查：单审 + e2e」，摘要最多列 20 个决定档位的路径和规则。同 App、同名、同 head 的最新检查档位没变时保留原检查（包括已完成的审查结论）；变化时新建，失败仅记日志并在下个巡检重试。

GitHub 检查按提交 SHA 而非 PR 号归属。同仓开放 PR 共用同一 head 时取最高档，只写一条。若读不到任一开放 PR 的提交信息，无法排除共享 head，本轮跳过该仓的检查写入。换档由下一轮巡检更新。升档时若新建检查失败，总管会尝试把旧成功检查改为需要处理并记录新档位，下轮重试。若 GitHub 持续拒绝读取或写入，旧成功可能仍可见；不要把该状态当作实时免审授权。设为必需检查前，应验证合并流程能在服务不可用时停住。

## 本地记录

以小写 `owner/repo#号` 为 PR 主键，用其 SHA-256 作为文件名。 `state.mjs` 的 `readPr`、`writePr`、`withPrLock` 使用同一键；读取再更新须在同一把 PR 锁内，跨进程争锁失败显式报告。进程被强杀后如有残留锁，只能在确认对应进程已经退出后清除；不要删正在持有的锁。

- `prs/<key>.json`：`pr`、`head`、`classification`、`required_checks`、`observed_at`、`push_sequence` 和 `halted`。旧版本已停手的 PR 升级后仍停手。读失败和排除结果不改已确认状态。
- `rounds/<key>.jsonl`：每行一个事件，`round-log.mjs` 提供 `readRounds(directory, pr)`、`appendRound(directory, pr, event)`。追加须持 PR 锁。 `push` 有 `id`、`type`、`pr`、`at`、`before_head`、`after_head`、`before_classification`、`before_observed_at`、`before_required_checks`、`after_required_checks`；旧记录可缺 `before_observed_at`。首读/同头不追加。先追加后替换状态，重做同次转换不会重复记。
- `outbox/orders/<id>.json`：`{id, type, pr, head, reason, created_at, attempts, delivered, payload}`。用 `makeOrder` 生成：同一 PR、头、类型、`dedupeKey` 得到同一 ID。 `writeOrder` 不覆盖已有指令，`readOrder`、`readOrders` 读回。 `markDelivered` 标记一次投递并增加次数。
- `outbox/receipts/<id>.json`：`writeReceipt`、`readReceipt` 使用独立回执文件，保留指令结构不变。回执类型必须匹配指令类型。

覆盖阶段使用 `ensure_follower`、`check_follower`、`takeover`、`pause_original`、`nudge`、`forward_blocker`、`notify_human` 和 `archive_follower`。停手发 `stop_and_notify`，已有未回执的停手指令仍可投递。旧的 `checkpoint` 和 `swap` 只供历史度量读取，不再投递或接受回执。

确认 PR 已合并后，巡检为有完整登记的跟进方写一条归档指令；伙伴核实会话空闲、未置顶、没有其他开放 PR、本 PR 的定时跟进已停等条件后才归档。终态回执清除该跟进登记，超时只记日志。关闭但未合并只清登记，不归档。`tick --dry-run` 在 `plannedOrders` 列出本次会新增的归档指令，不写状态。

## 新旧修复度量对比

在常驻机的仓库根目录执行两条命令。旧版状态目录下应有 `results/`。在本机环境配置 `STEWARD_PROFILE`，使用有提交和检查读取权限的 GitHub 身份，并把输出路径设在仓外。

```sh
node watchers/steward/bin/baseline-legacy.mjs \
  --state "$LEGACY_STATE_DIR" --since "$LEGACY_SINCE" --until "$LEGACY_UNTIL" --github > "$BASELINE_JSON"
node watchers/steward/bin/steward-metrics.mjs \
  --repo "$METRICS_REPO" --since "$CURRENT_SINCE" --until "$CURRENT_UNTIL" \
  --github --baseline "$BASELINE_JSON" --legacy-label '旧巡检' --current-label '新巡检' > "$COMPARISON_MD"
```

- 两段时段分别填写。日期形式的 `--until` 包含 UTC 当天。新版 `--repo` 选取与旧版状态目录同一仓的记录，报告沿用传入的显示名。
- 旧版 `pushedDurationMinutes` 只算修复推送，从派出到记录结果。新版 M1 从进入「要修」到观察到推送，旧版起点更晚。旧版 `durationMinutes`、`pushedWithLaterResultRatio` 仍可用于历史查询，对比使用 `pushedWithLaterPushRatio`。
- 两边命令带 `--github` 时采用同一种改红率读法：按推送前、推送后两个提交在 GitHub 上的最终检查结果判定（旧版取 `sourceHead` 与 `remoteHead || head`，排除代码扫描告警条目；新版取 `before_head` 与 `after_head`，必需检查名单取推送前记下的必需检查并排除非必需项），并套用总管配置里的基建故障规则。每个仓的同一提交只查一次，每次运行最多查询 2000 个提交。缺失、未完成、名单为空或读失败的证据记为未知，改红率分母只计已知样本。
- `steward-metrics.mjs --github` 用最终结果读法输出 `M3`、`M3Unknown`，并附加实时快照读法的 `M3Live`、`M3LiveUnknown` 及 `githubReadFailures`、`githubReadLimitReached`；带 `--baseline` 时，报告写明两边读法，并另列实时快照改红率标「仅供参考」（不参与达标判断）。不带 `--github` 时不读 GitHub，输出保持只读实时快照。
- 新版观察从带有基础分支父提交的合并提交识别同步推送，并记下发现推送时是否已停手。`excluded` 单列两类推送，同一条可同时计入两列。M1、M2、M3、M4 和 `pushes` 只计修复推送。老观察缺少字段时按 `false` 读取。
- 推送数达到候选停手阈值时，守门先补查本周期内尚未确认的同步推送。重试仍失败的推送计入修复次数，让停手上限在 GitHub 读取故障时仍然生效。

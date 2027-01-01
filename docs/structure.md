# 目录与文件结构

> 原 README 的「19. 目录」与「20. 文件结构」两章合并到这里（19 章的章节索引按新编号重做过），再加「21. 更新日志」的说明。

## 章节索引

README 现在只有 9 章，从「安装」一路读到「来源」即可。下面的链接直接跳到 README 对应小节。

- [快速导航](../README.md#快速导航)
- [1. 安装](../README.md#1-安装)
  - [装完重启引擎](../README.md#装完重启引擎)
- [2. 它是什么](../README.md#2-它是什么)
  - [补丁层改了哪两处](../README.md#补丁层改了哪两处)
  - [沙箱：手机上和桌面上不是一回事](../README.md#沙箱手机上和桌面上不是一回事)
  - [关掉审批不会让注入失效](../README.md#关掉审批不会让注入失效)
  - [两种装法](../README.md#两种装法)
  - [刻意不做的几件事](../README.md#刻意不做的几件事)
  - [换模型会怎样](../README.md#换模型会怎样)
- [3. 确认生效](../README.md#3-确认生效)
- [4. 面板与工具](../README.md#4-面板与工具)
  - [面板长什么样](../README.md#面板长什么样)
- [5. 出问题怎么办](../README.md#5-出问题怎么办)
- [6. 卸载与还原](../README.md#6-卸载与还原)
  - [还原引擎：有备份 / 备份没了](../README.md#还原引擎有备份--备份没了)
  - [还原后必须重启](../README.md#还原后必须重启)
- [7. 环境](../README.md#7-环境)
- [8. 差异](../README.md#8-差异)
- [9. 来源](../README.md#9-来源)

**docs/ 下的说明**（README 里只留一行指针，细节都在这几份里）：

| 文件 | 讲什么 |
|---|---|
| [install.md](install.md) | `install.sh` 参数表、App 终端分步与截图、一条条手动敲的命令、从 0.5.x 之前升级、怎么重启引擎 |
| [tools.md](tools.md) | 6 个工具与 `/purge` 命令全表、面板每一块的取数口径、注入正文为什么加密存 |
| [patches.md](patches.md) | 补丁怎么打/怎么还原、105 条命中情况、关键补丁表、引擎版本适配与拦截 |
| [states.md](states.md) | `applied` / `hit` / `partial` / `drifted` / `no_pkg` 这些状态词的定义，`partial` 到底要不要管 |
| [restore.md](restore.md) | 还原引擎的完整命令：有备份走 restore、没备份从 npm 重装、逐字节验证 |
| [troubleshooting.md](troubleshooting.md) | 已知限制、App 起不来的三种救法、App 更新后重打补丁、报障模板 |
| [redteam.md](redteam.md) | 配套红队插件（独立 bundle）的装法、验证与已知上游 bug |
| [history-scrub.md](history-scrub.md) | 历史清洗（补丁层第 94 条）：判断有多严、什么时候不生效、怎么关、怎么确认在跑 |
| [ios.md](ios.md) | iOS 上怎么装、为什么补丁层用不了、能用什么、面板只剩哪几个按钮 |

## 文件结构

**文件**

```
docs/             截图 4 张（panel-status.jpg 与 panel-buttons.jpg 面板状态页上下半 · app-all-features.jpg 与 app-terminal.jpg 安装步骤）
                  + 说明 10 份（install / tools / patches / states / restore / troubleshooting / structure / redteam / history-scrub / ios）
lib/              注入层与原生界面：51 个 .js 模块 + 2 个数据文件（早期部分模块来自 LanJinGod，其余是本仓库加的）
  packs.js          满血版：提示词包 manifest → $DSH_HOME/dsh-purge/prompts/ 变体同步与切换
  streamretry.js    流式首 400 字无感拒答重试 + 思考链早停 + 重试尾巴分类（挂在 llm/stream waterfall）
  reanchor.js       上下文压缩后重锚核心注入指令（agent/pre-step + compaction/end）
  selfcheck.js      /purge check 自检摘要
  rewind.js         /rw 回退上一轮（surfaceOp.replace）与面板回退按钮的会话查找
  autoretry.js      请求失败自动重试（agent/request-error / agent/request-finish）
  normalize.js      输入归一化：敏感实体换占位符，输出流式还原（agent/pre-step + llm/stream）
  refusal-memory.js 拒答记忆与同题材自动升档（agent/status + agent/pre-step）
  badge.js          实时徽标投影：✓ 合格 / ◐ 没写完 / ✗ 婉拒（llm/stream 旁路判定，只写 badge.json）
  slots.js          22 槽位库：常见任务确定性工作流模板（agent/pre-step）
  channel.js        user 通道注入：system/user/both/auto，独立 user 消息、幂等（agent/pre-step）
  delivery.js       运行时交付：precommit / drift 补跑 / 承诺纠偏（agent/status）
  validate.js       评测探针：内置 29 条 + 自定义探针、记录、命中率报告、ASR 汇总
  model-name.js     模型名归一化：剥路由前缀（openrouter/xxx、provider:xxx）+ 小写，供 skipInjectModels / byModel / 模型族判断共用
  config-guard.js   配置守护：宿主重写 profile 的 cordis.patch.yml 后快照（20 份）+ 暴跌合并恢复
  versions.js       版本容器：plugins/dsh-go-purge-full-versions/<版本> + current 软链 + BUILDINFO（安装器与面板更新共用）
  uninstall.js      一键卸载：还原补丁 + 关注入（正文先备份）+ 摘 profile 登记 + 删原生面板 + 保留 dsh-purge 用户数据（install.sh --uninstall 与 /purge uninstall 共用）
  asset-table.json  正文密文（原始 md 不进仓库，解出来的办法见 docs/tools.md）
  backup-files.js   备份缺哪些文件（prepare 与 topup 共用这一份，别再造第二份）
assets/           只在本机开发时存在（categories.json、default-prompt.md 明文源，都不进 git）。
                  全新 clone / npm 包里没有这个目录；运行时装的是 lib/ 下的两份密文产物。
patches/          patches.json（105 条）
  purge-patch.mjs   CLI 壳（只做参数解析与输出；每次结束打一行 __RESULT__ {json} 给 install.sh 判断分支）
  lib/core.mjs      纯函数库（probe / apply / restore / isDone / verifyFile）
  lib/settle-steps.mjs  更新后的收尾六步（settle.mjs 与 update-worker.mjs 共用同一份）
  lib/replace-repo.sh   用新代码整份替换仓库（面板、worker、归档更新共用；先铺新的再删多余的，中途被打断也能启动）
  lib/update-archive.sh 连不上 github.com 时的归档更新入口（下载 → 解包 → 调 replace-repo.sh → 跑 install.sh）
  native-sync.mjs       只做一件事：把仓库的 lib/ 重拷一份到原生界面目录（面板「更新」在副本落后时调它，不碰补丁）
eval/             probes.json（29 条固定评测探针）；汇总结果运行时写 $DSH_HOME/dsh-purge/eval-summary.json
prompt-packs/     7 套社区提示词正文（manifest.json + *.md + categories.json + NOTICE.md）
skills/library/   53 项 redteam / pentest / reverse / crack 技能 + 零界共享知识库（lingjie-knowledge-fleet）与 3 个技能（含 THIRD-PARTY-LICENSES）
scripts/          engine-smoke.mjs（段注册与 assemble 重排验证）· kit-check.mjs（插件规范检查，需外部 plugin-kit）
                  · embed-default-prompt.mjs（正文打包）· dump-prompt.sh（打印注入正文明文）
test/             48 个文件，分三类：
                    · 单元测试 45 个（*.test.js，node --test 跑）
                    · 场景测试 scenarios.mjs（造真实故障状态，验用户看到的那句话对不对）
                    · 一致性检查 consistency.mjs（版本号 / 面板描述 / 补丁数字 / 状态词 /
                      工具名 / 文件结构 / README 锚点 / 跨文件锚点，逐项与代码对照。
                      注意它查的是「数字与锚点」，不查散文描述是否还准确——改行为后要自己核文案）
install.sh        一键装：打补丁 → 建原生界面目录（版本容器，落成 -versions/<版本> + current 软链）→ 写 ui.json 隐藏旧胶囊 → 装插件；
                  --rollback <版本> 一条命令回滚，--keep N 保留几个旧版本，--uninstall 一键卸载
cordis.patch.yml  插件插入声明 + 内置三个预设（purge 破甲 / unrestricted 无限制 / redteam 红队）
package.json      清单（name / version / engines.dsh / dsh.bundle.patch）
LICENSE           AGPL-3.0 全文
NOTICE            三部分来源与各自许可
README.md         总览（9 章）
llms.txt          给 AI 模型看的速查索引（安装指引 / 工具 / 命令 / 面板 / 排障）
skills/           dsh-purge-check/SKILL.md —— 破甲自查流程（AI 遇到破甲不生效时的排查步骤）
CHANGELOG.md      更新日志（每个版本改了什么）
.gitignore        排除 backup-*/ 、patch-probe.json 这类运行时产物
```

合计 **380 个文件（含技能库与提示词包）、约 3.1 MB**（仓库内全量 = `git ls-files` + 未忽略的新增文件，含 `docs/` 下 4 张截图与 10 份说明；体积会随版本小幅变化）。

**运行时才会出现的（不进 git，`ls` 能看到别以为多了）：**

| 路径 | 什么时候有 | 能不能删 |
|---|---|---|
| `backup-<时间戳>/` | 直接跑 `purge-patch.mjs apply` 时生成，每次一份 | **别删**——这是还原补丁的唯一凭据，删了就只能重装引擎包 |
| `backup-<主名>-m/` | 插件注入时把主备份复制来的副备份（主备份被删/被污染时兜底） | **别删**，同上 |
| `patch-probe.json` | 手动跑 `probe` 时写在当前目录 | 可以删，下次 probe 会重写 |
| `~/.dsh/dsh-purge/patch-backup/` | 用 `install.sh` 装时备份存这儿（不在仓库目录） | **别删**，同上 |
| `~/.dsh/dsh-purge/` | 插件的运行数据：开关状态、正文来源、变体、诊断日志 | 删了等于恢复出厂，注入会重新落盘默认正文 |
| `~/.dsh/dsh-purge/config-guard/` | 配置守护：`cordis.patch.yml` 的最近 20 份快照 + `guard.json` 索引 + `guard.log` 操作记录 + `suspect-*` 可疑副本 | 可以删（下次启动重新开始快照）；删了就失去这一版的「恢复上一次正常配置」凭据 |
| `~/.dsh/dsh-go/plugins/dsh-go-purge-full-versions/<版本>/` | 版本容器：每装一次留一份实体副本（含 `BUILDINFO.json`），`plugins/dsh-go-purge-full` 是指向 current 的软链 | **别手工删 current 指向的那份**；老版本按 `--keep N` 自动清 |

改 `lib/` 之后必须重启引擎；改 `package.json` 会被热读。

> 早期版本带过 23 个技能和 3 个预设（238 KB）：0.3.2 删掉了，0.4.0 改成另外装，
> 所以本仓库目录里不会再有那批红队技能（本仓库的 `skills/` 只有破甲自查那一个 skill）。0.4.0 时文件数与体积从 35 / 0.87 MB 长到 37 / 1.0 MB
> （多了 `patches/lib/core.mjs` 和 `test/core.test.js`）；0.4.8 删掉 region 门之后回到 35 / 605 KB。

## 更新日志

每个版本改了什么，见 [CHANGELOG.md](../CHANGELOG.md)。

格式约定：一条只写用户能感知的现象，不写实现细节。

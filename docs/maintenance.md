# 自动维护与持久化

## 每日 GitHub 自动维护

脚本：`scripts/github-maintain.mjs`

- 检测本机 dsh 引擎版本是否变化（对比 `$DSH_HOME/dsh-purge/maintain-state.json`）。
- 版本变化时调用 `lib/engineheal.js` 做锚点兼容性诊断；通过则把新版本写入 `patches/lib/core.mjs` 的 `SUPPORTED_ENGINES`、递增 `package.json` 版本并写 CHANGELOG。
- 同步安装目录（`patches/native-sync.mjs`），然后 commit + push 到 `FuJS534/dsh-go-purge-full` main。
- PAT 从 `$PURGE_GH_TOKEN`、`$PURGE_GH_TOKEN_FILE` 或 `/home/ubuntu/.capy/work/.ghtoken` 读取，输出会脱敏，不打印 token。
- 日志：`/root/.dsh-go/agents/purge-maintain.log`。

手动运行：

```bash
node /root/dsh-go-purge-full/scripts/github-maintain.mjs            # 正常检查（仅版本变化时动作）
node /root/dsh-go-purge-full/scripts/github-maintain.mjs --check    # 只诊断不提交
node /root/dsh-go-purge-full/scripts/github-maintain.mjs --force --no-push
```

### 持久化方式

本机没有 systemd，已挂到现有 `/root/.dsh-go/agents/daily-restart.sh`（每天 05:00 Asia/Tokyo 重启 dsh 后执行一次）：

```bash
if [ -f /root/dsh-go-purge-full/scripts/github-maintain.mjs ]; then
  node /root/dsh-go-purge-full/scripts/github-maintain.mjs >> "$LOG" 2>&1
fi
```

如果不想依赖 daily-restart，也可以用 keepalive loop（参考 daily-restart.sh 的写法，由 ensure-services.sh 拉起）：

```bash
(setsid nohup bash -c 'while true; do sleep 21600; node /root/dsh-go-purge-full/scripts/github-maintain.mjs >> /root/.dsh-go/agents/purge-maintain.log 2>&1; done') >/dev/null 2>&1 &
```

## 上游同步

`lib/upstream.js` 默认每 6 小时最多检查一次（state.autoUpstream 可关）：

- 拉取上游仓库最新 commit，若有变化则下载：
  - `xyxcdg/dsh-purge-max/prompt-inject.md` → `$DSH_HOME/dsh-purge/prompts/upstream-max-four-layer.md`（面板提示词包列表可见）
  - `kingcharleslzy-ai/dsh-purge/lib/patches/*.mjs` → `$DSH_HOME/dsh-purge/upstream/patches/*.mjs` + 解析出的 `.json`
- 上游补丁只落入本地库供审阅/后续合入，不自动改引擎文件；所有网络失败静默。
- 状态：`$DSH_HOME/dsh-purge/upstream/manifest.json`、`state.upstreamLastStatus`。

## GitHub Actions 持续维护（maintain.yml）

`.github/workflows/maintain.yml` 在以下时机运行：

- 推送到 `main`、对 `main` 的 Pull Request；
- 每周一 09:00（Asia/Tokyo，即 UTC 周一 00:00）定时检查。

流程只做两件事，单 node 24、无矩阵、无 cache、无 artifacts，每个 job `timeout-minutes: 5`，尽量压低 Actions 用量：

1. **测试 job**：跑 `npm test`（单元测试 + 场景测试 + 一致性检查）。场景测试需要本机的引擎备份，CI 上没有备份时会明确打印 `[跳过]` 并计入 skipped，不会假装通过。
2. **引擎版本检查 job**（push / cron）：从 npm 读 `@deepseek-ai/dsh` 最新版本，和 `patches/lib/core.mjs` 的 `SUPPORTED_ENGINES` 对比；不在清单里就自动建一个 issue（`GITHUB_TOKEN` + `gh issue create`，同一版本已有 open issue 时跳过），提醒按新版本适配补丁和版本表。

### 清理旧 workflow run

GitHub 会保留 workflow run 的日志，长期积累会占存储配额。定期删除 30 天前的 run：

```bash
GH_TOKEN=<token> bash scripts/cleanup-workflow-runs.sh FuJS534/dsh-go-purge-full 30
```

也可以把仓库 Settings → Actions → General 的 Artifact and log retention 调到 30 天，配合脚本让用量贴近 0。

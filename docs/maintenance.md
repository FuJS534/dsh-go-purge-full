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

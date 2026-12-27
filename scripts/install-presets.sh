#!/bin/sh
# 把满血版自带的三个预设（破甲 / 无限制模式 / 红队模式）挂到 dsh profile。
# 用法：sh scripts/install-presets.sh [--profile <名字>] [--dry]
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
PROFILE="${DSH_PROFILE:-web}"
DRY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="${2:-}"; shift 2 ;;
    --profile=*) PROFILE="${1#*=}"; shift ;;
    --dry) DRY=1; shift ;;
    -h|--help) sed -n '2,4p' "$0"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done
DSH_ROOT="${DSH_HOME:-$HOME/.dsh}"
DIR="$DSH_ROOT/profiles/$PROFILE"
[ -f "$DIR/package.json" ] || { echo "找不到 profile：$DIR/package.json" >&2; exit 1; }
if ! OUT=$(HERE="$HERE" DIR="$DIR" DRY="$DRY" node - <<'NODE'
const fs = require('fs'), path = require('path')
const dir = process.env.DIR, here = process.env.HERE, dry = process.env.DRY === '1'
const p = path.join(dir, 'package.json')
const j = JSON.parse(fs.readFileSync(p, 'utf8'))
j.dsh = j.dsh || {}
j.dsh.profile = j.dsh.profile || {}
if (!Array.isArray(j.dsh.profile.bundles)) j.dsh.profile.bundles = []
const deps = (j.dependencies = j.dependencies || {})
const items = [
  ['dsh-go-purge-preset', path.join(here, 'presets', 'purge')],
  ['dsh-go-purge-preset-unrestricted', path.join(here, 'presets', 'unrestricted')],
  ['dsh-go-purge-preset-redteam', path.join(here, 'presets', 'redteam')],
]
let changed = false
for (const [name, target] of items) {
  const link = 'link:' + target
  if (deps[name] !== link) { deps[name] = link; changed = true }
  if (!j.dsh.profile.bundles.includes(name)) { j.dsh.profile.bundles.push(name); changed = true }
}
if (changed && !dry) {
  try { fs.copyFileSync(p, p + '.bak-presets-' + Date.now()) } catch {}
  fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n')
}
console.log(changed ? (dry ? 'plan: 将写入 3 个预设 bundle' : 'ok: 已写入 3 个预设 bundle') : 'ok: 预设 bundle 已存在')
NODE
); then
  echo "修改 profile 失败" >&2
  exit 1
fi
printf '%s\n' "$OUT"
if [ "$DRY" = "1" ]; then exit 0; fi
# 重新链接 node_modules（本地 link 依赖，离线即可）
if command -v pnpm >/dev/null 2>&1; then
  (cd "$DIR" && pnpm install --offline --reporter=silent) || (cd "$DIR" && pnpm install --reporter=silent) || {
    echo "⚠ pnpm install 失败；可手动在 $DIR 运行 pnpm install" >&2
  }
else
  echo "⚠ 没找到 pnpm；重启服务前请在 $DIR 手动安装依赖（pnpm install）" >&2
fi
echo "完成。重启 dsh / dsh-go 后，新开对话的「这次对话的预设」里会出现：无限制模式 / 红队模式 / 破甲"

// 把仓库里的一份，同步到 dsh-go 的原生界面目录。
//
// 为什么需要这个：原生目录是「复制」而不是软链到仓库（理由见 install.sh 第 2 步），
// 所以 git pull 之后必须重新拷一遍，否则插件读到的还是旧代码。
//
// 落法和 install.sh 完全一致：实体放 `dsh-go/plugins/dsh-go-purge-full-versions/<版本>/`，
// `dsh-go/plugins/dsh-go-purge-full` 是指向 current 的软链（实现都在 lib/versions.js）。
// 这样面板更新出来的那一版也能被 `install.sh --rollback <版本>` 切回去。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { installVersion, currentDir, versionsRoot, KEEP_DEFAULT } from './versions.js'

function dshHome() {
  return String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh')
}

/** 原生目录路径：跟 install.sh 里那一份保持一致。 */
export function nativeDir(home = dshHome()) {
  return currentDir(home)
}

/**
 * 同步一次。返回 { ok, copied, skipped, error }。
 * 不抛错——调用方是面板按钮，失败只该影响提示，不该炸掉面板。
 */
export function syncNative(repoRoot) {
  // 传入的可能不是仓库根。更新收尾那条路径（settle-steps）拿到的 ctx.root 是**引擎包根**
  // （@deepseek-ai 的上一层），以前直接把它传进来，11 项全部 skipped、copied:0，
  // 而调用方不看 ok，日志还记「sync-native ok」——于是「点更新 → 代码和补丁都换了 →
  // 胶囊和面板还是旧代码」，用户完全看不到报错。
  //
  // 兜底放在这里而不是只改调用方：syncNative 有两个调用方（更新收尾、install 收尾），
  // 判断「这个目录像不像插件仓库」比让每个调用方都记得传对参数更可靠。
  const looksLikeRepo = (d) => {
    try {
      return fs.existsSync(path.join(d, 'package.json')) && fs.existsSync(path.join(d, 'lib'))
    } catch { return false }
  }
  let src = repoRoot
  if (!looksLikeRepo(src)) {
    const guessed = path.dirname(fileURLToPath(import.meta.url))
    const up = path.dirname(guessed)
    if (looksLikeRepo(up)) src = up
  }
  if (!looksLikeRepo(src)) return { ok: false, copied: 0, skipped: [], error: '找不到插件仓库目录' }

  const r = installVersion(dshHome(), src, { keep: KEEP_DEFAULT, source: 'panel-update', installer: path.join(src, 'install.sh') })
  if (!r.ok) return { ok: false, copied: r.copied || 0, skipped: r.skipped || [], error: r.error }
  return { ok: true, copied: r.copied, skipped: r.skipped, version: r.version, dir: r.dir }
}

/** 原生目录是不是老装法留下的软链（指向仓库而不是版本容器）——是的话提示重装一次。 */
export function nativeIsLinked(home = dshHome()) {
  try {
    const dir = nativeDir(home)
    const st = fs.lstatSync(dir)
    if (!st.isSymbolicLink()) return false
    const real = fs.realpathSync(dir)
    return !real.startsWith(fs.realpathSync(versionsRoot(home)))
  } catch {
    return false
  }
}

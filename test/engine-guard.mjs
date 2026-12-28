// 本机是否有可用的 dsh 引擎。CI runner 上没有引擎，依赖真实引擎的用例要显式跳过，
// 不能因为拿不到引擎就误报失败；本机有引擎时照常跑。
import { detectRoot } from '../patches/lib/core.mjs'

let cached
export function hasEngine() {
  if (cached === undefined) {
    if (process.env.PURGE_TEST_NO_ENGINE === '1') {
      cached = false
      return cached
    }
    try {
      detectRoot()
      cached = true
    } catch {
      cached = false
    }
  }
  return cached
}

export const SKIP_NO_ENGINE = '本机没有 dsh 引擎（@deepseek-ai），跳过需要引擎的用例'

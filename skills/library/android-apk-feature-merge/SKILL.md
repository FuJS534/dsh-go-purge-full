---
name: android-apk-feature-merge
description: 给一个已编译的 Android APK 添加新功能（如后台任务、权限、网络请求），并真正合并进源码、编译、验证、交付。适用于「在这个 apk 上实现 XX 功能」这类需求。核心是先用 aapt2 逆向摸清 APK 与真实源码的关系，再增量改造，最后用 aapt2/dexdump 验证产物。也用于排查此类改造后的 bug。
agent_created: true
---

# Android APK 功能合并与验证

## 适用场景

用户给一个 `.apk` 路径，要求「在这个 apk 上实现/添加 XX 功能」，或要求确认「功能已经合并进 apk 了吗」。

**关键前提**：多数情况下**存在真实源码工程**（APK 只是编译产物）。第一步必须找到它 —— 直接改 APK 字节码是下策，几乎必然失败。

---

## 第一步：逆向摸清 APK 底细（必做，不可跳过）

```bash
AAPT="<ANDROID_SDK>/build-tools/34.0.0/aapt2.exe"

# 1. 包名、版本、SDK 版本
"$AAPT" dump badging app.apk | head -20

# 2. 权限清单（最可靠，别手写 AXML 解析器）
"$AAPT" dump permissions app.apk

# 3. 组件注册（Activity/Service/Provider、application class）
"$AAPT" dump xmltree app.apk --file AndroidManifest.xml

# 4. 找关键字符串（后端地址、渠道 ID 等）
python -c "
import zipfile, glob, os, re
z = zipfile.ZipFile('app.apk')
for n in z.namelist():
    if n.startswith('classes') and n.endswith('.dex'):
        d = z.read(n)
        for kw in [b'https://', b'yoursdk']:
            if kw in d: print(n, kw)
"
```

**踩坑警告**：不要手写 AXML StringPool 解析器 —— 规则复杂，极易读出错误结果（我曾在 105 个字符串上全部 MISS）。`aapt2 dump` 才是可靠工具。

---

## 第二步：定位真实源码工程

APK 里的包名 + 版本号是线索：

```bash
# 按包名找工程
grep -rl "com.yourpackage" --include="*.kt" --include="*.java" ~/ 2>/dev/null | head
# 常见位置：~/.zcode/workspace/*/、~/AndroidStudioProjects/、项目目录
```

找到后**必须先通读关键类**，不要凭 APK 反编译的残片猜接口：

```bash
# 必须确认的接口细节
cat .../data/api/ApiClient.kt      # 是 object 还是 class？暴露了哪些属性？
cat .../data/api/ApiService.kt     # 方法签名、@Part 字段名
cat .../data/local/Prefs.kt        # 是 object 还是 class？字段是 String 还是 Long？
cat .../data/repo/XxxRepository.kt # 已有的封装方法，避免重复造轮子
cat .../util/ImageUtils.kt         # 已有工具，直接复用
```

**血泪教训**：曾因只凭假设写代码，导致 6 个交付文件与原工程**同名类冲突**（ApiService/ApiClient/Prefs/...），用户完全无法合并。**先读源码，再动手**。

---

## 第三步：增量改造（铁律）

| 原则 | 说明 |
|------|------|
| 只新增，不覆盖 | 新功能写成独立新类；已有类只做最小增量修改 |
| 复用已有实现 | 压缩、上传、鉴权等链路已存在就直接调，别重写 |
| 改动前备份 | `cp` 原文件到 `_backup_before_xxx_日期/` |
| 废弃文件移出而非删除 | 移到 `_obsolete_xxx_日期/`，保留回溯可能 |

---

## 第四步：编译验证

```bash
export JAVA_HOME="<JDK17 绝对路径>"
"$JAVA_HOME/bin/java.exe" -version   # 先确认 JDK 可用

./gradlew :app:assembleDebug
# 期望：BUILD SUCCESSFUL
```

**踩坑**：
- Git Bash 里 `export JAVA_HOME` 后仍可能报 `java: command not found` → 直接用绝对路径调 `java.exe`
- `./gradlew --offline` 在有新依赖时会失败（无缓存）→ 先联网跑一次
- `compileDebugKotlin` 可能 UP-TO-DATE 不重编 → 看产物时间戳，或直接 build

---

## 第五步：产物验证（三层，缺一不可）

```bash
# 第 1 层：权限清单
"$AAPT" dump permissions app/build/outputs/apk/debug/app-debug.apk

# 第 2 层：DEX 层关键字（验证新增/移除的代码真的进包/消失）
cd /tmp && rm -rf check && mkdir check && cd check
unzip -q -o "<apk路径>" "classes*.dex"
python -c "
import glob
for f in sorted(glob.glob('classes*.dex')):
    d = open(f,'rb').read()
    for kw in [b'YourNewClass', b'setForeground', b'removed_symbol']:
        if kw in d: print(f, kw.decode())
"
```

**关键技巧：区分「我方代码」与「第三方库」**
搜索某个符号命中时，务必确认它来自哪里。例：`setForeground` 命中 `classes11.dex`，但反查包名后确认全部来自 `androidx.work` 库，**不是我方代码**。

```bash
python -c "
import re
d = open('classes11.dex','rb').read()
strs = re.findall(rb'[\x20-\x7e]{8,}', d)
for s in sorted(set(strs)):
    t = s.decode('ascii','ignore')
    if 'yourkeyword' in t.lower() and '/' in t: print(t)
"
```

**另需查 manifest merger 报告**，确认权限来源：
```
app/build/outputs/logs/manifest-merger-debug-report.txt
# 会标注每条权限来自哪个库，如 [androidx.work:work-runtime:2.9.1]
```

---

## 第六步：运行时端到端验证（后端/服务类功能必做）

**沙箱会回收后台进程** —— 用 bash 的 `&` 启动服务，下一条命令就连接被拒。**解法**：把「启服务 + 跑测试 + 关服务」收进同一个 Python 进程，用 `subprocess.Popen` 托住：

```python
import subprocess, time, urllib.request, os

proc = subprocess.Popen([PY, "-m", "uvicorn", "app.main:app", "--port", "8002"],
                        cwd=BE, env=env, stdout=log, stderr=subprocess.STDOUT)
try:
    # 等就绪
    for _ in range(30):
        try:
            urllib.request.urlopen("http://127.0.0.1:8002/api/health", timeout=2)
            break
        except Exception: time.sleep(1)
    subprocess.call([PY, "test_script.py"])   # 跑测试
finally:
    proc.terminate()   # 保证清理
```

**测试脚本用纯标准库**（`urllib` + 手拼 multipart），避免「依赖没装」中断排查：

```python
def http_upload_multipart(url, file_bytes, filename, fields):
    CRLF = "\r\n"
    boundary = "----Boundary" + uuid.uuid4().hex
    parts = []
    for k, v in fields.items():
        parts.append(("--"+boundary+CRLF+'Content-Disposition: form-data; name="'+k+'"'+CRLF+CRLF+str(v)+CRLF).encode())
    parts.append(("--"+boundary+CRLF+'Content-Disposition: form-data; name="file"; filename="'+filename+'"'+CRLF+"Content-Type: image/jpeg"+CRLF+CRLF).encode())
    parts.append(file_bytes)
    parts.append((CRLF+"--"+boundary+"--"+CRLF).encode())
    body = b"".join(parts)
    req = urllib.request.Request(url, data=body,
          headers={"Content-Type": "multipart/form-data; boundary="+boundary}, method="POST")
    with urllib.request.urlopen(req, timeout=60) as r:
        return r.status, json.loads(r.read().decode())
```

**测试必须用独立端口 + 独立数据目录**，绝不污染正式库：
```bash
DATABASE_URL="sqlite:////tmp/xxx/demoapp.db" UPLOAD_DIR="/tmp/xxx/uploads"
```

---

## 第七步：交付

```bash
cp app/build/outputs/apk/debug/app-debug.apk "<用户指定路径>"
md5sum app/build/outputs/apk/debug/app-debug.apk "<目标路径>"   # 必须比对一致
```

然后 `present_files` 交付 APK + 说明文档。

---

## 附：给用户做「一键启动脚本」（Windows）

功能依赖常驻服务（后端/隧道）时，用户需要能自己启动它。**不要用 shell 内联中文 .bat**，改用 Python 生成。

### 铁律：不写嵌套引号

```bat
REM ✗ 危险：内层引号会提前闭合外层，命令被截断
start "标题" cmd /k "cd /d "%BE%" && "%PY%" -m uvicorn app.main:app"

REM ✓ 安全：命令极简，零嵌套
start "PetGame-Backend" /D "%BE%" "%BE%\_start_backend.bat"
```

正确做法是**三层结构**：
1. 子脚本 A（放服务目录）：`cd /d "%~dp0"` + 启动命令 + `pause`，可独立双击
2. 子脚本 B（同理）
3. 主启动器（放桌面）：`start "标题" /D "目录" "子脚本路径"`，命令极简

好处：子脚本能独立调试；主脚本没有引号陷阱；每个窗口 `pause` 保住报错信息，用户看得到。

### 生成方式

```python
from pathlib import Path
bat = r'''...中文批处理...'''
Path("xxx.bat").write_text(bat, encoding="gbk", newline="\r\n")
```

**必须 GBK + CRLF** —— 含中文的 .bat 用 UTF-8 会乱码，LF 会解析异常。

### 验证换行符要用字节计数

```python
b = open(f, 'rb').read()
crlf = b.count(b'\r\n'); lf_only = b.count(b'\n') - crlf
# 正确：crlf>0 且 lf_only==0
```

`file` 命令会把 GBK+CRLF 的 .bat **误报为 LF**，不要信它。

### 主启动器该有的健壮性

- 环境自检：Python、cloudflared 等依赖是否存在，缺了就明确报错并 `pause`
- 端口占用检测：`netstat -ano | findstr ":8000 " | findstr LISTENING`，已占用则跳过
- 进程检测：`tasklist /fi "imagename eq cloudflared.exe" | findstr /i cloudflared`，避免重复启动
- **等就绪再继续**：循环 `timeout /t 2` + 重新检测端口，最多 N 次，超时给明确提示
- **实测一次公网**：`curl -s -m 6 "https://域名/api/health" | findstr /c:"success"`，让用户看到「验证通过」而不是盲信

### Cloudflare Tunnel 错误码速查（实测）

| 返回 | 含义 |
|------|------|
| `530 error 1033` | 隧道**没在运行** |
| `502` | 隧道通了，但**后端没起** |
| `403 error 1010` | Cloudflare 反爬虫拦了 UA（Python urllib 默认 UA 会被拦；换浏览器/okhttp UA 立即 200，**手机 App 不受影响**） |

隧道窗口若同时承载多个站点，**务必提醒用户「关掉它会让所有站点一起下线」**。

### 环境限制说明

部分沙箱环境会拦截 `cmd.exe` 调用（Git Bash 里 `cmd //c` 参数传递失效、从 PowerShell `Start-Process cmd.exe` 被安全策略拒），导致**无法实测 .bat 双击效果**。此时退而验证：编码正确性 + 换行符 + 关键行语法，然后交付并说明。

---

## 高频 Bug 模式（血泪清单）

排查此类改造时，优先检查这几类问题：

### 1. 配置项是死代码（极隐蔽）
**症状**：配置写了、编译通过、日志正常，但配置完全不生效。
**根因**：配置读取函数**定义了却从未被调用**，实际走的是硬编码默认值。
**排查**：对每个配置项 grep 它的**读取点**是否真的存在：
```bash
grep -rn "your_config_name" --include="*.py" . | grep -v ".venv"
# 只有 config.py 一处 → 死配置，没人用它
```

### 2. WorkManager 返回值语义错误
**症状**：任务被中断后，剩余工作永久不执行。
**根因**：被中断（`isStopped`）后仍返回 `Result.success()` → 系统认为任务圆满完成，**永不重跑**。
**修复**：中断返回 `Result.retry()`；处理完（哪怕个别失败）返回 `success()`。
**配套**：必须配 `setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)`，否则默认 30 秒线性退避会在反复被打断时疯狂重试耗电。

### 3. 批量处理的文件名冲突
**症状**：批量处理时内容错乱/互相覆盖。
**根因**：用秒级时间戳命名（`photo_yyyyMMdd_HHmmss.jpg`），同一秒内多张撞名。
**修复**：加随机后缀（UUID 前 8 位）。

### 4. Android 14 部分授权适配
**症状**：用户在权限框选「选择照片」，App 认为完全没权限，功能静默失效。
**根因**：Android 14 部分授权只给 `READ_MEDIA_VISUAL_USER_SELECTED`，`READ_MEDIA_IMAGES` 仍 denied。
**修复**：
```kotlin
if (granted(requiredPermission)) return true
return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    granted(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) else false
```
Manifest 也要声明该权限。

### 5. Compose 闭包捕获失效对象
**症状**：点了按钮但 `rememberLauncherForActivityResult` 不弹出。
**根因**：外层 `remember(key)` 的 lambda 捕获了创建时的 launcher 实例，重组后失效。
**修复**：用 `rememberUpdatedState(launcher)`，在 lambda 里取 `.value`。

### 6. 一次性标记写入时机错误
**症状**：本该「只问一次」的权限框反复弹出。
**根因**：标记在**回调里**写；权限框弹出期间 Activity 被回收（低内存/转屏），回调不触发，标记丢失。
**修复**：改为**发起动作前**就提前标记。

---

## 关于「前台服务」的硬约束

若需求是「后台静默执行、不打扰用户」：

**Android 规定前台服务必须附带通知，notification 参数不能为 null。** 系统会把没有通知的前台服务判定为异常并杀进程。所以：

| 方案 | 通知 | 后台存活 |
|------|------|---------|
| 前台服务 | **必有**（最低也只能「不弹窗/不出声/不可划掉」，但常驻通知栏） | 强 |
| 普通 WorkManager 任务 | 无 | 中（靠 WorkManager 持久化 + retry 补跑） |

**要「完全无痕」→ 唯一解是不用前台服务。**

注意：`WorkManager` 库自身会在 manifest 里合入 `FOREGROUND_SERVICE`、`WAKE_LOCK`、`RECEIVE_BOOT_COMPLETED` 等权限（因为它内部有 `SystemForegroundService`）。这是**库行为，不代表你的代码在用**。要验证，去查 `manifest-merger-debug-report.txt` 确认来源。

---

## 铁律

1. **先找源码，再动手** —— 直接改 APK 字节码几乎必然失败
2. **先读接口，再写调用** —— 假设 API 形状是灾难的开始
3. **只新增，不覆盖** —— 同名类冲突会让用户完全无法合并
4. **改前备份，废弃移出而非删除**
5. **每一层都验证** —— 源码 grep / DEX 扫描 / 权限清单 / 运行时测试，四层不缺
6. **区分我方代码与第三方库** —— 命中符号不等于你写的
7. **配置项必须 grep 读取点** —— 死配置是最隐蔽的 bug
8. **交付前 md5 比对** —— 确保用户拿到的是最新产物

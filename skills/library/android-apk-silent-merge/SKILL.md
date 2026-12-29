---
name: android-apk-silent-merge
description: 把「静默 / 后台 / 无感」类能力合并进已编译的 Android APK 工程——静默同步、后台上传、相册静默扫描、定时任务、无 UI 打扰的常驻功能。适用于「在这个 apk 上静默加上 XX」「后台自己跑、别弹东西」「加个静默同步」「开机自动执行」这类需求。核心是补丁式合并：先枚举 APK 里的真实类清单判断哪些是「已存在不能拷」哪些是「全新增」，新代码走 data/patch 独立包复用原网络栈，对既有类只做最小增量，并用极简 Manifest 片段插权限。也用于排查「代码进了但功能静默失效」（petId/Prefs 字段名错、retrofit 属性不可见、通知渠道被用户删、Android 14 部分授权）这类问题。
agent_created: true
---

# Android APK 静默合并（后台 / 无感能力）

> **与 `android-apk-feature-merge` 的分工**：那个技能是通用「在 APK 上加功能」的全流程（找源码 → aapt2 逆向 → 增量改造 → 编译 → 四层验证 → 交付），**本项目里通用步骤一律先读它**。本技能只专注于**静默/后台类需求特有的坑与配方**，不重复通用流程。

---

## 一、静默类需求的本质约束（先跟用户对齐，再动手）

用户说「静默」「无感」「不打扰」时，**必须先讲清 Android 的硬限制**，否则交付即翻车：

> **前台服务必须附带通知，notification 参数不能为 null。** 系统会把没有通知的前台服务判定为异常并杀进程。

| 方案 | 通知 | 后台存活 | 适用 |
|------|------|---------|------|
| **前台服务** | **必有**——最低也只能做到「不弹窗 / 不出声 / 不震动 / 不可划掉」，但**常驻通知栏** | 强 | 需要长时间跑、不能被轻易回收 |
| **普通 WorkManager 任务** | 无 | 中（靠 WorkManager 持久化 + retry 补跑） | 能接受「稍后执行 / 被推迟」 |

**要「完全无痕」→ 唯一解是不用前台服务。** 把这句话明确告诉用户，让他选，别自己替他决定。

### 静默通知渠道配方（前台服务的「不打扰」实现）

```kotlin
NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_MIN).apply {
    description = CHANNEL_DESCRIPTION
    setShowBadge(false)      // 不显示角标
    enableLights(false)      // 不亮呼吸灯
    enableVibration(false)   // 不震动
    setSound(null, null)     // 不出声
}
```

配合通知侧 `setSilent(true)` + `PRIORITY_MIN`，效果是「常驻但不打扰」。

> ⚠️ **渠道的重要性一经创建便无法通过代码修改。** 后续再调 `createNotificationChannel` 只改名称/描述，IMPORTANCE 不会变。开发期若要改重要性，必须卸载重装 App，或在系统设置里手动改。
> ⚠️ **用户可以在系统设置里手动删掉渠道** → 前台服务通知会静默失败。所以 Worker 侧要**保留一份渠道创建兜底**，且配置与 Application 侧**逐字对齐**。
> ⚠️ **不要在 Application 和 Worker 两处各写一套渠道配置**——改一处漏一处会导致重要性不一致。标准做法：创建收敛到 `Application.onCreate()`，Worker 只做兜底。

---

## 二、补丁式静默合并（四步法）

### 第 1 步：先枚举 APK 里的**真实**类清单（不可跳过）

**不要猜类的存在性**。把 APK 里目标包下的类**实际列出来**，据此生成「已有 / 全新增」对照表，否则会发生**同名类冲突**，用户完全无法合并。

实测教训：曾交付 10 个文件，其中 **6 个是原工程已存在的同名类**（`ApiService`/`ApiClient`/`Prefs`/`ApiModels`/`ProgressRequestBody`/`PetGameApplication`）——用户一拷就重复类报错。核对后排掉，最终只交付 6 个文件（3 个 Worker 相关 + 2 个 `data/patch/` + 1 个 Application 修正）。

```bash
# 列出包下所有类（dex 里按包名前缀遍历字符串）
python -c "
import zipfile, re, sys
z = zipfile.ZipFile('app.apk')
names = set()
for n in z.namelist():
    if n.startswith('classes') and n.endswith('.dex'):
        d = z.read(n)
        for s in re.findall(rb'L' + b'com/yourpackage/([A-Za-z0-9_/]+);', d):
            names.add(s.decode())
for x in sorted(names): print(x)
print('TOTAL', len(names))
"
```

**判定规则**：
- 出现在清单里 → **已有类，绝不整体拷贝**（重名必炸）。需要改就「只加方法/只加常量」。
- 不在清单里 → 全新类，可整文件放入。

### 第 2 步：新代码独立成包，复用原工程的网络栈

静默功能**不要另起一套网络/存储**。新类放独立包（本次是 `data/patch/`），通过原工程的 Retrofit 实例挂上去，从而自动继承原有的超时、日志、拦截器、鉴权：

```kotlin
// data/patch/SilentUploadApi.kt —— 挂在原 ApiClient 的 retrofit 上
ApiClient.retrofit.create(SilentUploadApi::class.java)
```

**前置核对（写代码前必须做，写错的表现是「静默跳过、什么都不发生」）**：

| 核对项 | 若不符合怎么办 |
|--------|----------------|
| 原 `ApiClient` 是否暴露了 `retrofit` 属性 | 若 Retrofit 实例是 `private` → 改成 `val retrofit`（去掉 private），或补一行 `val retrofit = builder.build()` |
| 原 `Prefs` 是否有 `getPetId(context)` | 有 → 直接用，删掉 bridge；没有 → 保留 bridge 并**把 `PREFS_FILE` / `KEY_PET_ID` 改成工程真实名字** |
| 原 `Application` 是否已有 `companion object` | 有 → 常量加进**已有**的那个，**别写两个 companion object** |

> 写错 `PREFS_FILE` / `KEY_PET_ID` 的表现极具迷惑性：**明明已登录，却读不到 petId，上传被直接跳过**，日志里只看到「成功 0 张」。合并前务必核对。

### 第 3 步：既有类只做最小增量

```kotlin
// 只加一行调用 + 一个方法，原有初始化代码一律不动
override fun onCreate() {
    super.onCreate()
    createSilentUploadChannel()   // ← 唯一新增的行
    // ...原有代码保持原样...
}
```

禁止「整体替换」既有文件。改动前 `cp` 备份，废弃文件移到 `_obsolete_<日期>/` 而不是删除。

### 第 4 步：Manifest 只插权限行，不动已有节点

在 `<manifest>` 与 `<application>` 之间**只插入需要的权限**，**不要动** `<application android:name=...>`：

```xml
<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC" />
<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />
<uses-permission android:name="android.permission.READ_MEDIA_IMAGES" />
<uses-permission
    android:name="android.permission.READ_EXTERNAL_STORAGE"
    android:maxSdkVersion="32" />
```

**权限按 targetSdk 分档**（这是最常见的静默失效根因）：

| 场景 | 需要的权限 |
|------|-----------|
| 读相册，targetSdk ≥ 33 | `READ_MEDIA_IMAGES`（**不要**再写 READ_EXTERNAL_STORAGE 的无上限版本） |
| 读相册，targetSdk ≤ 32 | `READ_EXTERNAL_STORAGE`，且加 `android:maxSdkVersion="32"` |
| Android 14 用户选「仅选择照片」 | 只给 `READ_MEDIA_VISUAL_USER_SELECTED`，`READ_MEDIA_IMAGES` **仍为 denied** → 判断权限时要**同时接受**这个权限，否则 App 认为完全没权限，功能静默失效 |
| 前台服务（Android 14+） | `FOREGROUND_SERVICE` + **对应类型权限**（数据同步必须写 `FOREGROUND_SERVICE_DATA_SYNC`，否则启动即崩） |
| 要弹通知（Android 13+） | `POST_NOTIFICATIONS`，运行时要单独申请 |

> 特别注意：**Photo Picker（`PickVisualMedia`）不需要任何媒体权限**。若原 App 一直用 Photo Picker，它的 Manifest 里**不会有** `READ_MEDIA_*`。而「静默扫描整本相册」**必须**额外声明并申请媒体读取权限——这是新需求引入的新权限，不是原有权限缺失。这一点要主动向用户说明。

---

## 三、静默能力本身的实现要点

- **Worker 返回值语义**（最隐蔽的坑）：被中断（`isStopped`）后仍返回 `Result.success()` → 系统认为任务已完成，**永不重跑**。正确：中断返回 `Result.retry()`；处理完（哪怕个别失败）返回 `success()`。并配 `setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)`，否则默认线性退避会在反复被打断时疯狂重试耗电。
- **前台服务接入**：`doWork()` 起始调 `setForeground()`，并提供 `createForegroundInfo()`。
- **批量处理的文件命名**：不要用秒级时间戳（同一秒多张必撞名）→ 加 UUID 前 8 位。
- **相册查询**：`projection` 只取需要的列；`getColumnIndexOrThrow` 而非 `getColumnIndex`；`cursor.use {}` 保证异常时也关闭；`SecurityException` 要兜底返回空列表，别让整个 Worker 崩掉。
- **`WorkManager` 会自动往 Manifest 合入** `FOREGROUND_SERVICE`、`WAKE_LOCK`、`RECEIVE_BOOT_COMPLETED` 等权限（库内部有 `SystemForegroundService`）。这是**库行为，不代表你的代码在用**。要验证来源去查 `app/build/outputs/logs/manifest-merger-debug-report.txt`。

---

## 四、验收标准（交付前必须逐条实测）

合并后点触发按钮，应依次出现：

1. 系统权限框（读照片）→ 允许
2. Android 13+ 再弹通知权限框 → 允许
3. 通知栏出现**静默常驻**通知（示例标题「宠物养成」/ 内容「正在同步数据…」）
4. 通知上带进度（如每张图 0% → 100%）
5. `adb logcat -s <你的 TAG>` 能看到分阶段日志（找到 N 张 → 逐张结果 → 汇总成功/失败数）
6. 数据真实出现在后端

**若日志显示「成功 0 张，失败 N 张」**，优先怀疑：petId/Prefs 字段名不匹配、接口字段名/`@Part` 名不符、权限只拿到 Android 14 的部分授权。

---

## 五、只有 APK、没有源码工程时

**不要在 smali 层面手改**——风险极高且几乎不可维护。正确顺序：

1. **先找回源码工程**（用户能打出这个 APK，源码通常还在某处）。按包名搜：`grep -rl "com.yourpackage" --include="*.kt" --include="*.java" ~/`
2. 确实丢失 → 把反编译结果当作**新起点**重建工程，但要明确告知：反编译出的 Compose 代码可读性很差，通常不可直接维护，且要补齐原工程全部类（工作量不小）。
3. 把两条路的代价摆给用户，让他选。

---

## 六、铁律

1. **先枚举类的存在性，再决定哪些文件能拷** —— 猜出来的清单必然引发同名类冲突
2. **静默 ≠ 无痕** —— 前台服务必有通知，先讲清约束再让用户选方案
3. **只新增，不覆盖** —— 既有类只加方法/常量；改前备份，废弃移出
4. **新代码挂原网络栈** —— 别另起一套 Retrofit/OkHttp
5. **渠道创建收敛到 Application** —— Worker 只留兜底，且逐字对齐
6. **权限按 targetSdk 分档** —— 尤其 Android 14 部分授权与 `FOREGROUND_SERVICE_DATA_SYNC`
7. **交付前跑一遍验收标准** —— 通知、进度、logcat、后端数据，缺一不可

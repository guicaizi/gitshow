# vivo SystemUI 灵动岛（SmartIsland）实现逻辑

> 设备：vivo V2301A / Android 16 (sdk 36) / 1260×2800 / 490dpi / 挖孔屏
> 分析对象：`/system/priv-app/SystemUIPlugin/SystemUIPlugin.apk`（`com.vivo.systemuiplugin`）
> 反编译方式：`dexdump -d`（字节码），类名/常量/调用链均来自真实产物，标注「推断」处为字节码语义还原。

---

## 0. 一句话结论

灵动岛**不是前台 App 画的**，而是 vivo 在 SystemUI 插件里用**独立进程 + 一个 `TYPE_KEYGUARD_DIALOG` 的悬浮窗口**画出来的：

| 项 | 值 |
| --- | --- |
| 窗口名 | `Window{SystemUI:7a7bda0 u0 SmartIsland type=2009}` |
| 窗口类型 | `2009` = `TYPE_KEYGUARD_DIALOG` |
| 归属包名 | `packageName = "SystemUI"` |
| ownerUid | `10059` |
| 绘制进程 | `com.vivo.systemuiplugin:island`（PID 14186，uid 10059） |
| 布局 | `(0,0)(fill x 168)`，`gravity = TOP\|CENTER_HORIZONTAL`，`frame=[0,0][1260,168]` |
| 层级 | `mBaseLayer = 191000`（远高于普通 App 与 StatusBar 的 151000） |
| 触摸区 | `SkRegion((0,0,1260,133))` |

所以「顶部灵动岛属于哪个应用」的答案是：**属于 SystemUI 自己（vivo 的 SystemUI 插件进程），内容由第三方 App 通过 Binder 推送过来**。

---

## 1. 运行期实证（adb 可复现）

```bash
# 1) 谁在画
adb shell ps -A -o PID,UID,NAME | grep -i island
# 14186 10059 com.vivo.systemuiplugin:island

# 2) 窗口参数（关键几行）
adb shell dumpsys window windows | grep -i -A 8 SmartIsland
#   Window #5 Window{SystemUI:7a7bda0 u0 SmartIsland type=2009}:
#     mAttrs=(0,0)(fillx168) gr=TOP CENTER_HORIZONTAL ty=KEYGUARD_DIALOG
#     mOwnerUid=10059  package=SystemUI
#     mHasSurface=true isVisible=true
#     mBaseLayer=191000

# 3) 点一下顶部中心，看谁在最上层
adb shell dumpsys window windows | grep -i -E "island|StatusBar"
```

本项目「设备截图」页已内置此能力：勾选 **看全部窗口** 后点 **查顶部遮挡**，会列出顶部中心点命中的所有窗口，并按 layer 排序给出「最上层是哪个包名/窗口」。

---

## 2. 类地图（SystemUIPlugin.apk 内 `com.vivo.island.*`）

| 类 | 职责 |
| --- | --- |
| `IslandService` | 独立进程的 Service，创建窗口控制器、初始化各子系统、暴露 Binder |
| `IslandService$mBinder$1` | 给 SystemUI 用的 AIDL（`IslandServiceIf.Stub`） |
| `IslandService$mManagerBinder$1` | 给管理端用的 Binder（增删回调） |
| `controller.IslandWindowControllerImpl` | **核心**：加窗口、apply 状态、动画、可见性 |
| `view.IslandWindowView` | 根 View：位置/内边距、insets、触摸拦截 |
| `view.DynamicCapsuleContainer` | 胶囊容器：滑动/长按手势、展开态 |
| `state.DynamicCapsuleStateController` | 状态机：NONE / TRANSITION / 单胶囊 / 双胶囊 / 卡片展开 |
| `state.IslandAmbientState` | 环境原因（约 60 个 `REASON_*`）+ 状态快照 |
| `data.AtomIslandsDataController` | **数据总线**：接收、过滤、排序、取前 N 条 |
| `data.AtomIslandDisplayController` | 数据 → 可视信息，回调窗口层 |
| `data.AtomIslandsBean` | 单条灵动岛数据（业务 key、场景、模板、内容、优先级、超时…） |
| `IslandTouchableRegionManager` | 触摸区域（在 `attach()` 里 init） |
| `SuperXNotificationDataController` | 从 SuperX 通知体系取数据 |
| `card.QuickAppCardManager` | 快捷卡片（展开态的大卡片） |
| `widget.VivoIslandUpdateMonitor` | 折叠/旋转/配置变化等系统状态监听 |
| `utils.IslandGestureManager` | 手势统筹 |

---

## 3. 启动链：`IslandService.onCreate()`

```kotlin
override fun onCreate() {
    super.onCreate()
    VBoostSDKUtils.getInstance().init(application)          // 性能/调度加速
    Companion.mApplicationContext = baseContext
    VivoIslandUpdateMonitor.getInstance().init(baseContext) // 折叠态/旋转/AOD 监听
    UserSwitchHelper.init()
    IslandGestureManager.getInstance().init(baseContext)

    val wm = baseContext.getSystemService("window") as WindowManager
    mCtrl = IslandWindowControllerImpl(baseContext, wm)
    mCtrl.attach()                                          // ★ 加窗口 + 注册回调

    mSuperXDataController = SuperXNotificationDataController(baseContext)
    registerReceiver(bbkLogReceiver, IntentFilter(ACTION_BBKLOG_CHANGED), RECEIVER_EXPORTED)
    QuickAppCardManager.getInstance(appContext).init()
    AtomIslandsDataReceiver.getInstance().checkServiceIfNecessary()
    mMainHandler.post { /* 绑定数据源/Binder 就绪后的收尾 */ }
}
```

要点：**窗口是先建好的常驻窗口**（初始 `GONE`），不是每次有事件才 addView。所以 `dumpsys` 里常年能看到 `SmartIsland` 这个 WindowState。

---

## 4. 窗口创建：`IslandWindowControllerImpl.attach()`

```kotlin
fun attach() {
    inflateIslandView()                     // R.layout.island_root_view_new
    val lp = WindowManager.LayoutParams(
        MATCH_PARENT, WRAP_CONTENT,
        TYPE_KEYGUARD_DIALOG,               // 2009
        FLAG_NOT_FOCUSABLE or FLAG_NOT_TOUCHABLE or
        FLAG_LAYOUT_IN_SCREEN or FLAG_LAYOUT_NO_LIMITS or ...
    ).apply {
        token = Binder()                    // 不依赖 Activity token，系统级窗口
        gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL   // 49
        setTitle("SmartIsland")
        packageName = "SystemUI"
        layoutInDisplayCutoutMode = 3       // LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        privateFlags = privateFlags or 0x2000   // TRUSTED_OVERLAY
        inputFeatures = inputFeatures or INPUT_FEATURE_IGNORE_DRAG_EVENT
        accessibilityTitle = ","
    }
    mIslandView.visibility = GONE
    wm.addView(mIslandView, lp)

    AtomIslandDisplayController.addCallback(...)
    VivoIslandUpdateMonitor.addCallback(...)
    IslandTouchableRegionManager.getInstance().init(context, mIslandView, this)
    mPowerManager = ...
    DumpManager.registerDumpable(...)       // dumpsys 可读
}
```

关键设计点：

1. **`TYPE_KEYGUARD_DIALOG` + `Binder()` token**：绕开 Activity，能压在锁屏/任何 App 之上，且不需要 `SYSTEM_ALERT_WINDOW` 授权（系统进程）。
2. **`FLAG_NOT_FOCUSABLE`**：永远不抢焦点 —— 这就是 `uiautomator dump` 抓不到它、只能用 `dumpsys window` 看到的原因。
3. **`FLAG_NOT_TOUCHABLE`**：窗口本身不参与触摸分发，**触摸由 `IslandTouchableRegionManager` 单独向 WMS 声明可触摸区域**（下文第 9 节）。
4. **`layoutInDisplayCutoutMode = 3`**：允许窗口画进挖孔区域 —— 灵动岛要"贴着摄像头"，必须这个。
5. **`TRUSTED_OVERLAY`**：可信悬浮层，可跨应用显示。
6. **`INPUT_FEATURE_IGNORE_DRAG_EVENT`**：不参与系统的拖拽事件链。

---

## 5. 高度与位置：`updateResource()` / `updateLocation()`

### 5.1 尺寸来源（`IslandWindowView.updateResource`）

```kotlin
private fun updateResource() {
    val res = FixSuperXContextUtils.getInstance()
        .getFixedDensityContext4Config(context, resources.configuration)
        .resources                                    // ★ 按当前配置固定 density，折叠屏内外屏切换不串值
    mIslandHeight            = res.getDimensionPixelSize(R.dimen.capsule_height)
    mStatusBarHeight         = resources.getDimensionPixelSize(android.R.dimen.status_bar_height)
    mInnerFoldHorizonPadding = res.getDimensionPixelSize(R.dimen.capsule_inner_fold_horizon_padding)
}
```

- 胶囊高度 = vivo 自己的 `capsule_height` 资源（**不是**由内容决定，保证所有场景高度一致）。
- 折叠屏内屏横向折叠时用 `capsule_inner_fold_horizon_padding` 顶开，避开折痕/摄像头。

### 5.2 顶部内边距（`IslandWindowView.updateLocation`）

```kotlin
private fun updateLocation() {
    updateResource()
    if (!HardwareInfo.isHoleScreen()) {                       // 非挖孔屏：在状态栏里居中
        paddingTop = max(0, (mStatusBarHeight - mIslandHeight) / 2)
        setPadding(paddingStart, paddingTop, paddingEnd, paddingBottom); return
    }
    if (mCutoutRotation == 0 || mCutoutRotation == 2) {       // 竖屏
        paddingTop = max(0, (mStatusBarHeight - mIslandHeight) / 2)
        if (VivoIslandUpdateMonitor.isFoldInnerHorizon())     // 内屏横向折叠
            paddingTop = mInnerFoldHorizonPadding
    } else {                                                   // 横屏：对齐挖孔圆心
        val r = rootWindowInsets.displayCutout?.boundingRects?.firstOrNull() ?: return
        val holeCenterY = r.bottom - (r.right - r.left) / 2    // 挖孔是圆 → 圆心 = 底 - 半径
        paddingTop = (holeCenterY * 2 - mIslandHeight) / 2     // = holeCenterY - h/2
    }
    setPadding(paddingStart, paddingTop, paddingEnd, paddingBottom)
}
```

**两条公式记一下**：

- 竖屏：`top = (statusBarHeight - islandHeight) / 2` —— 在状态栏高度里垂直居中。
- 横屏：`top = cutoutCenterY - islandHeight / 2` —— 跟着摄像头孔走（这就是 `stickToCamera` 的物理含义）。

### 5.3 何时重算

- `onApplyWindowInsets()`：拿到 `DisplayCutout`，`mCutoutRotation = cutout.cutoutPathParserInfo.rotation`；cutout 变了 → `updateLocation()`。
- `onConfigChanged()` / `onFoldStateChanged()` / `onFoldInnerRotationChanged()` → `updateLocation()`。

---

## 6. 可见性与动画：`apply()` / `applyVisible()`

窗口层的统一入口是：

```kotlin
fun apply(state: IslandWindowState, reason: Int) {
    applyVisible(); applyHeight()
    mLp.copyFrom(mLpChanged)          // 把改动过的 LayoutParams 应用回去
    wm.updateViewLayout(mIslandView, mLp)
}
```

### 6.1 什么时候显示

```kotlin
private fun applyVisible() {
    val visible = (mForceIslandVisible || !mStatusBarVisible || mPortrait)
                  && mIslandDataExist && !mEnterAod
    val animate = !(stickToCamera() && mPortrait) && !mSkipAnimation
    ...
    if (visible) { alpha = 1f; visibility = VISIBLE }
    else         { animate().alpha(0f).withEndAction { visibility = GONE } }
}
```

人话版：

- **竖屏基本都显示**（`mPortrait`）；横屏则要求「状态栏不可见」或「被强制显示」。
- **必须有数据**（`mIslandDataExist`），**AOD（息屏显示）下一律不显示**。
- 折叠态（`isInFoldState()`，即 `stickToCamera()`）竖屏时**不做淡入淡出**，直接贴合摄像头位置出现。

### 6.2 高度切换（折叠态 ↔ 展开态）

```kotlin
private fun applyHeight() {
    mLpChanged.height = if (mIslandExpand) mIslandMaxHeight else mIslandHeight
    updateWindowVivoFlags()
}
```

### 6.3 动画曲线

| 场景 | 曲线 | 时长 |
| --- | --- | --- |
| 常规 | `LinearInterpolator` | 300 ms |
| 展开/收起 | `PathInterpolator(0.28, 0.4, 0.2, 1.0)` | 250 ms |
| App → 灵动岛（`appToIsland`） | 同上 | 150 ms |

### 6.4 什么时候彻底 GONE

```kotlin
private fun applyIslandViewGoneIfNeed() {
    if (拖拽状态栏 / QS 展开 / 通知栏下拉) {
        alpha = 1f          // 保留，避免下拉时"洞"穿帮
    } else {
        visibility = GONE   // 日志：set island window gone
    }
}
```

### 6.5 数据消失后的宽限

```kotlin
fun updateForIslandDataChange(exist: Boolean) {
    mDataExist = exist
    if (!exist) postDelayed(mIslandToNoneDelayRunnable, 1000)   // 1s 后才真正消失
    else removeCallbacks(mIslandToNoneDelayRunnable)
    // 折叠态竖屏时：先等动画结束再置 NONE，避免跳变
}
```

---

## 7. 状态机：`DynamicCapsuleStateController`

```kotlin
STATE_NONE(0) / STATE_TRANSITION(1) / STATE_SINGLE_CAP(2)
STATE_DUAL_CAP(3) / STATE_CARD_EXPANDED(4)
```

- **允许的迁移**（`mTransitionPairs`）只有 9 条：
  `1→0, 1→2, 1→3, 1→4, 2→3, 3→2, 3→4, 4→2, 4→3`
  任何其它跳跃都会打日志 `goTo transition is not allowed` 并拒绝。
- `calculateNextState()`：没有基础状态 → `goTo(0)`；否则 `goTo(base)`，再按「侧胶囊/主胶囊」是否存在把稳定态定为 `3`（双药丸）或 `2`（单药丸）。
- `goTo()` 参数里带 `dataChanged / forceTransition / cardBusinessChanged`，需要过渡时先进 `TRANSITION` 并记住 `mOldStateBeforeTransition`。

配套的 `IslandAmbientState` 定义了约 60 个 `REASON_*`，常见的有：
`REASON_APP_TO_ISLAND`、`REASON_DATA_ADD`、`REASON_DATA_DELETE_TIME_OUT`、`REASON_SCREEN_OFF`、`REASON_KEYGUARD_STATE_CHANGE`、`REASON_SLIDE_GESTURE_START`、`REASON_AOD_STATE_CHANGE` ……
**所有状态变更都要带 reason**，这是它调试/日志体系的基础。

---

## 8. 数据从哪来：`IslandService` + `AtomIslandsDataController`

### 8.1 跨进程入口

- AIDL 接口：`com.vivo.island.IslandServiceIf`（`mBinder$1` 继承 `IslandServiceIf.Stub`）。
- **权限校验就在 `onTransact` 第一行**：

```kotlin
override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
    if (!isCallingPkgPermission(SYSUI_PKG_NAME)) {       // 只允许 SystemUI 进程调用
        LogUtils.i(TAG, "onTransact error has no permission")
        return false
    }
    return super.onTransact(code, data, reply, flags)
}

private fun isCallingPkgPermission(pkg: String): Boolean {
    val callingPid = Binder.getCallingPid()
    return activityManager.runningAppProcesses.any {
        it.pid == callingPid && it.processName == pkg    // 用真实进程名反查，防伪造包名
    }
}
```

> 这意味着：**普通第三方 App 不能直接调 `mBinder`**。App 侧走的是通知（SuperX/`Notification`）+ `SuperXNotificationDataController`，或厂商白名单通道；`mManagerBinder` 供管理端注册/移除回调。

### 8.2 数据总线：过滤与排序

```kotlin
// 排序后取前 N 条
fun calculateToShowWithoutFilter(list: ArrayList<AtomIslandsBean>): ArrayList<AtomIslandsBean> {
    val sorted = list.stream().filter(/* 可见性/场景过滤 */).toList()
    val out = arrayListOf<AtomIslandsBean>()
    if (sorted.isNotEmpty()) {
        out.add(sorted[0])
        // atomIslandsType == 1 表示支持"侧胶囊"，才能再带一个
        if (sorted.size > 1 && sorted[0].atomIslandsType == 1) out.add(sorted[1])
    }
    return out
}
```

- **最多同时展示 2 个**：主胶囊 + 侧胶囊（双侧药丸形态就来自这里）。
- 排序依据 `AtomIslandsBean.priority / tempPriority / extraPriority`；`tempPriority` 用于「临时插队」（`setTempPriority`）。
- 节流常量：
  - `DELAY_UPDATE_FOR_ALL_ISLANDS = 2`（全量刷新延迟）
  - `DELAY_UPDATE_FOR_CLICK_NOTIFICATION_TO_PAGE_CHANGE = 1`（点通知跳页面，避免闪一下）

### 8.3 单条数据的结构（`AtomIslandsBean` 关键字段）

```
id, scene, triggerScene, sourcePackageName, businessKey, superXBusinessKey,
priority, tempPriority, extraPriority, timeout,
leftTemplate / rightTemplate / templateCard,
leftContent / rightContent / leftIcon / rightIcon,
progressValue / progressState / progressContent,
cardInfo / cardData, remoteViews, clickIslandResp, landingInfoPackageName,
islandLocation, islandClick, forceShowIsland, forceShowCard,
hideTemporarily, permanent / onGoing, supportKeyguardShowing,
atomIslandsType, waveColor, waveState, effectIsLight
```

场景常量里有 `ISLAND_SCENE_VIVORECORD`、`SOUND_RECORDER`、`TEMPLATE_SCENE_SOUND_RECORDER` —— **你截图里那个录音计时就是 `VIVORECORD` 场景**。

### 8.4 数据 → 显示

```kotlin
AtomIslandDisplayController.showAtomIsland(reason, ...) {
    mIslandAmbientState.reason = reason
    mCurrentAtomIslandsInfo.updateInfoFromToShowList(mRealToShow, state)
    forceShowWindow()
    callback.onInfoReceive(side, main, card)     // → 窗口层 apply()
}
```

---

## 9. 触摸：窗口不可触摸，但区域可触摸

窗口本身带 `FLAG_NOT_TOUCHABLE`，触摸靠**单独声明的 region**：

```kotlin
// 控制器对外接口
fun notifyHeadsUpTouchRegion(l: Int, t: Int, r: Int, b: Int) {
    mHeadsUpTouchRegion.set(l, t, r, b)
    mIslandView.setHeadsUpTouchRegion(mHeadsUpTouchRegion)   // → View 层
}

// View 层判定
private fun touchOnHeadsUp(ev: MotionEvent) = mHeadsUpTouchRegion.contains(ev.x.toInt(), ev.y.toInt())
```

手势链：

```kotlin
override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
    val onHeadsUp = touchOnHeadsUp(ev)
    if (onHeadsUp && ev.action == ACTION_DOWN && ev.rawY <= mStatusBarHeight)
        mDragPanelEnable = true          // 顶部按下 → 允许下拉通知栏
    ...
}

override fun onInterceptTouchEvent(ev) / onTouchEvent(ev) {
    capsuleContainer.onInterceptEvent(ev)   // 滑动/长按交给 DynamicCapsuleContainer
    if (capsuleContainer.isSwiping) mInterceptEvent = true
}
```

`DynamicCapsuleContainer` 负责：左右滑（收起/切换）、上滑（展开卡片）、长按（更多操作）、点击（跳回 App）。展开态通过 `updateRootViewExpand(z)` → `controller.updateExpanded(z)` 通知窗口层改高度。

---

## 10. 一个容易被忽略的细节：录音时禁止截屏

```kotlin
private fun updateWindowVivoFlags() {
    mVivoFlags = if (cardIsland?.scene == "VIVORECORD" && mIslandExpand)
                     VIVO_FLAG_SKIP_SCREEN_SHOT     // ★
                 else 0
    if (变化) ReflectUtils.setObjectField(mLpChanged, "vivoFLags", mVivoFlags)
}
```

`VIVORECORD` 且处于展开态时，给窗口打上 **`VIVO_FLAG_SKIP_SCREEN_SHOT`**（vivo 私有 flag，通过反射写进 `WindowManager.LayoutParams.vivoFLags`）——截图/录屏里不会出现这块内容，防隐私泄漏。折叠态（小药丸）不设，所以平时截图能看到那个小胶囊。

---

## 11. 回到你的截图

截图里顶部中央的黑色药丸：录音图标 + `04:56`。

对应关系：

| 截图现象 | 代码里的对应 |
| --- | --- |
| 位置在挖孔两侧、贴着顶边 | `updateLocation()` 的 `paddingTop` 计算 + `layoutInDisplayCutoutMode=3` |
| 前台 App 是「智能设备」 | **无关**：窗口 owner 是 `SystemUI`，层级 191000 |
| 显示录音 + 计时 | `scene = VIVORECORD`，`leftIcon/rightIcon + leftContent` 计时文本 |
| 截图里看不到它（如果展开） | `VIVO_FLAG_SKIP_SCREEN_SHOT` |
| 点它 → 跳回录音机 | `islandClick / landingInfoPackageName / clickIslandResp` |

所以「灵动岛属于哪个应用」要分两层回答：
- **归属（画它的）**：SystemUI 插件进程 `com.vivo.systemuiplugin:island`。
- **内容来源（业务方）**：录音机 / 通话 / 音乐 / 导航等 App 推上来的 `AtomIslandsBean.sourcePackageName`。

---

## 12. 想继续验证的命令

```bash
# 录音场景下抓日志（看状态机与 reason）
adb logcat -s AtomIslandsDataController:V IslandWindowControllerImpl:V DynamicCapsuleStateController:V

# 关键日志串
#   "goTo transition is not allowed"
#   "set island window gone"
#   "rotation = , paddingTop = "
#   "boundingRect = , paddingTop = , rotation = , mIslandHeight = "

# dumpsys（注册了 DumpManager，可以直接 dump 进程状态）
adb shell dumpsys activity service com.vivo.systemuiplugin/.island.IslandService
```

---

## 13. 仍未拿到的部分

- `island_root_view_new.xml` 的具体布局层级（需反编译二进制 XML，`aapt2` 可解）。
- `capsule_height` / `mIslandMaxHeight` 的实际 dp 值（需 `resources.arsc` 解析，运行期可用 `wm size` + 截图量取替代）。
- `DynamicCapsuleContainer` 的手势阈值细节（`mTouchSlop`、`isSwiping` 判定窗口）。
- `SuperXNotificationDataController` 如何把一条通知转成 `AtomIslandsBean`（通知模板约定）。
- 第三方 App 的**正式接入方式**（vivo 是否开放了公开 SDK/白名单，需查开放平台文档）。

> 反编译产物在 `.gdv/systemui/`（APK + dex + `dump/*.txt` 字节码），可随时复查。

# 灵动岛布局与胶囊动画（录音场景实测还原）

> 设备：vivo V2301A / Android 16 / 挖孔屏
> 来源：`SystemUIPlugin.apk` 资源表 + `plugin-dex/classes.dex` 字节码
> 方法：`aapt2 dump xmltree`（资源名被混淆成 `res/xx.xml`，需先从 resource table 反查路径）+ `dexdump -d` 按类切分

---

## 0. 先说能不能拿到

**能，而且比预想的完整。** 分两条线：

| 目标 | 手段 | 结果 |
| --- | --- | --- |
| 录音这套布局 | `aapt2 dump resources` 定位 → `aapt2 dump xmltree` 解二进制 XML | 拿到 3 层完整布局树 + 全部 view id 名 |
| 胶囊动画 | `dexdump` 切出 `com.vivo.island.animation.*` | 拿到引擎（OriginUI SpringAnimation）、每边双段弹簧参数、状态→参数映射表 |

资源名全部被混淆（`res/zp7.xml`、`res/PqH.xml`），但 resource table 里的 `layout/xxx` 名字还在，`(file) res/xx.xml` 这一行就是真实路径。

---

## 1. 布局：三层，各管一件事

### 第 1 层：窗口根布局 `island_root_view_new`（`res/zp7.xml`）

```xml
<com.vivo.island.view.IslandWindowView
    android:id="@+id/root_view"
    android:clipChildren="false"
    android:clipToPadding="false"
    android:layout_width="match_parent"
    android:layout_height="wrap_content">

    <include layout="@layout/dynamic_capsule_container"
        android:layout_width="match_parent"
        android:layout_height="match_parent"/>
</com.vivo.island.view.IslandWindowView>
```

就一个空壳。`clipChildren=false` 是关键——允许子视图画到父边界外（胶囊是"浮"在状态栏上的）。

`IslandWindowView` 只负责：insets 监听、`updateLocation()` 算顶部 padding、触摸拦截。

### 第 2 层：胶囊容器 `dynamic_capsule_container`（`res/PqH.xml`）

```xml
<com.vivo.island.view.DynamicCapsuleContainer
    android:id="@+id/cap_container" clipChildren="false"
    android:layout_width="match_parent" android:layout_height="match_parent"
    android:importantForAccessibility="no">

  <FrameLayout android:id="@+id/real_cap_container" clipChildren="false" ...>

    <View android:id="@+id/space_small_effect_light"       <!-- 小光效占位 -->
        android:visibility="gone" android:layout_height="32dp"/>

    <View android:id="@+id/space_big_effect_light"         <!-- 大光效占位 -->
        android:visibility="gone"/>

    <com.vivo.island.view.CapsuleContentView id="@id/cap_sub"      <!-- 侧胶囊/次胶囊 -->
        android:layout_width="@dimen/capsule_height"               <!-- ★ 正圆 -->
        android:layout_height="@dimen/capsule_height"/>

    <com.vivo.island.view.CapsuleContentView id="@id/cap_right"    <!-- 右半 -->
        android:layout_gravity="end" android:layout_width="wrap_content"
        android:layout_height="@dimen/capsule_height"/>

    <com.vivo.island.view.CapsuleContentView id="@id/cap_left"     <!-- 左半 -->
        android:layout_width="wrap_content" android:layout_height="@dimen/capsule_height"/>

    <com.vivo.island.view.CapsuleContentView id="@id/cap_expanded" <!-- 展开态 -->
        android:layout_width="match_parent" android:layout_height="wrap_content"/>
  </FrameLayout>
</com.vivo.island.view.DynamicCapsuleContainer>
```

**这是整个灵动岛的骨架，四个胶囊槽位分工明确：**

| id | 作用 | 尺寸 |
| --- | --- | --- |
| `cap_sub` | 侧胶囊（双药丸形态里的另一个），初始是**正圆** | `capsule_height × capsule_height` |
| `cap_left` | 主胶囊左半（图标+文字区） | `wrap × capsule_height` |
| `cap_right` | 主胶囊右半（贴右对齐） | `wrap × capsule_height` |
| `cap_expanded` | 展开态大卡片 | `match_parent × wrap` |
| `space_small_effect_light` / `space_big_effect_light` | 光效预留占位，默认 gone | 32dp / fill |

> 注意 `cap_sub` 初始固定为正方形 = 正圆。变形时它的宽度从 `capsule_height` 长成胶囊 —— 这就是「双药丸长出来」的起点。

### 第 3 层：内容模板（真正装录音 UI 的地方）

`cap_left` / `cap_right` 里 inflate 的是模板（`leftTemplate` / `rightTemplate`）：

**主胶囊左模板 `main_island_layout_left_template`（`res/JRK.xml`）**

```xml
<com.vivo.island.template.IslandTemplateFrameLayout>
  <com.vivo.island.template.AtomMainIslandLeftTemplate id="@id/main_island_layout_left">

    <com.vivo.island.view.IslandAnimatableImageView
        id="@id/vivo_atom_main_island_icon_image_left"/>          <!-- 图标：录音机 icon -->

    <View id="@id/vivo_atom_main_island_icon_view_left"/>          <!-- ★ 波形/进度条占位 -->

    <com.vivo.island.template.VivoTextSwitcher
        id="@id/vivo_atom_main_island_text_switcher_left">          <!-- ★ 计时数字切换器 -->
      <com.vivo.island.widget.IslandTextView
          id="@id/vivo_atom_main_island_icon_text_left1"/>
      <com.vivo.island.widget.IslandTextView
          id="@id/vivo_atom_main_island_icon_text_left2"/>
    </com.vivo.island.template.VivoTextSwitcher>

    <com.vivo.island.widget.IslandDoubleLineTextView/>              <!-- 双行文字 -->
  </com.vivo.island.template.AtomMainIslandLeftTemplate>
</com.vivo.island.template.IslandTemplateFrameLayout>
```

**你截图里那个「录音图标 + 04:56」就是这套**：

- 图标 → `IslandAnimatableImageView`（图标本身可做动画，比如呼吸/脉动）
- `04:56` → `VivoTextSwitcher` 里的**两个** `IslandTextView` 轮换。它维护 `mLastCharSequence`、`mTextAnimator`、`mPreDrawListener`，**每秒钟把旧文本移出、新文本移入**（`ValueAnimator` + `PathInterpolator`/`OvershootInterpolator`/`DecelerateInterpolator`，无 XML 动画资源，全靠代码构造）。
- 中间那个 `View` → 波形/进度条的宿主容器（录音场景用来放振幅条）。

**侧胶囊模板 `side_island_layout_template`（`res/3vy.xml`）** 极简：
`AtomSideIslandTemplate` → `IslandAnimatableImageView` + `IslandTextView`，就图标 + 一个文本。

---

## 2. 动画体系：不是"补间"，是每边独立的双段弹簧

### 2.1 引擎

```
com.originui.animation.google.SpringAnimation      ← OriginUI 移植版（androidx.dynamicanimation 同源）
com.originui.animation.google.DynamicAnimation
com.vivo.island.utils.SpringAnimationUtils
android.animation.ValueAnimator / ObjectAnimator     ← 文本切换等局部动画
```

### 2.2 数据模型

**`CapsuleBoundary`** — 胶囊的几何描述：

```
left, top, right, bottom     四条边（独立动画）
expansion                    膨胀量
anchorX, anchorY             锚点
xOffset, yOffset             偏移
getR() / getRadiusDp()       圆角
```

**`CapsuleSpringProperty`** — 每一条边都有**两段**弹簧：

```
durationLeft1 / bounceLeft1   durationLeft2 / bounceLeft2
durationRight1 / bounceRight1 durationRight2 / bounceRight2
durationTop1 / bounceTop1     durationTop2 / bounceTop2
durationBottom1 / bounceBottom1  durationBottom2 / bounceBottom2
durationX1 / bounceX1 / durationX2 / bounceX2
durationY1 / bounceY1 / durationY2 / bounceY2
velocityLeft / velocityRight / velocityTop / velocityBottom / velocityX / velocityY
widthDelay                   宽度变化的延迟
animate / animateX / animateY  开关
```

> **双段 = 主行程 + 回弹**。第一段把边推到目标位置（可能过冲），第二段做 settle。这就是为什么灵动岛变宽时会"弹一下再稳住"，而不是匀速展开。
> `velocityX = -30` 这类负值表示**带方向初速**（左/右进场）。

**`DynamicCapsule`** — 真正跑动画的实体：

```
mSpringMap            每个属性一个 spring 实例
mCollapsedRadius / mExpandedRadius / mDisplayRadius
mExpandFraction       展开比例 0..1
mBounds / mTargetBounds / mDisplayBounds / mDisplayRect
mExpandedHeight / mExpandedHeightChangeToBig
drawStickyPart()      ★ 粘连绘制
getBoundsPath()       用 Path 描述形状
mUseG2Corner          新一代（G2）圆角算法开关
```

`drawStickyPart()` 是双胶囊视觉的核心：两个胶囊靠近时，中间会**拉出一条平滑的粘连桥**（Path + 三次贝塞尔），这正是"药丸融合"的观感来源。

### 2.3 状态 → 弹簧参数映射表（`updateMainCapsuleSpring` 还原）

签名：`updateMainCapsuleSpring(spring, capsule, curState, oldStateBeforeTransition, oldState)`

先设基础值（每次状态变化时）：

```kotlin
// oldStateBeforeTransition != 0 时
capsule.setSpring("left"/"right"/"top"/"bottom", 1.0f, 200f)
capsule.setSpring("x", 0.75f, 200f)
// oldStateBeforeTransition == 0 时全部 0.75f / 200f
```

然后按迁移分支覆盖：

| 条件（cur / beforeTransition / old） | 效果 | 参数 |
| --- | --- | --- |
| cur=1, old=2, before=3 | 双药丸 ↔ 过渡（`update_main_*`） | `velocityX=-30`，`duration_X1=0.3`、`bounce_X1=1.6`、`duration_X2=1.5`、`bounce_X2=2.0`；左右边 `duration=bounce=1.2` |
| old=4, before=2 | 卡片收起回单胶囊（`card_collapse_to_island`） | `velocityLeft/Right=30`，`duration=0.8`，`bounce=0.5` |
| cur=2, before=4 | 卡片展开→收成单胶囊（`update_main_expand`） | `velocity=0`，`duration=0.6`，`bounce=0.26`，左右下三边同值 |
| cur=4, before=3 | 过渡→展开卡片（`card_collapse_to_transition`） | `velocity=0`，`duration=0.35`，`bounce=0` |
| 状态没变（`mLastState == cur`）、cur=2、`ambient.businessChanged && ambient.dataUpdate()` | **同场景数据更新**（计时跳秒） | `velocity=0`，`duration=0`，`bounce=0` → **完全不动画，直接改宽度** |

最后一行很关键：**录音计时每秒变化时胶囊宽度是硬切的**（duration=0），不做弹簧。这跟"展开/收起"的弹跳形成对比——避免每秒抖一下。

同理，最后一行还说明：不同业务切换（`businessChanged`）不受影响，只有同一业务内的 `dataUpdate` 才走零时长。

### 2.4 App ↔ 灵动岛的特殊动画（`CapsuleInterpolatorAnimator`）

不走弹簧，走插值器分段：

```kotlin
mAppToIslandCapsuleAnimator.doAnim(animType, bounds, spring, periodFlag /*4|8*/, direction)
mAppToIslandCapsuleAnimator.endAppToIslandAnim()
mAppToIslandCapsuleAnimator.setEnableAnim(boolean)
```

参数来自 `IslandAnimConfigsCommon` 里成对的常量，**按方向（左/右）各一套**：

**竖屏（VERTICAL）四段：**

| 段 | 时长 | 宽度百分比 | 插值器 (x1,y1,x2,y2) |
| --- | --- | --- | --- |
| FIRST | 200ms | 0.70 | 0.32, 0.16, 0.78, 0.60 |
| SECOND | 120ms | 0.85 | 0.23, 0.57, 0.70, 1.00 |
| THIRD | 120ms | 0.80 | 0.30, 0.00, 0.55, 0.84 |
| FOURTH | — | — | 左右 `bounce=1.2`、`duration=1.2`（收尾回弹） |

**斜向（SLOPPING，从图标斜飞过来）两段：**

| 段 | 时长 | 宽度百分比 | top/bottom 百分比 | 插值器 |
| --- | --- | --- | --- | --- |
| FIRST | 180ms | 0.50 | — | 0, 0, 1, 1（线性） |
| SECOND | 180ms | 0.92 | 1.2 / 1.2 | 0, 0, 0.7, 1 |

**第三段（`update_app_to_island_third_period_*`）** 明显是"弹性过冲"：
`bounceLeft/Right = 1.8`、`durationLeft/Right = 1.4`、`bounceX = 0.6`、`durationX = 0.8`、`bounceTop/Bottom = 0`、`durationTop/Bottom = 0.3`。

### 2.5 窗口层动画（回顾）

| 动作 | 实现 | 时长/曲线 |
| --- | --- | --- |
| 展开高度切换 | `LayoutParams.height = mIslandMaxHeight / mIslandHeight` | 由容器弹簧驱动视觉，窗口高度同步 |
| 显隐 | `alpha` + `withEndAction{ GONE }` | 300ms Linear |
| 折叠态竖屏 | `stickToCamera` 时跳过淡入 | 无动画，直接到位 |
| `appTransitionCover` | `SpringAnimation.setStartVelocity(-2000f).animateToFinalPosition(100f)` | 弹簧，0→100 |

> `mAppTransitionCover` 是 App 图标过渡时的"遮罩"进度（0→100），初速 -2000 让它"弹射"出来。

---

## 3. 完整调用顺序（录音场景走一遍）

```
录音机 startRecording()
   └─ 推 AtomIslandsBean(scene=VIVORECORD, leftIcon=mic, leftContent="04:56")
        │
   IslandService(独立进程) 收到
        │
   AtomIslandsDataController.handleAtomIslandReceiversData()
        └─ 过滤 → 按 priority 排序 → 取前 1~2 条
        │
   AtomIslandDisplayController.showAtomIsland(reason=REASON_DATA_ADD)
        └─ updateInfoFromToShowList() → callback.onInfoReceive()
        │
   DynamicCapsuleContainer.updateContentView()      ← 把模板 inflate 进 cap_left
        └─ AtomMainIslandLeftTemplate 绑定 icon/text
        │
   updateCapsuleBounds()
        └─ 状态机给 curState/oldState → updateMainCapsuleSpring()
        └─ DynamicCapsule 每边跑两段弹簧 → CapsuleBoundary 四边插值
        └─ drawStickyPart() 画粘连 → invalidate()
        │
   IslandWindowControllerImpl.apply()
        └─ 可见性 + 高度 → wm.updateViewLayout()
```

计时每秒 +1：走 `dataUpdate` 分支，`duration=0` 直接改宽度，`VivoTextSwitcher` 用 `mTextAnimator` 换数字。

---

## 4. 复现命令

```bash
AAPT2=D:/Android/newsdk/build-tools/36.0.0/aapt2.exe

# 1) 找布局的真实文件路径（资源名被混淆，但 layout/xxx 名字还在）
"$AAPT2" dump resources SystemUIPlugin.apk | grep -A2 "layout/island_root_view_new"
#   resource 0x770e003f layout/island_root_view_new
#     () (file) res/zp7.xml type=XML

# 2) 解二进制 XML
"$AAPT2" dump xmltree SystemUIPlugin.apk --file res/zp7.xml

# 3) 反查 id / dimen 名字
"$AAPT2" dump resources SystemUIPlugin.apk | grep 0x770b09b7
#   resource 0x770b09b7 id/vivo_atom_main_island_icon_view_left
```

```bash
# 动画字节码
DEXDUMP=D:/Android/newsdk/build-tools/36.0.0/dexdump.exe
"$DEXDUMP" -d plugin-dex/classes.dex > full.txt          # 2.1M 行
# 按 Class descriptor 切出 com/vivo/island/animation/* 再读
```

抓动画参数的运行时日志：

```bash
adb logcat -s ContainerAnimatorCommon:V IslandAnimConfigsCommon:V DynamicCapsuleContainer:V
#   "DynamicCapsuleContainer mAmbientState = ..."
#   "onLayout mRadiusCutout = ..."
```

---

## 5. 仍未拿到的

- `capsule_height` / `container_width` 的具体 dp 值（`dimen` 在 resource table 里可查 `0x7707009c`，需带 config 解析，或用截图量取）
- `VivoTextSwitcher.mTextAnimator` 的确切构造（位移+淡入的具体 px 与时长，需读 `setText` 的字节码细节）
- `drawStickyPart()` 的贝塞尔控制点公式（粘连桥的形状曲线）
- `cap_left` / `cap_right` 在双胶囊态的宽度分配算法（`mMaxWidthLeft` / `mMaxWidthLeftSmall` / `mMaxWidthRight` 的取值来源）
- G2 圆角（`mUseG2Corner`）的曲率算法
- 光效 `space_small_effect_light` / `space_big_effect_light` 的实际绘制（占位 View 何时被替换）

反编译产物：`.gdv/systemui/`；本次新增切分文件在 `.gdv/systemui/dump/`：
`layout_dynamic_capsule_container.txt`、`DynamicCapsuleContainer.txt`、`abs_animator.txt`、`container_animator.txt`、`capsule_interpolator.txt`、`content_transition.txt`、`anim_configs.txt`。

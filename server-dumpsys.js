/**
 * prize add by yanliang 20261118-start
 * 抓 SystemUI 的 dumpsys：adb shell dumpsys activity service com.android.systemui/.SystemUIService
 * 和手动命令一样落一份到 TEMP\sysui_dump.txt，另在 outputs/dumps 留带时间戳的副本；
 * 同时把输出按「段 / 字段」拆开，配词库给每个字段写中文意思，供前端按字段筛选。
 *
 * 只在本机回环可用；adb 全部走 execFile 参数数组，不拼 shell 字符串。
 */
'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DUMP_ARGS = ['shell', 'dumpsys', 'activity', 'service', 'com.android.systemui/.SystemUIService'];
const MAX_OUT = 64 * 1024 * 1024;
const TIMEOUT_MS = 40000;
const MAX_FIELDS = 6000;
const MAX_RAW_RETURN = 4 * 1024 * 1024; // 原文超过 4MB 时前端只拿前 4MB，完整内容看落盘文件

function safeSerial(s) {
  const v = String(s || '').trim();
  if (!/^[A-Za-z0-9_.:\-]+$/.test(v)) throw new Error('设备序列号不合法');
  return v;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function normKey(k) {
  return String(k == null ? '' : k)
    .trim()
    .replace(/:$/, '')
    .replace(/^m(?=[A-Z])/, '')
    .replace(/[\s_]+/g, '')
    .toLowerCase();
}

// 段名（SystemUI 的 DumpManager 注册的各模块）说明
const SECTION_DOC = {
  sysuiservice: 'SystemUIService 自身的 ServiceRecord：AMS 视角下的进程、绑定与生命周期',
  service: 'ServiceRecord：正在被 dump 的服务在 ActivityManagerService 里的记录',
  dumpofservice: 'dumpsys 输出的服务头，后面是该服务自己注册的各调试模块',
  notificationlog: '通知日志（NotificationLog）：通知的 posted / updated / removed 事件流水',
  notiflog: '通知日志缓冲区（NotifLog）：通知栏最近的变更记录',
  notifsectionlog: '通知分组/分区日志（NotifSectionLog）：通知被归到哪个 section 的记录',
  notifinteractionlog: '通知交互日志（NotifInteractionLog）：点击、滑动、展开等交互事件',
  notifbuckets: '通知重要性分桶：各 bucket 中通知的当前数量与策略',
  qslog: '快捷设置日志（QSLog）：下拉面板 / 磁贴的状态变化记录',
  statusbar: '状态栏（StatusBar）：图标、通知、面板等当前状态',
  statusbarstatecontroller: '状态栏状态控制器：当前状态（如 SHADE / KEYGUARD）与监听者',
  keyguard: '锁屏（Keyguard）：安全状态、显示状态与解锁方式',
  keyguardquickaffordances: '锁屏快捷入口（Quick Affordances）：左下/右下滑块的位置、容量与已选项',
  keyguardviewmediator: '锁屏视图中介：锁屏显示/隐藏与唤醒流程',
  keyguardbouncer: '锁屏密码输入界面（Bouncer）：当前展示与安全状态',
  biometric: '生物识别（指纹 / 人脸）：当前认证状态与可选项',
  wmshell: 'WindowManagerShell：任务切换、分屏、自由窗口等窗口壳层状态',
  wmshelltransitions: '窗口动画/过渡（Transitions）：正在进行的转场与队列',
  teaches: '任务切换相关状态',
  doze: 'Doze / 低功耗模式：当前阶段与传感器状态',
  dream: '屏保（Dreams）：当前屏保与启动条件',
  ambientdisplay: '息屏显示（AOD）：点亮条件、显示策略',
  brightness: '亮度控制：当前亮度、自动亮度与传感器数据',
  privacy: '隐私指示器：摄像头 / 麦克风 / 位置访问中标志',
  accessibility: '无障碍：已开启的服务与当前手势状态',
  display: '显示相关状态：屏幕、刷新率、层级',
  romand: 'SystemUI 自定义调试段（ROM 厂商）',
  buffers: 'SystemUI 内部 LogBuffer 集合（NotifLog / QSLog 等日志环形缓冲）',
  dumpmanager: 'DumpManager：SystemUI 内所有实现 Dumpable 的模块清单',
  availableaffordancesondevice: '本机可用的锁屏快捷入口清单（括号里是界面显示名）',
  slotsselections: '锁屏快捷入口的槽位与当前选中项',
  // 下面这些段名来自 D:\ksdemo\PriSystemUI 的实际 dump 输出
  client: 'SystemUI 服务自己的 dump 客户端段：记录本次 dump 的开始时间',
  lightbarcontroller: '状态栏/导航栏图标配色控制器：appearance、深色图标、scrim 与 QS/Bouncer 状态',
  lightbarcontrollerimpl: 'LightBarControllerImpl：决定系统栏图标深浅的最终状态',
  lightbartransitionscontroller: '图标颜色过渡控制器：过渡是否延迟/挂起、待应用的暗色强度',
  statusbartransitionscontroller: '状态栏图标转场控制器：延迟/挂起的过渡与暗色强度',
  navigationbartransitionscontroller: '导航栏图标转场控制器：延迟/挂起的过渡与暗色强度',
  notificationpanelview: '下拉通知面板（Shade）：展开比例、高度、手势跟踪与触摸状态',
  notificationpanelviewcontroller: '下拉通知面板控制器：字段由 NotificationPanelViewController.dump() 打印',
  batterycontroller: '电池状态控制器：电量、充电状态、省电模式与回调数量',
  batterycontrollerimpl: 'BatteryControllerImpl：来自系统电池广播的当前状态',
  batterymeterview: '状态栏/QS 里的电池图标视图：绘制状态与百分比显示',
  insetcontroller: 'InsetsController：状态栏/导航栏/IME 的 insets、刘海、圆角与隐私指示器位置',
  viewroot: '窗口根 ViewRootImpl 的绘制与输入状态（框架层，非 SystemUI 自有类）',
  choreographer: 'Choreographer 帧调度状态：上一帧时间与是否安排了新一帧',
  themeoverlaycontroller: 'ThemeOverlayController：Monet 壁纸取色、配色方案与动态 overlay',
  notifpipeline: '通知流水线（NotifPipeline）：通知收集、分区、比较与构建列表的各个组件',
  notifcollection: '通知集合：当前通知条目、分组与过滤器',
  keyguardviewmediator: 'KeyguardViewMediator：锁屏是否 Dozing、设备交互态与唤醒解锁',
  falsingmanager: '误触检测（FalsingManager）：分类器、底座状态与手势阈值判定',
  imebackanimationcontroller: '输入法返回手势动画控制器：是否允许/正在进行 IME 隐藏动画',
  edebackgesturehandler: '边缘返回手势处理器：触摸阈值与手势启用状态',
  broadcastdispatcher: 'BroadcastDispatcher：SystemUI 内部广播分发器的接收者与类别注册',
  sysuicolorExtractor: 'SystemUI 颜色提取器：从壁纸/系统取出的颜色',
  fgsmanagercontrollerimpl: '前台服务通知管理器：正在运行的前台服务、计时与控制按钮',
  sharednotificationcontainerviewmodel: '共享通知容器 ViewModel：通知面板可用高度、内边距与显示状态',
  keyguardrootviewmodel: '锁屏根视图 ViewModel：AOD/锁屏元素的透明度与位移',
  seenotificationsinteractor: '已读通知状态：记录哪些通知已被用户看到',
  drawer: '抽屉/面板状态',
};

// 字段说明（key 统一按 normKey 规整后匹配）
const FIELD_DOC = {
  // AMS ServiceRecord 常见字段
  service: '服务记录头：组件名 / hash / 进程信息，本段以下的字段都属于这个服务',
  pid: '宿主进程的 Linux 进程号（PID）',
  uid: '应用的用户 ID（UID），决定权限与数据隔离',
  user: 'Android 多用户下的用户编号（userId）',
  proc: '服务所在的进程名',
  process: '服务所在的进程名',
  processname: '服务所在的进程名',
  packagename: '服务所属的应用包名',
  app: 'ProcessRecord：服务所在进程在 AMS 里的记录',
  intent: '启动/绑定该服务时使用的 Intent（动作、组件、标志位）',
  permission: '绑定或启动该服务要求的权限',
  baseactivity: '启动该服务的调用方 Activity 记录',
  callcount: '该服务被 start / bind 的累计调用次数',
  lastcalltime: '最近一次 start / bind 的时间',
  createdfromfg: '是否由前台调用创建（影响进程优先级）',
  started: '服务是否已通过 startService 启动',
  startrequested: '是否有待处理的启动请求',
  stopcalled: '是否收到过 stopService / stopSelf',
  isforeground: '服务是否以前台服务方式运行（有常驻通知）',
  foregroundservicetype: '前台服务的类型声明（如 location / mediaProjection）',
  connections: '客户端通过 bindService 建立的连接列表',
  connectioncount: '当前 bind 连接数',
  clientcount: '当前绑定的客户端数量',
  clients: '绑定到该服务的客户端列表',
  client: '绑定到该服务的客户端记录',
  binder: '服务暴露给客户端的 Binder 对象',
  activesince: '服务变为活跃状态（有客户端/前台）的起始时间',
  lastactivity: '服务最近一次活跃的时间',
  restartcount: '服务异常退出后被重启的次数',
  crashcount: '服务所在进程崩溃次数',
  memfactor: 'AMS 计算进程adj时使用的内存因子',
  adj: '进程的 oom_adj，数值越小越不容易被系统杀死',
  oomadj: '进程的 oom_adj，数值越小越不容易被系统杀死',
  isdead: '服务所在进程是否已经死亡',
  hasautocreate: '服务是否配置了自动创建（如开机自启）',
  singleuser: '是否每个用户只运行一个实例',
  isolated: '是否运行在独立隔离进程',
  exported: '是否允许其它应用启动 / 绑定',
  // SystemUI 模块常见字段
  state: '模块当前状态（取值由对应类的 enum / 常量定义）',
  currentstate: '模块当前状态（取值由对应类的 enum / 常量定义）',
  status: '当前状态描述',
  enabled: '该能力 / 开关是否启用',
  visible: '界面当前是否可见',
  showing: '界面当前是否正在显示',
  shown: '是否已经显示过 / 当前是否显示',
  expanded: '面板是否处于展开状态',
  collapsed: '面板是否处于收起状态',
  pulsing: '是否处于脉冲（AOD 亮起一下）状态',
  occluded: '是否被其它窗口遮挡',
  capacity: '槽位（slot）可容纳的快捷入口数量',
  isempty: '槽位是否为空（没有选中任何快捷入口）',
  slotsselections: '各槽位当前选中的快捷入口；empty 表示该槽位未选',
  affordance: '一个锁屏快捷入口（config + label + icon）',
  selection: '当前选中的快捷入口项',
  slot: '快捷入口的槽位（如 bottom_start / bottom_end）',
  log: 'SystemUI 内部调试日志缓冲区，记录近期事件（时间戳 + 事件）',
  logbuffer: 'SystemUI 内部环形日志缓冲区',
  size: '缓冲区当前记录条数',
  maxsize: '缓冲区容量上限',
  buffer: '日志缓冲区内容',
  timestamp: '事件发生的时间戳（设备本地时钟）',
  time: '事件发生的时间（设备本地时钟）',
  elapsedrealtime: '从设备开机到事件发生经过的毫秒数',
  reason: '触发该事件 / 状态变化的原因',
  cause: '触发该状态变化的原因',
  count: '累计发生次数',
  total: '总数',
  index: '在集合 / 列表中的序号',
  id: '标识符：用于定位某条记录或实例',
  value: '当前取值',
  name: '名称 / 组件名',
  component: 'Android 组件名（包名/类名）',
  class: '实现该功能的类名',
  userid: 'Android 多用户下的用户编号',
  displayid: '显示屏 ID（多屏设备）',
  window: '窗口对象 / 窗口状态',
  token: 'Binder 令牌：系统内部用来唯一标识一个窗口/会话',
  stack: '任务栈 / 窗口层级信息',
  task: '任务（Task）记录',
  activity: 'Activity 记录',
  package: '应用包名',
  flag: '标志位，通常是按位组合的整数',
  flags: '标志位组合（按位或的整数）',
  mode: '当前工作模式',
  type: '类型 / 分类',
  level: '等级 / 层级',
  priority: '优先级',
  duration: '持续时间（毫秒）',
  delay: '延迟时间（毫秒）',
  timeout: '超时时间（毫秒）',
  animate: '是否带动画',
  animation: '动画状态 / 动画对象',
  transition: '窗口 / 界面转场',
  listener: '注册的状态监听器',
  listeners: '已注册的监听器列表',
  callback: '监听器回调对象',
  registered: '是否已注册',
  request: '当前请求 / 请求来源',
  result: '处理结果',
  error: '错误信息（为空表示正常）',
  warning: '警告信息',
  secure: '是否处于安全锁屏状态（需要密码/指纹才能解锁）',
  canunlock: '当前是否允许解锁',
  unlocked: '是否已解锁',
  authenticated: '是否已通过身份认证',
  biometricsize: '已录入的生物特征数量',
  strength: '认证强度等级',
  sensor: '传感器状态 / 传感器类型',
  proximity: '距离传感器状态（贴耳/远离）',
  light: '光线传感器读数（lux）',
  brightnessvalue: '当前屏幕亮度值',
  autobrightness: '是否开启自动亮度',
  nightmode: '是否开启护眼/夜间模式',
  docked: '设备是否处于底座状态',
  charging: '是否正在充电',
  powerstate: '电源 / 休眠状态',
  dozestate: 'Doze 低功耗阶段',
  screenstate: '屏幕状态（ON / OFF）',
  wakelock: '唤醒锁（阻止系统休眠）',
  notification: '通知记录 / 通知状态',
  notifications: '当前通知列表',
  key: '通知的 key（包名 + id + tag 的唯一标识）',
  bucket: '通知重要性分桶（决定提示方式）',
  importance: '通知重要性等级',
  channel: '通知渠道 id',
  group: '通知分组 key',
  rank: '通知排序名次',
  posttime: '通知发布时间',
  removeReason: '通知被移除的原因',
  qs: '快捷设置（Quick Settings）面板',
  tile: '快捷设置磁贴',
  tiles: '磁贴列表',
  tileSpec: '磁贴的规格字符串（对应某个 Tile 服务）',
  activeTiles: '当前已添加到面板的磁贴',

  /* ==== 以下由 D:\ksdemo\PriSystemUI 源码推理（括号里是依据的文件行号） ==== */
  // LightBarControllerImpl / LightBarTransitionsController
  navigationlight: '导航栏图标最终是否用深色；light 指浅色背景，true=图标被染深（LightBarControllerImpl.java:99）',
  haslightnavigationbar: '系统 flag 是否请求浅色导航栏，尚未叠加 scrim 透明度（LightBarControllerImpl.java:107）',
  forcedarkforscrim: '忽略浅色请求、强制导航栏图标变深的开关（scrim 背景偏暗时，LightBarControllerImpl.java:113）',
  forcelightforscrim: '忽略浅色请求、强制导航栏图标变浅的开关（LightBarControllerImpl.java:118）',
  qscustomizing: '快捷设置面板是否处于编辑/自定义磁贴状态',
  qsexpanded: '快捷设置面板（QS/QQS）是否展开（LightBarControllerImpl.java:121）',
  bouncervisible: '锁屏密码输入界面（Bouncer）是否正在显示（LightBarControllerImpl.java:122）',
  globalactionsvisible: '电源菜单 / 全局动作对话框是否显示（LightBarControllerImpl.java:123）',
  directreplying: '是否正在通知里直接输入回复（会影响导航栏配色，LightBarControllerImpl.java:125）',
  navbarmacolorbyime: '导航栏颜色是否交给输入法控制（LightBarControllerImpl.java:126）',
  navbarcolormanagedbyime: '导航栏颜色是否交给输入法控制（LightBarControllerImpl.java:126）',
  volumepanelvisible: '音量面板是否显示',
  statusbarmode: '状态栏当前 bar 模式（常规/全屏等，LightBarControllerImpl.java:472）',
  navigationbarmode: '导航栏当前 bar 模式（常规/手势/全屏等）',
  appearance: 'SystemBar appearance 标志位：浅色图标、遮挡等，按位组合（LightBarControllerImpl.java:459）',
  transitiondeferring: '图标颜色过渡是否正在延迟执行（等窗口转场结束，LightBarTransitionsController.java:114）',
  transitionpending: '是否有待处理的图标颜色过渡（LightBarTransitionsController.java:117）',
  tintchangepending: '是否有待处理的图标染色变化（LightBarTransitionsController.java:118）',
  pendingdarkintensity: '排队等待应用的暗色强度 0.0~1.0，1=图标最深（LightBarTransitionsController.java:120）',
  darkintensity: '当前图标暗色强度：0=浅色图标，1=深色图标',
  nextdarkintensity: '下一个目标暗色强度（动画终点）',
  arenavigationbuttonforcedvisible: '导航按钮是否被强制显示（LightBarControllerImpl.java:352）',
  mlastsetscrimstate: '最近一次 scrim 状态计算的日志（LightBarControllerImpl.java:486）',
  lastsetscrimstate: '最近一次 scrim 状态计算的日志（LightBarControllerImpl.java:486）',
  recentcalculationlogs: '最近几次图标配色重新计算的现场日志',
  // BatteryControllerImpl / BatteryMeterView
  hasreceivedbattery: '是否已收到过电池状态广播（BatteryControllerImpl.java:174）',
  level: '当前电量百分比 0~100（BatteryControllerImpl.java:176）',
  pluggedin: '是否插着电源（USB / 无线充电，BatteryControllerImpl.java:178）',
  charging: '是否正在充电（BatteryControllerImpl.java:180）',
  charged: '是否已充满（BatteryControllerImpl.java:182）',
  isbatterydefender: '是否开启充电保护 / 电池健康限制（BatteryControllerImpl.java:184）',
  isincompatiblecharging: '充电器或协议不兼容，可能导致不充电/慢充（BatteryControllerImpl.java:186）',
  powersave: '是否处于省电模式（BatteryControllerImpl.java:188）',
  stateunknown: '电池状态未知，尚未读到有效广播（BatteryControllerImpl.java:190）',
  batterystateunknown: '电池状态未知，图标显示占位/问号（BatteryMeterView.java:98）',
  unifiedbatterystate: '统一电池绘制状态：level / showPercent / color / attribution（BatteryMeterView.java:110）',
  textcolor: '电池百分比文字的颜色（ARGB）',
  batterymeterview: '状态栏/QS 里的电池图标视图，location 表示它所在区域（HOME/QS/KEYGUARD）',
  callbacks: '注册的状态变化回调列表；size 是回调个数（BatteryControllerImpl.java:192）',
  drawablegetpowersave: '电池绘制对象报告的省电模式状态',
  'drawable.getpowersave': '电池绘制对象报告的省电模式状态',
  drawablegetcharging: '电池绘制对象报告的充电状态',
  'drawable.getcharging': '电池绘制对象报告的充电状态',
  drawablegetdisplayshield: '电池绘制对象报告的充电盾（电池保护）状态',
  'drawable.getdisplayshield': '电池绘制对象报告的充电盾（电池保护）状态',
  'callbacks.size': '注册的状态变化回调数量',
  // NotificationPanelViewController / Shade
  expandedfraction: '面板展开比例：0.0=收起，1.0=完全展开（NotificationPanelViewController.java:3465）',
  expandedheight: '面板当前展开高度（px，NotificationPanelViewController.java:3466）',
  expansiondragdownamountpx: '本次下拉手势累计滑动像素（NotificationPanelViewController.java:3467）',
  expanding: '面板是否正在展开动画中（NotificationPanelViewController.java:3468）',
  barstate: 'StatusBarState：0=SHADE（下拉面板），1=KEYGUARD（锁屏），2=SHADE_LOCKED',
  downx: '按下事件的 X 坐标（px）',
  downy: '按下事件的 Y 坐标（px）',
  downtime: '按下事件的时间戳',
  bouncershowing: '锁屏密码输入界面是否显示',
  collapsedondown: '手指按下时面板是否处于收起状态（NotificationPanelViewController.java:3457）',
  displayleftinset: '屏幕左侧系统 inset（刘海/曲面屏留白，NotificationPanelViewController.java:3458）',
  displayrightinset: '屏幕右侧系统 inset（NotificationPanelViewController.java:3459）',
  displaytopinset: '屏幕顶部系统 inset（状态栏占位，NotificationPanelViewController.java:3460）',
  isflinging: '面板是否正在惯性滑动 fling（NotificationPanelViewController.java:3486）',
  isfullwidth: '面板是否全宽显示（平板/分屏时可能为 false，NotificationPanelViewController.java:3487）',
  overexpansion: '超过最大展开高度的过度拉动距离，松手会回弹（NotificationPanelViewController.java:3500）',
  slopmultiplier: '触摸判定阈值 slop 的倍率（NotificationPanelViewController.java:3508）',
  statusbarminheight: '状态栏最小高度（px，NotificationPanelViewController.java:3511）',
  touchabovefalsingthreshold: '触摸已越过误触判定阈值，true 表示认为是真实手势（NotificationPanelViewController.java:3512）',
  trackingpointer: '正在跟踪的触摸指针 id，-1 表示没有（NotificationPanelViewController.java:3517）',
  gestureexclusionrect: '系统手势区域排除矩形：该区域内不让系统返回手势接管（NotificationPanelViewController.java:3444）',
  isclosing: '面板是否正在关闭',
  istracking: '是否正在跟踪手指（手势进行中）',
  ispanelexpanded: '通知面板是否已展开',
  interpolatedarkamount: '面板展开与锁屏之间的插值进度',
  // Keyguard / Doze
  dozing: '是否处于 Doze（息屏显示 AOD）状态（KeyguardViewMediator.java:443）',
  deviceinteractive: '设备是否处于交互态：屏幕亮且可操作（KeyguardViewMediator.java:539）',
  wakeandunlocking: '是否正在点亮屏幕并解锁（生物识别唤醒，KeyguardViewMediator.java:506）',
  strongauthflags: '强认证标志位：指出需要哪种解锁方式（密码/生物识别）',
  ispresent: '当前对象是否存在/在场（如 AOD 通知是否存在）',
  // Insets / ViewRoot / Choreographer
  insetstate: 'InsetsState：状态栏、导航栏、IME 等系统窗口 insets 的总状态',
  displaycutout: '屏幕挖孔 / 刘海区域描述',
  displayframe: '显示屏的逻辑坐标矩形',
  displayshape: '屏幕形状描述（圆角半径、挖孔位置）',
  roundedcorners: '屏幕四角圆角信息（位置与半径）',
  roundedcornerframe: '圆角对应的矩形区域',
  privacyindicatorbounds: '隐私指示器（摄像头/麦克风在用标志）的屏幕位置',
  ispredictivebackimehideinprogress: '是否正在执行“返回手势时隐藏输入法”的预测动画',
  added: 'ViewRoot 是否已添加到窗口管理器',
  attachinfo: 'View 附着到窗口时的上下文信息（WindowManager 传入）',
  haswindowfocus: '窗口是否持有焦点',
  intouchmode: '设备是否处于触摸模式（触摸代替方向键）',
  windowvisibility: '窗口可见性：0=VISIBLE，4=INVISIBLE，8=GONE',
  stopped: 'Activity/窗口是否已停止',
  removed: '窗口是否已被移除',
  traversalscheduled: '是否已安排一次绘制遍历（Choreographer 帧调度）',
  pendinginputeventcount: '等待处理的输入事件数量',
  lastframetime: '上一帧时间（括号里是距今多久）',
  choreographer: '帧调度器：负责按 vsync 安排绘制与动画',
  // Theme / Monet
  monetenabled: '是否启用 Monet 动态配色（Android 12+ 从壁纸取色，ThemeOverlayController.java:143）',
  colorscheme: '当前配色方案：亮/暗 + 主题风格 + 对比度（ThemeOverlayController.java:154）',
  mainwallpapercolor: '从壁纸提取的主色（ThemeOverlayController.java:158）',
  contrast: '系统对比度设置值（ThemeOverlayController.java:160）',
  themestyle: '主题风格枚举，如 TONAL_SPOT（ThemeOverlayController.java:164）',
  accentoverlay: 'Monet 生成的 FabricatedOverlay：强调色资源（ThemeOverlayController.java:166/693）',
  neutraloverlay: 'Monet 生成的 FabricatedOverlay：中性色资源（ThemeOverlayController.java:168/696）',
  dynamicoverlay: 'Monet 生成的 FabricatedOverlay：动态色与固定色资源（ThemeOverlayController.java:170/699）',
  systemcolors: '系统颜色到实际色值的映射表',
  needsoverlaycreation: '是否需要重新创建 Monet overlay',
  deferredthemeevaluation: '是否把主题计算推迟到后头执行',
  // Falsing / gesture
  classifierenabled: '误触分类器是否启用（1=启用，0=关闭）',
  isdocked: '设备是否放在底座上（影响误触与手势判定）',
  touchslop: '判定为滑动所需的最小像素距离（系统 ViewConfiguration 值）',
  dragdownamount: '下拉手势累计移动量',
  // NotifPipeline / notifications
  comparator: '通知排序比较器：决定通知在列表里的先后顺序',
  sectioner: '通知分区器：把通知归到 TopOngoing / Alerting 等 section',
  headercontroller: '通知分区头（section header）的控制器',
  buildlistener: '通知列表构建过程中的监听回调',
  notifsection: '通知分组/分区对象，决定通知在下拉面板里的归类',
  section: '通知所属的分区（如 TopOngoing / Silent）',
  filter: '当前使用的通知过滤器（如锁屏通知过滤策略）',
  // FGS / media / misc
  starttime: '前台服务通知开始计时的时间点（括号里是已经运行多久）',
  starttimeandidentifiers: '前台服务通知的开始时间与标识符列表',
  uicontrol: '前台服务管理器的界面控制按钮状态（HIDE_BUTTON 等）',
  userpackage: '前台服务通知所属的用户与包名',
  activeviews: '当前活跃的通知视图数量',
  availableheight: '通知容器可用高度（px）',
  bottompadding: '容器底部内边距（px）',
  contentheight: '内容实际高度（px）',
  bounds: '容器的屏幕矩形范围',
  alpha: '透明度：0.0=全透明，1.0=不透明',
  translationx: 'X 方向平移量（px）',
  translationy: 'Y 方向平移量（px）',
  rotation: '旋转角度',
  scale: '缩放比例',

  // 第二轮：按 dump 里仍高频出现的字段继续补（同一份源码）
  visibility: '可见性：visible=可见，invisible=不可见但占位，gone=不占位',
  isenabled: '该能力 / 服务是否启用（true=启用）',
  ismonetenabled: '是否启用 Monet 动态配色（ThemeOverlayController.java:143）',
  isdreaming: '是否处于屏保（Dreams）状态',
  isambientmode: '是否处于环境显示（Ambient Mode）状态',
  isuserinteracting: '用户当前是否正在与界面交互',
  isadjustpan: '输入法弹出时是否采用平移(pan)而不是调整窗口大小',
  isbackanimationallowed: '是否允许返回手势预测动画',
  ishideanimationinprogress: '输入法隐藏动画是否正在进行',
  isprecommitanimationinprogress: '提交前动画（pre-commit）是否正在进行',
  ispredictivebackimehideinprogress: '返回手势隐藏输入法的预测动画是否进行中',
  acceptcolorevents: '是否接受壁纸颜色变化事件（ThemeOverlayController）',
  appearanceregions: '各显示区域的 appearance 标志（浅色图标/遮挡）',
  configurationbaseddimensions: '依据屏幕配置（尺寸/密度/折叠态）计算出的尺寸参数',
  getlockscreendisplayconfig: '当前使用的锁屏显示配置编号',
  expandedremoteinputheight: '展开态远程输入（通知内直接回复）区域高度',
  bubblesenabledforuser: '当前用户是否允许通知气泡（Bubbles）',
  hasbottom: '圆角是否包含下方（RoundedCornerResDelegate）',
  hastop: '圆角是否包含上方（RoundedCornerResDelegate）',
  batterylevel: '系统报告的电量百分比（PowerUI）',
  invalidcharger: '充电器是否无效/不兼容（PowerUI 的维护状态）',
  framescheduled: '是否已安排下一帧绘制（Choreographer）',
  fingerprintlockedout: '指纹是否因连续失败被锁定',
  bootcompleted: '系统是否已经完成开机广播（BOOT_COMPLETED）',
  deferwindowlayoutparams: '是否延迟更新窗口布局参数',
  mediacontroller: '当前媒体会话控制器（NotificationMediaManager）',
  mediametadata: '当前媒体元数据（标题/作者/专辑）',
  medianotificationkey: '当前媒体通知的 key（用于定位那条通知）',
  navbarmode: '导航栏模式枚举（三键/手势等）',
  lastprogress: '动画/手势的最近进度值 0.0~1.0',
  keyguardmaxrefreshrate: '锁屏界面请求的最大刷新率，-1 表示未指定',
  keyguardpreferredrefreshrate: '锁屏界面偏好的刷新率，-1 表示未指定',
  insetstate: 'InsetsState：系统窗口 insets 总状态（状态栏/导航栏/IME）',
  lifetimeextender: '通知生命周期延长器：保持远程输入等通知活跃',
  broadcastflow: '广播流：把系统广播转成 Flow 供 SystemUI 内部订阅',
  seenotifications: '已看过的通知集合（key 列表）',
  activeviews: '当前活跃的通知/视图数量',
  uicontrolstate: '前台服务管理器的界面控制状态（HIDE_BUTTON 等）'
};

function guessExplain(name, value) {
  const k = String(name == null ? '' : name).trim();
  const v = String(value == null ? '' : value).trim();
  const n = normKey(k);
  if (/^(bottom|top)_(start|end)$/i.test(k)) return { text: '锁屏快捷入口的槽位：值为该槽位当前选中的入口；capacity 是槽位容量，empty 表示未选', known: true };
  if (/^\w+ \("[^"]+"\)$/.test(k)) return { text: '可用项：括号里是该入口在界面上显示的文字', known: true };
  if (FIELD_DOC[k.toLowerCase()]) return { text: FIELD_DOC[k.toLowerCase()], known: true };
  if (FIELD_DOC[n]) return { text: FIELD_DOC[n], known: true };
  if (/^(true|false)$/i.test(v)) return { text: '布尔开关：true=是 / 已开启，false=否 / 未开启（具体含义看字段名）', known: false };
  if (/^-?\d+(\.\d+)?$/.test(v)) return { text: '数值：现场计数、编号或时间戳，具体含义看字段名', known: false };
  if (/count$/i.test(k)) return { text: '计数：该事件 / 对象累计发生的次数', known: false };
  if (/time|since|at$/i.test(k)) return { text: '时间：事件发生的时刻或持续时长（设备本地时钟）', known: false };
  if (/^(is|has|can|should|are)\b/i.test(k) || /^m(Is|Has|Can|Should|Are)/.test(k)) return { text: '布尔状态：是否……（true 表示满足）', known: false };
  if (/enabled|disabled/i.test(k)) return { text: '开关状态：该能力是否启用', known: false };
  if (/visible|showing|shown|hidden/i.test(k)) return { text: '显示状态：是否正在显示 / 可见', known: false };
  if (/log$/i.test(k)) return { text: 'SystemUI 内部调试日志缓冲区，记录近期事件', known: false };
  if (/state|status/i.test(k)) return { text: '当前状态值，取值由对应类的枚举 / 常量定义', known: false };
  if (/id$/i.test(k)) return { text: '标识符：用于定位某个实例或记录', known: false };
  if (/index|position/i.test(k)) return { text: '序号 / 位置：在集合中的下标', known: false };
  if (/list|items|records/i.test(k)) return { text: '列表：该模块当前持有的对象集合', known: false };
  if (/enabled|disabled/i.test(n)) return { text: '开关：该功能 / 标志是否启用（true=启用）', known: false };
  if (/visible|showing|shown|hidden/i.test(n)) return { text: '显示状态：对应界面 / 图标是否展示', known: false };
  if (/(height|width|length|inset|padding)$/.test(n)) return { text: '尺寸：像素值（px），结合所属模块判断是哪个方向', known: false };
  if (/color$/.test(n)) return { text: '颜色值：ARGB 整数或颜色名', known: false };
  if (/(fraction|progress|amount)$/.test(n)) return { text: '进度 / 比例：0.0~1.0 或归一化数值', known: false };
  if (/alpha$/.test(n)) return { text: '透明度：0.0=全透明，1.0=不透明', known: false };
  if (/(mode|type|style)$/.test(n)) return { text: '模式 / 类型枚举：具体取值看所属模块的常量定义', known: false };
  if (/(bounds|rect|region|frame)$/.test(n)) return { text: '矩形区域：屏幕坐标 [left, top][right, bottom]', known: false };
  if (/(callbacks?|listeners?)$/.test(n)) return { text: '回调 / 监听器列表：size 表示注册数量', known: false };
  if (/(controller|manager|repository|coordinator|interactor)$/.test(n)) return { text: '对象引用：某个控制器 / 管理器实例，具体状态看它自己的 dump 段', known: false };
  if (/^m[A-Z]/.test(k)) return { text: 'SystemUI 内部状态字段（m 前缀成员）：结合所属模块名看源码中的声明与 dump()', known: false };
  return { text: '未收录说明：设备现场输出，按原始字段名理解（结合所属模块名 / 源码 dump() 看）', known: false };
}

function lead(line) {
  return ((line || '').match(/^[ \t]*/) || [''])[0].replace(/\t/g, '  ').length;
}

function sectionDesc(title) {
  const base = title.replace(/\s+state$/i, '');
  const key = normKey(base);
  if (SECTION_DOC[key]) return SECTION_DOC[key];
  if (SECTION_DOC[normKey(title)]) return SECTION_DOC[normKey(title)];
  if (/\s+state$/i.test(title)) return `${base} 模块的当前状态（字段含义见源码 dump()）`;
  return `SystemUI 模块 ${title}：对应源码中该类的 dump() 输出`;
}

// SystemUI 的模块头是缩进的类名 + 冒号，下一行通常是同缩进的虚线分隔
function isModuleHeader(lines, i, indent, text) {
  if (!/:$/.test(text) || text.length > 80) return false;
  const next = lines[i + 1] || '';
  if (/^-{8,}$/.test(next.trim()) && lead(next) === indent) return true;
  if (indent > 6) return false;
  return /^[A-Z][A-Za-z0-9_.$]*(?:\s+state)?:$/i.test(text);
}

function parseDump(raw) {
  const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n');
  const sections = [{ title: '总览', desc: SECTION_DOC.sysuiservice, fields: [], module: false, top: '' }];
  const moduleMap = new Map(); // 模块名 -> 字段数（顶层类名 + 子状态名都收）
  let cur = sections[0];
  let curTop = null;
  let total = 0;
  let truncated = false;

  function bump(name, desc) {
    if (!name) return;
    const m = moduleMap.get(name) || { name, count: 0, desc: desc || sectionDesc(name) };
    m.count += 1;
    moduleMap.set(name, m);
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = lead(line);
    const text = line.trim();

    // 计时行和虚线分隔不是字段
    if (/^CRITICAL dump took\b/.test(text) || /^-{8,}$/.test(text)) continue;

    // 模块头：优先认缩进的类名头（KeyguardStateController: / LauncherProxyService state:）
    if (isModuleHeader(lines, i, indent, text)) {
      const title = text.replace(/:$/, '');
      const next = lines[i + 1] || '';
      // 后面跟同缩进虚线的是顶层类名（HotspotControllerImpl:），其后的 xxx state: 归到它下面
      if (/^-{8,}$/.test(next.trim()) && lead(next) === indent) curTop = { title, desc: sectionDesc(title) };
      cur = {
        title,
        desc: sectionDesc(title),
        fields: [],
        module: true,
        top: curTop ? curTop.title : title,
      };
      sections.push(cur);
      continue;
    }

    // 顶格段头：SERVICE / DUMP OF SERVICE / 词库登记的模块名
    const bare = text.replace(/:$/, '');
    const isSection =
      indent === 0 &&
      ( /^(SERVICE|DUMP OF SERVICE)\s/i.test(text) ||
        (/:$/.test(text) && text.length <= 80 && !/\s[:=]\s/.test(text)) ||
        !!SECTION_DOC[normKey(bare)] );
    if (isSection) {
      curTop = null;
      cur = { title: bare, desc: sectionDesc(bare), fields: [], module: false, top: '' };
      sections.push(cur);
      continue;
    }

    // 字段：按第一个 ": " 或 " = " / "=" 拆；拆不动就整行当字段名
    let name = text;
    let value = '';
    let kv = /^(.{1,120}?)\s*:\s+(.*)$/.exec(text);
    if (!kv) {
      // 只认「名字=值」这种短左边；bottom_end is empty (capacity = 1) 这类整行不当字段拆
      const eq = /^(.{1,120}?)\s*=\s*(.*)$/.exec(text);
      if (eq && !/[()]/.test(eq[1])) kv = eq;
    }
    if (kv && kv[1].trim() && !/^[-*]\s/.test(kv[1])) {
      name = kv[1].trim();
      value = kv[2].trim();
    }
    if (total >= MAX_FIELDS) {
      truncated = true;
      continue;
    }
    const ex = guessExplain(name, value);
    cur.fields.push({ name, value, indent, explain: ex.text, known: ex.known, raw: text });
    if (curTop) bump(curTop.title, curTop.desc);
    if (cur.title !== curTop?.title) bump(cur.title, cur.desc);
    total += 1;
  }
  const kept = sections.filter((s) => s.fields.length || s.title === '总览');
  const modules = [...moduleMap.values()].filter((m) => m.count > 0);
  return { sections: kept, modules, total, truncated, lines: lines.length };
}

function createDumpsys(deps) {
  const isLoopback = (deps && deps.isLoopback) || (() => true);
  const ensureAdb = (deps && deps.ensureAdb) || (async () => 'adb');
  const rootDir = (deps && deps.rootDir) || __dirname;

  async function capture(rawSerial) {
    const serial = safeSerial(rawSerial);
    const bin = await ensureAdb();
    const args = ['-s', serial, ...DUMP_ARGS];
    const r = await new Promise((resolve) => {
      execFile(
        bin,
        args,
        { windowsHide: true, maxBuffer: MAX_OUT, timeout: TIMEOUT_MS },
        (err, stdout, stderr) =>
          resolve({
            err,
            out: String(stdout || ''),
            errText: String(stderr || ''),
            timeout: !!(err && err.killed),
          })
      );
    });

    // dumpsys 常把提示写到 stderr，有正文就别因为提示而判失败
    if (!r.out.trim()) {
      const detail = (r.errText || (r.err && r.err.message) || '').trim();
      throw new Error(detail || (r.timeout ? '抓 dump 超时（40 秒）' : 'dump 输出为空：检查设备是否连接、SystemUI 是否在运行'));
    }

    const raw = r.out.replace(/\r\n?/g, '\n');
    const tempFile = path.join(os.tmpdir(), 'sysui_dump.txt');
    fs.writeFileSync(tempFile, raw, 'utf8');
    const dir = path.join(rootDir, 'outputs', 'dumps');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `sysui_dump_${serial.replace(/[^\w.-]/g, '_')}_${stamp()}.txt`);
    fs.writeFileSync(file, raw, 'utf8');

    const parsed = parseDump(raw);
    return {
      ok: true,
      serial,
      at: Date.now(),
      cmd: `adb ${args.join(' ')}`,
      tempFile,
      file,
      bytes: Buffer.byteLength(raw, 'utf8'),
      lines: parsed.lines,
      fields: parsed.total,
      truncated: parsed.truncated,
      sections: parsed.sections,
      modules: parsed.modules,
      raw: raw.slice(0, MAX_RAW_RETURN),
      rawTruncated: raw.length > MAX_RAW_RETURN,
      warning: r.out.trim() ? r.errText.trim().slice(-300) : '',
    };
  }

  async function handle(action, ctx) {
    if (!isLoopback(ctx.req)) throw new Error('抓 SystemUI dump 只能在本机上操作');
    const body = ctx.body || {};
    switch (action) {
      case 'dumpsys-capture':
        return capture(body.serial);
      default:
        throw new Error('未知接口');
    }
  }

  return { handle, capture };
}

module.exports = { createDumpsys, parseDump, guessExplain };
// prize add by yanliang 20261118-end

# 点灯 2.0 原版画布与迁入版组件映射

对照基线为旧 App 原始模板与新版 `a8882405` 加已交补丁（表内行号按集成版 `cf9c3dde`，文末另列开关标题补丁）。范围是迁入后选择「原版」的画布。**能显示、能编辑、能导出、能控制是四件事**。下文的「保留」指可继续读取或显示，「转换」指归并别名、限制格式或改变数据来源，「仅显示」「占位」均不表示原动作可用。本表为源码核对，离线样例不代表实机或云端验收。

## 查表路径

| 缩写 | 源码位置 |
|---|---|
| L | 旧 `6APP/blinker-app-master/src/app/device/layouter2/`。表内 `button.ts` 等简写代表 `widgets/widget-button/widget-button.ts`，HTML 同目录。tab、map 文件名另带 `.component`。D 指旧 `src/app/view/dashboard/`。 |
| A | 本仓 `src/app/device/layouter2/`，提供复用的外观组件。 |
| I | 本仓 `src/app/device/imported-layout/`，下文无前缀的新文件均在此目录。T、H 分别指 `original-tile.ts`、`original-tile.html`。 |
| W / F / B | I 下的 `original-widget-values.ts`、`original-editor-fields.ts`、`original-binding.ts`。字段名后数字范围按原槽号展开，首个图标和颜色没有数字后缀。 |

旧调色板列出 13 种组件。另有已注释的选项卡入口，但旧模板能渲染 `tab`。以下逐一列出这 14 个分支，另列 Dashboard 滑块与兼容占位。见 L `widgets/config.ts:12–44`、`widgets/parentDynamic.component.html:1–17`。

**渲染入口**　 A 的 `widgets/parentDynamic.component.html:1–106` 是通用组件入口，仍有独立地图、选项卡和视频组件。迁入后的实际链路是 I `imported-layout.html:151–152` → `original-board.html:3–13` → H。只有按钮、文字、数值、滑块、输入复用 A 的展示组件，传入的是 T 组装的 `display`（T:6–10,277–288）。例如 A `widgets/widget-tab/widget-tab.component.ts:22–94` 仍按旧别名顺序取值，原版画布实际走 H:147–155 的五槽逻辑。

## 读入、显示与保存

| 输入 | 迁入行为 | 核对位置 |
|---|---|---|
| `version/config/dashboard/actions/triggers` | **转换**。迁入读 `layouter/dashboard/elements`，可从数组、内层对象或 `config.layouter` 取布局，直接 `dashboard` 优先，内层皮肤覆盖外层。粘贴另走 JSON 或 ZIPSON，只接数组或含 `dashboard` 的对象。导出固定 `2.0.0`，`actions/triggers` 为空，`speech` 不进编辑字段。 | L `layouter2.ts:55–71`，I `imported-document.ts:247–281`、`original-layout-paste.ts:71–128`、`original-config-export.ts:86–96` |
| `type/key/x/y/cols/rows/layerIndex` | **保留或补位**。旧 8 列、最多 20 行。新 8 列、最多 200 行及 200 块，图层 0/1/2 默认 1。显式重叠保留，缺坐标按层补位。粘贴拒绝显式坏坐标。缺类型但有键的迁入项按未知占位处理，粘贴要求非空类型。 | L `layouter2.ts:131–149`，I `imported-document.ts:94–96,172–243`、`original-board.ts:42–54`、`original-layout-paste.ts:101–116` |
| `lstyle/bg` | **转换**。样式序号 `tex` 0–6、`btn` 0–4、其余 0–5，越界显示 0，各控件只消费自身分支。背景 0 普通、1 半透、2 透明、3 圆形。缺省文字透明，其余普通，显式 0 优先。编辑器中调试无背景选择。 | L `widgets/config.ts:46–135`，I `imported-document.ts:166–170,209–212`、`original-board.html:7–10`，T:272–282，F:105–117 |
| `config.headerColor/headerStyle/background.img/isFull` | **转换**。默认读取及可移植导出只留包内图。标题底色透明，有图且未指定 light 时取 dark，无图取 light。全屏要求有图且 `isFull===true`。编辑器可单独确认合规 HTTPS 域名背景，该入口不扩展到图片控件。 | L `layouter2.ts:55–64`，I `imported-document.ts:30–78`、`original-config-export.ts:86–92` |
| `t0/t1`、单位、图标、颜色 | 旧控件对每个候选键依次查设备与配置，均缺失再换键。新画布按配置标准名优先，空串、0、false 都不会触发别名回填。主标题缺省依次回退到键名、「未命名组件」，显式空串保留。一般为 `t0 ← tex ← text`、`t1 ← tex1`、`ico ← icon`、`clr ← col ← color`、`uni ← unit`。按钮导入、选项卡和图表例外见下表。图标允许限定类名，显式空串清图标。颜色接 3/6 位十六进制或 RGB 整数，0 是黑色。 | L `button.ts:22–56`、`text.ts:18–45`，W:14–46,60–81，T:23–39,197–209 |
| 实时值和可写性 | **转换**。按原始键精确唯一匹配，隐藏、重名、角色或类型不符均不绑定。旧 `rt` 汇总控件键。新版按端点的周期声明给只读属性补样本。编辑、等待回执或未启用时不能发命令。仅 `btn/ran/inp/col` 能进入可写判定，仍需权限、声明和参数校验。 | L `layouter2.ts:374–379`、B:14–65，I `original-board.ts:163–165`、`original-board.html:3–13`，T:235–252 |

## 逐控件核对

| 类型 | 旧版输入与行为 | 迁入版的可见结果与限制 | 旧 L / 新 I 依据 |
|---|---|---|---|
| `btn` 按键 | 主标题依次读 `tex/t0/text`，`ico/icon`、`clr/col/color`，状态可为设备字符串或 `swi/switch`。模板文字只取主标题，样式 3、4 不画正文。旧动作含长按、抬起、点击、开关及 `cus/custom`。 | **转换**。导入时若 `tex` 是文本、数值或布尔，写入副本 `t0` 并移除 `tex`，之后编辑以 `t0` 为准。仅 `mode=1` 且开态才取自定义 `t1/tex1`；默认标题例外见下。未绑定预览可用 `swi/switch`，已绑定但缺布尔读数显示未知。0 对应无参数动作，1 写布尔反值。2 仅提示保留原指令，不能下发自定义负载，不发旧长按序列。 | `button.ts:22–56,105–128`、`button.html:3–19` / `imported-document.ts:200–208`、W:14–32、F:36–41、`original-widget-editor.component.html:117–119`、T:221–241,326–330、H:8–19、B:32–38 |
| `tex` 文字 | `tex/t0`、`tex1/t1`、`ico/icon`、`size`、`clr/col/color` 逐键取值。 | **保留并转换**。配置先取 `t0/t1`。静态空标题保留，0 显示为 0。实时 0 或 false 替换主标题，实时空串通常回到静态标题；样式 6 在可读且主副标题相同时缺读数显示 —。第二行只在样式 2/3/6 显示，4 隐正文。字号去 px 后限 8–72、缺省 14，编辑可选 `align=left/center/right`。 | `text.ts:18–45`、`text.html:2–20` / F:42–45、W:60–63、T:197–209,274–286、H:35–50 |
| `num` 数值 | `tex/t0`、图标、颜色、`val/value`、`uni/unit`、`max`。缺值为 0，小数向下截至两位。 | **转换**。当前读数优先，缺失再读 `val/value`，空串或全缺显示 —，数值 0 保留。单位空串不回填，可读字段可补缺单位。安全范围内的小数用 `toFixed(2)` 舍入，BigInt 和可解析的超安全整数文本保留原数字。2–5 为仪表，`min/max` 均缺才尝试声明刻度。保留布尔 `rt` 设置，不据此伪造采样。 | `number.ts:21–55` / T:264–294,315–319、H:52–62、A `widgets/widget-number/widget-number.ts:13–19,54–56`、`original-range.ts:24–31`、F:51–64 |
| `ran` 滑块 | 读 `t0/val/min/max/clr`；还有 `ico/swi/mode/cus` 取值器。旧滑动事件直接送数值。 | **转换**。读标题、颜色、`val/value`、`min/max/step`、`uni/unit`，保留布尔 `rt`；上述额外取值器不产生动作。可写范围与设备刻度取交集，拖动只预览，提交校验后才发送。有单位时读数可保留超出最后刻度的实际值，滑钮仍受限。 | `range.ts:19–71,97–100`、`range.html:7–16` / F:51–64、`original-range.ts:23–49`、T:304–310,348–357、H:74–97 |
| `sli` Dashboard 滑块 | 旧 Dashboard 单独传入 `clr/dir/tex`。 | **仅显示**。读 `t0/tex`、`clr`、`dir=x/y`、`min/max`。只取实时值，保存的 26 不冒充当前读数，无读数显示 —。导出把已编辑的 `t0` 同步到 `tex`。 | D `dashboard.html:26`、`widgets/slider/slider.component.html:3` / F:46–50、T:262–271、H:63–73、B:39,47–50、`original-config-export.ts:79–81` |
| `inp` 输入 | 有两行文本、图标与颜色取值器，点击打开输入弹窗，表单本身的 `send()` 为空。 | **转换**。`inputMode=text` 或缺省用主标题作提示，拒空白提交；`number` 用主标题和 `min/max/step`，校验后发送数值。文本 ` 0 ` 保留两侧空格。不以副标题、图标驱动输入。 | `input.ts:20–43,67–79`、`input.html:4–10` / F:93–98、T:359–378、H:98–117、B:41、A `widgets/widget-input/widget-input.html:5–6` |
| `col` 颜色 | `t0`、设备色值，旧上报和发送用 `[R,G,B,亮度]`。 | **转换**。读 `val`、颜色别名和 `brightness`。渲染函数也能拆数组前三通道、第四项亮度限 0–255，但正常字段绑定只认 0–16777215 整数。样式 0/1 亮度条仅展示，选色只发 RGB 整数（`#102030` 发 1056816，亮度不参与）。 | `color.ts:20–35,104–106` / T:253–261,381–384、H:118–132、F:65–67、B:40,58 |
| `joy` 摇杆 | `key` 发送坐标对，松手回 `[128,128]`。 | **仅显示**。保留底图与摇杆，不采集手势、不发送复位值。 | `joystick.html:1–7`、`joystick.ts:72–89` / H:133–140、B:36–44 |
| `tim` 定时 | `timing` 入口，按 `device.data.timer` 是否为 `000` 显色，非演示可进入定时页。 | **仅显示**。`t0` 缺省「定时任务」，样式 1 显示文字。按 `swi/switch` 或传入状态显色，可识别三位二进制串。画布不绑定定时端点、不跳转。 | `timer.ts:14–34`、`timer.html:1–3` / T:204,223–229、H:141–146、B:36–44、F:99–101 |
| `deb` 调试 | 旧 `DebugService.dataList[deviceName]` 消息列表，可清空；编辑器有 `mode=0/1` 收发或接收选项。 | **只读快照**。只列未放在其他组件、非隐藏、唯一、可读不可写的属性标量。字符串 `debug` 优先显示原文，其他按键值分行，保留 0、false、大整数，最多显示 4096 字符。未进入端点列表的上报不显示，模式设置不切换实际收发，不发指令。 | `debug.ts:17–46`、`debug.html:5–8`、L `widget-editor/widget-editor.html:207–220` / `original-board.ts:14–40`、`original-board.html:11`、T:210–212、H:3–7、F:78–80 |
| `cha` 图表 | `key0…2/t0…2/clr,clr1,clr2/sty,sty1,sty2`，实时 `val/date` 与时、日、周。 | **转换**。按原槽读 `series[i].key/label/color`，前三槽平铺字段优先，空键跳过，不借通用标题别名。直读最多 16 槽，编辑 3 槽；粘贴或导出超过 3 槽会拒绝。样式字符串可保留，绘图不按旧 `sty*` 切换。历史按显式选择、可用通道和字段匹配读取。 | `chart.ts:26–48,56–125` / T:69–86、H:1–2、F:68–77、`original-history.ts:93–105,129–153`、`original-layout-paste.ts:31–42`、`original-config-export.ts:29–41` |
| `tab` 选项卡 | `tex,t0`、`tex1…4,t1…4` 旧别名优先；图标 `ico/icon` 与各自 1–4，`clr/col`、五位 `val`。按图标显示，点按翻转对应位并发送。 | **仅显示**。新标题 `t0…4` 优先，缺失才读 `tex/tex1…4`，图标优先 `ico/ico1…4` 再 `icon/icon1…4`。有图标或文字就显示；原位字符串字符为 1 才选中，空槽不移位。例如 `tex2=侧,t2=空串,icon2=太阳图标,tex4=尾,val=00100` 显示选中的无标题图标和未选中的「尾」。可改标题和图标，不能点选下发。 | `tab.component.ts:21–102,114–131`、`tab.component.html:8–27` / W:27–41、T:214–220、H:147–155、F:90–92 |
| `map` 地图 | 旧读设备 `config.position.location[0/1]` 和 `address`，有缺省经纬度，弹窗标题取 `customName`。 | **占位**。标题、位置与尺寸可显示，原版画布不取地图坐标、不画标记。 | `map.component.ts:24–40,81–117` / T:17–21,201–202、H:157–165 |
| `vid` 视频 | `url/str/mode` 控制流地址、mjpg 或 hls、自动或手动播放。 | **占位**。编辑器可见保留项，可选流类型及 HLS 模式。草稿仅保留模式和允许的流类型，不复制地址，不启动播放器。 | `video.ts:24–42,62–92` / F:81–84、`original-draft.ts:44–69`、H:157–165 |
| `img` 图片 | `list[img].url`，默认 5 槽，点击发送当前下标。 | **受限显示**。直读仅当前槽，索引 0–19，只显示包内图，仅支持 `assets/img/` 下的 `headerbg.jpg`、`bg/1…5.jpg`、`bg/f1…f5.jpg`，缺图占位。编辑、粘贴和导出限 0–4，空串清除，草稿空槽标记 null 表示沿用原项。无下标命令。 | `image.ts:19–28,64–66` / `imported-document.ts:30–34`、T:51–58、H:157–165、F:85–89、`original-draft.ts:70–100`、`original-config-export.ts:55–62` |
| `wea/air` 与未知类型 | 旧 14 个模板分支中没有天气和空气质量。 | **占位**。新版通用清单有天气、空气，原版工具栏过滤两者，不自动取数据。未知项只显示标题和提示。 | L `widgets/parentDynamic.component.html:1–17` / A `widgets/config.ts:18–34`、I `imported-layout.ts:32–38`、T:17–21,201–202、H:157–165 |

## 同一配置在不同入口的区别

| 入口 | 实际保留范围和依据 |
|---|---|
| 原版工具栏 | 使用 A `widgets/config.ts:18–52` 的列表，去掉天气和空气，插入定时。已有地图、选项卡可以读，不作为新增入口。新建调试、视频、定时分别固定键 `debug/video/timing` 并限制同类型重复添加。新建按钮显式清空 `t1`，新建文字仍给两行默认值。见 I `imported-layout.ts:32–38,244–248,678–695`、`original-editor-styles.ts:7–20`。 |
| 原件与草稿 | `entriesOf` 浅复制原件。已有槽仅保存允许编辑的变化，重开时合并原件，保留其它原始属性。粘贴项没有原件，直接走编辑投影。常规字段取字符串和有限数值，另处理 `rt/dir/str/img/list`、图表和选项卡。旧读数、开关状态、指令内容、外部媒体地址不随粘贴项恢复。见 `original-draft.ts:42–112,119–133,170–187`。 |
| 配置页与粘贴 | 设置页导出已保存画布，归并显示别名，保留合规标题中的 `//`，清理链接，编码后再解析检查。粘贴限 262144 个 UTF-16 码元，预览和原始 JSON 分开。导入的旧背景确认失败保留当前选择。手动填地址另走 HTTP(S) 校验。见 `imported-layout.ts:181–188`、W:4–10、`original-config-export.ts:43–96`、`original-layout-paste.ts:71–128`、`original-background-picker.component.ts:66–83,100–114,130–135`。 |
| 离线预览 | 本仓 `src/app/core/services/legacy-layout-preview.ts:8–15,34–59,203–204` 限 12 份、长度上限 256×1024，按显示字段投影，`tab.tex2…4/icon1…4` 转正名。不会保存 `val/swi/series/list` 等原始数据。设备页预览传空端点；正常页从 `snapshot.endpoints` 取字段，只给符合条件的属性覆写读数。见 `src/app/device/v2/device-v2.page.html:106–112`、同名 TS:375–379、B:14–21。 |
| 原版 AI 预览 | 只按本地能力生成 `btn`、`ran`、`inp`、`num`、`tex`。可读文字优先显示，纯可写文字才考虑输入框。开关不设置 `t1`；文字读数样式 6 故意将同一标题填在两行，实时值替换第一行。范围与单位来自本地。见 `original-ai-layout.ts:20–51,113–134`、`original-ai-export.ts:93–132`。 |

## 按钮默认“文本2”的显示边界

1. **原件和配置核对**。L `widgets/config.ts:30–32`、`layouter2.ts:71` 与 A `widgets/config.ts:39` 给旧按钮填了 `t1`。旧模板只用 `t0`。迁入的显示过滤只作用于画布和编辑字段，标准 `btn` 的默认第二行不会盖住主标题。导出用未过滤的字段，解析后的 JSON 也保留原值，因此仍可在配置中看到“文本2”。见 W:14–32、T:15,230–234、`original-widget-editor.component.ts:17,175–176`、`original-config-export.ts:43–52`、`original-layout-paste.component.ts:64–69,147–154`。
2. **正常文字组件**。新增 `tex` 后选择 2、3、6 双行样式，保留默认第二行即可显示“文本2”。这是可编辑文字，不能在全局删除。见 `imported-layout.ts:689–691`、H:35–48。
3. **开关标题修复**。原件直接读入下列 `layout.data`，无本地覆盖时，未绑定的开关可从 `swi` 取开态。修复前，末尾空格导致默认“文本2”盖住「照明」。修复后显示「照明」，仍不可控。粘贴入口会移除 `swi`，不能用粘贴替代该回归（`original-layout-paste.component.ts:8–12`、`original-draft.ts:44–56,109–112`）。

```json
{"dashboard":[{"type":"btn ","key":"lamp","mode":1,"swi":"on","t0":"照明","t1":"文本2","x":0,"y":0,"cols":2,"rows":2,"lstyle":0}]}
```

I `imported-layout.ts:339–347` → `imported-document.ts:184–208` → `original-draft.ts:104–105` 保留原类型。T:23–25,197 按去除两端空白后的类型绘制，W:19–22 现在也只在显示时去掉类型两端空白。B:26–44 仍按精确类型绑定。T:205,221–234 与 H:8–22 用同一标题显示按钮文字和无障碍名称。

对于精确 `btn`，即使 `swi` 为 off，绑定的实时布尔值 true 也能选中开态标题。W 对 `t1` 或缺省时的 `tex1` 只过滤整串默认占位，新增识别其两端的 U+200C。原始数据、显式空串的优先级、「文本2号灯已开启」等自定义标题及文字组件第二行均保留。未核实现场资料是否包含这两类异常字符。

**回归入口**　`original-tile.spec.ts:290–313` 从原件解析、端点匹配走到画布文字、无障碍名称和可用状态，`:261–288` 覆盖 ZIPSON、自定义标题及普通文字。另见 `original-layout-paste.component.spec.ts:79–87,220–240` 的空标题、0 和开关状态，`original-board.spec.ts:14–27` 的未摆放只读属性及 `original-config-export.spec.ts:64–80` 的稀疏槽位导出。

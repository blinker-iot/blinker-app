# Android WebView 80 定向构建

红米 8A 的旧内核不能解析主线默认构建中的静态初始化块、私有方法和逻辑赋值运算符。Angular 22 会警告 Chrome 80 超出官方支持范围，当前构建器仍能将它转换为 esbuild 目标。用已安装的锁文件依赖在应用根目录运行以下命令。

~~~sh
node tools/build-webview80.mjs --check-targets
node tools/build-webview80.mjs --configuration production,local-device
~~~

第一条检查实际目标是否为 chrome80.0，并确认不会进入无目标的二次分块优化。第二条使用项目的 local-device 环境。仅指定 production 即为生产环境候选。构建不会安装、同步原生工程或发布到设备。

- 确认运行成功并核对 dist/webview80-candidate/webview80-syntax-audit.json。只有同级 browser 目录内的静态文件属于此候选。语法审计针对上述三类已复现的故障，不能替代页面运行测试。
- 所有旧内核中间文件放在 dist/webview80-stage。该命令固定输出路径，不能覆盖正常的 www、device-template/dist、dist/custom-panel 和 public/custom-panel-runtime。普通构建不会选择这套配置。
- 设备模板和自定义面板在独立文档中启动。它们分别加载自己的兼容代码。自定义面板沿用内置面板的像素测量规则，仅在不支持容器单位的旧环境启用。
- 编辑页使用锁定版本和源文件摘要的 @dnd-kit/dom 0.5.0。旧构建在内存里适配拖动定位，生成独立模块，不修改已安装依赖。只有缺少原生动画枚举的内核使用静态几何检测。无法确认测量稳定时取消手势，保留编辑功能。上游升级后须先复核变更和回归用例，不能只替换摘要。
- 旧环境默认以主应用配置中选择的服务为准。手机投递另需确认原生通道、签名、当前版本及目标包的启动通知，不能将未核验候选直接当作 OTA。

## 公司 Android 内测包

公司内测包默认兼容 WebView 80。需要同步到 Android 工程时，在应用根目录运行

~~~sh
pnpm run sync:cloud-phone-qa
~~~

这条命令先运行 `pnpm run build:cloud-phone-qa`。只需生成网页资源时，可以单独运行后者。构建复用同一套拖动模块、设备模板、自定义面板和主应用编译流程，仍使用公司环境与测试手机的屏幕保护入口。无需额外运行 `prebuild`。不要与其他使用 `dist/webview80-stage` 的构建并行执行。

构建脚本只对 `production,cloud-phone-qa` 接受 `--cloud-phone-sync`。该选项使用 Angular 项目配置输出 `www/index.html`，并将最终语法审计报告写到 `dist/webview80-stage/cloud-phone-syntax-audit.json`。任一步失败都会阻止后续的原生同步。同步命令不会安装 APK 或向手机推送更新。

需要独立检查兼容包且保留现有 `www` 时，使用下列命令。它仍输出 `dist/webview80-candidate/browser`。正式发布和 `build:cloud-beta` 的构建流程保持原样。

~~~sh
node tools/build-webview80.mjs --configuration production,cloud-phone-qa
~~~

## 复核

~~~sh
node --test tools/webview80-compat.test.mjs
node --test tools/webview80-dnd-real80.test.mjs tools/webview80-startup-real80.test.mjs
~~~

第二条需预先设置 WEBVIEW80_RUNTIME_CHECK 和 WEBVIEW80_DRIVER，分别指向受控的 Chromium 80 运行时校验模块（导出 assertRuntime 并返回 executable）和配套 puppeteer-core。缺少它们时两项浏览器测试会明确跳过。运行时校验后使用独立无头浏览器，拦截请求，检查本地静态应用登录页、设备模板、自定义面板和真实指针拖动。测试不要求登录，也不能证明实机已升级。

## 三台实验机投递前核对

以下是 2026-12-16 本机留存的同签名 APK、已验签红米 Web 包和上次验收记录的比对。它们用于选择兼容版本，不代表手机当前在线或授权投递。开始前复查原生 App.getInfo、CapacitorUpdater.current、getPluginVersion、isAutoUpdateEnabled、getNextBundle 和 list。发现另一个待切换包、设备身份不一致或未完成的操作时先查清原任务。

| 实验机 | 应用标识 | 原生版本码 | 更新器基线 | 上次验收的 Web | 业务网关 |
| --- | --- | --- | --- | --- | --- |
| OPPO PGEM10 | iot.diandeng.tech.lab195 | 2026120801 | 3.0.22 | 3.0.23 | http://192.168.0.195:17000 |
| 荣耀 LSA-AN00 | iot.diandeng.tech.lab195 | 2026120503 | 3.0.18 | 3.0.19 | http://192.168.0.195:17000 |
| Redmi 8A | iot.diandeng.tech.debug | 2026110601 | 3.0.0 | 3.0.84 | http://192.168.1.154:17000 |

三份安装包使用 Android 的 http://localhost WebView 源。红米 APK 顶层 appId 与更新插件的 appId 不同，按安装包标识和插件实际回报核对。三份包都有 CapacitorUpdater 方法，原生 SDK npm 版本 8.53.0 中 Android 的 PLUGIN_VERSION 为 8.52.1。服务端按后者及应用、设备、平台、原生码、基线和当前 Web 精确匹配。旧壳均已启用 atBackground，Web 端不要并行启动另一轮自动更新。

### 保留账号所属环境

1. 业务 authority 必须核对协议、主机、端口和区域。保留原 WebView 源、包名、签名与实际 service-region，不将登录态从本地迁移到公司或另一测试网关。旧版和新版共用安全存储的会话槽。早期会话可能没有 authority 和 region，单靠新版对已有字段的比较无法保证隔离。投递前先验证构建的最终有效配置，不读取或导出账号、会话内容和设备密钥。无法证明相同时，用隔离的空白浏览器环境验证，停止向有存量账号的原壳投递。
2. 上面的 production,local-device 显式配置使用 https://127.0.0.1:17000。它仅用于离线回归，和表内三个业务地址都不匹配。需要按目标单独配置编译期环境，禁止覆盖已编译脚本中的地址或启动后改写业务网关。Redmi 的 3.0.84 先展开 local 配置再覆盖地址，不能凭搜索到的首个 URL 选包。
3. 三机原 Web 均使用空 consoleWebBaseUrl，保留原有的屏幕保护、功能开关和 LAN、BLE 优先策略。OPPO 还有注册目录及 BLE 诊断开关，单独核对后再组包。不要因 lab195 包名相同就把两机的业务资源互换。
4. http://192.168.0.195:17002/updates 只用于实验机检查签名更新。OPPO 和荣耀的原生配置已固定该地址。红米原生地址仍在旧网段，3.0.84 启动时针对该包名与版本码调用 setUpdateUrl，在本进程中恢复更新入口。后续红米包需保留这一限定行为，或先验收更正地址的原生版本。新的发布壳默认关闭自动更新，显式配置 HTTPS 更新端点和验签公钥才开启。不要放宽发布壳的 HTTPS 限制来复用实验机地址。
5. Web OTA 只能更新网页。核对原生方法、网络信任、版本推进、签名和出错后的恢复路径。包内只由应用启动流程在可交互页稳定渲染后调用 notifyAppReady。在 30 秒原生窗口内复核 current 的包标识和 success、页面版本、下一包及冷启动状态。索引页面加载、下载成功、或 Settings 页面打开都不足以确认成功。

### 旧壳能力和可用退路

| 差异 | 实际退路和验收边界 |
| --- | --- |
| 红米 WiFiProv 缺少附近热点发现、取消方法和 softApNearbyDiscovery 能力标志 | nearby-softap.ts 要求 Android 且能力明确为 true 才显示扫描。手填热点名入口独立保留。扫描失败也会提示手动填写。不要把手动输入记成自动发现成功。 |
| OPPO 和荣耀 Geolocation 支持 getCurrentPosition，缺少 cancelCurrentPosition | phone-location.service.ts 接住旧版桥接的异步拒绝。在 12 秒等待期满或离开页面后丢弃迟到结果，定位仍未返回时可在地图上手动选点。只有原生调用自行结束才允许再次请求。前端停止等待不能证明底层已取消。 |
| 三份 APK 的 DEX 有 BlinkerBleScan、BlinkerLocalWebSocket，未找到 BlinkerBc5Checkpoint 和 BlinkerWiFiProvAllocation | 不能通过 Web 打开依赖未安装原生能力的试点或密封首装。功能扩展须先验证同签名原生壳。插件已列名也不足以证明某个新增方法可用。 |

无写入的首轮检查可在断网隔离环境内完成登录页聚焦、模板首屏、天气组件挂载和指针排序。手机实际触控、原生桥接、后台恢复仍需在对应设备上单独验证，检查期间保留原账号和已验收版本。

## 原机 QA 构建

仅在已核对上表对应壳和业务环境时使用。普通构建与原有 WebView 80 命令都不会启用这些配置。按需逐条执行，三者复用 dist/webview80-stage，不能并行构建。

~~~sh
node tools/build-webview80.mjs --configuration production,phone-qa-redmi
node tools/build-webview80.mjs --configuration production,phone-qa-honor
node tools/build-webview80.mjs --configuration production,phone-qa-oppo
~~~

构建使用 production 优化，业务配置单独替换。各版本仅使用 dist/phone-qa 下对应机型的 browser 目录。输出不包含原生包，命令不会发布、上传或启动更新。若构建或校验失败，请勿采用目录中遗留的任何产物。

| 配置 | environment.production | 业务地址 | 注册目录和配网阶段诊断 |
| --- | --- | --- | --- |
| redmi | false | http://192.168.1.154:17000 | 关闭 |
| honor | true | http://192.168.0.195:17000 | 关闭 |
| oppo | true | http://192.168.0.195:17000 | 分别显式开启，仅原生 Android 专属入口 |

三机保留空 consoleWebBaseUrl 和本地部署功能，沿用 service-region 已存选择。合法选项为 China、Global、Development，缺失或无效时使用 China。不会指定或改写账号区域。设备局域网、优先 BLE 引导、试点重置与密封首装均关闭。三机均未选择 typedBleTaskCarrier。旧荣耀与 OPPO 的 taskSnapshotDeviceIds 仅用于旧版云任务快照优化，新版读取目录与记录，不复制旧设备列表。OPPO 的 labOppoRegistrationDirectory 与 labOppoBleAttemptDiagnostics 相互独立。原包诊断标志和 URL 参数不能开启这两个选项。发布前必须确认配套业务入口与原生能力已就绪。

QA 入口在启动主应用前异步请求屏幕保护，与登录和更新确认独立。用户设定 burnin=off 或已有的 blinker.burnin-guard 关闭选项仍有效。空闲 60 秒后遮屏，唤醒的首次点击不操作设备。页面隐藏或失焦时停止计时，恢复可见或重新获得焦点后从头计时。labOtaEnabled 仅保留实验配置标识。原生更新地址、签名和成功确认仍需按前文核对，尤其要保留红米的精确更新入口。

~~~sh
node --test tools/phone-qa.test.mjs tools/webview80-compat.test.mjs
node node_modules/@angular/cli/bin/ng.js test app --watch=false --include=src/compat/lab-screen-guard.spec.ts
node tools/verify-phone-qa.mjs redmi
~~~

最后一条可换为 honor 或 oppo。它会从编译脚本语法树检查环境字段，按相对路径排序并输出 browser 文件树 SHA-256。摘要输入为每个文件小写 SHA-256、两个空格、以斜杠分隔的相对路径和 LF 的 UTF-8 拼接。构建流程也会运行此检查。旧内核离线运行测试另设 WEBVIEW80_QA_PHONE 为对应小写机型后运行 tools/webview80-startup-real80.test.mjs，运行时路径按上文设置。测试使用独立浏览器，验证登录页、已有区域保留、屏幕保护暂停恢复、模板和面板，无法证明真机已更新。

## 荣耀单设备蓝牙定时构建

仅用于本地四槽定时测试。独立配置为 `production,phone-qa-honor-timer`，网关沿用荣耀测试环境。普通荣耀、OPPO、红米配置不会读取或接受这个绑定。此入口只生成和核验网页资源，不分配 OTA 版本、签名、投递或操作设备。

先核对当前测试账号、本人持有的纯蓝牙逻辑卡、固件可定时功能数和网关授权模式。云卡编号、串口号和 MAC 均不能代替纯蓝牙卡号。把以下**合成样例**替换为已核对的测试数据，存为仓库外单行紧凑 UTF-8 JSON。不要加入密码、令牌、设备密钥或配对材料。账号和设备标识会进入构建文件，仅在本地保留，不提交。

```json
{"contract":"admin-ble-tasks/3","sealed":true,"bindings":[{"authority":"http://192.168.0.195:17000","accountId":"synthetic-owner","deviceId":"ble_AgICAgICAgICAgICAgICAg","authorityOperation":1,"snapshotBudget":{"maxTargets":2,"maxRecords":4}}]}
```

- 将进程环境变量 `BLINKER_HONOR_TIMER_PROFILE` 指向已核对文件的绝对路径。`BLINKER_HONOR_TIMER_SHA256` 填核对时锁定的文件 SHA-256，使用小写十六进制。换文件或更改内容后须重新核对，不在构建中自动接受新摘要。
- 卡号 `ble_` 之后须为十六字节标识的规范无填充 Base64URL 编码。构建与应用都拒绝全零标识和非规范编码。
- 只接收单一绑定和 `authorityOperation=1`。网关明确采用预热锚点时，才给这条绑定添加 `"offlineAnchor":"warm"`。目标上限、四个定时槽、三次固定读取及可选的一次元数据请求之和不得超过 32。运行时仍使用正常的凭据检查和逐操作授权。
- 只有在核对上述纯蓝牙卡对应的 ESP32 固件使用点灯 NimBLE 直连、接收队列至少四片且入队失败返回 ATT 错误后，才可在该绑定中增加 `"att20Pacing":"esp32-nimble-ack"` 并重新锁定文件摘要。默认省略。这个选项无法识别芯片或替代授权。旧广播、无应答写入、配网和普通控制继续使用原有发送间隔。详见 [BLE 定时小包传输说明](ROW13-NORMAL-BLE-TIMER-20261216.md)。
- 在 App 仓库执行 `node tools/build-webview80.mjs --configuration production,phone-qa-honor-timer`。构建复用荣耀环境，临时生成 Git 已忽略的 `src/environments/environment.tmp.honor-timer.ts`，退出时只清理本次生成且内容和文件身份均未改变的文件。遇到同名遗留文件时先检查归属。
- 输出位于 `dist/phone-qa/honor-timer`。在同一环境可用 `node tools/verify-phone-qa.mjs honor-timer` 复核最终 JS 中的精确绑定和文件树摘要。用合成配置通过构建只代表配置链可用。真机投递前需另行核对原生壳、上一安装版本、目标固件、网关状态及单机签名计划。

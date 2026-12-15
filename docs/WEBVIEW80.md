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

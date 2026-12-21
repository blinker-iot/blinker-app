# 点灯 Blinker App

当前主线面向 Device V2。App 不再建立 Legacy JSON/TLV 设备连接；设备实时通信统一使用账户级 MQTT-over-WebSocket、BBP/2 与 canonical CBOR。

## 当前边界

- 账户登录、设备管理、DeviceKey、分享和反馈：Gateway HTTP/JSON 管理面。
- 实时设备状态与控制：账户 MQTT JWT + BBP/2/CBOR。
- App 不使用设备登录凭据，不以设备身份登录 MQTT。
- 服务器根据账户身份与单设备 access grant 转发消息。
- 协议失败直接报错，不回退旧 JSON payload。

## 页面迁移策略

现有 Layouter、Customizer、组件、设置、图表、定时器和场景页面源码保留。当前 `/device/:id` 已通过统一 `DeviceUiPort` 接入 Manifest、State、Event 与 typed Command，并通过 PageLayout V1 渲染 Switch、Action Button、Slider、Text/数值基础控件；后续按相同端口和布局 schema 迁移现有页面。

Manifest 描述设备 endpoint 能力，PageLayout 描述 App 的组件、位置和样式。布局可由用户拖拽、Agent 生成或 App 自动生成；固件 Manifest fingerprint 变化时提示更新布局，并保留仍有效的 endpoint 绑定。

PageLayout V1 使用固定 8 列网格、五种基础组件与有限外观枚举。所有外部/Agent 草稿必须经过严格解析，不接受任意 JavaScript、CSS 或未知字段。当前默认布局只保存在页面内存中，服务端持久化尚未接入。

## 核心目录

```text
src/app/core/device-v2/          账户 MQTT channel 与页面 DeviceUiPort
                                PageLayout schema、校验与默认生成
src/app/core/protocol/device-v2 BBP/2、CBOR、session 与 store
src/app/core/services/          Device V2 管理/实时服务
src/app/device/v2/              当前 V2 核心设备页
src/app/device/layouter2/       保留的页面布局与组件实现
```

## 本地开发

新版 WiFiProv 的 Android 构建依赖补丁版 ESP 配网 SDK。首次准备时可在 App 根目录运行 `node tools/prepare-wifiprov-sdk.mjs --with-plugin`，再按下文构建插件。已有插件只需准备 SDK 时去掉 `--with-plugin`。如 Android Studio 在插件第 53 行停止，请看[版本对应的路径配置与同步步骤](docs/QZL-APP-20261218.md#android-studio-快速开始)。

维护者如需脱离现有node_modules交接Android候选，使用[六仓源码闭包与隔离重建](docs/APP_DEVICE_V2_SOURCE_HANDOFF.md)。保持五个相邻file插件，不复制本机生成的Android路径；源码/依赖构建与实际已安装APK分开验收。

App/页面模板仅使用 `pnpm-lock.yaml` 安装，版本固定为 packageManager 声明的 pnpm 11.19.0；不要在 App 根目录执行 npm install/ci 或重新生成 npm 锁。五个独立插件仍分别按其 npm 锁安装、显式构建，再安装 App。已有 npm run 脚本只执行任务，不解析依赖。

首次拉取或相邻插件源码变化后，先在五个插件目录**分别**执行 `npm ci --ignore-scripts`、`npm run build`，再执行下面的 App 命令。尤其 `capacitor-wifiprov` 的类型入口来自 `dist`，没有 `prepare`／`postinstall` 自动构建；App 的构建或 Capacitor sync 不能代替这一步。不要以旧 `dist` 掩盖新原生接口不匹配。当前必要源码及尚未提交的交付边界见[收口计划§11](../blinker-library/docs/DEVICE_V2_STANDARD_DELIVERY_AND_RULE_COEXISTENCE_PLAN.md#11-10收口后的最小修正与源码交付索引2026-10-31)。

```bash
pnpm install --frozen-lockfile --ignore-scripts
npm test -- --watch=false
npm run build
```

环境端点位于 `src/environments/`，在构建时选择，不在运行中切换或修改打包后的 JS：

- 普通 development、production 和 cloud-beta 构建默认开启消息中心。Android 登录后使用 ntfy 接收提醒，系统通知仍需用户授权。iOS 推送仅在 cloud-ios-qa 构建中启用。
- 云端受限内测：`pnpm run build:cloud-beta`，使用 `https://iot.yiyu.pro`；当前 Gateway 对接统一正式 Auth `https://api.yiyu.pro`，不是旧 `api-test.yysc.tech` 测试账号环境。App 仍经 Gateway 鉴权入口，不直接移植另一环境的 token／设备／Key／scope。该显式 beta 开放既有最小自动化及任务页面，须匹配服务器的 automation／单设备 Task 部署；普通 production／development 配置保持关闭。任务页面只允许所有者查询普通 WiFi 设备，实际准入名单、签发及容量仍由服务器和设备的新鲜结果确认，不代表所有设备均支持四槽。Direct、定向分享不因此开放；H1／H2和原控制沿用现有链路，权限与 CAS 不变。
- 浏览器本地：`ng build --configuration local`，使用 `environment.local.ts` 的 HTTP `127.0.0.1:17000`。
- Android USB 联调：`npm run build:local-device`，叠加 `environment.local-device.ts`，使用 HTTPS `127.0.0.1:17000`；随后执行原 Capacitor copy 和 Android debug 构建。需要匹配的本机 HTTPS proxy、ADB reverse 和仓外 `BLINKER_DEBUG_NETWORK_CONFIG_DIR` CA 配置，不关闭证书校验。默认仍 `deviceV2LanEnabled=false`。
- 生产：原 production 配置和 release 签名/信任链，不使用本地 authority 或 debug CA。

**常亮测试手机连接公司服时**，用 `pnpm run sync:cloud-phone-qa` 完成网页构建与 Android 同步，然后在 `android` 目录执行 `.\gradlew.bat assembleBeta`。这一入口复用云端 beta 的账号、网关和包名，闲置 60 秒显示黑底移动文字，轻触只唤醒一次。操作时不显示自动测试浮条。安装后在设备页静置并确认屏保出现，轻触后仍停在原页。

同一工作树共用 `www` 和 Android 资源目录。再次执行 `sync:cloud-beta` 会覆盖测试机屏保。切换到普通内测或正式发布前，请按目标版本重新构建并同步。

云端 beta Android 的正常源码入口（先按上方手册构建相邻插件并安装锁定依赖）：

```powershell
pnpm run sync:cloud-beta
cd android
.\gradlew.bat assembleBeta
```

该入口先构建 production Web＋cloud-beta 配置，再运行官方 `cap sync android` 生成原生注册表；不能以 `cap copy` 或手抄旧注册表替代。`beta` 使用独立包名 `tech.diandeng.iot.beta`／“Blinker 内测”、HTTPS WebView、禁止明文和本地 debug CA，仍为内部 debug 签名，不是商店 release。正式包名为 `tech.diandeng.iot`，普通调试包为 `tech.diandeng.iot.debug`；不得卸载旧包、清数据或复用另一 authority 的凭据来处理安装签名冲突。安装前另备份已有 beta 的账号和日志，并核对签名；本次源码入口的软件验证不等于新 APK 已编译／安装或真机验收。

`BLINKER_LOCAL_CLEARTEXT` 和 `BLINKER_DEBUG_NETWORK_CONFIG_DIR` 不得用于 beta。切回本机或普通包时，重新构建对应 Web 配置并执行正常 Capacitor sync，不混用共享的 `www`／原生 assets；本入口不自动安装、操作 ADB 或部署服务。

2026-09-15：上述 Android 构建入口已在保留数据安装的 debug APK 上验证实际 HTTPS authority、
原账号目录/账户 MQTT，以及 ESP32S3 BLE 属性/按钮/状态、App 冷启动和退出回收；打包后未修改 JS。
这不代表当前换网后的设备 MQTT、跨分片分享或生产 release 已通过。具体制品和边界见
[C4 执行记录](../blinker-library/docs/DEVICE_V2_C4_REPRODUCIBLE_DEPLOYMENT_PLAN.md)。

authority 同时参与本机凭据隔离；换服务地址不是只改一条 URL，不能复制另一 authority 的授权来绕过隔离。不要提交真实账户 token、DeviceKey、WiFi 密码、地图 key 或签名文件。

## 微信原生登录配置

在 Capacitor 同步前按目标包设置微信开放平台**移动应用**的公开 AppID。普通包默认使用 `capacitor.config.ts` 中的 AppID，可用 `BLINKER_WECHAT_APP_ID` 覆盖。云端内测包只读取 `BLINKER_BETA_WECHAT_APP_ID`。内测包未指定 AppID 时仍可构建，微信登录和需要微信绑定的流程将无法完成。内测同步还会核对 AppID 和 Android 插件注册表。

请核对该移动应用登记的包名、签名及服务端登录配置。内测 Android 包名为 `tech.diandeng.iot.beta`。修改后需要重新同步和打包，单独更新网页资源无法改变原生配置。AppSecret 仅由服务端保管。

## iOS 微信登录配置

1. 在[微信开放平台](https://open.weixin.qq.com/)的「管理中心 → 移动应用 → Blinker → 开发信息」核对 iOS 的 Bundle ID 为 `tech.diandeng.iot`。Universal Links 与 [Capacitor 配置](capacitor.config.ts)中的 `plugins.Wechat.universalLink` 均使用 `https://iot.yiyu.pro/wechat/`，保留末尾的斜杠。
2. 在 [Apple Developer 的 Identifiers](https://developer.apple.com/account/resources/identifiers/list/bundleId) 中核对该 App ID 的 App ID Prefix 并启用 Associated Domains。[Xcode 关联域](ios/App/App/App.entitlements)使用 `applinks:iot.yiyu.pro`。
3. 按 [Apple 关联域说明](https://developer.apple.com/documentation/xcode/supporting-associated-domains)，让 `https://iot.yiyu.pro/.well-known/apple-app-site-association` 直接返回 JSON，不重定向。文件中 `applinks.details` 的 `appIDs` 使用 `4NPGNG8Z23.tech.diandeng.iot`，`components` 的 `/` 匹配 `/wechat/*`。

微信移动应用 AppID 用于 `plugins.Wechat.appId` 和 iOS URL Scheme。AppSecret 只存放在服务端。修改配置后在 Mac 上执行 `pnpm exec cap sync ios` 并重新构建。

## 协议与服务文档

- 服务端 App 对接：[app-integration.md](../aily-blinker-services/docs/app-integration.md)
- 服务端 API：[API.md](../aily-blinker-services/docs/API.md)
- App Device V2 计划：[APP_DEVICE_V2_ONBOARDING_IMPLEMENTATION_PLAN.md](docs/APP_DEVICE_V2_ONBOARDING_IMPLEMENTATION_PLAN.md)

本软件使用 GPLv3 发布；商业使用请联系[点灯科技](https://diandeng.tech/)。

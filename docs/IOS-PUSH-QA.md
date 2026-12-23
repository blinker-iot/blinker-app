# iOS 公司测试服消息通知

仅供 iOS 开发签名、Apple sandbox 测试。使用与普通版相同的 Bundle ID `tech.diandeng.iot`，不加 `.beta`。请使用专用测试机，同标识的普通版和测试版不能并存。

## 先核对服务端主题

联调前确认网关和投递进程均已支持新版安装请求，采用 `APNS_ENVIRONMENT=sandbox`，且安装与投递均已开启。每套服务只配置一个 `APNS_TOPIC`，投递请求头 `apns-topic` 必须一致。Rust 网关 `4818c6d3` 的 `src/bin/gateway/messages/apns.rs` 只接受、发送旧主题。该版本仅改环境变量会导致 APNs 初始化失败。

客户端在首次启用、恢复和令牌更新时通过 `App.getInfo()` 核对原生应用标识，再注册通知。即使两款原生包使用相同的网页资源，`POST /api/v2/notification-installations` 仍按实际安装包区分。

| 原生应用标识 | 注册请求 | 网关所需主题 |
|---|---|---|
| `tech.diandeng.iot` | 附加 `"bundleId": "tech.diandeng.iot"` | `tech.diandeng.iot` |
| `iot.diandeng.tech` | 旧版兼容，省略 `bundleId` | `iot.diandeng.tech` |

其他应用标识、读取异常或 10 秒内未读到标识时，客户端停止本次注册，回到前台后重新核对。收到 HTTP 503 `NOTIFICATION_APNS_APP_MISMATCH` 时，请核对安装包和网关主题。客户端保留原安装编号与幂等键，配置一致且重试间隔结束后，回到前台可自动重试。站内消息仍可查看。

更换 Bundle ID 后使用新包重新登录，允许通知后自动注册安装。网关按团队、环境和主题区分安装记录，旧包的成功回执不能用于新包验收。

## 构建和签名

1. 在独立的 macOS 测试工作区准备 App 及仓库原有的相邻插件依赖。使用默认原生配置，保持 `BLINKER_APP_PROFILE`、本地明文开关和 OTA 发布变量未设置。确认 WebView 的原生日志关闭。
2. 在 App 根目录执行 `pnpm run prebuild` 准备设备模板和自定义面板，再执行 `node node_modules/@angular/cli/bin/ng.js build app --configuration production,cloud-ios-qa`。此专用构建将页面资源写到该工作区的 `www`，仅替换环境和通知服务模块。普通包、Android 内测和本地配置继续使用原来的通知路径。
3. 在同一工作区执行 `node node_modules/@capacitor/cli/bin/capacitor sync ios`。核对 `ios/App/App/public` 与本次构建相符，确认官方 `PushNotifications` 插件和安全存储插件已注册。不要使用 Android 的同步脚本。
4. 在 Xcode 单独复制一份测试构建配置及对应运行方案。仅为 App 目标的这份测试配置选择 `ios/App/PushQA.xcconfig`。复制时会带入目标级覆盖值，须将该配置的 `SWIFT_ACTIVE_COMPILATION_CONDITIONS` 和 `CODE_SIGN_ENTITLEMENTS` 设为继承。核对最终生效的编译条件含 `BLINKER_IOS_PUSH_QA`，权限文件为 `App/PushQA.entitlements`。普通 Debug 和 Release 保留 `App/App.entitlements`，仅包含关联域。
5. 使用与新 App ID 匹配、支持 Push Notifications 和 Associated Domains 的开发描述文件及开发签名。安装前检查签名产物，确认 `application-identifier` 为实际 App ID 前缀加 `.tech.diandeng.iot`、`aps-environment` 为 `development`，且 `com.apple.developer.associated-domains` 包含 `applinks:iot.yiyu.pro`。按 [iOS 微信登录配置](../readme.md#ios-微信登录配置) 核对关联域文件和微信回调路径。签名私钥、设备令牌与账号凭据不进入本仓库。

## 消息流程

- 首次登录成功且 App 在前台时，若系统尚未询问通知权限，弹出系统授权提示。允许后自动注册。拒绝后不再询问，在手机设置中开启通知并返回 App 后自动注册。消息中心只显示站内消息。
- 本机只持久化受账号、服务地址和区域限定的安装记录。原生令牌只用于向当前账号注册及更新。冷启动恢复原安装时重新验证。持续使用期间，上次确认满 24 小时后首次回到前台会重新确认，以保持服务端 30 天有效期。令牌变化及时更新，原安装编号和幂等键保持不变。自动确认不弹权限框，临时失败后 5 分钟内同令牌不重复自动提交。
- 推送中的 `sequence_id` 是站内消息 UUID，`installation_id` 是服务器安装 UUID。两个编号均需合法，且安装与当前已验证账号一致。前台收到后刷新站内消息。点击的详情由服务器按当前权限重新读取，通知携带的 URL、正文和操作指令均不用于导航。
- 主动退出先隔离旧事件并尝试撤销原安装，再退出账号。注销超时不阻塞登录退出，离线时无法证明服务器已撤销。异常切换身份时不借新账号删除旧账号记录。
- 如果收到 HTTP 409 `NOTIFICATION_APNS_TOKEN_IN_USE`，此令牌仍绑定另一有效安装。请先在原账号退出以撤销旧绑定，或等待旧绑定过期，再重新登录当前账号。App 保留冲突标记，重新打开也不会自动抢占。遇到安装已撤销或幂等键冲突等其他 409，原安装失效，需退出并重新登录后才能建立新安装。

## 验收

在测试机核对首次启用、拒绝后恢复、前台列表和未读数、后台横幅、系统锁屏、点击打开详情和冷启动点击。以同一站内消息编号的服务器回执与手机实际显示核对。分别检查换账号、退出、权限变化和服务端停用后的行为。手动启动后刷新列表不能证明系统通知已经到达。

在 App 根目录执行 `node --test tools/ios-push-qa.test.mjs` 离线检查普通版和测试版权限、应用标识及配置隔离。本地还可在隔离输出目录运行 Angular 构建与 `ios-push.service.spec.ts`、`ntfy.service.spec.ts`、消息中心用例和环境配置测试。上述检查不能证明 Xcode 签名、苹果实际投递或手机系统展示。

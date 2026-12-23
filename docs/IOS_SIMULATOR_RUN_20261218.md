# Blinker 3.0 模拟器测试记录

按 [Xcode 模拟器兼容性测试计划](IOS_COMPATIBILITY_TEST_PLAN.md) 执行。第二轮采用当前工作区快照，首轮以 `blinker-app 3.0@71751eb` 为基线。

## 第二轮业务验证

2026-12-18，在 Mac 上使用 Xcode 27.3、iOS 26.5 和 27.3、iPadOS 27.3。本轮重新构建了工作区中包含手机号登录的版本，同一时期登录页的文案和样式又发生变化，随后单独重建并补测了新版「邮箱登录」入口。下面的结果按测试条件列出，不累计进首轮的 25 项。

### 真实账号与发布版

- **B01 邮箱登录与会话通过。** 在独立的 `Blinker-QA-27.3`（iPhone 16 Pro）上，用户亲自用测试邮箱登录，确认能看到设备卡片。通过 `simctl launch --terminate-running-process` 重启 App，确认进程已更换且 10 秒后仍在运行。用户再次确认无需登录且卡片仍在。此项依据用户目视确认，不推断设备在线或实时订阅状态。未进行设备控制、迁入、刷写、账号注销或退出登录。
- **B12 旧版覆盖更新通过。** iOS 26.5 的 iPhone SE 三代先安装此前同 Bundle ID 的邮箱默认版，设置英文与深色主题。覆盖安装手机号默认版后，两项设置均保留，复核后已恢复简体中文和浅色。两个包均为模拟器构建，未验证商店分发升级。
- **新版登录页。** SE 三代与 iPad Pro 13 英寸 M5 均通过手机号、邮箱格式校验，输入方式切换清空验证码、保留手机号，修改手机号清空验证码。两台模拟器均能在未安装微信时切回邮箱并继续输入。SE 连续 5 次进出设备共享弹窗、侧滑返回且中途切换前后台成功。未发送真实短信，未验证第三方授权。
- **iPad 首帧观察。** 首次自动化在输入框已出现于控件树时截到一帧空白，随后输入正常。另做 3 次独立启动，各在计划的 2、5、10 秒取样，同一轮三张图一致，均为登录页。最终样式构建等待两秒后也正常。未复现持续白屏。iPad 的测试过程中出现 XCUITest 读取远程界面层级的警告，断言均完成，不能把测试耗时当作 App 响应时间。

### 离线模拟数据

在另一个 iOS 27.3 iPhone 16 Pro 模拟器使用独立标识 `tech.diandeng.iot.simqa`。临时构建以本地响应替代外部业务 API，沿用离线传感器样例。登录、导航、面板和原生插件均在实际模拟器内执行，未连接生产账号或真实开发板。下表的「通过」仅限列出的断言。

| 编号 | 观察结果 | 范围 |
| --- | --- | --- |
| B01 | 模拟账号重新打开后能看到原测试卡片 | 已复核，真实登录另见上文 |
| B02 | 设备、发现、工具、我的、区域管理、横屏设置页及前后台切换通过 | 未新增或删除区域 |
| B03 | 进入设备设置、在线趋势，刷新后正确显示无归档样本 | 未验证有数据曲线和实时 MQTT |
| B04 | 组件预览切换暗夜、自然主题，板载 LED 演示值从开变关，长按并退出参数页通过 | 未操作实物，未单测滑杆 |
| B05 | 两张卡片从颗粒物在前拖到室温在前，取消后恢复原序 | 未测试保存和嵌入式模板 |
| B06 | 蓝牙不可用有反馈，退出后可重新进入扫描页 | 英文提示见下文 |
| B07 | 扫描权限异常后可返回，清空默认热点名称后出现缺少名称提示 | 异常流程通过，实际配网仍有阻断风险 |
| B08 | HTTP 与 MQTT 选项切换、无效服务类型提示及回前台后的界面可操作 | 未启动真实 LAN 发现，未验证扫描中断 |
| B09 | BLE OTA、WiFi OTA 均打开系统文件选择器，取消后可返回 | 未上传或刷写 |
| B10 | Key 接入名称可输入，原点灯设备迁入表单可打开并返回 | 未提交创建或迁入 |
| B11 | 系统模拟坐标读回正确，拒绝定位后可手输经纬度，取消后未保存 | 未加载在线地图瓦片 |

首次试跑的部分失败来自模拟接口返回结构、控件类型、图标文本、预填热点名及键盘滚动。仅在临时测试目录调整了测试数据与脚本。模拟登录首次未在时限内识别到首页，下次启动已显示测试卡片，独立冷启动重测通过。没有将脚本首次失败直接归类为 App 缺陷。

### 建议优先处理

1. **高优先级，ESP32 配网。** 模拟器显示「配网所需权限尚未完整授权」。[App 判断](../src/app/tools/esp32-provision/esp32-provision.page.ts#L2730)要求 `nearbyWifi` 为 `granted`，而 [iOS 插件](../../capacitor-wifiprov/ios/Sources/WiFiProvPlugin/WiFiProvPlugin.swift#L560)固定给出 `prompt`。此前单独模拟已确认即使蓝牙和定位均允许，该条件也会拒绝 BLE 与 SoftAP。模拟器没有真实蓝牙，仍需单独验证实物。
2. **界面可读性。** 局域网发现页的 HTTP、HTTPS、MQTT、AirPlay 等名称在 iPhone 16 Pro 竖屏中间断行，输入无效类型后状态行还显示上一次选中的 MQTT。建议让短协议名保持一行并同步提示。
3. **中文反馈。** 蓝牙调试页直接展示 `BLE unsupported`。建议转为中文并说明当前环境不支持蓝牙。

### 证据与边界

- 首轮业务构建的 Web 主文件为 `main-VA3TWYZM.js`，登录页更新后的为 `main-JD2TJKYY.js`。真实账号登录及覆盖更新使用前者，后者补跑了 SE 和 iPad 的登录表单及微信回退。
- 在 Windows 上对隔离快照运行 33 个 Angular 测试文件，743 项通过，包括断线重连、重新订阅、旧请求隔离等逻辑。登录页更新后另跑 3 个文件共 48 项通过，含重复范围，不相加。真实网络中断、长期后台与实体设备链路未验收。
- Mac 证据位于上轮测试目录下 `round2-bvyxfj/`。发布版的 `liveui-bvyxfj`、`liveui-bvyxfjb` 和离线版的 `qa-ui-bvyxfj`、`qa-ui-bvyxfjb` 分别保存各次 Session.xcresult。真实登录机未使用自动录屏。读取界面时 simctl 曾意外在测试目录生成文件，经用户单独确认已删除并复核，不保留该设备截图。

## 首轮修复后结果

**微信插件保留，模拟器与真机架构的 Release 构建均已通过。** 在三台 iPhone 和一台 iPad 模拟器上，按设备和用例去重后共 25 项自动化检查通过。没有使用实体设备、开发证书或真实微信账号。

唯一的产品改动是将 [微信插件的 Package.swift](../../capacitor-wechat/Package.swift#L23) 中 OpenSDK 2.0.7 的 SHA-256 更新为下文实测值。下载地址、SDK 版本和 SwiftPM 校验机制均保留。腾讯官方文件在 Windows 和 Mac 上的摘要一致，两套二进制中均可核实 2.0.7 版本标记。修复也同步到 Mac 测试副本。没有发布插件或修改 CI 锁定的提交。

| 构建目标 | 验证结果 |
| --- | --- |
| App 原工程，Release，generic/platform=iOS | Xcode 返回 BUILD SUCCEEDED。产物为 iphoneos arm64，最低系统 15.0。使用 CODE_SIGNING_ALLOWED=NO，仅证明编译、链接与打包成功。 |
| SimulatorQA，Release，generic/platform=iOS Simulator | Xcode 返回 TEST BUILD SUCCEEDED。保留 20 个原生插件，两种产物的注册清单均含 WechatPlugin，可执行文件均含 WechatPlugin 和 WXApi。 |

| 编号 | 实测系统与机型 | 首次启动及两次重启到登录页可操作（秒） | 通过项 |
| --- | --- | --- | --- |
| M06 | iOS 26.5，iPhone 16 Pro | 4.21 / 2.94 / 2.96 | A01–A06 |
| M07 | iOS 27.3，iPhone 16 Pro | 4.73 / 3.61 / 3.62 | A01–A06 |
| M08 | iOS 27.3，iPhone 17 Pro Max | 5.43 / 3.87 / 3.99 | A01–A06 |
| T02 | iPadOS 27.3，iPad Pro 13 英寸 M5 | 5.58 / 3.73 / 3.90 | A01–A06、P01 |

时间从 XCUITest 调用 launch 到登录页设置入口可点击，包含自动化开销。测试前已验证安装和进程启动，表中为三次独立进程启动，不能用于估算实体设备性能。

- **A06 微信回退。** 四台设备点击微信登录后都精确匹配「未检测到微信，请安装微信或使用邮箱验证码登录。」。切后台再返回，邮箱框可正常输入。已核对截图，排除了插件缺失、超时或初始化异常提示误判为成功的情况。
- **A01、A02、A04。** 验证 WKWebView 启动、邮箱格式错误提示、验证码软键盘、切换横屏、分享弹窗的无效输入和侧滑返回。
- **A03、A05。** 第一轮脚本误点语言选项，系统打开链接确认框也阻止了初次验证。复测限定按钮和文本控件，并通过 XCUITest 的 open 接口打开无效分享链接和 GitHub 回调。确认重启后语言、深色主题保留，复原设置后链接仍返回登录页。两轮间未改业务代码。
- **P01。** iPad 四个方向均能操作设置页，分享弹窗旋转后保留输入，软键盘下可取消。未验证多窗口自由缩放。
- **证据。** 本轮 Mac 隔离目录为 `~/Library/Developer/blinker-ios-71751eb-20261218-ir0nnph`，首轮与复测结果分别保存在 `evidence/wx-编号/Run1.xcresult`、`evidence/wx2-编号/Run2.xcresult`。复测覆盖 A03、A05、A06 及 P01。此处仅统计自动化实际断言，未逐项验收全部手工观察点。

### 覆盖缺口

首轮未登录或执行 B 组，第二轮结果见上文。iOS 15–18 暂无运行结果。

### 恢复微信移动应用配置后的复测

从 `stao-new` 的 `80e8161` 恢复 [默认包的微信 AppID](../capacitor.config.ts#L50)，并将对应的 [URL Scheme](../ios/App/App/Info.plist#L14) 加入 iOS。原有的分享和 GitHub 回调不变，独立的 Android cloud-beta 包未继承这个 AppID。此次复测仍使用迁移前的包名 `iot.diandeng.tech`。

使用同一份 `71751eb` Web 资源重新构建，iOS 模拟器和未签名真机架构的 Release 包均已核对微信插件、AppID 及三条 URL Scheme。iPhone 16 Pro 的 iOS 26.5 和 27.3 分别复跑 A05、A06，4 项均通过，不重复计入前述 25 项。结果在本次 Mac 隔离目录的 `evidence/wxclient-M06/Client.xcresult` 和 `evidence/wxclient-M07/Client.xcresult`。

此阶段仅验证链接异常处理和未安装微信时的回退。关联域和站点验证见下文。AppSecret 仅留在服务端。

### 统一包名后的复测

正式包名和 iOS Bundle ID 已统一为 `tech.diandeng.iot`。在 `71751eb` 隔离基线上带入本次包名、微信配置和地图跳转来源变更，重新构建生产 Web 资源。iOS 模拟器与未签名真机架构的 Release 包均已核对 Bundle ID、Capacitor appId、微信插件和三条 URL Scheme。为避免旧包争用链接，分别在新建的 iOS 26.5 和 27.3 iPhone 16 Pro 模拟器安装新包，A05、A06 共 4 项通过。结果位于本轮 Mac 测试目录的 `evidence/new-id-M06/Client.xcresult` 和 `evidence/new-id-M07/Client.xcresult`。前述 25 项属于迁移前的测试结果。

Android 未签名 Release APK 已核实包名、MainActivity、文件提供器和微信回调入口。调试与内测包合并清单分别为 `tech.diandeng.iot.debug` 和 `tech.diandeng.iot.beta`。37 项 Android 单元测试通过，内测配置验证及 Java 编译通过。55 项工具测试中 52 项通过，3 项原有的 `ACCESS_SOURCE_API_SHAPE` 失败在改名前和 `71751eb` 的 API 源码上均可复现。

### 微信 Universal Link 配置复测

开放平台填写的链接为 `https://iot.yiyu.pro/wechat/`。已核对模拟器和未签名真机架构 Release 包中的插件配置。模拟器产物及其签名输入含 `applinks:iot.yiyu.pro`，iOS 26.5 和 27.3 各复跑 A05、A06，4 项通过，记录位于 `evidence/wechat-link-M06/Client.xcresult` 和 `evidence/wechat-link-M07/Client.xcresult`。这两项检查只覆盖无效链接和未安装微信时的回退。仍需确认 Apple Developer 已启用 Associated Domains、签名配置匹配，并验证真实微信授权。

2026-12-18 已在 `iot.yiyu.pro` 的 HTTPS 虚拟主机增加 AASA 精确路径。原配置已备份，`nginx -t` 通过后平滑重载。[源站](https://iot.yiyu.pro/.well-known/apple-app-site-association)和 [Apple CDN](https://app-site-association.cdn-apple.com/a/v1/iot.yiyu.pro) 均直接返回 HTTP 200 和相同的 JSON，仅关联 `4NPGNG8Z23.tech.diandeng.iot` 的 `/wechat/*`。Apple `swcutil verify` 确认 `/wechat/`、`/wechat/check` 匹配，`/other` 不匹配。直接在浏览器访问 `/wechat/` 仍为 404，本次未发布网页兜底。

## 修复前构建记录

首次构建在 SwiftPM 校验微信 OpenSDK 时被阻塞，该错误发生在选择真机或模拟器对应的框架之前。已经安装的 App 不会在运行时重新执行这项下载校验。

| 检查 | 证据与结论 |
| --- | --- |
| Mac 和 Xcode | Apple 芯片，macOS 27.0。通过 Mac App Store 安装 Xcode 27.3 (27C47)，首次启动检查通过。 |
| Web 构建 | 在独立目录构建设备模板、面板运行时和 Angular production 包，执行 Capacitor iOS 同步。首页、设备模板入口和面板运行时均已生成。 |
| 上传与依赖 | 仅传输 iOS 工程、Web 资源及 20 个插件的原生依赖，SwiftPM 本地路径按隔离目录调整。传输包 SHA-256 为 `2f9534146c7ebb64bed12c66aa6d931a2897b6da9052822fead70d376404da04`，两端一致。 |
| 测试工程 | 单独创建 SimulatorQA 工程和 XCUITest 目标，保留 App 原生逻辑。项目文件通过 plutil 检查，76 个 Swift 源文件通过语法解析。语法检查不覆盖编译、链接或运行。 |
| 依赖下载 | GitHub 完整历史下载发生超时和断连。使用公开来源缓存及 Apple SwiftProtobuf 1.44.0 官方标签的浅克隆，成功检出 6 个 Swift 包。Capacitor、Cordova 8.5.0 二进制与各自清单哈希一致。 |

### 版本覆盖

| 计划编号 | 运行时与设备 | 原始构建测试状态 |
| --- | --- | --- |
| M01–M03 | iOS 15、16 | Xcode 27 的模拟器支持范围从 iOS 17 开始，本轮未覆盖。 |
| M04、T01 | iOS 17 / iPadOS 17 | Xcode 对 17.0、17.0.1、17.2、17.4、17.5 及 21F79 返回无法下载。 |
| M05 | iOS 18 | Xcode 对 18.0、18.1、18.2、18.3.1、18.4、18.5、18.6 及 22G86 返回无法下载。 |
| M06 | iOS 26.5 (23F77)，iPhone 16 Pro | 已安装运行时并创建模拟器。原始包构建阻塞。 |
| M07、M08 | iOS 27.3 (24C64)，iPhone 16 Pro、iPhone 17 Pro Max | 已安装运行时并创建模拟器。iPhone 16 Pro 启动完成，原始包构建阻塞。 |
| T02 | iPadOS 27.3，iPad Pro 13 英寸 M5 | 已创建模拟器。原始包构建阻塞。 |

下载可用性只反映本轮这台 Mac 的结果。[Apple 支持表](https://developer.apple.com/support/xcode/) 的部署下限不能证明对应的旧模拟器运行时可下载。

### 阻塞原因与复核

在 [capacitor-wechat 的 Package.swift](../../capacitor-wechat/Package.swift#L20) 中，插件 `ba0bfc5` 固定引用 [微信 OpenSDK 2.0.7](https://dldir1.qq.com/WechatWebDev/opensdk/XCFramework/OpenSDK2.0.7.zip)。Xcode 报 `checksum of downloaded artifact of binary target 'WechatOpenSDK' ... does not match checksum specified by the manifest`，退出码 74。

| 校验对象 | SHA-256 |
| --- | --- |
| 修复前 SwiftPM 清单 | `5f258a03a91950ed1f0197555aafb2127ad613f8f79413d45751da36eacbf699` |
| Windows 重新下载、Mac 缓存与修复后的清单 | `d9f9efcbbf26781e821769fa0faa5a61e46bd740180edc7d3152feec834099c9` |

两端文件均为 4,966,477 字节。压缩包完整性检查正常，含 arm64 模拟器架构。[CocoaPods 同版发布清单](https://github.com/CocoaPods/Specs/blob/master/Specs/9/7/f/WechatOpenSDK-XCFramework/2.0.7/WechatOpenSDK-XCFramework.podspec.json) 指向相同 URL，未给出独立的 SHA-256。两端一致只说明本次拿到同一个文件，无法据此判断原始校验值为何不同。

插件修复已在本地源仓库和对应的 pnpm 本地依赖中生效。其他环境若仍检出 `ba0bfc5` 原版或复用旧依赖副本，仍可能遇到原错误。

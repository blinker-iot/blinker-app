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

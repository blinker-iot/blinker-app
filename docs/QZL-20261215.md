# 点灯四仓本地审查说明

2026-12-15 整理。四个仓库各有一个本地分支 `review/qzl-20261215`。GitHub、公司服务器和设备均未更新。下表的 App 提交是本文档前最后一个代码提交。

| 仓库 | 对照分支 | 对照版本 | 审查代码 | 主要改动 |
| --- | --- | --- | --- | --- |
| blinker-app | i3w-dev-v2 | `119cab3` | `30850b3a` | 账号会话和刷新、旧 WebView 和控件、配网、分享及消息、历史页初始化、定时提交和回读、更新设置、反馈诊断 |
| aily-blinker-services | dev_v2 | `4ec2ad9` | `9e37a792` | 任务快照、授权、注册目录、分享总数、反馈、固件试用和连接状态。固件传输归属检查独立提交于主整合 `4cfaea85` 之后 |
| blinker-library | device_v2 | `8342188` | `8090082b` | ESP32 系列配网和 BLE 任务、会话续期、UNO R4、ESP8266 持久化、可选固件试用证明 |
| capacitor-wifiprov | main | `8cc0af3` | `f079ff1c` | 扫描及连接回调归属、SoftAP、BLE 连接清退、SDK 源码依赖和校验 |

## 审查顺序

1. 在各仓执行 `git diff <对照版本>..review/qzl-20261215` 查看本轮修改。跨仓同名分支各自独立。旧 PR 中的适用修改按现有源码比对，未按旧提交历史整批重放。
2. App 另有本地对照分支 `review/qzl-r14-20261215`，从 `1ce8f1b2` 到 `58e5d581`。它来自另一条开发线。用同仓的这两个提交比较，重点审查云端与 BLE 注册映射、带类型的任务、UNO 配网、排序、地图、通知、AI 面板和网络维护。移植时按功能对照公司 App 的路由、身份、生命周期和页面模型。直接用整棵树替换公司 App 会丢失上游修改。
3. 服务端先看 `docs/QZL-SERVICE-REVIEW-20261215.md`，核对数据库迁移 065 至 072 的依赖和回退方案。测试机运行时覆盖配置、授权白名单和签名材料未打包。状态历史沿用公司基线，需要单独核对实际库的迁移记录。
4. WiFiProv 使用插件 `README.md` 中的 SDK 源码版本和补丁。以 `b83b7854` 为起点，先校验再应用 `patches/esp-provisioning-owner-lifecycle.patch`。App 构建通过 `-PwifiProvSdkDir=<SDK 根目录>` 引入 `provisioning` 子模块。旧版标准 SDK 缺少连接归属接口。没有附带本机预编译 AAR、APK 或签名资料。
5. 设备库先完成下方两个冻结清单的差异审查。ESP8266 还需要产品方明确预留存储区并提供公钥环。保留原释放条件，未操作实板。

## App 合并检查

定时指令的提交和回读各有独立的超时限制。新建定时时只读容量，已确认的命令不因后续回读失败而自动重发。登录会话更换后，旧请求返回 `AUTH_SESSION_CHANGED`。同一会话内换票时，临时服务故障仍按原错误返回。配网扫描状态不明确时禁止继续发送配置。

将四个仓库放在同一上级目录，子目录名与表格一致。先按项目已有的依赖配置准备各本地 Capacitor 插件，并生成 WiFiProv 的 `dist/esm`。以下命令在公司 App 根目录执行。

```sh
node node_modules/@angular/compiler-cli/bundles/src/bin/ngc.js -p tools/tsconfig.review-app.json --noEmit
node --test tools/app-update-service.test.mjs tools/feedback-diagnostics.test.mjs
node node_modules/vitest/vitest.mjs run --config tools/production-merge.vitest.mts --no-cache --silent
node node_modules/@angular/cli/bin/ng.js test app --watch=false --include=src/app/core/injectable/server.interceptor.spec.ts --include=src/app/sections/feedback/feedback.service.spec.ts --include=src/app/sections/settings/settings.page.spec.ts --include=src/app/sections/message/message.service.spec.ts --include=src/app/core/services/device-v2-sharing.service.spec.ts --progress=false
```

本地 Angular 编译检查通过。以上三组测试分别通过 35、205、142 项。另做了服务端源码、设备库主机测试与打包检查、WiFiProv Java 和类型检查，以及 R14 的定向检查。完整 Android 签名构建、真实 PostgreSQL 迁移、四端联调和上线验收仍需另行完成。

## 设备库冻结差异

以仓库原有算法对照两份冻结文件。登录 v53 从基线已有的 3 项差异增加到 11 项，任务确认从 1 项增加到 16 项。两份清单中新增差异按文件去重为 19 项。以下只列新增差异，原冻结摘要未被改写。

| 相对设备库根目录的文件 | 登录 v53 | 任务确认 |
| --- | --- | --- |
| `src/BlinkerV2/api/BlinkerFacade.h` | 新增 | — |
| `src/BlinkerV2/arduino/internal/WiFiProduct.h` | 新增 | — |
| `src/BlinkerV2/arduino/platform/uno_r4/UnoR4WiFiProduct.h` | 新增 | — |
| `src/BlinkerV2/control/HttpDeviceKeySessionProvider.h` | 新增 | 新增 |
| `src/BlinkerV2/control/HttpDeviceKeySessionProvider.inc` | 新增 | 新增 |
| `src/BlinkerV2/interface/ISessionProvider.h` | — | 新增 |
| `src/BlinkerV2/protocol/bbp2/Messages.h` | — | 新增 |
| `src/BlinkerV2/provisioning/TaskAuthorityContract.h` | — | 新增 |
| `src/BlinkerV2/provisioning/TaskAuthorityContract.inc` | — | 新增 |
| `src/BlinkerV2/provisioning/TaskCommandAdapter.h` | — | 新增 |
| `src/BlinkerV2/provisioning/TaskCommandAdapter.inc` | — | 新增 |
| `src/BlinkerV2/provisioning/TaskManagementContract.h` | — | 新增 |
| `src/BlinkerV2/provisioning/TaskManagementContract.inc` | — | 新增 |
| `src/BlinkerV2/provisioning/TaskManagementSession.h` | — | 新增 |
| `src/BlinkerV2/transport/ManagedMqttTransport.h` | 新增 | 新增 |
| `src/BlinkerV2/transport/ManagedMqttTransport.inc` | 新增 | 新增 |
| `src/BlinkerV2/transport/MqttFrameTransport.inc` | 新增 | — |
| `tests/host/test_http_device_key_session_main.cpp` | — | 新增 |
| `tests/host/test_task_management_session_main.cpp` | — | 新增 |

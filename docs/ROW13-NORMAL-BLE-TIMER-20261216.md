# 第13行：正常 Timer 的 BLE 数据通道接线

本次在 `qzl-20261215/blinker-app` 合入已审合同的最小业务接点，参考源为共享工作树 `devicev2-normal-ble-task-app-20261205` 的 `d5a9a1e3b840a993804ec7c09ff658c9a77b16cf`。没有整体替换当前 Client、Service 或 Timer；当前首次联网/注册分支、普通云端读取优化，以及 `619ae888` 的回读互斥和到期检查保留。

## 实际产线

`TASK_CLIENT` 的正常工厂现在构造 `TypedBleTaskApi`。同一 `TASK_BLE_CARRIER_PROFILE` 同时控制 Service 的认证能力协商和 Timer 的载体选择，按 authority/account/device 精确匹配。配置缺省为空、未封闭或能力不足时，不会启用 BLE 任务，也不会将已选择的 BLE 请求改发云端任务接口。未选择设备继续原 Cloud 路径；旧无 carrier 的持久意图继续按旧 Cloud 来源核对。

连接仍经过正常 discovery、Presence locator 匹配、原 RecordLink、Method2、Manifest/State。只在明确选择且具备安全持有端口时协商位25/27/28。typed Grant v2 上限182字节，操作 tag 与 replay floor 从私有 Prepare 核对；缺28不降级。

SecureChannel 将 TaskManagement 与0x3D证明分流给私有 holder。lease 绑定当前认证连接、凭据账户和 generation；同一连接可串行取得新 lease，旧 lease 不得再次 Commit。收到 Result 和设备证明后先核本地 Admin MAC/绑定，再由 HTTP 摘要服务确认。客户端只匹配 DeviceKey 证明的摘要，**不声称自行验过 DeviceKey HMAC**。

正常 HTTP 只传授权元数据、摘要和证明；初始化/重绑定另按原服务合同处理 authority。任务 Prepare、Record 和完整 Result 不上传普通任务 HTTP API。冷态先请求只读 bootstrap-status，ABSENT 只引导明确 Init，不证明设备物理 Empty。

持久意图增加 carrier/checkpoint，并使用真实 IndexedDB readwrite/CAS/oncomplete。UNKNOWN 不自动重发；显式恢复只查原 attempt/receipt。缺 RAM Result 不伪造历史 TaskResponse。每次 snapshot 都读取新 Catalog、冻结 List 所有页和最终 Metadata/Catalog，核对整表版本与完整记录集合。首次读取逐项获取全部 Target。同一认证连接重复读取时，按下文校验目录。nonce32 不清零、不续旧意图；不足时只允许原普通 owner 正常关闭并在原15秒授权窗内重新连接，未知关闭继续占位。

## 2026-12-17 同一连接的目录校验

只在内存保留最近一次完整核验的功能目录，按认证连接对象、服务地址、账号、登录代次和设备限定范围。每次都先取设备的真实 Catalog。容量、目标数和指纹一致时，按设备原顺序重新编码目标名与类型，并用 SHA-256 与本次指纹比对。全部匹配可省去逐项 Target 往返。重新连接、初始化、校验失败或目录更新时走完整查询。

候选在本次读取开始时取出，只有最终目录和整表校验、连接及 nonce 核账全部通过才重新保留。定时数据、修订号、授权和状态都要重新获取。每个目标减少一轮 BLE 操作和三次授权 HTTP 请求。预留预算、最小请求间隔和页面三秒上限保持不变。没有具体目标预算时，原有预留可能触发重新连接，此时重新获取完整目录。

## 验证与边界

证据目录：`build/row13-task-service-regression-20261216`。

- `final-ble-composition.json`：5个 focused 文件、68项通过。覆盖真实 Client/SecureChannel/私有 holder、typed codec、32 nonce、CAS、正常 Timer 工厂及 HttpInterceptor。
- `final-existing-services.json`：Timer 79、TaskClient 66、transport 24，共169项通过。传输的三个既有夹具补回自有 `disconnect()`，没有改断言；持有占位保护没有清空或绕过。
- 其中 normal-native 用例只替换 Capacitor 插件叶端口，执行真实 ensureReady/discovery/RecordLink/Method2/Manifest/State；合法宽记录需要至少两页 List，完整读取后执行一次删除并完整回显，最终自有 native owner 归零。没有 synchronize spy 或手工替换该用例的 active session。
- TypeScript noEmit：新增组合入口及传递生产依赖零诊断。Node 类型使用现有锁定依赖路径，未安装或修改依赖。
- HTTP/CJS 协议组合用 Node 环境，模拟 JSON 传输和字节复制边界；jsdom 的跨 realm 类型失败保留在阶段材料中，没有为测试放宽生产 parser、签名器或原型检查。

当前普通构建配置没有新增实际设备白名单。真实手机/SDK、服务部署、权限域与≤3秒验收仍由主控安排；这些受控结果不证明真实 RF、PG、公司部署或手机性能。本次不修改 DeviceUiPort、manifest cache、设备设置页、依赖或构建产物。后续设备设置菜单与定时路由已接入同一设备配置。进入真实蓝牙定时仍需匹配的账号、设备、能力与授权。

## 实机一次窗口所需指标

记录同一按钮原始起点至完整可见字段结束的总耗时，并分列原 IDB 等待、是否 nonce renewal、扫描/连接/Method2/Manifest/State、实际 MTU与协商包长、每次 Prepare/Grant/Commit/Result/Proof、HTTP begin/issue/complete、List页数、最终 revision/记录数及回显完成时点。写确认与随后独立回读分别报告；现有3秒超时仍拒绝迟到成功，不能以移动 onDispatch、提前授权、缓存任务或只收到写确认代替完整回显来凑通过。

真实设备需要相同25/27/28合同、List1、匹配的授权 profile 与正常在线手机签发服务。ATT20与协商大包的耗时分开记录；本机 negotiated-MTU 受控用例不代表手机已实际协商同样包长。保持账号、任务原记录和 UNKNOWN，失败不自动补偿写入或回退 Cloud。

新增资源仅为上述源码、focused fixtures、本文档及证据目录；由主控统一登记。没有设备、服务、端口或安装增量。

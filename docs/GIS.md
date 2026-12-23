# 地理视图与热力图

从设备首页点地图图标进入 `/view/gis`。可以按安装位置或设备最近一次有效定位找设备，点图标展开聚合，再选设备看读数。底图暂不可用时，用「查看设备」选择一台设备，就能在经纬网上核对它的位置，也可进入详情或位置设置。经纬网不含道路和地名。切换或取消选择会同步更新预览，账号无权访问时不显示坐标。列表仅显示当前账号有权查看且有有效位置的设备。

## 位置和读数

- 初次进入、手动刷新和返回前台时，先重新获取当前账号的设备清单。位置按每批四台读取。安装位置使用 WGS84，设备定位遵循已有 `device-gnss-v1` 协议，将 E7 坐标换算成角度。上报位置在超过 90 秒后自动移除。地图不发起设备定位租约，也不写入位置。
- 数据读取沿用网关的单设备 `manifest` 和 `state` 接口。独立校验设备、租户、清单指纹和 CBOR 字段，不向控制通道写入状态。读数表示最近上报，不能据此判断设备在线。只合并键名和单位完全相同的数值。温度单位不同的设备不会共用同一色阶。
- 首次读取明确返回 `DEVICE_V2_MANIFEST_NOT_READY` 或 `DEVICE_V2_STATE_NOT_READY` 时，可显示同一设备最近接收的有效样本。设备被撤销、删除或收到其他 404 时，立即移除点位、读数和订阅。401、账号或服务区域变化会清空当前地图。离开页面即取消在途请求，旧响应不会恢复图层。
- 只有点「手机位置」才会请求一次定位。手机标记不参与热力图，不会保存为设备位置。用户点「导航」后还需明确选择地图，页面会说明所选地图将收到坐标。
- 热力图和聚合来自历史候选 `9e5da754`，已适配当前账号、缓存和配网隔离逻辑。小屏最大热区半径 96 像素，较大地图最大 128 像素。渲染器来源、改动和许可见 [vendor 说明](../src/app/core/maps/vendor/README.md)。随应用发布的声明位于 `public/licenses`。

## 隔离复核

在 APP 根目录使用锁定依赖。浏览器测试使用合成设备、瓦片和定位，不连接实际账号。可将 `WIDGET_BROWSER_DRIVER` 指向已安装的 Playwright 包，用 `WIDGET_BROWSER_EXECUTABLE` 指定本机 Chromium 可执行文件的绝对路径，`GIS_EVIDENCE` 指向构建目录以外的报告目录。默认报告目录随下一次构建重建。

```powershell
node node_modules/@angular/cli/bin/ng.js build app --configuration local --output-path .gis-build --source-map=false --progress=false
node tools/verify-heatmap-embed.cjs
node tools/verify-gis-navigation.cjs
```

旧内核使用 [WebView 80 构建说明](WEBVIEW80.md) 中的兼容依赖和运行时校验。向 `build-webview80.mjs` 传 `--configuration local`，将 `GIS_BUILD` 指向该次构建的 `dist/webview80-candidate/browser`，再执行 `node tools/verify-gis-navigation.cjs --legacy80`。运行前先核对该输出目录没有其他任务需要保留的版本。

这些检查覆盖页面交互、权限变更、画布大小及回页后的重复加载。正式服务的地图开关、账号权限、真实瓦片、手机定位与实板上报需要分别验收。

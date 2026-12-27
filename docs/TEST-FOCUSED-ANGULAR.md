# 按指定 spec 运行 Angular 测试

在 App 仓库根目录使用 Node 22.22.3 或更新的 22.x。先用 `manage_build_cache begin` 分配同盘的新目录，把返回的完整路径赋给 PowerShell 的 `$cache`。工具检查目录名和实际路径，票据和缓存归属由调用者管理。请勿传入已发布的缓存。

```powershell
$node = 'C:/Users/Administrator/AppData/Local/nvs/node/22.22.3/x64/node.exe'
$spec = 'src/app/sections/login/login.spec.ts'
& $node tools/test-focused-angular.mjs --cache $cache --spec $spec --preflight
if ($LASTEXITCODE -ne 0) { throw '预检失败' }
& $node tools/test-focused-angular.mjs --cache $cache --spec $spec
```

- 只审查时运行到 `--preflight` 即可。它读取输入并打印配置与参数，不创建文件或启动 Angular。多文件可重复传 `--spec`，每项须为 `src/` 下已有的完整相对路径，禁止通配符。
- 运行时在缓存下新建 `focused-angular/`，保留 `focused.tsconfig.json`、`focused.config.mts` 和合并标准输出与错误的 `angular.log`。目录已存在就停止。只执行一次，查看退出码和日志中的测试统计。失败保留现场并用 `abandon` 留档，成功核验后用 `publish` 结算。
- tsconfig 继承根测试配置，入口只含选定 spec、全局声明、测试初始化和显式 Vitest globals，保留依赖类型检查。两份配置均通过工作区相对路径传给 Angular。仅子进程使用 CI、单 worker、关闭并行 TS 编译和 1536 MiB 老生代上限。
- 仅在实际执行时创建 `focused-angular/tmp/` 和 `focused-angular/node-compile-cache/`。子进程的 `TEMP`、`TMP`、`TMPDIR` 指向前者，`NODE_COMPILE_CACHE` 指向后者，保留已有的 `NODE_DISABLE_COMPILE_CACHE` 设置。父进程环境保持不变。
- 工具自测用 `& $node --test tools/test-focused-angular.test.mjs`。如需同时检查临时目录、编译缓存、文件写入和失败日志保护，另分配空白受管缓存并通过 `FOCUSED_TEST_CACHE` 传入。该用例用短 Node 子进程代替 Angular，预期子进程退出 17。

# Chromium 运行环境：本轮边界与后续部署方案

本轮仅简化安装和入口，不改应用版本，不安装系统软件，不执行 apt/sudo，不新增未经核实的应用依赖。

## 已实现

- 首屏直接提供复制粘贴下载，不要求浏览器书签；NAS 仍需 Chromium 完成作品解析。
- `GET /api/setup` 检查应用账号是否有可执行浏览器，执行 `--version` 验证能否启动，返回平台、CPU 架构、版本和缺失/不可用原因。管理页提供重新检测，不要求重启服务。
- 查找顺序：管理员明确配置的 `CHROMIUM`；`$TRIM_APPDEST/browser/chrome`；`$TRIM_APPDEST/browser/chrome-headless-shell`；已有的 `/usr/bin/chromium`、`chromium-browser`、`google-chrome`。未指定 TRIM_APPDEST 时使用应用自身的 app 目录。
- 明确配置 CHROMIUM 但路径错误/不可执行时不静默切换浏览器。没有运行环境时仍保留管理、文件操作及电脑书签直链方式。
- 检测通过表示可执行文件及版本命令通过，不等于抖音已放行，也不取代真实 headless/CDP/网络验收。
- 包内目录是未来运行环境的接入点，本次没有捆入浏览器或向用户提供未经验证的下载器。`--no-sandbox` 是既有解析器行为，本轮未扩大权限。

## 暂不自动安装的依据

[飞牛官方应用依赖文档](https://developer.fnnas.com/docs/core-concepts/dependency/)规定 `install_dep_apps` 填应用中心的依赖应用 ID，不是 Debian apt 软件包名。当前没有核实到可供本应用依赖的 Chromium 配套应用 ID，所以不能写一个假 ID 或把 `chromium` 当系统包名写进去。

本应用以 `douyindl` 独立账号运行（config/privilege），不应在启动时尝试提权安装。当前 manifest 的 `platform=all` 也不能证明某个 Linux 浏览器二进制适配所有 CPU。

## 建议方案（需确认后再实施）

优先做独立的、受应用中心管理的 Chromium runtime 配套应用：固定浏览器版本，分别构建 x86_64 / aarch64 包，公开稳定的二进制入口。确认应用 ID、系统版本支持范围、更新维护责任后，本应用才能声明依赖并查找它。不要猜测或扫描其他应用的私有安装目录。

备选是按架构随本应用打包 chrome-headless-shell 与必要动态库，放到 app/browser 下。需先决策系统最低版本、glibc/动态库兼容范围、下载与更新来源、包体积、再分发许可与安全更新方式。LD_LIBRARY_PATH 如确实需要，应只在浏览器子进程中设定，不能全局覆盖宿主系统。

两种方案均应由飞牛应用权限/安装机制管理；不新增 root 服务，不自动关闭宿主安全策略，不在网页上执行系统命令。仅在已确认的 fnOS 测试机上检查 ldd、沙箱/进程隔离和启动权限。

## 发布前真机验收

1. 干净 fnOS、独立应用账号、两种目标 CPU 上安装与启动，无 SSH 前置步骤。
2. 检查动态库、可执行权限、临时目录清理、内存占用和服务升级后的浏览器可用性。
3. 普通作品、短链接、失效/不可见作品、验证码/限流、断网、无写入权限场景。
4. 浏览器更新与卸载不会破坏 NAS 系统，也不删除下载数据。

本轮未在真实 fnOS 上安装浏览器或声称已消除 Chromium 前置条件。

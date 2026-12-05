# 抖音下载（飞牛 fnOS 原生应用）

复制抖音分享链接，在管理页粘贴即可下载到飞牛 NAS；普通使用不需要浏览器插件或书签。iPhone 可直接导入成品「存到NAS」快捷指令。电脑书签保留为可选入口。

## 默认流程

打开「抖音下载」→ 在抖音点「分享 → 复制链接」→ 粘贴文案或链接 →「下载到 NAS」。

- 页面首屏显示 NAS 的 Chromium 检测结果，支持重新检测。粘贴链接和 iPhone 分享仍需 NAS 上有可运行的 Chromium；本分支不自动安装系统软件。
- 解析器通过 Chromium 打开作品页，截取浏览器自己发出的详情接口响应，再由 NAS 下载视频。
- 电脑书签在「可选」折叠区，适合从网页版直接发送播放器地址；不再是普通使用的安装步骤。
- 飞牛桌面入口 `/cgi/ThirdParty/DouyinDL/index.cgi/` 由飞牛校验登录，并转发到 8866。局域网可直接访问 `http://NAS地址:8866/`。
- 抖音临时视频地址可能过期，失效时需要重新解析。

## 目录

| 路径 | 说明 |
| --- | --- |
| `manifest` | 应用信息，端口 8866，依赖 `nodejs_v22` |
| `cmd/main` | 启动 / 停止 / 状态 |
| `config/resource` | 声明共享目录 `DouyinDL/videos` |
| `app/server/server.js` | 下载服务（只用 Node 标准库） |
| `app/server/resolve.js` | 分享链接解析（调用 NAS 上的 Chromium） |
| `app/server/browser.js` | 现有/可选浏览器运行环境检测 |
| `app/ui/index.cgi` | 飞牛 CGI 入口，转发到本机下载服务 |
| `app/www/` | 默认粘贴管理页、分享接收页、可选书签、已签名快捷指令 |
| `tools/make-icons.js` | 生成图标 |
| `tools/fix-perms.sh` | 修正 Windows 打包后丢失的 cmd/ 与 index.cgi 可执行权限 |

## 打包

```bash
fnpack build
```

在 Windows 上打包后还需要执行：

```bash
bash tools/fix-perms.sh DouyinDL.fpk
```

## 安装与使用

1. 应用中心安装应用（手动安装时选择 FPK，依赖 Node.js v22）。
2. 打开应用，首屏检测下载环境。已就绪时直接粘贴链接并下载，无需安装书签。
3. 未就绪时可以重新检测，或展开环境说明交给管理员确认部署；电脑书签直链方式仍可尝试。
4. 默认保存到共享目录 `DouyinDL/videos`，可在页面里播放、下载或删除。
5. 要改变保存目录，从飞牛桌面打开应用，在「保存位置」点「选择文件夹」，按飞牛的选择/授权页面确认（需要管理员授权读写）；旧文件仍留在旧目录。

### iPhone 成品快捷指令

用 Safari 打开本应用管理页，在「iPhone：导入存到NAS」中复制配置地址，再下载 **存到NAS.shortcut**。打开下载文件（如果显示预览，选「分享 → 快捷指令」），按系统提示添加，设置时粘贴地址一次即可。不需要自己创建动作、配置 POST 或填写 JSON。

之后在抖音系统分享菜单选择「存到NAS」；也可以复制链接后直接运行，无分享输入时读取剪贴板。快捷指令只把共享文字 URL 编码后打开本机配置的 NAS 接收页，页面 POST 到既有分享接口并显示结果。不会上传 Cookie，也不联系第三方解析服务。

局域网地址要求手机与 NAS 同网；飞牛远程入口要求 Safari 已登录。旧版使用 `/api/share` 的快捷指令继续兼容。iPhone 真机导入与首次系统权限提示需发布前验收。

### 开发者：更新成品快捷指令

源文件：`tools/shortcuts/save-to-nas.json`。在已登录 iCloud 的 Mac 普通终端执行：

```bash
python3 tools/build-shortcut.py
```

使用 Apple 官方 `shortcuts sign --mode anyone` 签名，从 AEA 头部读取证书并提取 P-256 公钥，以 `-sign-pub` 传给 `aea decrypt` 验签，再用 `aa extract` 取出工作流与源码比较。Apple 签名时会接收通用模板进行验证；模板仅含示例 NAS 地址，不包含用户配置。没有有效签名文件时不能把原始 plist 改名当成可导入成品；核验失败不会覆盖已有成品。

Apple 原生序列化会丢弃名称和旧客户端发行号、更新客户端构建号、补入空的 QuickActionSurfaces。比对仅忽略这些元数据差异；动作、变量、配置问题、输入类型、剪贴板回退和非空运行入口仍严格比对。导入名称由下载文件名「存到NAS.shortcut」提供。

签名候选保存在被 Git 忽略的 `.shortcut-build/signed.shortcut`，核验失败也保留。如已有签名文件，可仅核验并导出成品，无需再次签名：

```bash
python3 tools/build-shortcut.py --verify-signed .shortcut-build/signed.shortcut
```

若 Apple 原生签名命令返回 `NSURLErrorDomain 500`，脚本最多尝试 3 次（间隔 3 秒、8 秒），日志保存在 `.shortcut-build/signing.log`；其他签名错误、验签失败、内容不一致不会自动重试，也不会改用第三方签名服务。这个错误码本身不能确定 HTTP 状态或网络故障的具体来源。没有验证通过的成品时，脚本退出失败，管理页不显示导入按钮。

### Chromium 环境

本分支支持检测现有系统浏览器、管理员 `CHROMIUM` 路径和未来随包的 `app/browser` 运行环境，不执行 apt、不提权、不下载浏览器。独立 runtime / 随包部署的决策和真机检查见 [部署方案](docs/chromium-runtime-plan.md)。

`/api/share` 继续接受 JSON、表单、纯文本或 `?text=`，默认返回纯文本，加 `?json=1` 返回 JSON。新接收页 `/add?text=...` 与旧书签 `/add?url=...` 均支持。

## 回归验证

原仓库无测试。本分支新增 Node.js 标准库测试，不需要 npm 依赖：

```bash
node --test tests/*.test.cjs
# 签名工具回归（Python 3 标准库；不访问 Apple 账号、不实际签名）
python3 -m unittest discover -s tests -p 'test_shortcut_build.py' -v
```

HTTP 集成测试只替换抖音外部取流，实际运行链接 ID 解析、HTTP 接口、下载队列、临时目录保存、去重和旧入口兼容。测试不会请求真实抖音账号或 NAS。

## 本地调试

```bash
cd app/server && SAVE_DIR=./videos TRIM_PKGVAR=./var node server.js
```

如果你的电脑需要走代理才能上网，请加上 `NODE_USE_ENV_PROXY=1`。

## 限制

- 支持普通视频；直播和图集暂不支持。
- 使用局域网配置的快捷指令只能在可连接 NAS 的网络运行；远程入口需 Safari 已登录飞牛。抖音风控、验证码、接口变化仍可能导致解析失败。
- 服务没有登录鉴权，只应在局域网内使用，不要把 8866 端口映射到公网。
- 请只下载自己有权保存的内容，尊重创作者版权。

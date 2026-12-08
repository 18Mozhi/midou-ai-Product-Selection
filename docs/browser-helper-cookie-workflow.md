# 管理员浏览器 Cookie 助手（1.0.6）

## 使用顺序

1. 在本平台“采集来源 / 登录状态”选择来源，下载助手 ZIP，解压。
2. Chrome 扩展管理中加载含 `manifest.json` 的 `scoutops-browser-helper` 文件夹；已安装则重新加载。然后刷新本平台页面。
3. 在本平台打开“配置网页登录”，选择来源和“从当前浏览器读取”。保持弹窗打开，助手即可读取当前所选来源的域名元数据，不需要先触发 Cookie 读取。插件更新后刷新页面也能重新识别当前选择。
4. 打开 Chrome 工具栏的助手图标，在窗口核对**来源和权限范围**，点击“确认授权此来源”。此步不读取或保存 Cookie。
5. 回后台手动再次读取。读取结果不展示 Cookie 值，也不自动保存；仍须管理员确认加密保存，以及 Amazon 会话的显式绑定。

拒绝或未完成授权不会自动重试。没有待授权来源时，核对当前本平台弹窗已选择来源及浏览器模式，再在助手点击“重新读取来源”。1.0.4 优先核对当前打开表单，刷新后重新打开表单即可识别；旧页面兼容路径的来源 origin 意图五分钟过期，不写存储、不保存 URL 查询参数或 Cookie。

## 修复边界

旧候选用后台全局 Map 保存授权意图，后台休眠后点击图标会失去来源。Chrome 明确说明服务工作线程停止后全局变量会丢失，因此现在由页面内容桥保存短期来源元数据，独立授权窗口重新核对当前可信标签页。授权请求直接在窗口按钮的用户手势内发出，不由页面消息偷偷授权。[Chrome 生命周期](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle/)、[运行时权限](https://developer.chrome.com/docs/extensions/reference/api/permissions)。

原有 `cookies/scripting/tabs`、可选 HTTPS 来源权限及平台桥接 origin 范围不变，不增加 storage 权限，不扩大采集白名单。1688 只沿用原有 s.1688.com 与 *.1688.com 范围；不新增 AWS WAF 放行、代理、Cookie 导入或自动解题。仅本扩展的授权窗口可取意图和计划，权限规划不读 Cookie。ERP 读取逻辑不变。

后台区分未连接、旧版、需刷新、未授权、已连接但响应超时。正常 Cookie 读取仍保留原 15 秒上限；连接预检为 1.5 秒，不改变采集任务超时、重试、并发、数据库或来源启停。页面仍检查同窗口/同 origin/同请求编号；来源切换、关闭、过期结果及保存/绑定门禁不放宽。

内部消息合同：`bridge.ping` 返回 protocol=1、version=1.0.6、cookie_permission_flow=extension_popup；普通页面仍使用原 request_id/action/payload 信封。授权窗向当前标签页的顶层内容桥发送 `SCOUTOPS_COOKIE_PERMISSION_INTENT`，只取得 `{ok,target_origin}`；再向后台发送 `SCOUTOPS_COOKIE_PERMISSION_PLAN`，payload 为 `{tab_id,target_origin}`，成功 data 为 `{origin,origins}`。两处都验证本扩展授权窗身份，后台另核对实际标签页 URL。原 `cookies.read` 载荷和 Cookie 返回格式不变；不是后端 HTTP API，也不新增后端字段或环境配置。

## 打包与验证

`node scripts/build-browser-helper.mjs` 生成含授权窗口 HTML/JS/CSS 的同版本下载 ZIP；`assertBrowserHelperArchive` 按 UTF-8/LF 规范化后逐文件核对，不能只改源码不更新 ZIP。

`node --test tests/unit/browser-helper-permission-flow.test.mjs tests/unit/browser-helper-contract.test.mjs tests/integration/browser-helper-popup.test.mjs tests/integration/credential-cookie-kind.test.mjs tests/integration/amazon-cookie-session-ui.test.mjs`。

回归使用合成材料、VM 后台重建和真实浏览器中的 Vue/窗口 DOM。权限 API 在测试中受控，不代表真实 Chrome 原生授权提示或用户 Cookie 已验收；没有读取真实 Cookie。临时浏览器和测试服务由 finally 关闭。授权窗预览仅为合成来源界面。

本轮只提交本地修复，不发布、不重启、不恢复来源、不重放死信。后续获批仅发布前端/助手静态包即可，不需要重启 Node 或 Python。用户须重新加载助手并刷新后台；后台另有运行模块变化时必须单独审批和放行。真实 Chrome 授权、读取、显式保存/绑定仍待用户验收，不能用本地成功代替。

## 1.0.4：当前表单来源与弹窗布局修复

此前待授权来源仅由 `cookies.read` 创建，刷新、超时或尚未点击读取时没有意图；授权窗口还把断连、错误标签页等异常都显示成“暂无待授权来源”。新版优先读取本平台当前打开的原生登录弹窗：根标记 `data-scoutops-cookie-context=v1` 与浏览器模式表单上的 `data-scoutops-cookie-target` 仅传递当前来源 URL，返回时只保留 HTTPS origin。选择其他来源立即更新；文件模式、取消、离页不再使用旧意图。旧页面仍保留原 5 分钟域名意图兼容。没有 Cookie、持久化或自动权限请求。插件不扫描其他标签页；当前不是本平台、页面未连接、尚未选择来源分别明确提示，并可“重新读取来源”。权限范围和原生按钮确认不变。

网页登录弹窗改为单列主内容、独立来源操作行与固定底部操作；格式说明和安装教程默认折叠。原保存、未知结果保护、取消清理、Amazon 显式绑定及焦点约束保持不变。专用 `credential-login-dialog.css` 只覆盖该弹窗，不改其他凭证编辑器。

本地验证：`node --test tests/unit/browser-helper-live-context.test.mjs tests/unit/browser-helper-permission-flow.test.mjs tests/integration/browser-helper-popup.test.mjs tests/integration/credential-login-layout.test.mjs tests/integration/credential-cookie-kind.test.mjs`。布局测试实际加载生产 CSS，在 1280、1024、768、390、320 宽度和短窗口检查按钮尺寸、无重叠、无横向溢出及页脚可见；旧测试丢弃 CSS，无法发现按钮被挤到 14px 的问题。VM／拦截测试不是 Chrome 真实权限或真实 Cookie 实采验收。

生效需要一起更新平台前端和助手 1.0.4，并刷新平台页面；只更新网页不能替换 Chrome 已加载的旧内容脚本。无需重启 Node/Python、不改配置或数据库。发布仅走既有前端协调入口；不自动授权、读取、保存、绑定或恢复来源。正式结果以发布回执及上线核验为准。

## 1.0.5：前台不是平台页时继续识别正确后台

修复 1.0.4 只绑定 `active/currentWindow` 的限制：优先核对当前有效的平台表单；没有有效来源时，仅查询现有三个桥接主机匹配的打开页面，并在消息前再核对精确 HTTPS/本地开发 origin 与端口。不会查询所有网站，不向非平台标签页发消息，不读取 Cookie 或新增来源权限。只有一个有效表单时显示该来源；多个有效表单时先禁用授权、明确列出供选择，不按最近时间、标签页顺序或来源名称猜测。选择后再次读取其当前意图，再由现有 Worker 核对真实标签页及原权限计划。来源切换/断连/导航失败均不申请权限；仍须原生按钮明确确认，授权不会自动读取、保存或绑定。

此版本需要网页下载入口与助手 ZIP 同版静态发布，无需 Node/Python 重启或数据库变更。网站不能自动替换 Chrome 已加载的旧插件。新增 `browser-helper-tab-resolution.test.mjs` 同输入回放与 popup 背景页面、多页面显式选择回归；前台非平台的旧失败不得冒称用户操作有误。新版窗口中若没有任何本平台页面才提示“未找到本平台页面”。

## 1.0.6：用户确认的 Amazon 精确父域 Cookie 权限

仅为 `www.amazon.com` 在原权限计划加入 `https://amazon.com/*`，与 `https://www.amazon.com/*` 一起展示并由原生授权按钮确认；不增加 `*.amazon.com`、HTTP 或其他国家站点，不修改其他来源规则。manifest 的 permissions、optional_host_permissions 及桥接来源不变，不直接写 Chrome 权限存储。读取前必须确认两个精确权限全部具备，缺一项不调用 Cookie API。确认授权仍不读取 Cookie，读取结果仍只进未保存材料；取消清空，不自动保存、绑定、恢复来源或重放任务。

此前只检查 www 主机，Chrome 可将父域 Cookie 过滤成空列表；原空提示错误地要求用户重新登录。真实 Chromium 的合成 Secure/HttpOnly 父域 Cookie 同输入实验为0→1→0（仅 www / 加精确父域 / 恢复原权限），并非真实用户 Cookie 验收。新提示明确“未读取到”不等于“未登录”，仍为空时核对来源、浏览器档案和权限，不扩大范围或自动跨存储查找。授权增加由用户在本聊天明确确认；权限 UI 的实际确认与真实 Cookie 读取仍须另验，不能用本地回放代替。

验证增加 `node --test tests/unit/browser-helper-amazon-parent.test.mjs`：精确两域计划、缺父域零读取、授权后成功、合法空结果、拒绝通配符/HTTP/其他国家及1688规则保持。前端和助手需同版更新，不需要 Node/Python 重启、环境或数据库变更。真实读取只验证元数据并清空草稿，不保存/绑定/解除熔断。

# Node 发布后的同版本前端与助手包

## 适用边界

仅在正式 Node 已完成同一干净 main 提交的发布、迁移/清理及真实就绪门禁后使用。保持原 `--frontend-only` 入口：

```powershell
python -B scripts/deploy-account-baota.py --frontend-only --expected-previous-sha NODE_BUILD_SHA
```

这里的 NODE_BUILD_SHA 必须同时等于本地 HEAD、实际远端 main 和正式 Node 的构建身份，不是任意历史 frontend SHA。它不是迁移、重启、来源恢复、清空死信或 AI 服务操作入口。旧的不同版本纯前端差异校验，以及原固定模块发布方式保持不变。

## 不再用空 Git 差异代替运行时核验

原流程先发布 Node 后，两端 SHA 相等，前端范围校验会因没有新的 web 差异而拒绝。新分支只适用于上述同 SHA 情形：仍要求无源码改动、规范仓库和远端 main 同提交、原祖先检查，并执行既有源码门禁。

复用刚刚 Node 发布所用本地构建输出；不得手工修改 dist 或省略 Node 先行发布。用原 Node-only 包生产者的 emitted-file 清单计算全后端 SHA，沿用其 UTF-8/LF 字节规则，不安装依赖、不连接数据库或构建服务。缺少构建输出会拒绝。服务器不能仅凭 BUILD_SHA 自证：原项目锁内核对实际 backend 的完整文件集合和每份原字节 SHA，拒绝缺失、额外文件、链接、漂移及超限输入；只排除原共享根 node_modules，不修改它。图标和许可等稳定文件也必须与同源码一致。

正式日志最后一条必须已经由协调器真实写成新 Node 的 `runtime_ready`，正式 release.env 也必须保持同版本和账号模式。前端操作不会补造就绪日志、批准或通过回执；Node 安装中途失败不能靠这个入口继续前端。

## Vue 与 Cookie 助手交付

同源重新构建 Vue 和现有浏览器助手，只有同版本分支允许把固定 `browser-helper/scoutops-browser-helper.zip` 纳入包，并独立绑定其 SHA；缺失、内容不同、重复或其他稳定文件混入都拒绝。旧分支仍拒绝任意稳定文件覆盖。图标、许可不更新；助手 ZIP 只在固定网站目录原子替换，不生成备份，不访问浏览器 Cookie。

版本化资源先安装并读回，助手精确读回后最后原子发布 index；随后核对公开资源、正式健康、release.env 及全后端文件不变。任何检查失败均不报告成功，不自动回退、重放或重启。下载包上线不等于 Chrome 扩展已安装/更新，更不等于真实 Cookie 读取、保存、绑定或采集已验收，后续仍需原元数据握手与管理员操作。

完整后端散列参数通过原固定 SSH 和宝塔 Python 的 stdin 在内存传递，避免 shell 参数长度上限；不上传运维源码文件或创建服务。临时上传只清理本次独占创建的精确路径。

## 健康和验证

同版本路径严格要求 `available`，不使用旧模块路径的短暂背压例外。AI 不可用造成的真实降级不能被视作通过；此时不发布或迁移/清理，不由助手操作 AI 节点。前端发布不需要 Node/Python/Nginx 重启，也不改数据库、白名单、扩展权限或并发配置。

```powershell
python -B tests/unit/test_baota_account_same_version_frontend.py
python -B -m unittest discover -s tests/unit -p "test_baota_account_*.py"
```

验证覆盖真实临时文件上的完整散列、额外/缺失/漂移拒绝、生产者到 tar 到安装读回、精确助手包、健康失败不写文件、旧路径不放行及大参数 stdin。Windows 的 POSIX 权限和锁由显式模型适配；不把本地模型称作正式发布验收。无新增 CLI 参数、环境变量、公开 API、数据库结构或 Python 采集输入，OpenAPI/.env.example 不适用。

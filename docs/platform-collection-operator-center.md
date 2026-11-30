# 采集后台日常操作

入口：管理员侧边栏「采集与数据 → 采集来源」。日常只展示四个入口：

1. **采集来源**：查看 Amazon、1688 当前状态及处理提示。刷新只读状态；「检查是否可采集」才执行原有真实健康检查，不会自动恢复。
2. **任务与进度**：查看任务状态、各来源成功/失败/受阻数量和已有结果数。没有后端总量时不编造百分比；执行记录折叠保留。各来源 pending/failed/blocked 状态使用中文；没有错误的来源不显示错误重试提示。
3. **Cookie 与登录**（超级管理员）：Amazon 的「更新 Amazon Cookie」进入原有专用导入表单。保存凭证后仍须显式确认绑定；保存不代表采集成功，也不自动建档案或解除熔断。不要把 Cookie 发到聊天。
4. **人工验证**：Amazon 使用已有人工接管会话。没有待处理会话不代表验证成功。1688 的本平台入口已本地实现：Cookie 页选择 1688 后更新指定共享节点的同一账号；人工验证页选择 1688 后由管理员亲自操作原固定节点的画面，不再跳转星星。尚未发布或真实验收，详细保护和发布门禁见 `source-1688-platform-operations.md`；Amazon 凭证仍与 1688 分开。

来源配置、详细诊断、暂停与审计恢复保留在折叠的高级设置中。其他来源也保留，默认折叠；原权限校验不变。若缺少超级管理员权限，日常页不展示 Cookie/人工接管管理快捷操作。

## 删除的前端页面与路由

- 组织配额与用量：`/platform-admin/commercial`
- 接口覆盖证据：`/platform-admin/api-coverage`
- 备份与恢复：`/platform-admin/operations`
- 发布管理：`/platform-admin/releases`
- 服务拓扑：`/platform-admin/topology`
- 容量边界：`/platform-admin/capacity`

上述页面不再注册或加载，旧链接进入前端未找到页面；静态站点的 SPA 回退仍可能返回 HTTP 200，不声称服务器返回 404。未注册的历史 Vue 文件不参与页面依赖图，不以删除源码代替路由下线。

**保留**后端限额、用量与历史数据、安全审计、原健康检查/凭证/绑定/恢复 API、采集服务及已停用的备份任务状态。不改数据库、队列并发或 Python，不重放死信。真实恢复仍要求 Node 浏览器与 Python 两条支路的搜索、同一商品详情全部通过，再走原审计恢复流程；本地模拟不替代真实验收。

## 验证与发布

- `npm run verify:route-artifacts`
- `npm run typecheck:web`
- `node --test tests/unit/platform-collection-operator-routes.test.mjs tests/unit/source-1688-operator-action.test.mjs tests/integration/collection-operator-center.test.mjs`
- `python -B -m unittest discover -s tests/unit -p test_baota_amazon_cookie_release.py`

复用现有前端协调发布入口 `scripts/deploy-account-baota.py --amazon-cookie-session-frontend`，先检查干净提交、来源范围及已安装 Cookie 后端模块散列，再更新固定静态目录。该发布不安装后端模块、不领取停写锁、不重启 Node/Python。无需新增环境变量、依赖、数据库迁移或调整参数。上线后在新标签页验证四入口和六个退役路由，避免刷新用户尚未保存的凭证表单。

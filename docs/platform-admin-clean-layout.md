# 平台后台清爽布局

## 范围与使用

仅作用于 `platform_admin` 壳层。统一页面留白、标题/操作区、筛选区、页签、表格与运维面板；沿用现有主题和响应式切换。成员工作台、组织后台和业务请求不变。

页面标题旁的问号承载次要介绍：鼠标悬停、键盘聚焦或点击可读，点击可固定，再次点击/按 Escape/点击外部关闭。移动端点击查看。旧浏览器使用原生折叠说明。无新依赖。原生弹层进入 top layer，避免被表格裁剪。

失败、权限、过期快照、统计范围、危险操作、必填限制、Cookie 与人工验证步骤继续直接显示；不按 `p`、`small` 或 ARIA 角色批量隐藏文字。次要元数据保持至少 12px，不把小字作为安全提示的唯一载体。

## 页面覆盖

以下表来自当前路由目录；组织路径在账号模式仍按原守卫退役，不复活旧入口。每条有效路径共享后台布局，详情/弹窗保持原操作与权限。

| 路径                                                | 业务表面                     | 状态         |
| --------------------------------------------------- | ---------------------------- | ------------ |
| `/platform-admin`                                   | `platform-dashboard`         | 统一布局     |
| `/platform-admin/accounts`                          | `platform-account-center`    | 统一布局     |
| `/platform-admin/organizations`                     | `platform-account-center`    | 保留退役守卫 |
| `/platform-admin/organizations/new`                 | `platform-account-center`    | 保留退役守卫 |
| `/platform-admin/organizations/:organizationId`     | `platform-account-center`    | 保留退役守卫 |
| `/platform-admin/users`                             | `platform-account-center`    | 统一布局     |
| `/platform-admin/admins`                            | `platform-account-center`    | 统一布局     |
| `/platform-admin/permissions`                       | `platform-account-center`    | 统一布局     |
| `/platform-admin/providers`                         | `provider-runtime-surface`   | 统一布局     |
| `/platform-admin/providers/adapters`                | `provider-runtime-surface`   | 统一布局     |
| `/platform-admin/providers/sources`                 | `provider-runtime-surface`   | 统一布局     |
| `/platform-admin/providers/sources/1688-acceptance` | `provider-runtime-surface`   | 统一布局     |
| `/platform-admin/ai-settings`                       | `admin-ai-settings`          | 统一布局     |
| `/platform-admin/credentials`                       | `provider-runtime-surface`   | 统一布局     |
| `/platform-admin/collection`                        | `collection-runtime-surface` | 统一布局     |
| `/platform-admin/collection/overview`               | `collection-runtime-surface` | 统一布局     |
| `/platform-admin/collection/browser-runtime`        | `collection-runtime-surface` | 统一布局     |
| `/platform-admin/data`                              | `platform-data-center`       | 统一布局     |
| `/platform-admin/governance`                        | `platform-governance-center` | 统一布局     |
| `/platform-admin/content`                           | `platform-management-center` | 统一布局     |
| `/platform-admin/notifications`                     | `platform-management-center` | 统一布局     |
| `/platform-admin/security`                          | `security-operations-center` | 统一布局     |
| `/platform-admin/open-platform`                     | `open-platform-center`       | 统一布局     |
| `/platform-admin/status`                            | `platform-management-center` | 统一布局     |
| `/platform-admin/logs`                              | `platform-log-center`        | 统一布局     |
| `/platform-admin/redis`                             | `redis-resilience-center`    | 统一布局     |
| `/platform-admin/mysql`                             | `mysql-resilience-center`    | 统一布局     |
| `/platform-admin/files`                             | `file-resilience-center`     | 统一布局     |
| `/platform-admin/crawler-scheduler`                 | `crawler-scheduler-center`   | 统一布局     |

## 验证与发布边界

- `node --test tests/unit/platform-admin-clean-layout.test.mjs`：源码边界、原处理函数不变、路由覆盖与无隐藏告警。
- `npm run typecheck:web`。
- `node scripts/build-admin-ai-native-frontend.mjs --admin-presentation`：沿用正式前端保全基线，仅增加公共展示文件，八个待发布功能覆盖仍保留；新增 `--admin-presentation` 是后台整体展示的显式构建开关，默认 AI 独立构建不纳入全局后台样式，避免窄范围 AI 发布夹带全站改造；不通过全量打包夹带未发布业务功能。
- `node --test tests/unit/platform-admin-clean-browser.test.mjs`：真实原生 Vue 构建，模拟 API 失败/拒绝/空态与 AI 配置列表，桌面/平板/手机、三主题、帮助交互，并复用安全/开放平台/系统状态/日志的既有成功夹具检查有记录布局；不连接业务数据库。模拟读取不是生产业务验收。

经用户明确授权后，使用 `python -B scripts/deploy-account-baota.py --admin-presentation-only` 发布；仅前端静态文件、不重启、不改数据库。入口固定已验证 UI 提交、旧正式 index 和新构建 index，并复用原正式协调器排他锁、站点身份、健康门禁与原子替换。发布前后核对全后端清单、API/Worker/Python 进程身份、受限环境散列及全部原资源；保留旧资源但不创建备份，不执行任务清理或迁移。失败不得盲目重跑，先核对实际 index、回执和进程。静态页面更新不需要重启 Node/Python；保持原权限和接口。本改动没有新增 API 字段、环境变量、超时或并发项，因此不改 OpenAPI 或 .env.example。布局间距仅由 `platform-admin-clean.css` 的 `--admin-space` 控制，不新增后台业务开关。

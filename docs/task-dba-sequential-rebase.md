# 按顺序双身份代建任务溯源触发器（仅本地验证）

## 本轮范围

用户要求保持共享MySQL安全设置，核实本项目已有非root DBA身份，补齐26个触发器的受控代建路径并先本地验证；正式执行须再确认。不授予业务账号SUPER、不关闭binlog、不改全局信任、不重启MySQL；Python、1688及运行并发不变。不借用其他项目凭据，不创建账号、服务、环境或备份。

## 已核实与未知

在本项目连接登记、Windows凭据目标名、本项目私密目录和正式config元数据中未定位到专用非root DBA引用。仅读取目标名/键名，不输出密码或其他项目凭据；未认证DBA账号。因此“身份验证尚未完成”不等于“账号不存在”。首次文件名子串匹配误中了构建SHA内的dba，已按独立分隔符纠正并保留原审计。

真实身份仍必须来自本项目已授权的受限引用，由连接器私下读取。DBA_ACCOUNT、DBA_REF是未知槽位，不是已创建或猜出的账号。不能将测试夹具身份用于正式端。

## 实际协调链

createSequentialTaskDbaTriggerCoordinator(policy,options)捕获独立回调和不可变版本/服务器/身份/引用摘要/计划/停写边界；createTaskCompatibilityDbaRebaseExecutor(policy,coordinator)是独立程序入口，给真实91步执行器绑定专有Symbol能力。旧createTaskCompatibilityRebaseExecutor、旧CLI和原全零fence不开放DBA路径；操作JSON或authorized布尔值不能启用它。未新增生产CLI、环境变量、公开API或默认生产授权；标准发布入口仍按旧规则拒绝当前业务账号触发器能力。

91步按原编译器顺序执行：65步仍由原持锁业务连接执行，26条CREATE TRIGGER各开一个已核实DBA连接，明确DEFINER为经核实业务身份。DBA不能批量预建触发器，不能代做ALTER、UPDATE、清理或普通业务DML；目标历史列必须已存在。仅信任编译器原SQL及固定DEFINER变换，独立授权绑定两份SQL摘要，不接受任意SQL。

每步前后原业务连接严格全零fence仍生效，原物理connection id不可变。DBA连接存在的唯一窗口使用独立双连接fence：已具备全局SUPER、PROCESS及目标TRIGGER权限的非root DBA，真实服务器UUID、数据库、全局binlog=1/binlog_format=ROW/trust=0、会话binlog=1/autocommit/FK=1，与业务连接相同SQL_MODE/字符集/排序规则。缺失即拒绝，不执行GRANT或SET。DBA的完整可见PROCESSLIST仅允许目标库内精确业务/DBA两条会话；其他或未归属会话全部拒绝。原advisory lock始终归业务connection id。原Node停写、Python原身份/源码、无子进程/积压/租约的真实OS与摄取证明全部保留。

readTaskDbaNodeBoundary显式核对独立非root身份；普通readTaskCleanupNodeBoundary忽略任何角色覆盖，仍只允许业务账号。共用的assertTaskCleanupStoppedProcessBoundary只复用OS/摄取不变量，不把带额外会话的数据伪造为全零；DBA观察必须实际看到恰好一条业务未归属连接，并与完整PROCESSLIST精确交叉验证。普通assertTaskCleanupStoppedBoundary仍拒绝任何额外连接。

DBA每条SQL只发一次，关闭确认后回到普通全零门禁，由业务连接读取实际触发器DEFINER、时机、事件、表和主体并逐项匹配。26个代建均验证后，核心仍须完成原全部定义、归属、全表/文件保全与字节溯源验证，才能记录compatibility complete；结果继续can_purge=false。模块不提供删除、发布或重启能力。

## 审计与未知结果

两份旧日志（原unknown2、新失败unknown5）独立固定绝对路径和原字节SHA，每步及完成前重新只读核验；拒绝变化、成功尾项或非0完成的第二份未知记录。核心原日志不改写。DBA审计使用独占新日志，intent/started/verified/unknown事件逐项hash链接、fsync/读回；独立于核心续跑日志，不能复用旧记录。授权绑定两份未知日志集合摘要、身份引用摘要、核心绑定与精确步骤。

失去授权、写入者重现、第三条会话、设置或身份变化、SQL应答丢失、关闭不确定、读回差异、审计损坏均使本次能力不可继续。执行过但未验证的一步保持unknown；不重试、不回退到业务账号执行、不删除日志，不伪造complete。新的正式操作必须另外确认、重新采纳实际结构，绝不能重放现有两次尝试。

## 本地验证及边界

node --test tests/unit/task-dba-trigger-coordinator.test.mjs tests/unit/task-cleanup-node-only-probe.test.mjs tests/unit/task-compatibility-rebase-executor.test.mjs

组合回放使用实际91步执行器、编译器和独占文件审计；DBA、数据库、/proc与归属/保全适配器为明确合成夹具，不是MySQL或Linux实测。覆盖26代建/65业务步骤、逐连接关闭、业务DEFINER、旧未知日志、额外会话/权限/设置/身份漂移、丢回执、关闭错误、审计拒绝和原默认fence不放宽。打包图显式携带新模块且缺失拒绝，新增定向测试进入既有包门禁；不安装依赖或创建测试服务。

## 正式前仍需确认

本项目已有非root DBA受限引用及真实身份/权限验证；独立审批文件到双身份策略的正式协调器接入与放行；两份旧未知日志及实际结构的新审计采纳；实际停写、归属、完整定义、全量保全/溯源及受控同版本包。用户当前只授权本地开发验证，不执行这些生产动作。

## 契约收尾

变化仅在发布工具的程序接口、OS探针及包闭包；生产配置、.env.example、OpenAPI、Vue和Python任务输入无变化，不新增依赖、端口、超时、重试或运行并发开关。本轮无需重启任何服务；将来正式迁移/发布的Node控制须另获本次具体批准。

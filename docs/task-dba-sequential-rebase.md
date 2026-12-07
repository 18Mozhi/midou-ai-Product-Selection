# 按顺序双身份代建任务溯源触发器（仅本地验证）

## 2026-12-06 专用账号创建后的本地接入

后续本地实现已在task-rebase-approved-session.mjs提供独立runApprovedTaskDbaRebase及只读verifyTaskDbaRebaseAuthorization程序入口。现在已接入deploy-account-baota.py的独立--task-cleanup-dba-rebase-node-only动作及Node/Python内部显式分派；普通runApprovedTaskRebase和旧CLI仍不会从操作JSON启用DBA路径。新路径仅本地验证，未正式执行，不得手工绕过发布入口或审批。

### 显式协调命令与上传前门禁

新增动作与其他发布动作互斥，必须同时给出原清理审批、核心续跑审批及独立DBA审批的精确SHA。仅传DBA摘要或在操作JSON添加dba/action字段均不能选路；操作仍只允许既有v2-rebase参数。

```text
python -B scripts/deploy-account-baota.py --task-cleanup-dba-rebase-node-only --expected-previous-sha PREVIOUS_SHA --plan-sha256 PLAN_SHA --task-cleanup-operation OPERATION_PATH --task-cleanup-operation-sha256 OPERATION_SHA --task-cleanup-approval-sha256 CLEANUP_APPROVAL_SHA --task-cleanup-rebase-approval-sha256 CORE_APPROVAL_SHA --task-cleanup-dba-approval-sha256 DBA_APPROVAL_SHA --task-cleanup-dba-maintenance-approval-sha256 MAINTENANCE_APPROVAL_SHA
```

这是未来获准维护窗口的命令模板，不是本轮执行授权。所有槽位须来自同一干净构建和真实核验。上传、暂停或停止前，SSH内存执行同版本只读task-dba-capability-preflight：固定本项目root/审批路径，校验审批摘要、核心绑定及有效窗口，再由受限引用连接专用非root身份验证真实SUPER/PROCESS/TRIGGER和安全设置，确认关闭后才允许继续；锁定、USAGE、超时、共享设置变化均阻止上传。不读其他项目凭据、不GRANT、不解锁、不SET、不安装依赖；无源文件上传或临时服务。原普通路径仍检查业务账号能力，不以DBA审批绕过。

### 单独审批的临时权限生命周期

DBA动作现在还必须给出MAINTENANCE_APPROVAL_SHA；该值不能从操作文件或DBA审批自取。固定文件为config/task-rebase-BUILD_SHA-dba-maintenance-approval.json；严格字段是protocol、action、production_root、build_sha、dba_approval_sha256、manager_source_sha256、initial_state、final_state、root_account_management_exception、approval_event_sha256、approved_by、identity_reference_sha256、dba_account、server_uuid、window_start、window_end。protocol=task-dba-maintenance-approval-v1，action=temporary_project_dba_privileges，initial_state和final_state均locked_usage_only，root_account_management_exception必须明确true；账号/服务器/引用摘要及有限UTC窗口须与同版本DBA审批一致。创建锁定账号的旧批准不能复用作临时提权批准；正式执行前另行确认。

baota-task-dba-maintenance.py由打包提交的Git对象读取，不使用未提交工作文件；只通过现有SSH在宝塔Python内临时执行，不创建服务或计划任务、不上传源码。它先验证0600文件、项目父路径和固定panelMysql源码SHA，再通过原本机管理通道建立DATABASE()为空的管理连接。root例外只用于该专用账号的授权、撤权和锁定，绝不用于迁移、业务DML或修改共享设置；管理账号、服务器UUID及autocommit观测值固定且不更改。初始账号必须仅本机、锁定、USAGE且无连接。

授权顺序固定为SUPER/PROCESS全局权限、product_scout库TRIGGER、最后解锁。无CREATE USER、GRANT OPTION、其他库或任意SQL选项，不授予业务账号权限。上传前身份预检及整条既有发布流程位于该生命周期内部；外层finally先锁定，再REVOKE ALL PRIVILEGES, GRANT OPTION，只针对同一专用账号，最终核验USAGE、锁定、无该账号连接及共享安全设置不变。临时管理审计固定为同前缀-dba-maintenance.jsonl，独占创建、逐项hash链接、fsync/读回，保留所有未知回执。

收尾不依赖审批仍有效；审批撤销、过期、客户端EOF、正常关闭和可捕获挂断/终止信号均进入收尾。临时进程至多每5秒重读审批，窗口到期停止等待并收尾；客户端回执读取和最终退出核验各限60秒，退出等待使用单调时钟，超时拒绝签收但不杀可能仍在收尾的进程。这些不是新增常驻服务或采集队列参数，无可调环境开关。关闭不确定、审计失败、残留连接或设置漂移均不签收成功，不重试SQL、不自动KILL、不重连管理身份、不修复共享设置。SIGKILL、主机掉电、数据库或管理连接失效无法保证自动收尾，必须以“未核实”交由DBA按保留审计核查，禁止宣称安全。正式端尚未执行本路径。

Python预检固定独立DBA摘要到本次已批准操作，持锁会话启动前再次比对；Node只按精确CLI参数数量选dbaRebaseCheck/dbaRebase，再读取参数，任何多/少参数拒绝。暂存包与正式包显式包含identity/connector/preflight三个模块及原协调器，缺失拒绝。首DDL前完整双身份门禁与每步审批/归属/保全检查仍执行，上传前身份预检不替代它们。全程无新环境变量、公开API、运行服务或并发配置；本轮无需重启。

独立DBA审批文件固定为本项目config/task-rebase-BUILD_SHA-dba-approval.json，摘要由调用方独立传入dbaApprovalSha256，不从文件自取。protocol=task-dba-rebase-approval-v1、action=task_compatibility_dba_rebase；绑定production_root、build_sha、core_approval_sha256、与核心审批完全相同的window_start/window_end、approval_event_sha256/approved_by、identity_reference_sha256、dba_account、business_account、server_uuid，以及prior_journals两项path/sha256/uncertainIndex。第一项必须是核心原unknown2文件；第二项必须是本项目另一旧续跑unknown5文件且不同于新日志。字段均取真实审批及只读核验，不能用文档占位或测试身份正式执行。

实际运行先复核现有核心审批、运行账本、完整定义快照、release.env与两份旧未知日志；新DBA审计固定为同前缀-dba.jsonl，独占创建、不覆盖。首条业务DDL之前，经真实连接器完成一次全量双身份只读门禁：DBA身份/权限/共享安全设置、业务锁、两条精确会话、OS停写及摄取边界全部通过，关闭确认后返回原业务全零门禁。失败保持业务结构零写入，留下preflight_interrupted审计；不得重放或借此解锁、提权。

全量本地回放使用真实审批加载器、凭据解析器、91步执行器及文件审计；数据库、Linux元数据与传输由明确合成适配器代替。成功为1次只读门禁连接及26次触发器连接，各自关闭，65步仍由业务连接执行。覆盖审批交叉绑定、root/跨项目拒绝、审批撤销、USAGE-only、额外会话、丢DDL回执、关闭不确定和旧入口不能被操作字段改选。该回放不是正式MySQL实测，不执行任务删除、发布或服务控制。

本项目现已通过另行批准的账号管理通道创建仅本机可连的专用维护身份：锁定、仅USAGE；凭据在本项目config下root专属0600文件，非秘密引用为scoutops-dba-reference.json。此前“未发现引用”是创建前的历史结论，不是当前状态。创建不等于获准执行迁移；SUPER、PROCESS及TRIGGER尚未授予，仍须另行确认维护窗口，结束撤销并锁定。原安全设置不变。

新增scripts/lib/task-dba-credential-connector.mjs程序接口，捕获独立authorize/connect能力，不新增CLI或默认生产分支。引用SHA、精确账号、服务器UUID必须由独立策略固定，不能由加载的操作文件选择。默认读取器仅Linux root可读本项目固定config路径，逐级拒绝链接和可被组/其他用户写入的目录；文件要求root/0600/单硬链接、NOFOLLOW打开和inode/大小/时间读回核对。引用仅描述初始锁定状态，绝不作为当前权限或解锁证明。

连接前校验引用及凭据摘要、固定127.0.0.1:3306/product_scout、精确用户名和既有五字段格式；每次读取前与连接前后独立复核授权，连接后调用inspectTaskDbaIdentity校验真实身份及当前权限/安全设置。不具备权限或仍锁定就拒绝，不解锁、不GRANT、不重试。失败连接必须关闭；关闭结果不明单独报告。驱动错误不回传，避免泄露密码或SQL。测试只用合成字节和数据库适配器，不读取正式凭据、不连接业务库。

本模块进入既有运行包闭包及定向门禁。完整正式协调器的独立审批、临时授权/撤销、停写、未知日志采纳及发布仍未执行；不得把连接器测试当作26个触发器正式建成或六项采集改造已上线。未新增运行配置、API、环境变量或服务，无需重启。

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


## 同一协调进程预留审批（2026-12-07，本地验证）

核心审批的 boundary_sha256 包含真实协调器 PID 和新 pause_owner，DBA 审批再绑定核心摘要，维护审批再绑定 DBA 摘要。因此不能先伪造 PID 生成审批，也不能为通过上传前权限门禁改用另一协调进程。

显式 DBA 动作可选用一对参数 --task-cleanup-dba-receipt-templates TEMPLATE_PATH 和 --task-cleanup-dba-receipt-templates-sha256 TEMPLATE_SHA，替代三个预先签发的 PID 相关审批摘要；不能与它们混传。原清理审批摘要仍须独立提供，普通动作和模板内容不能开启 DBA 动作。模板严格只有 source、manifest_sha256、definitions、preflight、cleanup_approval、rebase_approval_template、dba_approval_template、maintenance_approval_template 八项，取同一干净 main、真实全量核验、明确有效 UTC 窗口及独立批准事件。

固定顺序：SSH 内存启动已提交版本的 baota-task-dba-reserved.py，建立原协调锁，绑定该进程实际 PID/新 pause_owner，独占写入六个受限审批/定义/预检文件并回读摘要；尚不上传、不暂停、不提权。客户端收到 dba_receipts_reserved 后，才进入原临时权限生命周期，执行只读身份门禁、旧版健康检查、独占上传。只有精确 execute 帧才让原进程暂存包、核对实际边界与预留摘要并调用原协调器。未执行时 EOF/过期只结束预留；已执行后的任何失败仍由外层临时权限 finally 撤权锁定，不能因此把未知迁移回执标为成功或自动重试。

源代码通过 SSH 标准输入压缩传入，避免命令参数长度上限；模型模板绝不作为可执行源码。每 30 秒的同 PID 执行心跳仅为受控工具回执，不是新常驻服务、采集并发或业务超时参数。原 91 步、26 个触发器、两份未知日志、完整保全及删前门禁均不改变。此路径只增加运维 CLI，公开 API、OpenAPI、环境变量、Python 采集合同均不适用；实际发布仍按批准窗口执行，不能把本地传输模型测试当作正式库验收。

本地 Windows 预检中的 production_root 仍按服务器固定 POSIX 字符串 /www/wwwroot/ai选品 校验，不使用本机 Path 的反斜杠表示；不接受 Windows 路径或其他根目录，不放宽服务器文件权限。


### DBA 不读取业务表（最小权限核对）

专用账号仅获准 SUPER/PROCESS 与本库 TRIGGER，没有 SELECT。readTaskDbaNodeBoundary 只用专用连接读取自身身份及 PROCESSLIST；任务/规则/租约的七项真实摄取计数必须通过原持锁业务连接读取。顺序协调器显式传入该连接、先前核实的 CONNECTION_ID 与业务账号；采样器重新核对 DATABASE/CURRENT_USER/CONNECTION_ID，再读原七项 SQL。缺少连接、替换为 DBA、账号/库/CID 漂移立即拒绝，不新增连接，不授予 SELECT，也不伪造全零。

普通业务采样器与全零断言不放宽；双身份阶段仍须同时证明唯一业务锁、恰好两条已归属会话、OS 停写、原 Python 身份及七项全零，26 次触发器连接均独立关闭。内部 producer 为 task-dba-trigger-coordinator，consumer 为 task-cleanup-node-only-probe；不新增公开 API、OpenAPI 字段、环境变量、并发或持久化结构。本地权限模型拒绝 DBA 业务表 SELECT，并验证非零计数仍如实返回及错误 CID/身份均拒绝；该模型不是正式 MySQL 迁移证据。


## MySQL 5.7 后验校验修正与已完成语句边界

原四条溯源断言把外层行别名用于相关子查询的 JOIN ON，MySQL 5.7 会报 Unknown column，即使列实际存在。现在每个子查询用同表主键行 proof_e/proof_l/proof_s/proof_a 作为内部锚点，仅在 WHERE 以主键关联外层；所有账号、归属原因、父任务/子查询、文件大小/哈希与历史编号谓词均保留，浏览器证据的 LEFT JOIN 语义不变。不是忽略异常、增加列或把非零结果当通过；修正后的断言仍必须得到零差异。

固定 COPY/MODIFY 向量下，MySQL 5.7 会将受 MODIFY 影响的单列二级索引重新输出至各自 UNIQUE/普通索引组末尾。离线投影按该窄规则保留原索引语句字节与分组，复合索引、主键、无关表、列/外键/表选项不变；完整定义仍逐字节比较，不排序或归一化实际 SHOW CREATE 来放行。固定全部 96 条前向语句的摘要保持不变；这次只有读取断言和离线预期修正，没有新的迁移语句。

若原日志已逐项记录全部 91 条剩余语句 verified，随后 interrupted 且 uncertain_step=null，不得重新调用原续跑入口。保持旧日志和 rebase_begin.before 原始全量指纹不变；未来只可经独立、显式的已完成语句后验协调路径验证日志链、原语句摘要、真实全量定义、归属以及原 before 对当前 after 的全部行/证据文件保全，再决定清理和发布。本次检查器修正不提供该执行授权或伪造 complete；can_resume/can_purge 仍 false，临时 DBA 权限必须已撤销锁定。

本地回放：node --test tests/unit/task-postcheck-mysql57-compatibility.test.mjs；--observe 只输出离线 SQL 作用域/索引顺序观察，不连接数据库或控制服务。SCOUTOPS_POSTCHECK_SOURCE_ROOT 仅用于该测试的原版/修改版/回退副本比较，不是生产环境变量。无公开 API/OpenAPI、数据库结构、运行配置、并发或依赖变更；正式部署仍需单独走已批准的协调门禁。

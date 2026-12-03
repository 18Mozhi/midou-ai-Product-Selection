# 任务清理：仅 Node 包、传输与正式入口

## 当前结果与限制

新增 `--task-cleanup-node-only` 独立入口，默认旧账号/前端/Worker发布分支不变。入口固定使用 Node-only builder、校验器、暂存、独立批准及完整清理协调器，不调用旧全包安装、Python排空/控制或前端/Nginx更新。本轮只执行本地验证和固定SSH文件散列采样；没有实际打包可发布的干净 main 候选、上传、正式迁移、删除或重启。不能把测试包当作正式包。

## 生产者、校验与暂存

`build_node_only_archive` 沿用现有干净源码、已推送同SHA的main、原账号计划及源代码门禁。按现有工作区拓扑依次运行Node构建脚本，不运行 build:web、不读取Python运行包、不安装新依赖、不调整生产并发；Node启动/调度/授权及本次协议另过定向门禁。

`payload_members(..., node_only=True)` 只读取 backend 所需编译输出、现有workspace清单、受控公开资产、SQL元数据与脚本闭包。它不读取 frontend 静态目录或 Python包，闭包包含新批准策略与真实持锁会话。Node包文本统一UTF-8/LF，避免Windows换行造成虚假的依赖/迁移文件变动；不是修改业务SQL或真实配置。`.d.ts`是现有编译器输出，不接受任意TypeScript源码。

manifest 保持原 schema1，另钉住 `runtime_scope=node_only`，只有 backend成员及release.env/manifest。`verify_node_only_archive`逐项验证路径、类型、大小、重复、原字节SHA、版本及必需入口；frontend、Python、真实.env、软/硬链接、未知范围或旧全包均拒绝，且在visit写入前拒绝非法成员。旧完整包校验器也不接受Node-only包。

暂存复用已有无备份流式校验器，但硬绑定Node-only verifier，仅在 `config/account-release-BUILD` 写此次候选，钉住manifest SHA和新目录inode。不会创建 frontend/python 运行目录或备份。

## 参数与动作分离

CLI必须同时给出既有 `--expected-previous-sha`、`--plan-sha256`，以及：

- `--task-cleanup-operation`：本地运维参数文件路径；
- `--task-cleanup-operation-sha256`：独立钉住其UTF-8原字节；
- `--task-cleanup-approval-sha256`：另行批准的正式回执SHA，不从候选/参数中取得授权。

参数文件最大1MiB，精确字段为 `protocol=task-cleanup-operation-v1`、build_sha、pristine_schema、schema_sha256、changes、release_before_sha256、python_hashes、python_identity（pid/start_ticks）及sealed_records。changes每项为明确before（新增为null）/after SHA。不能指定action、host、命令、服务、授权policy、删除文件或其他项目路径。其build必须匹配独立清洁源码构建结果，不能由文件选版本。当前禁止签发正式批准或passed回执；字段约束不是替代真实预检的方式。

## 传输前实际核对

既有固定SSH及Windows凭据引用不变；拒绝不是192.168.1.220及 `/www/wwwroot/ai选品` 的目标。传输前只读核对原公开版本/迁移身份、原release.env SHA，以及backend全部非依赖文件的原字节SHA。其与本次批准包的完整差集必须恰好等于changes；未知现存文件、缺项、漏报、额外改动或不支持的文件类型都会在上传前拒绝，不自动删文件让门禁通过。

安装只允许编译 `.js/.d.ts`、内部 `.mjs`，以及已实际观察到差异的三个源码公开资产：`config/route-catalog.json`、`config/env.example`、`docs/openapi.yaml`。不放行实际 product_scout.env/release.env、任意config或依赖锁；release身份仍走原独立、持锁的六字段更新路径。

本轮实际SSH只读采得1018份backend文件SHA及release SHA。对当前脏源码/缓存产物只做路径/格式观察：543项非模块原始差异中540项仅CRLF，剩余三项正是上述公开资产；无未知现存路径。该观察不是干净候选，不得作为正式模块after SHA、兼容迁移或生产验收证据，也没有复制文件正文或Cookie。首次读取因遗漏现有 SCOUTOPS_RESULT/status 协议被本地适配器拒绝，已修正源脚本、补回归并用相同只读操作重采；未因此重启或写数据库。

## 完成后清理与失败边界

仅在完整协调、Node实际路由/Worker/四零、持锁会话释放和自身暂停解除通过后，删除本次已确认无用的候选及上传包。校验固定绝对路径、原inode、拥有者、manifest/archive SHA、目录/文件全清单和Linux挂载；只逐项unlink/rmdir，不按模糊路径递归删除，不动正在运行的backend、Python、frontend、runtime、批准、审计或兼容日志。未知文件、替换目录或挂载一律保留并报告。清理失败会单列 retained_requires_review，不把已验证运行的Node误报为再次失败或自动重新部署。

## 本地验证与操作交接

```powershell
python -B tests/unit/test_baota_account_task_cleanup_package.py
python -B tests/unit/test_baota_account_node_only_install.py
python -B -m unittest discover -s tests/unit -p "test_baota_account_*.py"
python -B tests/unit/test_account_release_package.py
```

测试包括实际tar生产/重开/拒绝跨运行包、LF规范化、不需要前端/Python输入、明确CLI和远程分支、原清单差集、实际临时目录清理及拒绝未知文件/挂载/inode漂移。Windows只替代Linux权限/挂载读取，编译/SSH/服务模型不代表正式验收。所有验证临时目录清理；已有外部证据产物保留。

无新依赖、环境变量、数据库定义、公开API或前端/Python采集字段；OpenAPI/.env.example不新增参数。新增内部CLI/包协议已同步生产/消费方与功能图。当前无需重启；未来仅经本入口、明确同版本维护/迁移/删除批准及宝塔Node控制执行，不能复制命令直接越过门禁。

下一步应从干净且获准的main构建真实Node候选，并按同一候选补真实只读MySQL5.7权限/结构/EXPLAIN/容量/归属/证据预检，随后申请同版本正式放行。完整六项需求及真实来源、UI、1688人工操作、Chrome Cookie读取仍未签收。

## 参数摘要必须在停机前复算

正式 3061e82ab 的一次尝试因运维参数写出时对嵌套对象递归排序，改变了现有结构编译器的字节序，出现 expected 52114105 与 actual 2bc81c77 不一致。原始字段和数据未变，但不能据此改签摘要。该尝试在 fenced 握手之前以 task_cleanup_session_binding_invalid 中断，兼容日志为空，没有执行迁移或清理；原 Node 已按原门禁恢复，原失败审计和 prepared 记录保留，仅追加实际旧版 runtime_ready 事实及独立中断说明，不复用已中断的候选或审计。

新增本地 `verify_task_cleanup_schema_binding`：从读回的运维参数中保留 pristine_schema 嵌套字段顺序，用现有 Node 编译器复算并匹配原 schema_sha256。错误在构建、SSH、上传、暂停之前拒绝，不重排或重签结构摘要，不改变独立批准、权限、未知提交保护和实际迁移门禁。运维参数不要使用递归 sort_keys；写出后必须重新读取并验证。

正式会话子进程的 stderr 保存在 runtime/tmp 内的匿名临时描述符中，finally 关闭；只允许固定机器错误码通过 task_cleanup_child_ 返回，未知 stderr 不回显，避免把 Cookie、密钥或正文带入错误消息。没有新依赖、环境变量、CLI 开关、API 字段或数据库规则；OpenAPI 和 .env.example 不变。测试源码覆盖环境变量仅用于本地回退副本验证，不是运行配置。

验证：`python -B tests/unit/test_task_cleanup_schema_admission.py`、`python -B tests/unit/test_baota_account_task_cleanup_session.py`、`python -B tests/unit/test_baota_account_task_cleanup_package.py`。真实结构 fixture 的 JSON 往返与字段排序差异、本地入口禁止提前构建/联网、匿名诊断描述符关闭及未知 stderr 不回显均单独覆盖。

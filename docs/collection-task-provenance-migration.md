# 采集任务永久清理：溯源兼容候选

## 当前阶段

仅开发离线候选编译器，尚未注册自动迁移、执行 DDL、清理任务、发布或重启。候选不是可上线的完整迁移：保全读取链、停止写入、逐项指纹和正式授权尚未通过。不能把离线单测当成 MySQL 执行或业务保全验收。

2026-11-30 正式库通过固定指纹 SSH、`product_scout` 业务账号、只读事务核对为 MySQL 5.7.44。未出现排队、等待开始或执行中状态；仍有 163 条验证码受阻和 1 条 robots 受阻，不能视为采集成功。原始证据 175682、浏览器证据 14902、找货 1552、选品链 8，均未修改。真实外键图中，任务会级联删除浏览器作业，浏览器作业又会级联删除浏览器证据；解析样本还引用浏览器作业。不能仅让原始证据任务外键可空后删除任务，也不能关闭外键检查。

## 离线编译

```powershell
node scripts/prepare-collection-task-provenance.mjs SCHEMA_JSON NEW_PLAN_JSON
```

`SCHEMA_JSON` 是本项目只读元数据快照，不是数据库备份，不含业务正文或 Cookie。需包含 `read_only: true`、`identity.db/version`、完整 `fks/columns/triggers/column_effects` 及已核实的 `trigger_metadata_visible: true`。外键字段为 `table_name,column_name,parent_table,parent_column,constraint_name,delete_rule`；列字段为 `table_name,column_name,column_type,collation_name,is_nullable`。触发器元数据无权限时，空列表不能冒充“没有触发器”。本轮只读确认目标表无现有触发器，业务账号可看其元数据；不输出权限文本或授予新权限。

输出新 JSON 文件，独占创建、原字节回读并输出绝对路径/SHA-256/字节数。已有文件不覆盖。CLI 不导入数据库客户端、不读取环境凭据、不连接服务器、不执行 SQL；没有新增依赖、环境变量或运行服务。

## 候选语义

- 固定核对 17 条外部保全关联及执行表内部依赖。未知、新增、缺失外键、非原主键、列类型/排序规则漂移、已有触发器、自动更新时间/生成列等字段副作用或半完成历史字段均拒绝生成，不按表名前缀猜测清理范围。
- 关联覆盖原始证据、浏览器证据及作业编号、任务证据链接、找货、选品链、解析样本、ERP 导入回执、刷新/解析重放回执、结果投影去重回执、业务任务、调度和规则。保全账号、独立 `history_chain`、原 ID、结果、内容哈希、文件资产和业务/安全审计。
- 对每条关联添加可空 `historical_<原字段>`，先逐字段回填并输出空值安全的比对查询，再把活动关联改为可空 `ON DELETE SET NULL`。不复制任务正文或整张任务历史表。
- 未来现有写入方无需新增请求字段：INSERT 触发器从真实活动外键派生历史编号；UPDATE 时非空有效新关联更新对应快照，清空活动关联不抹去历史编号。历史字段不是任意输入的替代外键。它保存当前记录最后一个非空有效关联，不声称替代既有业务审计中的全部历史变化。
- 候选以逐条完整 SQL 语句数组输出；触发器含语句体，不能用普通分号切分。全部 DDL 仅为待评审候选，MySQL 5.7 多条 DDL 不具备整批事务回滚，后续执行器必须按真实阶段记录与回读，拒绝盲目重跑。
- `deletion_statements` 为空、`production_executable` 固定 false。候选不提供删除命令，也没有接入 `database/migrations` 或正式发布自动发现。
- 只提供清理前的逆变更描述。任何活动关联已解除而历史编号非空时，逆变更必须拒绝；永久删除后不能伪造任务或宣称可恢复，不创建生产备份或回退副本。

## 必须继续完成的门禁

1. 修改真实业务读取链：数据质量的列表、详情、下载文件元数据/账号、签发和下载审计已本地接入成对历史字段检测。旧结构保持原活动任务路径；新结构按原编号匹配三个留存归属索引，活动父项若存在仍必须匹配账号/来源/任务，不能回落掩盖冲突。规范记录及字段溯源还必须匹配原证据账号、Provider 和独立 history_chain。找货主品/图片、选品链、解析样本及商品完成判定仍有直接 INNER JOIN 活动任务/子查询的路径。迁移后原结果不能因任务删除而消失，也不能借历史编号越过账号/来源/独立历史链校验。仅替换为 COALESCE 不足以证明归属。
2. 清理前必须执行新增 `post_backfill_lineage_assertions` 并确认全部为零，核对原证据/任务/子查询的账号、任务关系、Provider、历史编号及原归属理由。`retained_ownership_indexes` 中的原证据、任务、子查询归属索引及原封存坐标必须保留，它们是溯源元数据，不是任务执行记录；不得顺手清理。保全指纹需覆盖全部留存业务行与证据原字节合同；本轮数量只是只读基线，不能代替内容及归属指纹。复用现有本地保全工具，但永久任务清理必须使用明确的保全清单，不能套用把采集任务本身也纳入“不允许改变”指纹的旧账号迁移合同。
3. 在不连接业务库的本地测试验证候选、后续读取与任务清理闭环；本轮没有创建隔离数据库、演练库或测试服务。
4. 另报正式迁移/清理门禁后，按既有正式协调入口核对版本、原结构、写入排空和数据保全。现有自动创建开关仍关闭；本候选不改变 Python、1688 节点、并发或来源恢复状态。

验证：`node --test tests/unit/collection-task-provenance-plan.test.mjs`。覆盖连锁关联、原字段不改、历史快照/空值、逆变更边界、元数据拒绝、CLI 原字节回读与碰撞保护；不代表已在 MySQL 执行触发器或 DDL。

## 证据读取兼容的本地验证

### 业务任务与 17 条保全关联的收敛核对

`tests/unit/retained-business-task-preservation.test.mjs` 直接执行现有 `MySqlBusinessTaskRepository` SQL，确认删除原采集任务后，业务任务列表、详情、评论、原指派人、进度、事件及自己的原操作回执仍在；跨账号 action/comment/update/remove 仍在读取操作回执前被拒绝。HTTP 原详情/列表保持可读，其他账号为 404，已退役的任务创建路由未重新注册。

这里没有发现需修改的业务任务运行逻辑，故不改它。活动 `collection_task_id` 清空是正确结果，不能为显示“还在运行”而恢复旧关联；原编号仍在数据库历史字段保留。操作重试仅返回原回执，不重新执行业务变更。新夹具还比对业务表原字节视图，区分正常 `SELECT ... FOR UPDATE` 锁读和真正 DML，不把 UPDATE 关键字出现一次就误判为写入。

机器可读清单 `docs/collection-task-preservation-gates.json` 对齐固定 17 条外键，逐项列出真实源码、相关验证及边界：历史结果读取、浏览器文件、只依赖活动执行的投影、账号模式已拒绝的旧刷新/重放入口、调度的活动指针，不把它们混成一种“历史任务”。清单仍标记 complete=false、production_executable=false，删除语句为空；它不是执行器或正式放行。调度开关、来源状态、首页布局与 Cookie 助手仍需正式版本实测，不能用本地保全测试代替六项整体交付。

### ERP 原导入回执：任务删除后仍按原归属读取

已在真实内存 SQL 复现旧 `accountErpImportReplaySql` 的 INNER JOIN 缺口：相同账号、幂等键及原回执在任务存在时成功，原任务删除后变为 `erp_account_import_not_ready`。现仅为 `replayAccountImport` 增加已安装历史字段的读取兼容；旧结构仍走原查询，不开放新 ERP 导入。

只有原 task_id 与 historical_task_id 同时为可空 ASCII char(36) 才使用历史路径；部分字段、错误类型、空值规则或字符集均拒绝。回执仍按当前已验证账号及原幂等键查找，原任务留存归属必须匹配账号和 contract_version=25 的归属理由；活动编号与历史编号冲突、尚存父任务属于别的账号、JSON 结果任务编号不等于原编号均拒绝。不把 NULL 字符串化、不伪造任务、状态、租约或新业务结果。

接口和响应字段不变：原回执返回原 task_id、计数和结果；HTTP 201 不表示已删除任务仍运行。其他账号或未知键仍不可导入，未验证登录账号继续拒绝。该 POST 账号路径只读取旧回执，不执行导入、采集重试、死信重放或数据库写入。旧来源刷新/重放在账号模式先拒绝旧入口，不因类似代码而顺手修改。

验证：`npm run build:api`，然后 `node --test tests/unit/erp-import-task-history.test.mjs tests/unit/erp-product-import.test.mjs`。新增用例执行真实仓储 SQL、原生归属及 HTTP 注入；SQLite 仅适配元数据与锁语法，不代表 MySQL 5.7 行锁、正式清理或上线验收。无新路由、配置、依赖；未来获批安装后需统一更新 Node 包，本次不发布、不重启、不执行迁移。

### 安装兼容字段前后：独立的原数据保全阶段

`captureTaskCompatibilityPreservation(connection, { evidenceRoot, assertFence, stage })` 必须分别以 `stage: 'before'` 和 `'after'` 采样，由 `compareTaskCompatibilityPreservation(before, after)` 比较。它覆盖**全部 BASE TABLE 的全部原有行，包括九张执行表**，此时不允许清理任何任务、队列或执行历史，也不把活动外键规范化为历史编号。账号、Provider、history_chain、载荷、原引用、结果、审计、实际文件和执行计数全部保持。

唯一允许的结构差异是候选精确列出的新增历史字段（17 个引用及原查询/找货快照字段）以及那 17 个原活动外键变为可空；其他原字段、类型、主键、空值规则、表集合变化仍拒绝。before 阶段若发现任何候选历史字段已存在、after 阶段缺少任何一个、原活动引用被清空或不等于历史引用，均拒绝继续，不能把半完成 DDL 当作全新安装。新字段的正确类型、原查询快照内容和四项归属门禁仍须单独回读核验，原数据指纹不能替代它们。

两种指纹使用不同 protocol 和阶段标记，兼容安装的 before/after 不能冒充任务清理的 before/after，反过来也不允许。采样连接与停写约束沿用下节：独立空闲连接、只读一致性事务、事务外重新检查围栏；本库既不安装 DDL，也不删除任务。

本次通过固定 Ed25519 指纹、本项目 Windows 凭据引用及 `product_scout@127.0.0.1` 只读事务核对正式 MySQL 5.7.44：224 张 BASE TABLE 均有主键且无前缀主键；file_assets 的 account_id 为非空 ASCII char(36)、historical_context 为 JSON；collection_tasks 的 request_id/trace_id 均为非空 ASCII varchar(128)；三个候选历史索引名均未占用。该结果仅证明这次元数据观察，不代表迁移时可跳过重新核对，更不是全表哈希、文件读取或性能验收。未读取业务正文、修改权限、上传文件或执行数据库写入。

### 兼容回填完成后、任务清理前后的保全指纹

新增内部库 `scripts/lib/task-cleanup-preservation.mjs`，不注册 CLI、数据库客户端或自动执行入口。它只能使用调用方提供的**独立空闲只读连接**和覆盖全项目写入方的停写围栏；不能传入正在执行写事务的连接，否则 MySQL 的 START TRANSACTION 可能提交已有事务。围栏由正式协调器独立维护，本库的回调不是授权，也不能代替排空、权限或维护窗口确认。无法围住所有写入方时拒绝执行，不擅自停止 Python 或其他服务。

`captureTaskCleanupPreservation(connection, { evidenceRoot, assertFence })` 在兼容字段已经安装且回填核验后采样。它枚举本库全部 BASE TABLE，仅排除固定九张执行表的**行内容**，其他表的全部字段均参与服务端行哈希，包括账号、Provider、history_chain、归属、业务结果、任务和历史审计；不会按关键词忽略新增业务表。必须有完整非前缀主键，按原主键做每页 250 行的键集分页，复合主键同样适用。唯一规范化是已确认的 17 条活动外键用 COALESCE(活动编号,历史编号) 表达；历史字段本身照原字节参与，活动编号与历史编号冲突直接拒绝。不忽略任何其他字段或新增快照。

另对全部 evidence 类文件检查留存账号归属、原生账号、有效归属理由、实际路径、字节数与 SHA。旧组织路径仍走原严格校验；账号路径走独立账号校验入口。已逻辑删除且采样前就缺失的文件明确记为 `preexisting_deleted_missing`，不称作已验证或恢复；若清理前存在、清理后消失，观测指纹改变，仍拒绝。正常文件缺失、篡改、路径或归属错误均阻断。

`compareTaskCleanupPreservation(before, after)` 只证明保留数据相同，不代表任务已删除；`verifyTaskCleanupResult(before, after)` 还要求快照内九张执行表的实际计数全部为零。完整表集合、列元数据、主键、会话设置、保留行、文件观测任一变化均拒绝，不允许用“数据没变”代替真正清空队列。结果只返回哈希、表名和计数，不返回原文、Cookie、行 ID 或文件路径。

只读事务结束并 ROLLBACK 后，才再次从新视图验证停写围栏，避免在同一个 REPEATABLE READ 快照中漏看围栏丢失。清理验收指纹期间不得新增业务/审计行；新增清理回执须在该保全核验之后由正式协调器按获批事务边界追加，不改原审计。本库没有删除、迁移或授权能力，不能直接作为正式执行器。

验证：`node --test tests/unit/task-cleanup-preservation.test.mjs`。实际内存 SQL、复合主键跨页、独立文件字节及篡改用例证明清理专用合同；对照旧账号迁移指纹，确认不能复用其“忽略账号/history_chain、保留 collection_tasks”的不同目的。SQLite 只适配元数据、事务、MySQL 哈希函数及 `<=>`/BINARY 方言，不代表 MySQL 5.7 执行、性能或正式文件验收。安装兼容字段前后的原数据保全使用上节独立 protocol；本节清理快照从兼容回填完成后开始，不冒称覆盖前置 DDL。候选 v6 仍禁止正式执行。

### 浏览器证据归属与引用门禁（候选 v6）

原候选仅校验原始证据、逐任务证据关联和找货三组归属，未覆盖浏览器附件与文件。v6 在 `post_backfill_lineage_assertions` 追加第四项：原 task/subquery/job 三个活动编号必须与历史编号相同，原子查询和浏览器作业必须对应同任务、Provider；附件、任务、子查询和文件的留存归属必须同账号且归属理由有效，文件原生账号、类别、大小、SHA 必须对应。查询从全部浏览器附件计数，不通过 INNER JOIN 把异常附件静默过滤掉。

`browser_evidence_preservation.required_readonly_preconditions` 要求另读实际 `file_assets` 元数据，缺表、非原生账号结构、混合旧组织字段、错误类型或可空账号均拒绝。既有只读外键快照没有该表元数据，不能视为已通过。`after_purge_assertion` 在活动关联解除后仍校验留存账本与任何尚存父项，父项冲突不能用历史回落掩盖。

这两项都是必要条件，不能单独证明删除前后全部原字段未变；父项删除后原 Provider、历史作业编号等仍需清理前后完整指纹对应。实际文件字节须另外校验，不能用文件索引的 SHA 代替读取原文件。v6 仍为 `production_executable=false`、删除语句为空，未执行任何 DDL 或清理。

本地验证：`node --test tests/unit/browser-evidence-preservation.test.mjs tests/unit/collection-task-provenance-plan.test.mjs`。在内存夹具执行实际计数谓词及元数据检查，只将 MySQL `<=>` 适配为 SQLite `IS`；不是 MySQL 5.7 行锁、触发器、正式归属或正式文件验收。无新接口、配置、依赖或重启要求。

### 浏览器证据文件的账号目录校验

`scripts/verify-account-evidence-files.mjs` 新增内部导出 `checkNativeAccountEvidenceFile(root, assetRow, expectedAccountId, onChunk)`。`expectedAccountId` 必须由调用方从已核实的保留归属取得，不能直接信任资产输入；函数本身不签发下载授权，也不验证数据库归属账本。路径只接受该账号、该资产的固定 `accounts/<account>/evidence/<asset>/content.bin`，复用原有文件大小、SHA-256、普通文件、硬链接、真实路径及读取前后元数据检查。旧组织目录校验入口及旧 CLI 的隔离库边界不变；本次不启用该旧 CLI、不创建隔离目录或备份。

`node --test tests/unit/retained-browser-evidence-files.test.mjs` 覆盖合成候选外键 `SET NULL` 语义下的两类浏览器证据：删除原任务后作业和子查询消失，两个独立资产、原账号、历史编号和实际文件字节仍保持；并覆盖跨账号/资产路径、路径穿越、大小/哈希、硬链接、丢失文件与流回调失败。SQLite 只是外键行为夹具，不代表 MySQL DDL/触发器或生产文件已核验。

现有 API 读取中，解析样本固定快照的历史查看已单独保全；可新增样本候选仍要求真实成功作业，不应从已删除作业制造候选。数据质量下载入口以 `raw_evidence` 为对象，并非浏览器附件下载入口，本次不冒用它或新增下载权限。后续正式清理门禁仍须接入独立的完整保留归属、引用清单和实际文件校验；仅函数通过不能替代正式验收。

### 删除原任务后的原生去重回归

`node --test tests/unit/evidence-dedupe-after-task-removal.test.mjs` 在内存 SQLite 上执行当前 Worker 的 `findExisting`、`findExistingRecord` 和 `linkExisting` 实际 SQL。原采集任务及子查询删除后，账号当前链（32 字节全零）的既存证据仍能复用；新关联写入本次任务、子查询、请求及账号归属，不改原证据与文件索引。不同账号、来源、非当前历史链或归属不符均拒绝匹配/关联。包装字节变化但规范化事实完全相同时，沿用原文件并审计两个哈希；事实变化则拒绝去重。

这是新增回归覆盖，不是修正已证明有缺陷的运行代码。夹具仅适配十六进制二进制常量、元组数组参数和 SQLite 不支持的锁语法；不覆盖完整 `persist` 租约门、真实文件读取、MySQL 5.7 锁/触发器或正式数据保全。逐关联历史查询快照仍由候选迁移的独立门禁验证，不能由本测试推定已安装。浏览器证据文件在删除作业后的访问与保全指纹仍需独立验证；不得据此执行迁移或清理。

`node --test tests/unit/evidence-task-lineage.test.mjs tests/m03-06/evidence-data-quality.test.mjs`。新增用例在当前本地 Node 22 内置 SQLite 的内存夹具上执行真实仓储 SELECT，再通过原下载服务核对实际合成文件字节/SHA 和两次独立审计。只适配 SQLite 不支持的 FOR UPDATE 与 BINARY 路径排序规则，不改变待测 JOIN/归属谓词。它不是 MySQL 5.7 语法/行锁或正式保全验收；没有创建外部库、测试服务、新依赖或生产 Node 版本要求（运行代码仍为原 Node 20）。

尚未解决的完成判定血缘：`packages/database/src/selection-completion-policy.ts` 使用原子查询 `target_json` 中的 `projection_type`、`opportunity_id`、`main_asin` 及原事件 task_id。仅留任务编号不能替代这条业务证明；后续须沿真实字段合同保全必要业务血缘，不能因删除任务而把原完成商品隐藏，也不能把缺失证明视为通过。目前候选仍拒绝正式执行。

本轮仅本地提交读取兼容，不发布。后续正式安装 API 读取模块需一致打包并由宝塔加载新 Node 包，另过门禁；不要求重启 Python 或 1688 节点。没有新增配置、接口路由、依赖或并发调整。

## 竞品详情与每条证据关联的查询血缘

仅本地实现 `MySqlCompetitorRepository` 的账号原生读取兼容，未发布。旧结构仍走原路径；新结构需原始证据两个历史编号及证据关联表的四个完整字段，部分字段或类型不符直接拒绝。

原始证据可被不同任务去重复用。原始采集任务 T1 的查询目标不一定是后来关联任务 T2 的业务目标，因此不能把所有业务查询目标绑定到原始证据上。候选只在现有 `collection_task_evidence_links` 逐关联增加 `historical_subquery_target_json`（原 `collection_subqueries.target_json`，JSON 格式不改）和 `historical_subquery_ordinal`（原 ordinal）。不复制任务状态、租约、尝试次数、事件队列或商品正文，不创建任务历史副本，不向 API 返回该内部快照。

候选在解除活动外键前先复制目标与序号、逐项二进制/空值安全比对；已有写入路径由该表的有界触发器从原配对 task/subquery/provider 派生，不能由浏览器伪造。清理后保留旧快照；清理前原查询若仍存在但与快照不一致，读取拒绝历史回落。两条 post_backfill_lineage_assertions 同时检查原始采集与后续关联的账号/来源/历史链/归属，不能把合法去重复用误判为同一个采集任务。

依照 MySQL 5.7 的外键动作不触发触发器约束，快照必须在清理前完成，不能依赖删除时捕获。[官方限制](https://dev.mysql.com/doc/mysql-reslimits-excerpt/5.7/en/stored-program-restrictions.html)。本轮只编译候选并以本地内存夹具执行读取谓词，未在 MySQL 执行 DDL 或触发器。

竞品详情仍核对快照 source_ref 的原 task/normalized ID、对应关联、原竞品 ID、原 ASIN、原 projection_type、Amazon URL、账号与独立 history_chain。原始证据和后续关联分别验证各自的留存归属；来源停用不抹去历史事实，也不会显示来源已启用。仍未改造共享选品完成门禁、找货、选品链及解析样本；证据去重/持久化和后续投影的生产者/消费者还须一起验证，候选继续保持 production_executable=false。

本地验证：`node --test tests/unit/competitor-query-lineage.test.mjs tests/unit/collection-task-provenance-plan.test.mjs`。复用当前本地 Node22 内置 SQLite 的内存谓词夹具，不新增依赖、生产服务、配置或 Node20 运行要求；MySQL 字符集转换/函数在合成 ASCII/JSON 夹具中适配，不将其称作 MySQL 5.7 语法、锁或正式保全验收。API 字段/路由不变，后续加载新 Node 包仍须另过正式协调门禁，本轮不重启 Python 或 1688。

## 选品共享判定与来源时间线（本地，未发布）

`historical-business-reads.ts` 仅在启动只读元数据确认完整六字段且 API 处于 retired 原生账号模式时启用；旧结构不变，部分结构失败关闭。它是仓储局部适配，不修改共享连接池、写入语句或任务接口。prepared execute、普通 query 和只读快照连接均保留原参数绑定。没有新增环境变量、API 字段/路由、依赖或数据库执行。

固定业务证明别名按每条证据关联的原 task/subquery/target/ordinal 读取，仍核对留存账号归属、原始采集和后来关联分别对应的父项、来源及 normalized/raw 独立 history_chain。活动父项存在但冲突时拒绝历史回落。原分类事件的 task/subquery、main ASIN、候选原标题、substitute 引文、模型/输入指纹、最新同任务事件和更新的同主品事件否定逻辑保持不变；最少五个独立竞品的门槛不变。不能把这层适配当作其他业务读取链已经完成。

选品时间线使用留存证据及封存归属继续显示来源、证据；活动任务真实存在才显示任务执行节点，删除后不伪造任务状态、时间或请求编号。实际尝试记录查询不改。

本地验证执行实际共享五竞品 SQL、实际仓储时间线 SELECT 和六种目录视图的 prepared 语句；内存 SQLite 只适配 MySQL 字符集/JSON 函数的合成输入，不代表 MySQL 5.7 语法、锁、执行计划或正式保全验收。曾发现夹具将 COLLATE BINARY 当作 MySQL BINARY 前缀剥除的语法错误，已改为仅在夹具使用 NOCASE 排序名称，生产 SQL 未因此改变。

仍须完成：找货/主品/选品链/解析样本以及生产者、去重、写入兼容和全量保全指纹；补齐历史关联查询索引、只读 EXPLAIN 与容量门禁后才可提出正式迁移。候选 v4 继续 production_executable=false，无永久删除语句。本轮不发布、不重启、不迁移、不改并发、不恢复来源或重放死信。后续 API 安装须同版本经协调发布并由宝塔加载 Node；Python/1688 不需更新。

相邻选品策略测试的两个历史断言仍要求已不存在的 q_detail/l_primary 组织坐标，已改为断言现行的任务父项坐标、主品与 opportunity 坐标、原证据及 source_ref 任务绑定；实际共享策略源码没有改变，不能为迁就旧测试重新引入已退役字段。首次扩展回归 96 项中 2 项失败的原始输出保留，修正后重跑全部同范围检查。

## 找货记录、图片与报价保全（本地候选 v5，未发布）

实际找货列表、分页定位、详情及报价对比已接入原生账号历史任务证明。普通机会引用仍校验真实机会账号；旧导入的非 UUID 引用且没有候选时，仍须匹配原任务 request_id/trace_id，不把任意历史编号当成通过。活动任务存在但账号、原编号或审计坐标冲突时拒绝回落。详情保留原 task ID 作为溯源，活动任务删除后 collection_progress=null，不伪造进度。

只留 task ID 不够：历史导入校验需要原任务审计坐标，空结果找货也可能有原图片查询。离线候选因此在 sourcing_searches 保留 historical_task_request_id / historical_task_trace_id（原 VARCHAR(128) ascii）及 historical_image_subquery_id / historical_image_provider_id / historical_image_target_json / historical_image_ordinal。图片目标 JSON 和序号沿用原始子查询格式；按原 ordinal 选取首条有原账号子查询归属、来源为1688_search且 image_url 为 HTTPS 的查询。不复制任务状态、尝试、租约、队列或商品正文。历史任务编号及这些快照仅由原父项派生，活动任务为空时保留旧值。后台 API 字段和原权限不变，没有新增用户设置。

图片首先沿用原查询；缺失时仍使用经主品 ASIN、原始采集归属、Provider 与独立 history_chain 证明的原 Amazon 图片，不扩大既有 URL 范围。报价比较与业务写入父项校验兼容历史任务，不自动创建、重放或恢复采集；全部写入后续仍须完成真实生产者/消费者及事务回归门禁。

启动只读检测要求共享查询快照完整、找货七个历史字段完整且类型/ASCII/可空约束正确。三项非前缀 BTREE 索引必须按列序精确回读：collection_task_evidence_links 的 idx_collection_evidence_historical_query（historical_collection_subquery_id,provider_id）和 idx_collection_evidence_historical_task（historical_collection_task_id,raw_evidence_id），以及 sourcing_searches 的 idx_sourcing_historical_task（historical_collection_task_id）。旧结构不启用历史路径；部分字段或索引漂移失败关闭。候选在任何 ADD INDEX 前要求精确索引名碰撞计数为零，不覆盖旧索引，逆变更先删除本候选索引。没有实际执行 DDL 或 EXPLAIN。

候选 v5 仍 production_executable=false、deletion_statements=[]。新增源列元数据在本地夹具中依照原 0016e 迁移的 request/trace VARCHAR(128) ascii 补齐，尚未重新采样正式库这两列；旧只读正式元数据快照没有被篡改。正式放行前必须重新核对源列与索引元数据。还须核验各生产者在采集子查询归属落盘后才捕获图片，以及之后 target/归属变更时的刷新顺序；不能仅因本地读取通过就安装候选。选品链/解析样本、去重持久化、完整保全指纹及 MySQL5.7 执行计划/容量仍未通过。

本地测试：node --test tests/unit/sourcing-task-lineage.test.mjs tests/unit/collection-task-provenance-plan.test.mjs；实际仓储 SELECT 在合成内存夹具中执行，SQLite 的字符集/JSON/数组参数适配不是 MySQL 行锁或正式验收。没有新依赖、环境变量、路由或 API 字段。后续若正式安装，须一致发布源码并仅通过宝塔加载 Node；本轮不发布、不重启、不迁移、不删除，不修改 Python/1688/并发/熔断。

相关回归首次 202 项有 10 项历史失败；用原始仓储源码和同输入重放原有 188 项，失败名称完全相同。已修正相邻夹具的原生账号构造模式、旧 scope 列断言、采集账号切换与父归属探测、现行事件审计参数位置及静态脚本占位符断言；不改变 Worker 调度生产代码或放宽业务校验。新增 backfill 与保全断言在内存夹具执行，验证首条未归属图片查询不能抢占原图，后续目标或归属漂移会产生非零 mismatch。新增第3条找货/任务封存归属断言，前两条原证据/证据关联断言保持不变。

报价确认的实际候选 SELECT 也增加 normalized/raw 独立历史链证明；本地测试在原操作记录读取边界主动中止，不写入任何报价，用于证明允许有效候选而拒绝跨链候选，不冒称完整真实报价写入验收。同时修复公共 raw 证明使用外层别名 e 时被内层同名遮蔽的问题：改为独立内部别名并拒绝内部保留别名，实际双证据负例在旧实现失败、修复后通过，不能借另一条有效证据放行当前无效证据。

## 选品链与固定解析样本（本地读取兼容，未发布）

选品链账号只读历史保留原 journey、决定、签署人、request/trace、原 task ID 及仍有权限的机会/证据。任务真正删除后 task_status=null，原业务 state 不改，不伪造已完成、归档或执行中的任务。保留任务归属索引，活动父项若仍存在必须属于同账号；编号冲突、外来父项、缺失封存归属均拒绝回落。原生账号模式的 POST 创建/决定入口仍不注册。实际 Fastify inject 验证删除后 GET 200、外账号404、POST404且无写入；无浏览器前端消费端新增，不恢复已退休页面。OpenAPI 补齐已有账号只读响应分支及 nullable task_status。

固定解析样本的 snapshots_json / baseline_output_json / 审批 / 重放记录本来就留存，不需要复制 browser_collection_jobs。列表、详情、原操作回执及审批统一使用原 browser_job_id 或其成对历史编号，拒绝冲突或两者都缺失，不再把 NULL 字符串作为编号。只有仍存在的真实浏览器作业才作为新样本候选；删除作业不会重建候选或自动解析。审批继续禁止创建人自审，保留版本冲突检查、单次操作记录和平台审计；内存夹具执行了审批/幂等重读，并核对只写一条审批审计。DTO 映射集中到 provider-parser-sample-view.ts，两个仓储共用同一身份/审批视图，原700行架构断言保留。

启动只读元数据核对 selection_journeys.historical_task_id 与 provider_parser_samples.historical_browser_job_id 均为可空 CHAR(36) ascii，且共享历史布局已通过。字段已包含在候选 v5 的原17条兼容关联中，本轮不新增 DDL。旧结构不启用新路径；不完整或错类型的历史布局失败关闭。无新增环境变量、依赖、端口或用户开关。未来安装必须一致打包新映射/仓储/启动模块，再由正式协调入口加载 Node；本轮不发布、不重启，不更改 Python/1688/并发。

生产者追踪纠正了一个未确认的风险：appendCollectionSubquery 自身不写归属，但实际 scheduleCoreCollection 在返回前批量登记任务/子查询/事件归属，调用者 await 后才 INSERT/UPDATE 找货。已增强现有18项归属回归，其中原生任务场景实际走 account_id SQL，并在每次找货插入前断言任务与所有对应子查询归属已登记。没有修改 Worker 的调度或恢复逻辑，也没有因此开启旧ERP导入。其余生产者组合、直接证据持久化/去重、浏览器证据读取与完整保全指纹仍须继续核验，不能将该局部证明当作所有清理门禁通过。

扩展初次222项中的8项失败，在四个原始仓储源码（包括静态读取）重放的212项原有测试中同名复现。已修正相邻旧夹具的元数据返回、继承事件列的绑定位置、现行1688历史检查入口断言；保留路由目录和API超管校验、五项质量门及原证据身份断言。另把重复样本DTO抽取复用，未放宽原样本模块700行阈值。新用例使用本地Node22内置SQLite合成夹具执行真实仓储SQL及事务，不是MySQL5.7行锁、DDL或正式验收，不改变生产Node20要求。

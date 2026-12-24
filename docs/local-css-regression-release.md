# CSS 与模块边界修复的精确正式发布

本路径只发布已验证的 6c16c34e509dbcbdef7b1c301c911aaee05cd21f 功能源码。后续提交只准包含发布器、定向测试和本说明／Feature Map；原预算、历史图证、业务规则、运行环境和数据库保持不变。

## 入口与门禁

从干净且与实际远端 main 完全相同的本地 main 执行：

```powershell
python -B scripts/deploy-account-baota.py --css-regression-only --expected-previous-sha bcbb9986c5bf5ea58fe8368ca10f646b2d168e14
```

先通过原源码格式、运行文档、发布矩阵、M07-03 门禁及 API／Worker／Vue 构建、固定 CSS／JS 预算；再校验固定 SSH 主机指纹、宝塔对象、原正式版本及精确文件摘要。不能使用全量 --execute，它涉及未获本轮授权的迁移和 Python。

仅覆盖 API server.js、Worker index.js，并增加 create-operations-runtime.js、worker-provider-runtime.js、worker-runtime-lifecycle.js 三个直接依赖；五个编译摘要固定，两个旧入口必须逐字节等于父提交 3571a0a7b17042c4c7b9cec8deb119c526058d6e 的编译结果，三个新文件必须不存在。其他后端文件全部作散列保全。

沿用领取暂停的唯一 owner、新鲜同进程 Worker 和连续四次全零门禁。停写确认不充分时不安装或重启。通过原宝塔协调器只重启 ai选品 Node 一次；不操作 Python、1688、AI 节点、并发、Cookie、来源开关、死信或数据库。排空检查只读数据库。

静态包只有 index.html 和版本化 assets，先资源、读回，再切换 index；旧资源及稳定文件不覆盖、不删除。原受限配置和 BUILD_SHA 不改，真实 UI／模块修订由新的独占审计回执记录，不把旧健康版本号冒称新构建。

发布前后必须验证完整后端差集、Python PID 和启动时刻、配置摘要、旧资源摘要与严格 available 健康。新的阶段审计写在 runtime/verification/css-regression-release-<source_sha>.jsonl，保留 prepared、four_zero_gate_verified、node_installed、completed 或 interrupted；未知阶段不可盲目重跑。只有重启前部分写入失败可用内存中的原字节恢复，不创建任何部署回退副本。Node 已安装后失败不自动回退或二次重启。

本轮没有新增环境变量、业务 API、数据库结构或依赖。页面使用方式不变。正式端只在本地与只读门禁通过后执行；本地单测不能代替上线后的布局及健康验收。

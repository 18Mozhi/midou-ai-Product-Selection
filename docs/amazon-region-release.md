# Amazon 登录态地区修复精确发布

本入口仅用于当前运行基线 `bcbb9986c5bf5ea58fe8368ca10f646b2d168e14`，源码差集基线 `602cfac3d131aef0a61687ad85570cd3c5bed6a1`。不是通用升级或迁移入口；基线有漂移即停止，不改旧入口的散列约束。

## 执行

在干净、已验证且 HEAD 与实际远端 main 完全一致的本地源码执行：

```powershell
python -B scripts/deploy-account-baota.py --amazon-region-only --expected-previous-sha bcbb9986c5bf5ea58fe8368ca10f646b2d168e14 --expected-module-sha256 d4e31b575851c4f352a5e8a53922fae4355a5d6400486a4e40ca0fe7255a8a06
```

复用既有 SSH 凭据引用和固定主机指纹、本地缓存依赖、源码格式/运行文档/发布矩阵/m07-03 门禁。按仓库依赖顺序构建全部工作区（含 config、Playwright crawler、API 和 Vue 静态包），避免旧缓存声明文件造成误判；上传范围仍只有下述精确产物，不在服务器构建。

## 允许范围

- 只安装五个精确绑定旧散列的产物：config/index.js、playwright-crawler/index.js、amazon-administrator-session.js、amazon-delivery-request.js、amazon-administrator-session.d.ts（均在原 dist 目录）。内容相同的文件不重写。
- 仅将受限环境文件的现有 `AMAZON_PUBLIC_DELIVERY_POSTAL_CODE` 设置为用户批准的 `10001`；键缺失时追加。只接受原值 94404/10001，重复键或其他值拒绝。其他环境字节不变，环境正文仅驻留服务器内存，不上传、回显或备份。
- 前端只安装本次 main 构建的 index 和哈希命名 assets；原浏览器助手和稳定资源不变，历史哈希资源不删除。
- 原领取暂停以唯一 owner 管理；必须四次连续全零及最终全零，再调用原安装器的项目锁、宝塔对象、停用备份任务、运行账本和迁移版本校验，只经宝塔重启 `ai选品` Node。验证 API/Worker 新进程、原 Python 身份、全部未授权文件和公开静态文件后解除本次领取暂停。
- 不操作 Python、1688、并发、MySQL 结构或业务数据，不运行迁移/清理/死信重放，不调整自动创建开关，不操作 AI 模型服务。

安装回执位于正式 runtime/verification/amazon-region-release-源码SHA.json，仅含散列及元数据；不生成部署或数据库备份。运行基线 BUILD_SHA 仍为上述 bcbb，精确覆盖源码版本另记 source_sha，不能据此声称整个 Node 包升级。

## 失败与验收

原安装器只在重启前的部分写入失败时从内存撤销本次写入，不保留回退副本。遇到 installed/重启已返回/响应未知时，不盲目重试、不重复重启；先核对阶段、PID、文件散列及暂停 owner，保留真实审计。临时上传仅按自身散列清理；碰撞文件不删除。

发布成功不等于来源恢复。管理员在本平台采集来源执行一次真实检查，要求浏览器与 Python 两条支路搜索及同一商品详情全部通过，再通过原审计入口恢复 Amazon；验证码、登录、邮编任一不通过仍保持受阻，不降标准、不扩大权限、不自动重放任务。

离线验证：`python -B -m unittest discover -s tests/unit -p test_baota_amazon_region_release.py`，以及管理员 Cookie/地区准备相关单元和原生浏览器回归。

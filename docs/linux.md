# CloudWeft Linux

Linux 使用原生 FUSE3 文件提供程序，所有云端读写、文件身份、网盘适配和版本校验通过三平台共享的 AList Bridge 完成。Nautilus 显示文件状态和离线操作。

## 安装与运行

在 Ubuntu 上执行 `bash linux/install.sh`。安装器配置 AList、共享 Bridge、FUSE3 和用户级 systemd 服务；现有 AList 配置及 `~/CloudWeft` 挂载路径保持不变。旧版本迁移前检查待上传数据及打开的文件，旧缓存保留供恢复使用。

服务为 `cloudweft-alist.service`、`cloudweft-bridge.service` 和 `cloudweft-linux.service`。AList 管理界面为 `http://127.0.0.1:5244`。账号配置后自动发现存储。使用 `python3 linux/cloudweft.py status` 查看挂载状态。

## 离线与写回

首次打开小文件时保存完整本地副本，大文件支持按范围读取。Nautilus 的永久离线保留操作下载完整内容并固定，释放空间操作仅清理无待上传及冲突的本地副本。默认每个存储的普通缓存上限为 30 GiB，可用 `CLOUDWEFT_CACHE_BYTES` 配置，固定文件及待上传内容不受自动清理影响。

本地修改和基准版本记录在 SQLite 中，文件写入同步到磁盘。重启后恢复待上传任务，联网后后台重试。覆盖远端文件前 Bridge 保存旧版本快照并核验远端版本；检测到冲突时保留本地及远端内容。快照存储在 `~/.local/share/cloudweft/snapshots`。AList 部分网盘没有原子条件写入接口，直接在网盘网站同时修改仍可能产生竞态；冲突解决与历史版本恢复的完整界面尚未实现。

断网时可读取已固定内容、编辑已缓存文件，并在已知目录中创建本地文件；新文件在实际内容写入后进入待上传队列，获得云端确认后绑定远端文件身份。百度网盘不支持零字节文件，因此空文件在该网盘上保持待上传状态，直至写入非空内容。新建目录、远端重命名和删除仍需要 Bridge 及网盘在线。安装器在本地根目录创建索引排除标记，避免桌面搜索递归下载云端文件。文件状态直接读取本地持久化元数据。新安装的 Nautilus 扩展在下次启动 Nautilus 后生效。

## 验证

- 单元测试：`/usr/bin/python3 -m unittest discover -s linux/tests -p 'test_*.py'`
- 共享 Bridge：`node --test shared/bridge/sync-policy.test.js`
- 隔离真实挂载测试：`/usr/bin/python3 linux/tests/native_integration.py`

集成测试启动独立 AList、Bridge 和临时 FUSE 挂载，检查读写、离线、重启恢复、固定、释放空间、快照及版本冲突，不修改正式网盘。

可选真实网盘测试：`/usr/bin/python3 linux/tests/live_cloud.py ~/CloudWeft/baidu ~/CloudWeft/quark`。仅在具有测试写入权限的网盘运行。测试创建随机命名的独立目录，验证上传、覆盖、离线固定、释放缓存、云端重新下载、重命名和删除；成功后清理测试目录，失败时保留测试文件供诊断。2026-12-03，Ubuntu 上已通过百度网盘及夸克网盘的真实挂载测试。

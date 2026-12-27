# 0.2.0 开发版运行与接口

当前源码标记为 **0.2.0-dev**。请在独立目录和测试卷上验证。画廊与文件直链可分别开启，两者初始均关闭。画廊正式注册了 ArtStation 和 X。Behance、哔哩哔哩和 Imgur 只提供[隔离验证入口](#候选站点实测)。这三个站点的真实下载结果仍待确认。

## 启动与升级

[本地启动命令](archive/backend.md#本地启动)、[同源接入](archive/backend.md#前端同源接入)、[NAS 构建与启动命令](archive/backend.md#nas-容器)、[Compose](../deploy/compose.example.yaml)和[环境变量](../deploy/.env.example)沿用原配置。[本地检查](../README.md#本地检查)包含构建和离线测试。旧手册中的通道范围和旧版进度说明以本文为准。

1. 停服，成套备份配置卷、SQLite 及其日志、下载卷、密码文件和原镜像。用副本试升级。Web 和后端从同一次提交构建，保留单容器、单 Uvicorn worker。
2. 启动时在实例锁内补通道、引擎、清单和文件断点表。保留旧画廊开关、任务 ID、请求键、账号目录、成功时间及媒体索引。旧分页游标不能证明清点完成，未完成任务会在原有时间范围内重新清点。再启动一次检查迁移可重复。
3. 登录后在下载设置开启所需通道。文件并发默认 2，可设为 1～3。画廊独占一个执行槽。每个文件仅使用一条媒体流。限速单位为 bit/s，界面速度为字节/秒。全局和本通道的非零上限共同生效，实际速度还取决于同时传输的任务。
4. 仅对外共享 `downloads/galleries/`、`downloads/files/` 中的成品。配置卷下的 `sources/` 含恢复所需的完整私有链接，单个来源文件权限为 0600。完成、替换和删除时清理，启动时回收孤立来源。取消后仍能重试，需彻底移除来源时删除任务。不要共享数据库、Cookie、密码、暂存目录、来源目录或备份。
5. 回退时停服并另存新增成品，恢复同一时点的整套旧备份及镜像。禁止用 0.1.2 调度器打开已迁移的数据库。

## 管理页与 API

沿用[会话与写请求保护](archive/backend.md#调用方式)和[画廊授权操作](archive/backend.md#导入授权)。写请求带 `X-NFM-Request: 1`，请求体不超过 1 MiB。前后端实现见 [main.py](../server/app/main.py)、[类型定义](../web/src/types.ts)和[客户端](../web/src/api/client.ts)。

| 场景 | 操作 |
| --- | --- |
| 设置 | 先读 `GET /api/settings`。修改完整配置并保留整数 `revision` 后 `PUT /api/settings`。文件选项在 `channels.files` 下，包括 `enabled`、`download_limit_bps`、`concurrency`、`allow_http`、`default_target_subdir`。顶层默认目录只作用于画廊。旧客户端未提供的文件设置保留 |
| 停用 | 读取 `GET /api/settings/channel-impact`。按各通道 `count` 提示用户。确认后把要关停通道的 `channels.<key>.token` 原样写入设置请求顶层 `confirmations.<key>`，数量为零也带上。修订、任务集合不符返回 409，重新获取并确认。旧版画廊确认接口保留 |
| 添加 | `POST /api/resolve` 在本地预检，`POST /api/tasks` 使用相同格式入队。每批 1～100 行，每行独立请求键。同批跨通道整批拒绝。未收到回执时保留原键和同一请求内容重发。[文件批次样例](0.2.0-implementation.md#前后端契约)和[画廊批次样例](archive/backend.md#批量请求示例) |
| 查询 | `GET /api/tasks` 缺省只返回画廊。传 `channel=all` 查全部，传 `files` 或 `gallery` 查单个通道。引擎为 `gallery-dl`、`http-stream`。全局计数见 `status_counts`，各通道计数见 `channel_status_counts`。两种计数均独立于分页。详情和日志沿用原路径 |
| 调度 | `GET /api/system/status` 查看各通道的 `available`、`enabled`、`paused`、`running`、`concurrency`、`bytes_per_second` 和 `effective_limit_bps`。向 `POST /api/system/pause` 提交 `scope` 和布尔 `paused`，范围为 `global`、`gallery`、`files`。系统暂停可继续排队，停用后重新开启需要手动恢复 |
| 重新下载 | 仅限暂停或失败的文件。详情中确认丢弃旧断点，向 `POST /api/tasks/{id}/restart-file` 提交 `{"confirm":true,"file_revision":0}`，将 0 替换为详情返回的修订。可加 `url` 更换来源。文件名、目录、预期摘要保留，重复使用旧修订返回 409 |

**画廊进度。** 清点阶段展示 `pages` 和 `discovered_items`，`excluded` 记录排除原因。清点完成后 `scan_complete=true`，总数为 `expected_items`。已处理数为已核验、已发布和核验后跳过三者之和。账号按固定范围恢复，历史补查不推进增量基准。X 的照片或视频分享地址归一为整帖，预检提示 `whole_post`。

**文件进度。** `written_bytes` 是当前写入位置，`checkpoint_bytes` 是可用于下次恢复的持久偏移，`received` 包含重试流量。总量未知时 `total_bytes=null`。初次响应定期同步文件和偏移。续传须核对最终地址指纹、强 ETag、206 和完整区间，整段核对成功后再提交新偏移。续传再次中断时会从最近的可信断点重试。无预期 SHA-256 时只标已计算，摘要不符时不发布。签名过期可更换链接。默认只接受公网 HTTPS，单独放行的 HTTP 仅允许无查询参数的公开文件。

## 候选站点实测

[单次验证命令](../server/app/trial.py)只接受一条已获下载授权的公开页面链接。使用独立私有目录，每次运行建立新的 `nfm-trial-*` 子目录，使用独立数据库和下载目录，不读现有服务配置、Cookie 或队列。仅在该进程注册[候选站点](../server/app/candidates.py)。不需要运行 Web 服务或更改生产注册表。

在仓库根目录、已安装后端依赖的环境下执行下列命令，然后粘贴一条不含查询串和片段的公开页面地址并回车。输出格式可选 `folder`、`zip`、`cbz`。

```sh
mkdir -p "$HOME/nfm-trials"
.venv/bin/python -m server.app.trial "$HOME/nfm-trials" --output folder
```

逐个验证 Behance 作品、哔哩哔哩图文、Imgur 单图和相册。核对返回的站点、类型、状态、数量、排除原因，再检查对应子目录 `downloads/galleries/` 的成品内容与顺序。只回填脱敏结果到[发布验收](0.2.0-implementation.md#发布验收)。该命令不会自动开放站点。

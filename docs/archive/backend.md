# 画廊管理页与后端开发版

当前实现提供单管理员 Web 管理页与 HTTP API。浏览器扩展、独立视频、文件直链和 BT 通道待开发。服务只对本人有权下载的内容使用。画廊默认关闭。

## 本地启动

在仓库根目录使用 Python 3.12 和 Node.js 24。准备两个独立、真实存在且当前用户可写的目录。配置目录必须位于本机文件系统。保持一个实例、一个 Uvicorn worker。不要开启自动重载。

```sh
(cd web && npm ci && npm run build)
python3.12 -m venv .venv
.venv/bin/python -m pip install -r server/requirements.txt
umask 077
mkdir -p deploy/config deploy/downloads deploy/secrets
export WEB_PASSWORD_FILE="$PWD/deploy/secrets/downloader_password"
export CONFIG_DIR="$PWD/deploy/config" DOWNLOAD_DIR="$PWD/deploy/downloads"
export COOKIE_SECURE=false
.venv/bin/python -c 'from getpass import getpass; from pathlib import Path; import os; p=getpass("设置管理员密码 "); assert p.strip(); Path(os.environ["WEB_PASSWORD_FILE"]).open("x").write(p)'
.venv/bin/python -m uvicorn server.app.main:app --host 127.0.0.1 --port 8080 --no-access-log --no-proxy-headers
```

设置密码的命令只在第一次执行，已有文件会拒绝覆盖。缺失或空密码会阻止启动。`COOKIE_SECURE=false` 仅用于本机回环 HTTP 调试。以 HTTPS 接入时设为 `true`，并将 `WEB_ORIGIN` 设置为浏览器实际访问的源，例如 `https://downloads.example.org`。请使用独立域名。反向代理保留 Host、将整个站点的 `/` 和 `/api/` 一并转发给服务，请求体最多 1 MiB，关闭敏感请求记录。

### 前端同源接入

管理页使用 React 和 TypeScript。修改前端后在 `web/` 运行 `npm run build`，再启动或重启 FastAPI。浏览器访问 `WEB_ORIGIN`，从 `/` 加载管理页，接口使用同源路径 `/api/...`。首次登录后在「下载设置」开启画廊。完整检查命令见 [README](../../README.md#本地检查)。

- 服务启动时查找 `web/dist/index.html`。找到后允许匿名 GET 和 HEAD 请求页面与构建资源。刷新 `/history`、`/credentials` 和 `/settings` 时回退到入口。不存在的资源、隐藏文件和越界路径返回 404。只有构建产物对外可见。
- `/api` 及其子路径保留原有会话和写请求校验，API 错误不会回退到 HTML。前端可先用 `GET /api/auth/status` 判断会话并展示版本。缺少前端产物时 API 仍可独立运行。
- Docker 构建阶段从仓库源码执行 `npm ci` 和 `npm run build`。运行镜像只复制 `dist/`，不包含 Node.js、前端源码或依赖目录。前端缺锁文件、构建失败或未生成入口会使构建失败。

### NAS 容器

1. 在仓库根目录运行 `docker build -f server/Dockerfile -t nfm-downloader:local .`。参照 [Compose](../../deploy/compose.example.yaml) 和[环境变量](../../deploy/.env.example) 在 `deploy/` 准备私有 `.env`，填写镜像标签、非 root UID/GID 和对外 HTTPS 源。
2. 准备上述三个私有目录和密码文件。确认容器 UID 能读密码文件、读写配置卷和下载卷。密码文件仅向该用户开放读取权限。只把 `downloads/galleries/` 提供给 NAS 共享。暂存区和成品位于同一个支持排他重命名的文件系统。不要让不受信任的用户写入服务管理的目录。
3. 在 `deploy/` 运行 `docker compose -f compose.example.yaml config --quiet` 和 `docker compose -f compose.example.yaml up -d`。只映射本机回环端口。通过 `GET /api/health` 确认进程可用。健康检查不代表站点授权可用。
4. 备份前停服，完整保存配置目录、下载卷和密码文件，限制备份访问权限。有 WAL 时不能只复制单个数据库文件。更新镜像时一并更新管理页和后端。

**从 0.1.1 升级到 0.1.2**　首次启动时服务在实例锁内自动为 SQLite 添加 `account_sources.dir_name`、`tasks.expected_items` 两个可空字段。保留原账号、任务、成品路径、断点和媒体索引。升级会核对遗留的整帖目录发布日志，继续使用已核验的暂存文件。请勿手动搬动旧目录。回滚时停服并恢复成套的升级前备份，旧版无法识别新版的单文件发布日志。

可选的 `dns` 配置见 [Compose 示例](../../deploy/compose.example.yaml)。若 NAS 使用透明代理或自定义 DNS，可取消注释并填入容器能访问的解析器地址。[Docker 的 DNS 说明](https://docs.docker.com/engine/network/#dns-services)指出，容器内的 `127.0.0.1` 指向容器自身。自定义 DNS 不会放宽下载器的出站检查，若代理返回私网地址，请为站点配置返回真实公网地址的解析规则。

## 调用方式

所有路径均相对于 `/api`。写请求带 `X-NFM-Request: 1`，浏览器 Origin 必须与配置相符。使用带 Content-Length 的请求。默认请求体为 JSON。除健康、登录和会话状态外都需要登录。会话 Cookie 限 `/api`、HttpOnly、SameSite=Lax，默认 Secure，12 小时有效，服务重启失效。连续一分钟内 10 次错误密码会临时限制登录。

| 接口 | 用法 |
| --- | --- |
| GET `/health`、GET `/auth/status` | 服务存活、当前会话状态 |
| POST `/auth/login`、POST `/auth/logout` | 提交 `{"password":"…"}`，保留响应中的会话 Cookie。退出时无请求体 |
| GET、PUT `/settings` | 先读取后整体写回，未提供的字段恢复默认值。设置 `channels.gallery.enabled=true` 开启画廊 |
| GET `/settings/gallery-impact` | 返回关闭画廊时将受影响的任务数 `{"count":N}`。含运行、排队、冷却和系统暂停，排除手动暂停和待授权 |
| GET `/system/status` | 查看 `sites`、可用通道、速率、限速、暂停标记、站点冷却和剩余空间。站点字段见[站点接入与验证](0.1.1-sites.md) |
| POST `/system/pause` | `{"scope":"global","paused":true}`，也支持 `gallery`。解除两级暂停后仅恢复系统暂停的任务 |
| POST `/resolve`、POST `/tasks` | 相同的单行或批量格式。预检不联网、不写任务，入队按行返回结果 |
| GET `/tasks` | 按 `batch_id, account_id, site, status, channel, engine, keyword, since, until, offset, limit` 查询。时间条件按创建时间，单位为 Unix 秒 |
| GET `/tasks/{id}`、GET `/tasks/{id}/logs` | 阶段、计数、下次重试时间、媒体明细、成品相对路径。明细按 `offset, limit` 分页，事件支持 `offset` 或 `tail` |
| POST `/tasks/{id}/{action}` | `pause, resume, retry, cancel`。暂停后用 resume，失败、取消或冷却中用 retry。手动重试仍遵守站点冷却时间 |
| POST `/tasks/batch` | `{"action":"retry","ids":["…","…"],"confirm_count":2}`，按项返回结果，最多 100 项 |
| DELETE `/tasks/{id}` | 删除已完成、失败或已取消的任务记录、请求键、日志和私有暂存，保留成品、媒体索引和账号进度 |
| GET `/gallery/accounts` | 返回内部编号、当前账号名、稳定发布者 ID、保存位置、筛选类型、未完成数和 `last_success_until` |
| POST `/gallery/accounts/{id}/reset` | `{"confirm":true}`，有活动或暂停任务时拒绝。清除成功时间，保留媒体文件。旧任务无法回写新进度 |

**关闭画廊的兼容性变化**　从开启改为关闭前，先查询 `GET /settings/gallery-impact`。查询失败时中止保存。受影响数量大于零时，用户确认后以 `PUT /settings?confirm_count=N` 提交完整设置。省略数量按 0 处理。服务端在写事务中复核数量，若不一致则返回 HTTP 409 和 `confirm_affected_tasks`，不写入任何设置。重新查询并确认后再提交。

上限单位为 bit/s，`download_limit_bps` 和 `channels.gallery.download_limit_bps` 取非零值中的最小值，均为 0 时不限。例如全局设为 16,000,000，画廊设为 8,000,000，媒体内容的目标上限为 1 MB/s。`bytes_per_second` 是下载内容的采样字节速率。按块读取并重算限速，允许短时波动。页面元数据和协议开销另计。`request_interval_ms` 与 `item_interval_ms` 独立控制请求和媒体间隔。默认各 1 秒，预留 512 MiB 磁盘空间。关闭画廊会暂停已有待执行任务，重新启用后需明确恢复。

### 管理页字段约定

| 接口 | 字段与行为 |
| --- | --- |
| GET `/auth/status` | 返回 `authenticated` 和下载器 `version`。登录前也能读取，健康检查格式保持不变 |
| GET `/system/status` | `version` 为服务版本，`engine_versions["gallery-dl"]` 来自已装包。`site_counts` 返回各站点保留的任务记录数，含所有状态，缺少的键按 0 处理。可据此显示有记录的隐藏站点，不受当前分页影响 |
| GET `/tasks`、GET `/tasks/{id}` | `url` 是已规范化的 HTTPS 来源地址，去掉查询参数和片段。ArtStation 作品与相册可直接用路径区分。`expected_items` 为已知媒体总数，未知时为 `null` |
| GET `/tasks` | `status` 兼容单值和逗号分隔的多值。队列可传 `status=running,pending,cooling_down,paused`。`total` 为过滤后总数。`status_counts` 是全局七种状态的数量，含零值，不受条件与分页影响。未知或空状态返回 422，全部状态请省略参数 |
| GET `/cookies` | `earliest_expiry` 为导入时有效条目中最早的非零过期时间，只有会话 Cookie 时为 `null`。`last_verified` 为本修订实际携带授权并成功解析站点后记录的访问时间。两者均为 Unix 秒。初次导入、替换后未实测时 `last_verified` 为 `null`，本地检查不更新时间。该值不保证登录仍有效 |
| GET `/cookies` | `affected` 仍用于替换和删除时的数量确认。`waiting_auth` 只统计该站授权任务中因 `credential_required`、`credential_invalid`、`credential_changed` 或 `credential_unavailable` 而暂停的数量，不含用户主动暂停 |
| GET `/gallery/accounts` | `dir_name` 为目标目录内首次绑定的账号文件夹名，未绑定时为 `null`。`latest_counts` 包含 `saved`、`existing`、`failed`，对应最近已开始且仍保留的账号任务中已发布、已存在、下载失败的媒体项数。待执行任务不会冲掉上次统计。`unfinished_task_id` 优先指向当前任务，其次是最近的失败任务，无记录时为 `null`。重置账号后忽略旧进度。可用任务详情决定恢复或重试 |
| GET、PUT `/settings` | `default_target_subdir` 是 `galleries/` 下的相对子目录，默认空字符串。新任务省略 `target_subdir` 时沿用设置，显式传 `""` 回到根目录。已入队任务和通过 `account_id` 继续的账号保留原位置。禁止绝对路径、越界和符号链接 |

队列每页最多 100 条。下载记录的批量重试仅针对当前页的失败任务。下载执行时逐步发现媒体，`counts.verified` 表示已核验、`counts.published` 表示已保存、`counts.skipped` 表示已存在。已发现数量不能用作最终总量。

ArtStation 单个作品和 X 单帖在拿到元数据后返回 `expected_items`，单帖按所选媒体类型计数。ArtStation 相册的作品数与文件数可能不同，扫描完成时才给出文件总数。X 账号时间线的总数始终为 `null`。已下载数可用 `verified + published`，已处理数再加 `skipped`，缺少的计数记为 0。打包、发布和最终成功仍按 `phase`、`status` 判断。

### 导入授权

管理页支持在浏览器本地识别并按站点拆分 Cookie 文件，确认后只上传选中站点的条目。每个请求指定一个站点。服务端接受单站点 Netscape 七列文本和 JSON 数组，单站上限 512 KiB。用 `POST /cookies/import?site=x` 上传原始文件内容或 multipart 的 `file` 字段。ArtStation 使用 `site=artstation`。拒绝无关域、错误格式及全部过期的文件。X 使用 x.com 域的登录资料，需有根路径可用的 auth_token 和 ct0。twid 可用于判断替换前后是否是同一登录身份。身份不明时，采用独立的修订范围，不合并旧账号的更新记录。

- `GET /cookies` 只返回站点摘要和受影响任务数 `affected`。替换时追加 `&confirm_count=N`，删除用 `DELETE /cookies/{site}?confirm_count=N`。数量不一致会返回 409。
- `POST /cookies/{site}/check` 只检查本地文件。授权撤销、替换或登录明确失效会暂停依赖授权的任务。更新后手动恢复，公开任务不使用导入的授权。

### 恢复待授权任务

1. 导入可用授权后，`GET /cookies/{site}/waiting` 返回该站全部待授权任务的 `ids` 和 `token`。令牌对应站点、授权修订和这组任务。按名单确认，排除用户主动暂停的任务。
2. 按每批 1 至 100 个不同 ID，向 `POST /cookies/{site}/resume` 提交 `{"ids":["…"],"token":"…"}`。检查逐项 `results`，下一批使用本次响应中的新 `token`。已失败的条目会留在待授权列表中。
3. 名单或授权修订变化、重复 ID 或 ID 不在名单内时，服务返回 HTTP 409。授权缺失或已失效时需先更新授权。遇到冲突或回执不明确时停止后续批次，刷新剩余名单并再次确认。已确认的批次继续生效。
- 文件保存在私有配置卷 `cookies/`，目录 0700、文件 0600。它们是可读的登录秘密，应像密码一样保护。禁止把文件、登录请求、原始响应和会话放入仓库、日志或问题反馈。

### 预检与授权选择

- 新链接在 `POST /resolve` 和 `POST /tasks` 中省略 `auth` 或传 `"auto"`，优先选用本站本地可用的授权。检查失效标记、文件可读性、未过期条目以及站点必需的令牌。每批只对同一站点检查一次，不向站点发请求，也不代表登录仍然有效。
- 没有可用授权时，普通链接选择 `public`，X 账号任务保留 `cookie` 并以 `credential_required` 暂停。显式选择 `cookie` 的任务也会等待授权。显式选择 `public` 时不读取导入的授权，必须授权的来源返回 `cookie_required`。
- 预检返回实际的 `public` 或 `cookie`。确认提交时传回这个值即可固定选择。按 `account_id` 继续时仍须省略 `auth`，沿用原身份。已在队列中的公开任务不会因导入授权而改变。

### 批量请求示例

```json
{
  "items": [
    {
      "request_key": "batch1-row1",
      "url": "https://www.artstation.com/artwork/Example",
      "output_format": "cbz",
      "target_subdir": "Illustration"
    },
    {
      "request_key": "batch1-row2",
      "url": "https://x.com/example/media",
      "media": ["photo", "animated_gif", "video"],
      "mode": "all",
      "auth": "cookie"
    }
  ]
}
```

链接为格式示例。单项可直接提交一行对象。每批 1 至 100 行。客户端为每行新意图生成独立 `request_key`，回执丢失时原样重发。相同键和内容返回已有任务，键冲突、批内重复、未支持的站点按行返回 `error`。检查 `results` 中每一行，不以 HTTP 200 推断全部入队。查询参数与片段在识别链接时丢弃。目标只能是 `galleries/` 下的相对子目录。普通作品与单帖可选 `folder, zip, cbz`。账号任务固定为文件夹。

- ArtStation 支持 `/artwork/{作品}` 和 `/{作者}/albums/{数字}` 的图片。含嵌入播放器、无可用图片或读取不完整的项目会报告错误。
- X 支持 `/{账号}/status/{帖子}`、`/{账号}`、`/{账号}/media`，兼容 twitter.com 输入。单帖支持公开访问，账号需 Cookie。缺授权的任务会先保存为暂停。媒体只选择站内图片、动图或原生 MP4。
- 指定时间段可传 `{"request_key":"range-1","url":"https://x.com/example","mode":"range","start":"2026-08-01","end":"2026-08-31","timezone":"Asia/Shanghai"}`。日期包含结束日，时间戳使用 ISO 8601、包含起点并排除终点。默认时区为上海。按原帖时间筛选，补下历史不覆盖成功时间。
- 从下载记录补查时传 `{"request_key":"range-2","account_id":1,"mode":"range","start":"2026-08-01","end":"2026-08-31","timezone":"Asia/Shanghai"}`。由服务端继承原目录、媒体筛选与授权身份。账号已有活动任务会返回 `account_busy`，授权身份不符会返回 `different_identity`。按链接预检时，只有账号名、授权范围、目录和媒体类型唯一匹配一条记录才附带 `last_success_until`。
- 首次全量完成后从账号列表取 `id`，提交 `{"request_key":"update-1","account_id":1,"mode":"incremental"}`。自动沿用账号、授权范围、类型和保存位置。从上次完整扫描的起始时刻开始，截至本次首次执行时刻。重试保留原范围，无新增也能完成检查。

## 成品路径与历史兼容

以下路径相对于下载卷，目标子目录为空时省略 `<target>/`。日期取原帖的 UTC 日期。

- 普通画廊保留清理过的多语言标题，可按文件夹、ZIP、CBZ 发布。X 单帖使用 `<handle>_<YYYYMMDD>_<帖子ID>` 作为标题。
- X 账号新文件直接放在 `galleries/<target>/x/<handle>/`。例如 `galleries/x/example/20260103_123_02_987.png` 表示帖子 123 的第 2 个媒体，媒体 ID 为 987。每个文件单独核验、排他发布，重名时在扩展名前加 ` (2)` 等序号。
- 同一目标内按稳定发布者 ID 绑定首次使用的目录。账号改名后用新链接重新识别相同 ID，保存位置保持不变。另一个发布者占用同一账号名时为新目录追加 ` (<发布者ID>)`。登录身份、目标和媒体筛选的扫描进度继续独立计算。
- 旧版 `x/<发布者ID>/<帖子ID>/` 内的文件保留原位，复查路径、大小和摘要后可以跨任务跳过。任务 `paths` 对新账号成品逐文件列出相对路径，升级续传的任务可能同时含旧目录和新文件。扫描中断时已发布的文件仍可使用，完整扫描前不会推进账号成功时间。

## 恢复与验证边界

单进程调度器按队列顺序领取任务，每次只启动一个独立执行进程。媒体下载遇到断流、超时、长度不符、无等待要求的 5xx 或 404/410 时，清理残缺文件并先尝试提取器提供的备选地址。备选用尽后可调用站点的 `refresh_item(extractor, item)`，只接受替换地址，重新应用媒体域及重定向检查。该钩子为扩展接口，当前内置站点使用既有候选地址。认证失败、拒绝访问、TLS 错误、出站策略拦截、429 和带有效等待时间的响应均不立即重试。

同一媒体项的立即重试和冷却重试共用 `max_auto_retries` 上限，默认 3 次。一次执行最多在当前项内重试 3 次，网络错误保留一次冷却后的机会，因此默认可立即重试 2 次。设为 0 可关闭自动重试。任务的 `retries` 记录调度重试，明细的 `retries` 包含该项的原地重试。网络错误持续或站点限流时默认冷却 5 分钟，遵循更长的 Retry-After。同站冷却期间可执行其他站点。低空间、挂载异常或发布位置不确定时暂停。重新执行按项验摘要，未完成的单个媒体重新下载。账号页可从已核对的分页位置继续，分页失效后按冻结范围重扫。普通图集会重新读取元数据，复用已核验的媒体。

单次媒体读取无响应超时为 20 秒。按最近约 20 秒的网络读取时间检测低速连接，均速低于 16 KiB/s 时按网络故障处理。限速等待和写盘时间不计入窗口。生效带宽上限不超过 262144 bit/s（32 KiB/s）时停用低速判断，仍保留无响应超时。

成品按同卷排他重命名发布。同名成品添加序号。SQLite 记录发布前的目标、文件标识和摘要，启动时核对未确认的移动。删除任务不删除已发布的内容。图片核验包括解码，MP4 校验容器结构，不保证所有设备能播放。

自动测试用受控的 ArtStation 响应、合成 X 帖子与媒体、临时数据库和独立执行进程。0.1.2 的真实登录、站点的历史深度、媒体原图可用性、Linux 容器与 NAS 文件系统仍待私有环境验证。成功时间仅代表当前访问范围内提取器报告完成的扫描，无法保证站点提供所有历史内容。适配器依赖固定版本的提取器内部接口，升级前需重新验证。

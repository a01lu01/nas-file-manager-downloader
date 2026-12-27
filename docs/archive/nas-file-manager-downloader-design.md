# NFM Downloader（NFM 下载器）设计文档

**独立组件设计草案**　首批画廊后端已有开发版。[当前接口与运行说明](backend.md)列出已实现的范围。下文包含未来功能。

首批范围见[画廊批量下载与账号更新](0.1.0-gallery-plan.md)，进程与数据模型见[首版技术架构](0.1.0-architecture.md)。

[0.2.0 开发计划](0.2.0-plan.md)覆盖画廊扩站、文件直链和双通道调度。新站点按页面类型分别验收。[文件直链专项](0.2.0-files-plan.md)计划复用现有 HTTP 客户端实现单连接续传，本文中的 `aria2c` 多连接分片留待后续评估。

NFM Downloader 是 NFM 品牌下的独立下载器。用户在 NAS 上运行一个 Docker 容器，按需启用画廊、视频、HTTP(S) 文件直链或 BT 下载，设置全局与各通道限速。收到 Web 入队回执后即可关闭电脑，NAS 继续工作。

**下载器无需安装或接入 NFM App、NFM Server 或 NFM Media Worker。** Chrome／Edge 扩展是可选的快捷入口。下文覆盖完整产品构想，技术选型和配置值供讨论。

---

## 1. 产品边界与使用方式

### 1.1 独立运行与品牌关系

| 产品 | 用户如何使用 | 与下载器的关系 |
| --- | --- | --- |
| NFM Downloader | 在 NAS 上运行单个 Docker 容器，通过内置 Web 界面提交和管理任务 | 自带认证、队列、设置、下载引擎和存储管理 |
| NFM Downloader Extension | 在 Chrome 或 Edge 中主动发送当前页或链接 | 可选。直连用户配置的下载器地址，使用下载器签发的令牌 |
| NFM App | 通过已有 SMB／WebDAV 连接浏览、打开或分享成品 | App 内不增设下载器入口、任务类型或控制接口 |
| NFM Server | 按管理员配置索引成品目录或对其启用已有监测功能 | 按需读取普通文件。下载器无需向 Server 注册、登录或汇报任务 |
| NFM Media Worker | 按既有 NFM Server 授权处理被纳入媒体任务的成品 | 不参与下载器调度。下载器容器内的 FFmpeg 自行完成合并与封装 |
| Komga、Kavita、Jellyfin、Plex 等 | 由用户将成品目录添加到相应媒体库 | 沿用各自的读取权限和扫描规则 |

下载器拟使用独立仓库 `nas-file-manager-downloader`、Docker 镜像、版本号和更新渠道。品牌图标、明暗主题、任务卡片与状态用语沿用 NFM 的视觉语言。下载器自行管理登录会话、扩展令牌、SQLite 数据库和日志，不读取 NFM Server 配置、密钥、用户数据库或任务表。

**产品之间只共享用户指定的成品目录。** 例如，用户从浏览器把一个已获授权的资料包发到 NAS。下载器校验完成后，文件出现在`下载中心/files/`。手机通过已有文件共享即可打开。关闭下载器后，已经发布的文件仍可按 NAS 权限访问。

### 1.2 核心能力与使用限制

- **四个通道均可选。** 首批实现画廊批量下载、Cookie 授权、自动重试、持久进度、X 账号历史和增量更新。视频、文件直链和 BT 后续交付。管理员可以单独启停每个通道，也可以全部关闭。
- **入口。** 三语响应式 Web 后台提供完整的任务与设置管理。后续 Chrome／Edge 扩展按权限提供右键推送和工具栏弹窗。BT 首次启用、选文件和做种确认在 Web 后台进行。
- **长任务。** 对可恢复的网络中断和站点限流按策略冷却。是否能续传取决于来源和引擎。短时签名、登录失效或访问出口变化可能使链接失效，此时提示重新授权或提供有效链接。
- **访问范围。** 仅下载有权获取的内容。BT 分享还需具备相应分发权限。禁止绕过验证码、访问控制、DRM 或付费限制。下载器不提供在线阅读器、播放器或媒体库刮削功能。
- **隐私。** 普通推送无需读取站点 Cookie、接管浏览器下载或观察网页请求。用户可将小文件留在本机，扩展不上传浏览历史。

---

## 2. 总体架构与可选通道

### 2.1 系统架构与数据流

```mermaid
flowchart TD
    subgraph DL["NFM Downloader · 单一 Docker 容器"]
        WEB["内置 Web 后台"] -->|"登录会话"| API["FastAPI 鉴权与任务接口"]
        API --> RTR["识别通道、校验开关与目标目录"]
        RTR --> DB[("SQLite 任务库")]
        DB --> WK["任务调度、全局与通道限速"]
        CFG["私有配置与站点授权"] --> WK
        WK --> GDL["画廊 · gallery-dl"]
        WK --> YTD["视频 · yt-dlp + FFmpeg"]
        WK --> AR2["文件直链 · aria2c"]
        WK --> BT["BT · aria2c 独立任务"]
        GDL --> TMP["目标卷私有暂存区"]
        YTD --> TMP
        AR2 --> TMP
        BT --> TMP
        TMP --> PUB["校验与重名处理"]
    end
    EXT["可选 Chrome / Edge 扩展"] -->|"设备令牌"| API
    PUB --> OUT["NAS 成品目录 · 画廊 / 视频 / 文件 / BT"]
    OUT -.-> VIEW["可选读取方 · 文件共享、图库、媒体库"]
```

图中虚线表示文件读取关系。外部产品不接收任务凭据，下载器也不等待其他服务确认才完成任务。

### 2.2 通道开关与队列
| 通道 | 计划交付 | 用途与并发 |
| --- | --- | --- |
| 画廊 `gallery` | 首批 | `gallery-dl` 串行处理画廊、多图作品及经验证的账号媒体，包含 X 站内可直接获取的原生媒体 |
| 视频 `video` | 后续 | `yt-dlp` 与 FFmpeg 处理视频、音频和字幕，建议默认 1 项，可选 1～2 |
| 文件直链 `files` | 后续 | `aria2c` 处理 HTTP(S) 直链，建议默认 2 项，可选 1～3 |
| BT `bt` | 后续，默认关闭 | `aria2c` 独立处理种子和磁力链接，单独控制选取、上传和做种 |

- **启用。** 新实例建议由用户首次选择要启用的通道，BT 必须单独确认。只列出当前镜像可用的通道。开关持久化，升级不擅自启用新增通道。全部关闭时仍可登录、看记录和调整设置。
- **关闭。** 停止接收和领取任务，并停止在途传输、自动重试、元数据获取与做种，保留进度和成品。再次开启后由用户选择继续哪些任务。关闭期间 Web、API 和扩展均不得新建、恢复或自动改道。拒绝时说明通道已关闭或引擎未安装。
- **暂停。** 暂停调度时允许已启用的通道继续接收入队请求，暂停原因单独记录。解除通道或全局暂停不解除手动暂停、授权或磁盘保护。通道之间独立排队，带宽按第 3.7 节统一分配。

### 2.3 容器与持久化存储

- 基础镜像选用 `python:3.12-slim`。
- 首版只打包画廊所需依赖。后续具备对应能力的镜像再提供 FFmpeg、`yt-dlp` 和 `aria2c`。安装引擎不会自动启用通道。
- 首版 Python 依赖包括 `fastapi`、`uvicorn`、`pydantic`、`python-multipart` 和 `gallery-dl`。

| 容器路径 | 内容 | 可见范围 |
| --- | --- | --- |
| `/data/config` | `app.db`、会话密钥、`cookies/`、`archives/`、BT 元数据与授权摘要、`logs/` | 下载器私有，保存在 NAS 本机文件系统，单独备份。不得加入文件共享或媒体库 |
| `/data/downloads/.staging/<task_id>/` | 未完成文件、分片、断点记录、打包与合并中的产物 | 下载器私有。用挂载边界或 NAS 权限隔离，不能只靠隐藏目录名 |
| `/data/downloads/galleries/` | 整套图集、CBZ、ZIP 或逐帖核验的账号媒体目录 | 按需共享或索引 |
| `/data/downloads/videos/` | 媒体文件及其字幕 | 按需共享或索引 |
| `/data/downloads/files/` | 完整的直链文件 | 按需共享或索引 |
| `/data/downloads/torrents/` | 仅包含已选择且验证完成的 BT 内容 | 按需共享，排除种子、Tracker 配置、控制文件和未选文件 |

### 2.4 目录映射与成品发布

默认把专用 NAS 目录挂到 `/data/downloads`。按需共享各通道的成品子目录，也可分别映射到不同共享或磁盘。

| 示例目标 | 宿主机挂载源 | 容器内目标根 | 对其他工具开放的子目录 |
| --- | --- | --- | --- |
| 图集 | `/volume1/图集下载` | `/data/targets/gallery` | `galleries/` |
| 视频 | `/volume2/视频下载` | `/data/targets/video` | `videos/` |
| 文件 | `/volume1/文件下载` | `/data/targets/file` | `files/` |
| BT | `/volume1/种子下载` | `/data/targets/bt` | `torrents/` |

- **位置选择。** 管理员为各通道分配已挂载的目标根。Web 与扩展只显示位置名称和允许的相对子目录。任务保存稳定的目标标识和相对路径，不接受任意宿主机路径。映射失效时暂停受影响任务，不写入容器内的空挂载点。
- **数据隔离。** 每个目标根各有 `.staging/<task_id>/`，与其成品子目录位于同一文件系统。只有成品子目录可供读取和扫描。下载器使用独立的低权限身份，仅授予配置目录和所选目标根所需读写权限。
- **完成条件。** 收齐并校验内容后，按不覆盖已有对象的方式原子发布。重名时依次尝试 `名称 (1).扩展名` 等新名称。并发冲突时重新选名。普通图集目录和包含外挂字幕的多文件成果按完整目录发布，防止只看见部分文件。跨文件系统时先复制到目标卷私有暂存区，校验成功后再发布。
- **恢复与清理。** 成品发布成功并记录实际路径后才显示「已完成」。重启时先核对发布记录和文件，避免重复产出。删除任务、清理临时文件或移除容器都不应删除已发布的成品。

---

## 3. 下载器服务与任务管理

### 3.1 智能引擎路由（`router.py`）

先确定用户意图和通道 `channel`，再选择 `engine`（`auto`、`gallery-dl`、`yt-dlp`、`aria2`）。识别、入队、执行和重试都核对通道开关。只在已启用的通道里推荐可用能力，禁止因目标通道关闭而静默改道。下表示例均需按实际版本验证。

| 优先级 | URL 特征 / 域名 / 后缀 | 默认识别引擎 | `site_key` 归并示例 | 说明 |
|---|---|---|---|---|
| 优先 | Web 上传 `.torrent` 或提交 `magnet:` | `bt` → `aria2` | 种子标识 | 需启用 BT 并确认。HTTP(S) 种子直链只作为文件保存，不自动启动 BT |
| 优先 | X 账号主页、`/media` 或明确选择画廊的单帖 | `gallery` → `gallery-dl` | X 稳定发布者 ID | 优先于混合站点默认规则，按账号和时间范围处理 |
| 1 | 常见图集与插画平台（如 `pixiv.net`、`artstation.com`、`flickr.com`、`behance.net` 等）或已验证的图集页面 | `gallery-dl` | 规范化主域 | 按所装版本的提取器匹配结果判断 |
| 2 | 以 `.m3u8` / `.mpd` 结尾的流媒体清单 | `yt-dlp` | 链接主域 | HLS / DASH 切片合并 |
| 3 | `youtube.com`、`youtu.be`、`bilibili.com`、`b23.tv`、`twitch.tv`、`vimeo.com`、`tiktok.com`、`douyin.com`、`nicovideo.jp` 等视频站 | `yt-dlp` | 规范化主域 | 自动提取最高/指定画质并混流 |
| 4 | 混合站点的其他链接，如 `x.com`、`twitter.com`、`instagram.com`、`reddit.com`、`weibo.com` | 按内容提示可用通道 | 规范化主域 | 多图帖优先画廊。无法可靠识别时请用户选择，不自动启动独立视频通道 |
| 5 | 直链文件扩展名（忽略查询参数），如 `.zip`、`.rar`、`.7z`、`.tar`、`.gz`、`.xz`、`.iso`、`.img`、`.exe`、`.msi`、`.apk`、`.dmg`、`.pkg`、`.deb`、`.rpm`、`.pdf`、`.epub`、`.bin`、`.safetensors`、`.ckpt`、`.gguf`、`.pt`、`.pth`、`.whl` 以及非视频站直链 `.mp4`/`.mkv`/`.mov`/`.webm` | `aria2` | 规范化主域 | 多线程分片直链下载 |
| 6 | 其他未知 HTTP(S) 链接 | 仅列出适用且已启用的选项 | 链接主域 | 无匹配时返回不支持 |

自定义域名规则只在获准且已启用的通道内优先于默认路由，不能改变 BT 准入或账号媒体的显式选择。命中 `settings.direct_domains` 的站点使用直连，其余按对应代理配置处理。直连名单只控制流量走向，不授予访问权限。

普通图集、视频和直链只接受允许的 HTTP(S) 目标。初始链接、重定向、清单子资源和代理出口均应阻断回环、内网、链路本地与云元数据地址。BT 专用入口额外接受种子文件和磁力链接，Tracker、Web Seed、对等节点等出站连接仍须遵守网络边界。

### 3.2 任务数据模型（SQLite `app.db`）

启用 `PRAGMA journal_mode=WAL` 与 `PRAGMA busy_timeout=5000`。

#### `tasks` 表

| 字段名 | 类型 | 约束 / 默认值 | 说明 |
|---|---|---|---|
| `id` | `INTEGER` | `PRIMARY KEY AUTOINCREMENT` | 任务自增 ID |
| `submitter_id` | `TEXT` | `NOT NULL` | 由下载器根据登录身份或设备令牌确定，不能由客户端指定 |
| `request_key` | `TEXT` | `NOT NULL` | 每项请求的唯一标识，与 `submitter_id` 组成唯一约束 |
| `request_digest` | `TEXT` | `NOT NULL` | 用于核对重试请求的内容是否一致 |
| `channel` | `TEXT` | `NOT NULL` | `gallery`、`video`、`files` 或 `bt`，独立于引擎名 |
| `url` | `TEXT` | `NULL` | 受保护的原始 URL 或磁力链接。上传种子时用私有元数据引用代替。外部展示隐藏密钥及签名参数 |
| `torrent_ref` | `TEXT` | `NULL` | 仅限 BT 的私有种子引用，由下载器签发，不能传文件系统路径 |
| `resume_url` | `TEXT` | `NULL` | 可选续传地址，适用与原始 URL 相同的保护 |
| `target_id` | `TEXT` | `NOT NULL` | 下载器自身的目标映射标识，由选定位置确定。与其他产品的根目录 ID 无关 |
| `target_subdir` | `TEXT` | `NOT NULL DEFAULT ''` | 已校验的目标相对子目录，为空时使用该类别默认位置 |
| `engine` | `TEXT` | `NOT NULL DEFAULT 'auto'` | 用户指定的引擎 `auto` / `gallery-dl` / `yt-dlp` / `aria2` |
| `resolved_engine` | `TEXT` | `NOT NULL` | 实际执行的引擎 `gallery-dl` / `yt-dlp` / `aria2` |
| `site_key` | `TEXT` | `NOT NULL` | 规范化站点标识，用于选择引擎和分流。站点授权单独校验 |
| `title` | `TEXT` | `NULL` | 解析出的图集标题 / 视频标题 / 文件名 |
| `status` | `TEXT` | `NOT NULL DEFAULT 'pending'` | `pending`、`running`、`cooling_down`、`paused`、`completed`、`failed`、`cancelled` |
| `options_json` | `TEXT` | `NOT NULL DEFAULT '{}'` | 固化的单任务选项快照（JSON，**严禁存放明文 Cookie**） |
| `downloaded_count` | `INTEGER` | `NOT NULL DEFAULT 0` | 已核验的媒体或文件数。BT 仅统计选中文件，账号扫描的帖子数另计 |
| `total_count` | `INTEGER` | `NULL` | 总页数或总条数（未知为 `NULL`） |
| `progress_percent` | `REAL` | `NULL` | 百分比进度（`0.0~100.0`） |
| `speed_text` | `TEXT` | `NULL` | 最近一次解析到的速度（如 `8.4MiB/s`） |
| `retry_count` | `INTEGER` | `NOT NULL DEFAULT 0` | 累计自动重试次数 |
| `next_retry_at` | `TEXT` | `NULL` | ISO-8601 UTC 时间，`cooling_down` 到期自动续传 |
| `last_error` | `TEXT` | `NULL` | 最近一次冷却或失败的脱敏摘要 |
| `output_path` | `TEXT` | `NULL` | 发布后相对任务目标根的实际路径，包含最终重名处理结果 |
| `source` | `TEXT` | `NOT NULL DEFAULT 'web'` | 仅标注来源，不作为授权依据。可选值为 `web` / `extension` / `extension_intercept` / `extension_sniff` / `api` |
| `created_at` | `TEXT` | `NOT NULL` | 创建时间（ISO-8601 UTC） |
| `updated_at` | `TEXT` | `NOT NULL` | 更新时间（ISO-8601 UTC） |
| `completed_at` | `TEXT` | `NULL` | 完成时间（ISO-8601 UTC） |

`options_json` 仅接受允许的字段。以下用 `|` 表示可选值，实际请求中每个字段只取一个值。
- 普通画廊可选 `original` 和 `output_format`（`folder`、`cbz`、`zip`）。X 账号媒体使用目录，附带 `mode`（`all`、`range`、`incremental`）、时区、媒体类型和指定时段的起止时间。检查进度由服务端维护。
- `yt-dlp` 对应 `{"quality": "best"|"2160p"|"1080p"|"720p"|"audio_only", "container": "mp4"|"mkv"|"auto", "audio_format": "m4a"|"mp3"|"opus", "subtitles": "none"|"external"|"embed", "headers": {"referer": "...", "user_agent": "..."}}`
- 文件直链对应 `{"splits": 8, "filename": "可选建议文件名", "headers": {"referer": "...", "user_agent": "..."}}`。
- BT 对应选中文件编号、做种开关、时长及分享率上限。Tracker 使用已核准的配置引用。直链和 BT 分别校验选项，不能用同一引擎的参数切换协议。
- 请求头仅允许 `referer` 与 `user_agent`，校验长度并拒绝换行符。按需发送，跨站跳转重新核对范围。任务参数不接受 `Cookie`、`Authorization` 或任意引擎命令。
- URL 查询参数、代理凭据和请求头可能包含访问凭证。日志、通知和可分享的诊断只保留必要的脱敏摘要。

#### `api_tokens` 表（供浏览器扩展安全调用）

| 字段名 | 类型 | 说明 |
|---|---|---|
| `id` | `INTEGER PRIMARY KEY AUTOINCREMENT` | Token 记录 ID |
| `name` | `TEXT NOT NULL` | 备注名称（如 `主力机 Chrome`） |
| `token_prefix` | `TEXT NOT NULL` | 前 8 位展示前缀（仅用于识别） |
| `token_hash` | `TEXT NOT NULL UNIQUE` | `SHA-256` 哈希（服务端绝不存明文 Token） |
| `scopes` | `TEXT` | 允许的操作和目标范围。普通推送令牌无管理权限 |
| `created_at` | `TEXT NOT NULL` | 创建时间 |
| `last_used_at` | `TEXT NULL` | 最近调用时间 |

### 3.3 通道调度与任务状态

```mermaid
stateDiagram-v2
    [*] --> pending : 任务入队
    pending --> running : 已启用的通道领取
    running --> completed : 校验通过并确认成品已发布
    running --> cooling_down : 可恢复错误(限流/风控/断流/429)
    running --> failed : 不可恢复错误(404/失效/403防盗链)或达上限
    pending --> paused : 目标卷不可用或空间不足
    running --> paused : 用户暂停或触发磁盘保护
    pending --> cancelled : 用户取消
    running --> cancelled : 用户取消
    cooling_down --> running : 冷却到期自动续传
    cooling_down --> pending : 用户立即重试
    cooling_down --> paused : 用户暂停
    cooling_down --> cancelled : 用户取消
    paused --> pending : 用户恢复
    paused --> cancelled : 用户取消
    failed --> pending : 用户手动重试
    cancelled --> pending : 用户手动重试
    completed --> [*]
```

#### 共同调度规则
- **启动恢复。** 先核对未完成任务的目标卷、已发布成品和断点记录。仅将可安全恢复的任务重新排队。用户暂停、取消和未到期的冷却状态保持不变，结果不明确时保留待核对提示。
- **停止任务。** 先向子进程发送 `SIGTERM`，5 秒后仍未退出再发送 `SIGKILL`。
- **分通道暂停。** 支持单独暂停任一通道或一键全部暂停。停用和暂停的区别见第 2.2 节。
- **自动重试。** 单项按冷却时间重试，建议默认最多 3 次。重启不清零，达到上限后允许手动补齐失败项。权限失败、证书错误、失效链接或不可恢复的参数错误提示人工处理。遵守更长的站点等待时间，其他站点可继续。
- **去重范围。** 引擎历史记录只作为线索。核对任务目标、选项及已发布文件后再判断是否跳过。缺少成品时不能仅凭历史记录标为完成。

#### 通道 1 · 画廊及账号媒体（首批）

- 单通道并发 `1`。支持多行批量提交、按站点选用 Cookie、逐行回执、断点恢复和批量重试失败项。使用 `--config-ignore` 和 `--config` 隔离任务配置，固定 `gallery-dl` 版本并验证参数。
- 分别记录批次、画廊、分页和媒体项进度。记录已核验数量、待补项、重试次数及下次尝试时间。恢复时核对清单和实际文件。分页游标过期后在原范围重新枚举，已保存文件不重复下载。
- `gallery_extra_options` 允许按站点调整提取器设置。仅合并允许的字段，拒绝命令执行和越界路径。
- 根据错误类型选择冷却时间。
  - 站点配额耗尽 / 严格限流（日志命中 `limit exceeded` / `limit reached` / `quota exceeded` 等）→ `cooldown_rate_limit_minutes`（默认 `60` 分钟）。
  - 临时封禁 / 风控拦截（日志命中 `temporarily banned` / `rate-limited` 等）→ `cooldown_blocked_minutes`（默认 `120` 分钟）。
  - 网络中断、超时、`429`、可恢复的 `5xx` → `cooldown_network_minutes`（默认 `5` 分钟），证书校验失败除外。
  - 资源不存在 / `404` / `NotFoundError` / `Unsupported URL` → 直接 `failed`。
- 普通画廊整套核验后发布文件夹或按 `ZIP_STORED` 打包为 CBZ、ZIP。账号媒体按完整帖子分别发布。
- X（Twitter）账号支持全部可见媒体、指定发布时间段和只下载新增。上次成功检查的截止时间独立于当前分页断点，完整扫描后才推进。指定时间段补下旧内容不改变下次更新起点。示例及边界见[首版计划](0.1.0-gallery-plan.md)和[技术架构](0.1.0-architecture.md)。

#### 通道 2 · 独立视频下载（后续）

- 独立并发默认 `1`（配置允许 `1~2`）。
- 使用 `yt-dlp` 和 FFmpeg。`.part` 与合并中间文件位于本任务的目标卷暂存区。归档记录与实际文件核对。视频、音频和字幕全部就绪后按第 2.4 节发布。
- 支持 `best`、`2160p`、`1080p`、`720p` 和 `audio_only`。音频可选 `m4a`、`mp3` 或 `opus`，封装可选 `mp4`、`mkv` 或 `auto`，字幕可选 `none`、`external` 或 `embed`。
- 仅在站点允许且请求头通过校验时使用指定的 `referer` 和 `user_agent`。
- 从结构化进度中读取百分比、网速与标题。断流、`429` 和可恢复的 `5xx` 进入冷却。`Video unavailable`、`Private video`、`404` 和 `Unsupported URL` 标记为 `failed`。

#### 通道 3 · 文件直链（后续）

- 每个任务启动独立的 `aria2c` 子进程，沿用统一的暂停、恢复和日志规则，无需常驻 RPC 服务。
- 文件通道默认并发 2，允许 1～3。单文件默认分为 8 片，允许 1～16。
- 主要参数如下。
  - `--dir=<目标根>/.staging/<task_id>`
  - `--continue=true`、`--file-allocation=none`、`--auto-file-renaming=false`
  - `--max-connection-per-server=<splits>`、`--split=<splits>`、`--min-split-size=1M`
  - `--max-tries=<本次获准尝试次数>`、`--retry-wait=5`、`--timeout=<timeout>`、`--connect-timeout=<timeout>`
  - `--summary-interval=2`、`--console-log-level=notice`（正则解析进度百分比、已下/总大小与实时速度）
  - `--max-overall-download-limit=<本进程额度>`（服从同方向的全局、通道和单任务上限）
  - 关闭自动跟随种子与 Metalink，下载描述文件不能创建额外的 P2P 传输。
  - 站点授权遵循第 3.4 节的限制，不能仅凭域名匹配自动附加。
  - `--referer=<referer>`、`--user-agent=<user_agent>`（命中安全白名单时附加）
  - `--out=<sanitized_filename>`（仅在用户/扩展提供安全文件名且经 `basename` 与非法字符清理后附加）
  - `--all-proxy=<http_proxy>` 或 `--no-proxy=*`（根据 `direct_domains` 分流决定）
- **代理设置。** 本设计为 `aria2c` 单独提供 `aria2_proxy`。全局仅配置 SOCKS 代理且无兼容的文件代理时，明确提示配置不匹配。任务需要代理时不能静默改为直连。
- **断点与重名。** 保留任务暂存区里的 `.aria2` 控制文件，按第 2.4 节发布至文件成品目录。确认成功后清理该任务的暂存数据。
- 按退出码和任务上下文判断是否需要冷却。
  - `0` 表示引擎成功退出，仍需核验成品后才可标为 `completed`。
  - `2` 超时、`6` 网络异常、`19` 域名解析失败和 `29` 临时服务过载可进入冷却。`1` 未知错误需结合上下文分类。`7` 未完成任务先核对是否由用户暂停或取消。
  - `3` 资源不存在、`24` 认证失败、`28` 参数错误进入失败状态。`22` 表示响应头异常，只有明确收到 `401` 或 `403` 等证据时才提示授权问题。

#### 通道 4 · BT 种子与磁力链接（后续，默认关闭）

BT 与文件直链可共用 `aria2c` 可执行文件，分别使用独立队列、进程、配置、断点和带宽账目。具体选文件、磁力链接、Tracker 和做种参数按固定版本验证，参考 [aria2 官方手册](https://aria2.github.io/manual/en/html/aria2c.html)。

1. **添加。** 在 Web 上传 `.torrent` 或粘贴 Magnet 链接。首次启用说明对等连接会暴露网络地址，下载过程中也可能上传已取得的分块。只有用户确认且通道开启才允许联网取得元数据。普通直链和扩展不能代为开启。
2. **选文件。** 展示文件树、大小、所需空间和保存位置。磁力链接先获取元数据，再由用户勾选文件。检查路径越界、同名冲突和磁盘保留量。按种子标识、文件选择和目标位置识别重复任务。
3. **传输与恢复。** 上传、下载独立限速。显示所选内容的已完成字节、两向速度、连接状态及分享率。私有暂存区保留种子、分块和断点。重启或暂停后先校验已有分块，只发布校验通过的选中文件，未选文件和控制文件不进入共享区。
4. **做种。** 建议默认下载完成即停。主动开启后可设时长、分享率上限，任一达到即停止，也可随时手动停止。成品完成状态与做种状态分开，使用单独的私有做种数据并计入磁盘占用。关闭通道时终止所有对等传输。清理任务或停止做种不得删除成品。
5. **Tracker 管理。** 管理员可查看、增删和停用 Tracker，校验地址和网络范围。保护私有种子及 Tracker 中的密钥，日志与通知脱敏。不得附带站点 Cookie、复用直链凭据或自动开放公网端口。

### 3.4 分站点 Cookie 仓库与安全边界（`cookies.py`）

- Web 登录会话、扩展设备令牌与来源站点授权分开管理。普通任务默认不需要来源站点凭据。下载器不读取 NFM App 或 NFM Server 的登录信息。
- 如使用站点 Cookie，限于用户有权下载的资源和明确授权的站点。保存在下载器的私有配置卷，按站点隔离，文件权限为 `0600`。同一用户授权范围内的引擎只可按需使用。路由归并不自动扩大 Cookie 的域和路径范围。
- 校验 Netscape 文件格式、域、有效期和站点标识。导入失败保留旧记录，删除后停止用于新请求。接口响应、日志、SQLite 任务字段、诊断和界面都不返回明文，仅显示条目数量、更新时间、过期状态等摘要。
- 当前示例按单一所有者的私人实例描述。设备令牌只代表已授权的客户端，不能代替多用户隔离。多人共用时，任务、目标目录、站点授权与历史记录的隔离方式仍待确认。

### 3.5 参数配置体系（`settings.py`）

非敏感配置经 Pydantic 校验后写入 SQLite 的 `settings` 表。以下为设计示例。下载器独立管理这些参数，不继承 NFM Server、媒体节点或手机端设置。

| 分组 | 参数键 | 类型 | 默认值 | 说明 |
|---|---|---|---|---|
| 存储 | `targets` | `object` | 共用 `/data/downloads` | 可为各通道分别选择已挂载的目标根 |
| 存储 | `min_free_bytes` | `integer` | 待确认 | 按实际文件系统设置保留空间，触发时暂停相关任务 |
| 全局限速 | `download_limit_bps` / `upload_limit_bps` | `integer` | 待确认 | 所有通道下载、上传分别合计，单位 bit/s |
| 通道限速 | `channels.<id>.download_limit_bps` / `channels.<id>.upload_limit_bps` | `integer` | `0` | 该通道全部任务共享。上传设置只在支持上传的通道显示 |
| 分时限速 | `download_schedule` | `array` | `[]` | 按容器时区指定时段和速率上限，未命中则使用全局值 |
| 网络分流 | `proxy` | `string` | `""` | 全局代理（`http` / `https` / `socks5` / `socks5h`），留空直连 |
| 网络分流 | `direct_domains` | `string[]` | `["bilibili.com", "b23.tv", "douyin.com", "acfun.cn", "youku.com", "iqiyi.com"]` | HTTP(S) 直连域名名单，子域自动匹配。BT 对等传输单独管控 |
| 路由扩展 | `custom_engine_rules` | `object` | `{}` | 自定义域名 → 引擎映射（如 `{"example.com": "gallery-dl"}`） |
| 路由扩展 | `mixed_site_default_engine` | `string` | `auto` | 依据内容和通道开关选择，账号媒体按画廊规则 |
| 图集默认 | `gallery_original` | `boolean` | `true` | `gallery-dl` 默认优先下载原图/高质量源 |
| 图集默认 | `gallery_output_format` | `string` | `"folder"` | `folder` / `cbz` / `zip` |
| 图集默认 | `gallery_directory_template` | `string` | `"{category}/{title[:180]}"` | 图集目录/压缩包模板（禁止 `..` 与前导 `/`） |
| 图集默认 | `gallery_filename_template` | `string` | `"{num:>04}_{filename}.{extension}"` | 图片命名模板（禁止路径穿越） |
| 画廊请求间隔 | `sleep_min` / `sleep_max` | `number` | `1.0` / `2.5` | 图片下载间隔（秒），独立于带宽上限 |
| 画廊请求间隔 | `sleep_request_min` / `sleep_request_max` | `number` | `3.0` / `6.0` | 页面和 API 请求间隔（秒） |
| 画廊容错 | `retries` / `fallback_retries` | `int` | 受总重试次数约束 | 引擎内部尝试计入同一项的重试预算 |
| 图集高级 | `gallery_extra_options` | `object` | `{}` | 可选 `gallery-dl` 扩展 JSON（安全过滤后合并至 `extractor` 配置） |
| 视频默认 | `ytdlp_concurrency` | `integer` | `1` | 视频通道并发数（`1~2`） |
| 视频默认 | `ytdlp_quality` | `string` | `"1080p"` | `best` / `2160p` / `1080p` / `720p` / `audio_only` |
| 视频默认 | `ytdlp_container` / `ytdlp_audio_format` | `string` | `"mp4"` / `"m4a"` | 视频封装与仅音频格式 |
| 视频默认 | `ytdlp_subtitles` | `string` | `"none"` | `none` / `external` / `embed` |
| 视频默认 | `ytdlp_output_template` | `string` | `"%(extractor)s/%(title).150s [%(id)s].%(ext)s"` | 视频相对路径模板（禁止路径穿越） |
| 文件直链 | `aria2_concurrency` | `integer` | `2` | 文件直链通道并发数（`1~3`） |
| 文件直链 | `aria2_splits` | `integer` | `8` | 单文件最大连接/分片数（`1~16`） |
| 文件直链 | `aria2_max_speed` | `string` | `""` | 单任务限速（如 `20M` / `500K`），留空仍受全局和分时上限约束 |
| 文件直链 | `aria2_proxy` | `string` | `""` | 按所装引擎版本校验协议。留空时仅继承兼容的全局代理 |
| 冷却通用 | `timeout` | `number` | `30.0` | 超时时间（秒） |
| 冷却通用 | `cooldown_rate_limit_minutes` | `integer` | `60` | 站点配额上限/严格限流冷却分钟数 |
| 冷却通用 | `cooldown_blocked_minutes` | `integer` | `120` | 临时封禁/风控拦截冷却分钟数 |
| 冷却通用 | `cooldown_network_minutes` | `integer` | `5` | 网络断流和 429 等可恢复错误的冷却分钟数，不含证书校验失败 |
| 冷却通用 | `max_auto_retries` | `integer` | `3` | 每项自动重试上限，`0` 表示只允许手动重试 |
| 通道开关 | `channels.<id>.enabled` | `boolean` | 建议首次选择 | `gallery`、`video`、`files`、`bt` 分别保存。BT 默认关闭 |
| 调度暂停 | `channels.<id>.paused` | `boolean` | `false` | 已启用通道的独立暂停状态 |
| BT 做种 | `channels.bt.seed_enabled` | `boolean` | `false` | 关闭时不在完成后做种，下载期间仍可能上传 |
| BT 做种 | `channels.bt.seed_minutes` / `channels.bt.seed_ratio` | `number` | 未设置 | 启用做种时建议至少填写一个正值 |
| BT 连接 | `channels.bt.tracker_refs` | `array` | `[]` | 只存受管 Tracker 的引用 |

### 3.6 独立认证与权限

- **Web 管理。** 默认要求下载器自己的管理员登录。示例采用 `WEB_PASSWORD_FILE` 指向只读的密码文件，缺失或空值时拒绝开放管理接口。会话 Cookie 使用独立签名密钥、`HttpOnly` 和 `SameSite=Lax`。HTTPS 下启用 `Secure`，写入操作校验请求来源并防止跨站伪造。
- **浏览器扩展。** 每台设备使用可单独撤销的 `X-API-Token`。数据库只存摘要，明文仅在创建时显示一次。普通令牌限于指定目标的推送和查询自身任务。修改设置、管理令牌和全局暂停只允许管理员操作。
- **网络边界。** 扩展只连接用户选择的下载器实例。跨域访问按已授权的扩展来源和操作范围限制，来源校验不代替鉴权。通过外网使用时采用受信任的 HTTPS 入口。无需开放 NAS 管理端口，也无需提供 NAS 管理员密码。

### 3.7 带宽、磁盘与版本管理

| 控制项 | 预期行为 |
| --- | --- |
| 全局限速 | 下载和上传各有一个总额，涵盖所有运行中任务，含 BT 下载期间的上传和完成后的做种 |
| 通道限速 | 每个通道独立设置同方向的合计上限。多个任务或多个分片共享这份额度，不能各领一整份 |
| 分时限速（后续） | 工作时段可压低总额。与全局值同时生效，重叠时取较低的有效上限 |
| 单任务限速（按需） | 在通道可分配的份额内继续收紧。由调度器给各执行进程分配额度，不能依赖某个进程的全局参数约束其他进程 |
| 磁盘保护 | 在入队、下载、合并、打包和发布时检查实际目标卷。可用空间不足时暂停受影响任务，保留断点并提示原因。恢复后不自动解除用户主动设置的暂停 |
| 引擎版本 | 展示下载器及各引擎的已装版本、可用更新、兼容性和回退条件。由管理员确认更新，优先采用固定版本镜像。保留配置、队列和断点，回退前核对数据格式兼容性 |

**两级限速从首批开始。** 「下载设置」同时显示全局、通道配置和当前生效上限。按方向独立计算，`0` 仅表示本级不设上限，仍受上级约束。需要停止传输时使用暂停或关闭。界面可用 MB/s 或 Mbps，内部统一保存 bit/s。1 MB/s 等于 8 Mbps，传给接受 B/s 的引擎时按字节换算。

- **首批。** 全局下载 5 MB/s、画廊 2 MB/s 时，画廊合计上限是 2 MB/s。全局改为 1 MB/s 后，画廊也降至 1 MB/s。
- **多通道。** 全局下载 5 MB/s、画廊 2 MB/s、BT 4 MB/s。画廊用满 2 MB/s 时，若无其他下载，BT 最多可用 3 MB/s。画廊空闲时，BT 仍不能超过 4 MB/s。BT 上传另受全局和 BT 上传两个上限约束。
- **生效核对。** 调度器按活跃任务重新分配额度。保存设置后对运行任务重新计算，显示生效或等待重配状态。通过受控传输核对每个通道和全部进程的实际合计速度，记录采样窗口及短时波动。示例数值不作为默认带宽。

---

## 4. 下载器 HTTP API 契约

以下路径均相对下载器自身的服务地址。Web 会话指下载器管理员会话。设备令牌只在已授权范围内生效，不能访问其他设备的任务。任务和令牌 ID 只在本实例内有效。 表中同时列出后续接口。0.1.0 不提供 BT、扩展令牌或 Cookie 同步接口。

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| `GET` | `/api/health` | 否 | 健康检查，返回 `{"status": "ok"}` |
| `GET` | `/api/auth/status` | 否 | 仅返回当前登录状态，不暴露管理员配置 |
| `POST` | `/api/auth/login` | 否 | 密码登录并下发 Session Cookie |
| `POST` | `/api/auth/logout` | Web 会话 | 注销并清除会话 Cookie |
| `GET` | `/api/tokens` | Web 会话 | 列出设备、权限范围、最近使用时间和令牌前缀 |
| `POST` | `/api/tokens` | Web 会话 | 选择操作和目标范围，创建时仅显示一次明文 |
| `DELETE` | `/api/tokens/{id}` | Web 会话 | 吊销指定设备令牌 |
| `GET` | `/api/system/status` | Web 会话或设备令牌 | 管理员查看通道是否可用、已启用或已暂停，及全局与各通道的实际速度、配置上限、生效上限和可用空间。设备只获得已授权的可用能力 |
| `POST` | `/api/system/pause` | Web 会话 | 按通道或全局暂停、恢复 |
| `POST` | `/api/resolve` | Web 会话或设备令牌 | 逐行返回站点、通道、时间模式、授权需求及不可用原因，不触发下载 |
| `GET` | `/api/tasks` | Web 会话或设备令牌 | 按批次、账号、状态、通道、引擎和分页参数筛选可见任务 |
| `POST` | `/api/tasks` | Web 会话或设备令牌 | 单条或批量提交。逐项校验通道与授权，持久化后返回批次号及逐行回执。BT 任务仅接受管理员 Web 会话 |
| `GET` | `/api/tasks/{id}` | Web 会话或设备令牌 | 返回可见任务的阶段、媒体进度、重试状态、时间范围及成品相对路径 |
| `GET` | `/api/gallery/accounts` | Web 会话 | 显示可更新的账号、保存位置、上次成功检查截止时间和未完成项。可直接选择，用户无需查找内部 ID |
| `POST` | `/api/bt/metadata` | Web 会话 | 后续 BT 通道接收种子或磁力链接，校验后返回私有引用与文件列表，选定后再提交任务 |
| `POST` | `/api/tasks/{id}/pause` | Web 会话 | 暂停任务，保留断点 |
| `POST` | `/api/tasks/{id}/resume` | Web 会话 | 恢复已暂停的任务 |
| `POST` | `/api/tasks/{id}/retry` | Web 会话 | 重试冷却中、已失败或已取消的任务 |
| `POST` | `/api/tasks/{id}/cancel` | Web 会话 | 取消任务，保留已发布的成品 |
| `DELETE` | `/api/tasks/{id}` | Web 会话 | 清理已停止任务的记录、私有暂存与日志，保留成品 |
| `GET` | `/api/tasks/{id}/logs` | Web 会话 | 按 `offset` 或 `tail` 读取脱敏日志 |
| `GET` | `/api/cookies` | Web 会话 | 列出站点授权摘要 |
| `POST` | `/api/cookies/import` | Web 会话 | 导入本人授权的站点资料 |
| `POST` | `/api/cookies/sync` | 单独授权的设备令牌 | 仅处理用户明确确认的站点，默认关闭，仅返回摘要 |
| `DELETE` | `/api/cookies/{site_key}` | Web 会话 | 删除指定站点授权 |
| `POST` | `/api/cookies/{site_key}/check` | Web 会话 | 校验格式和有效期，可按需检查连通性 |
| `GET` | `/api/settings` | Web 会话 | 读取脱敏设置与实际生效值 |
| `PUT` | `/api/settings` | Web 会话 | 管理通道开关、全局与通道速率、BT 策略等。校验能力并保存，返回实际生效状态 |

对重复提交、超时和响应丢失使用同一个 `request_key` 核对原任务。同一提交者重复提交相同标识和内容时返回原记录，内容不同则报告冲突。批量提交为每项分配独立标识并逐条返回结果，不能将部分入队显示为全部成功。关闭通道不影响历史查询。账号的「检查更新」仍走 `POST /api/tasks`，按所选记录提交 `incremental` 模式，客户端不自行推算起点。

---

## 5. 浏览器扩展详细设计（Chrome / Edge Manifest V3）

扩展采用原生 HTML、CSS 和 JavaScript，零构建，可独立安装。管理员在下载器中为浏览器创建设备令牌。扩展设置页只需填写下载器地址与令牌，无需填写 NFM Server 地址或 NAS 账号。

### 5.1 扩展目录结构

```text
extension/
├── manifest.json          # NFM Downloader Extension，按功能申请权限
├── background.js          # Service Worker：右键菜单、可选大文件拦截、内存态媒体流嗅探
├── cookie_util.js         # 域名归并、chrome.cookies → Netscape 7列格式转换（纯函数）
├── filter_util.js         # 大文件接管规则判断 & 媒体流 URL/MIME 匹配（纯函数）
├── popup.html             # 工具栏弹窗 UI（推送 + 嗅探列表 + 一键同步 Cookie）
├── popup.js
├── popup.css              # 无外部 CDN
├── options.html           # 下载器地址、设备令牌和可选功能开关
├── options.js
└── icons/                 # 16 / 48 / 128 PNG 图标
```

### 5.2 权限与隐私

- **主动推送。** 工具栏和右键入口仅在用户主动操作时提交当前页或所选链接。只授予必要的标签页、菜单、存储和下载器地址权限。
- **附加功能。** 大文件接管、媒体识别和站点授权各有独立开关，默认关闭。按需申请相应的 `downloads`、`webRequest`、`cookies` 和站点权限。拒绝附加权限后仍可普通推送。
- **数据范围。** 扩展不保存站点 Cookie，不在后台同步登录状态。用户明确确认的站点授权仅发往已配对的下载器。媒体候选只保存在内存中，按标签页分开，每页最多 20 条，刷新或关闭即清空。

### 5.3 核心交互流程
1. **弹窗推送图集、视频或直链**
   - 获取当前激活标签页 URL → 调用 `POST /api/resolve`。
   - 仅显示已启用、设备获准且适用的通道和保存位置。扩展不自动启动 BT。
   - 手动切换引擎时显示对应选项。
     - `gallery-dl` 可选原图及输出格式（`folder`、`cbz` 或 `zip`）。
     - `yt-dlp` 可选画质、封装和字幕。
     - `aria2` 可选文件名并调整分片数，默认 8 片。
   - 下载器确认入队后显示任务 ID、队列状态和目标目录。
2. **右键快捷推送**
   - 选择「发送到 NFM 下载器」，按 `engine: "auto"` 提交所选页面或链接。等待入队回执后通知用户，失败时保留原链接。
3. **可选的大文件下载接管**
   - 默认关闭。用户可在设置中开启并指定接管条件。
     - 接管体积阈值（默认 `50 MB`，未知大小时可选择不接管）。
     - 排除域名列表（如局域网地址、网银、办公系统等永不拦截）。
     - 接管不触发站点登录资料的自动同步。
     - 忽略 `blob:` / `data:` 协议（无法由 NAS 远程拉取的本地生成文件）。
   - **交接顺序。** 先确认下载器接受目标任务并返回持久化回执，再根据用户选择停止对应的本地下载。下载器离线、拒绝或结果不明时保留本地下载和历史记录。若本机已完成，不删除本机文件。响应丢失时沿用相同请求标识核对，避免重复入队。
4. **轻量网页媒体识别**
   - 仅对用户明确授权的页面显示候选资源，可识别以下类型。
     - 扩展名 `.m3u8` / `.mpd` 或 `Content-Type` 为 `application/vnd.apple.mpegurl`、`application/x-mpegURL`、`application/dash+xml`。
     - 大体积直链视频（`video/mp4`、`video/webm` 且 `Content-Length >= 1 MB`，过滤广告碎片与小贴纸）。
   - 弹窗显示候选资源的格式、估算大小和脱敏地址。只有用户主动选择且有下载权限时才提交。不能处理的受保护内容明确提示。
5. **站点授权与连接状态**
   - 可选的当前站点同步操作需单独确认，返回脱敏摘要。设置页可验证下载器连接、授权目标和可用引擎。

---

## 6. 独立 Web 管理后台

桌面和手机浏览器共用简体中文、繁体中文（香港）和英文界面，资源随容器提供。登录后进入下载队列。首版导航与交互见[画廊计划](0.1.0-gallery-plan.md)第 2 节。

| 页面 | 主要功能 |
| --- | --- |
| 下载队列 | 批量粘贴链接，选择通道、目标和时间范围。查看进度、冷却倒计时与暂停原因，支持暂停、恢复、重试或取消 |
| 下载记录 | 按批次、账号与状态筛选，查看详情、日志与成品位置，继续未完成任务或检查指定账号的新增内容 |
| 站点授权 | 按站点管理授权，展示更新时间、有效期与脱敏摘要。用户可检查、替换或删除本人授权 |
| 下载设置 | 通道开关、全局和各通道独立限速、请求间隔、目标目录、重试和磁盘保护。后续按能力开放分时策略、BT 上传、做种和 Tracker 管理 |
| 安全与扩展（后续） | 登录保护、设备令牌的创建与吊销、扩展配对说明、版本及回退条件 |

队列顶部展示已启用通道的运行状态、合计速度、实际限速和各目标卷剩余空间。通道全部关闭时引导用户前往设置。目标卷不可用时说明受影响的位置及处理方法。

---

## 7. 独立仓库与部署配置参考

### 7.1 目录结构

下列为多通道候选结构。首版文件布局以[技术架构](0.1.0-architecture.md)和[仓库目录](../../README.md#目录)为准，部署时参考[单容器示例](../../deploy/compose.example.yaml)。

```text
nas-file-manager-downloader/
├── server/
│   ├── Dockerfile              # 按交付通道安装固定版本的依赖
│   ├── docker-compose.yml      # 单容器部署配置示例
│   ├── .dockerignore
│   ├── requirements.txt
│   ├── app/
│   │   ├── __init__.py
│   │   ├── main.py             # FastAPI 路由入口、CORS、静态托管、Worker 生命周期
│   │   ├── auth.py             # 下载器 Web 会话与设备令牌鉴权
│   │   ├── router.py           # 校验通道开关、路由与目标目录
│   │   ├── accounts.py         # 账号媒体的时间范围、检查进度和去重
│   │   ├── bandwidth.py        # 全局和各通道双向额度
│   │   ├── bt.py               # 后续支持种子、选文件与做种
│   │   ├── db.py               # SQLite tasks & api_tokens 与 WAL 并发
│   │   ├── settings.py         # SQLite 设置校验、模板安全检查、隔离配置生成
│   │   ├── cookies.py          # 可选站点授权校验、隔离与脱敏摘要
│   │   ├── scheduler.py        # 可选通道调度、持久进度、自动重试与恢复
│   │   └── static/
│   │       ├── index.html
│   │       ├── style.css
│   │       └── app.js
│   └── tests/
│       ├── test_auth.py
│       ├── test_router.py
│       ├── test_cookies.py
│       ├── test_settings.py
│       ├── test_worker.py
│       └── test_api.py
├── extension/                  # Chrome / Edge MV3 扩展（零构建）
│   ├── manifest.json
│   ├── background.js
│   ├── cookie_util.js
│   ├── filter_util.js
│   ├── popup.html
│   ├── popup.js
│   ├── popup.css
│   ├── options.html
│   ├── options.js
│   └── icons/
└── README.md                   # NAS 部署、记录迁移与扩展安装指南
```

### 7.2 单容器配置示例

示例与 `server/Dockerfile` 同目录，仅包含下载器。部署方提供专用非特权 UID、GID、私有配置目录、下载卷和独立登录密码文件。示例端口仅绑定宿主机回环地址，其他设备通过 NAS 上的 HTTPS 反向代理访问。配置示例不代表镜像已发布。

```yaml
services:
  nfm-downloader:
    build: .
    container_name: nfm-downloader
    restart: unless-stopped
    user: "${DOWNLOADER_UID:?Set DOWNLOADER_UID}:${DOWNLOADER_GID:?Set DOWNLOADER_GID}"
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      TZ: Asia/Shanghai
      WEB_PASSWORD_FILE: /run/secrets/downloader_password
      COOKIE_SECURE: "true"
    secrets:
      - downloader_password
    volumes:
      - ./config:/data/config
      - ./downloads:/data/downloads
    healthcheck:
      test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/api/health', timeout=5)"]
      interval: 30s
      timeout: 10s
      retries: 3
secrets:
  downloader_password:
    file: ./secrets/downloader_password
```

`./secrets`、`./config` 和 `./downloads` 保存实例数据。通过 `.dockerignore` 排除这些目录，也不将它们纳入版本控制。启用第 2.4 节的额外目标时，分别挂载所选专用目录。下载器不挂载 Docker 管理套接字、NFM Server 状态目录或整台 NAS 的文件根。

### 7.3 历史记录与数据归属

已有 `gallery-dl` 和 `yt-dlp` 用户可分别导入兼容的图集去重库和视频去重清单。导入前备份现有数据，按来源与目标目录核对文件，已下载文件和仅有历史记录的条目分开处理。未完成的内容仅在断点与目标匹配时续传。站点授权需本人单独确认，不随历史记录静默迁移。

---

## 8. 设计验收条件

下表描述预期行为，尚未执行验收。

| 场景 | 应观察到的结果 |
| --- | --- |
| 仅部署下载器 | 没有 NFM App、NFM Server、媒体节点或浏览器扩展时，Web 仍能登录、创建、控制任务并查看成品位置 |
| 组件独立 | 停止或更新任一其他 NFM 产品，下载队列继续运行。停止下载器后，已经发布的文件仍能按原有 NAS 权限读取 |
| 通道与路由 | 单独启用、关闭、全部关闭、暂停及重启均保留预期状态。关闭的通道不接单、不产生流量，也不能通过其他引擎或扩展启动 |
| 账号更新 | X 账号的全量、指定时间段、增量更新均可批量提交。失败保留原进度，补查历史不会改写新增起点。无新增不重复保存 |
| BT（后续） | 对授权测试种子和 Magnet 验证获取元数据、选文件、断点续传、Tracker 管理、上传下载限速及做种终止。关闭 BT 后直链可继续，普通种子直链不会自动开始 BT |
| 认证与隐私 | 缺少登录凭据时管理接口不可用。已撤销令牌不能提交，普通设备无法改全局设置或访问其他设备任务。日志及 UI 不泄露站点凭据、敏感 URL 或令牌 |
| 网络与路径 | 非法协议、内网目标、越界重定向、路径穿越、不受信任的请求头和任意引擎命令被阻止。错误不导致越权写入或代理策略失效 |
| 目录与发布 | 验证同卷、不同卷、多文件图集、外挂字幕、压缩包和同名冲突。成品目录无半成品，已有文件不会被覆盖。挂载丢失时保留任务 |
| 调度与恢复 | 各通道的并发、冷却、取消、重启和自动重试符合状态定义。回执丢失、发布后重启和手动重试不产生重复任务或重复成品 |
| 带宽与空间 | 首批验证全局与画廊限速。后续多进程实测各通道合计和全局双向上限，含 BT 做种与动态调整。低空间时保留断点，空间恢复不解除用户暂停 |
| 浏览器交接 | Chrome／Edge 拒绝附加权限时仍可推送。下载器离线或拒绝任务时保留本地下载。媒体候选随标签页清理，站点同步需明确授权 |
| 版本与数据 | 独立核对各引擎版本及回退兼容性。更新或回退不会将旧记录误判为新成品，配置与用户数据可核对 |

## 9. 待确认的产品选择

- 多人是否共用同一个实例，若共用，任务可见范围、目录授权和站点凭据如何隔离。
- 默认带宽、工作时段、磁盘保护值及空间恢复后的自动继续策略。
- 可选扩展能力的开放范围、分发方式和站点授权边界。
- 引擎版本检查、镜像更新与历史数据回退的交互方式。

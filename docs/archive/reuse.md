# 初版文件来源与使用说明

[总体设计](nas-file-manager-downloader-design.md)从原始草案演进，已纳入四个可选通道与两级限速。第 7 节描述候选结构和配置，首版范围见[画廊计划](0.1.0-gallery-plan.md)，当前文件以[仓库目录](../../README.md#目录)为准。Web 资源单独放在 `web/`，部署示例放在 `deploy/`。

## 来源

本次只提取了下列已提交版本中的文件和片段。仓库可独立使用，无需检出来源仓库。

| 来源 | 快照 |
| --- | --- |
| NFM App · `nas-file-manager` · 1.1.0 r8 | `da79d6c1b12499db743f75145ab9600706b66d50` |
| Docker Server · `nas-file-manager-server` · 0.3.0 | `a602d430db05b3afa2670eb909f851e1f772ab07` |

### App

| 原文件 | 本仓库 | 处理 |
| --- | --- | --- |
| `src/assets/nfm-app-icon.png` | [Web 图标](../../web/assets/nfm-app-icon.png) | 原图 256 × 256，与 Server 同一文件 |
| `public/favicon.png`、`src-tauri/icons/128x128.png` | [网页图标](../../web/assets/favicon.png)、[扩展图标](../../extension/icons/nfm-128.png) | 分别保留 32 × 32 和 128 × 128 的 NFM 品牌图，扩展尚未打包 |
| `src/ui-type.css` | [ui-type.css](../../web/styles/ui-type.css) | 保留字号、图标与任务标题布局，移除全局字号覆盖和 App 专用页面样式 |
| `src/lib/task-progress.ts` | [task-progress.mjs](../../web/lib/task-progress.mjs) | 保留进度范围处理和未知值显示 |
| `src/lib/file-name-display.ts`、`src/lib/rename-protection.ts` | [file-name-display.mjs](../../web/lib/file-name-display.mjs)、[rename-protection.mjs](../../web/lib/rename-protection.mjs) | 保留字素截断、复合扩展名和改名提示。文件操作仍应使用原始名称 |
| `src/lib/bounded-response.ts` | [bounded-response.mjs](../../web/lib/bounded-response.mjs) | 去掉预览专用命名，限制小响应的实际字节数。该函数在内存中拼接数据，仅适用于有明确上限的短响应 |
| `.gitattributes`、`.gitignore` | 根目录同名文件 | 沿用文本规范及本机产物排除规则，补充 PNG 二进制标记 |

### Docker Server

| 原文件 | 本仓库 | 处理 |
| --- | --- | --- |
| `web/src/styles.css`、`web/src/theme.css`、`web/src/tasks/tasks.css` | [base.css](../../web/styles/base.css)、[dark.css](../../web/styles/dark.css)、[tasks.css](../../web/styles/tasks.css) | 提取导航、表单、任务列表、状态、窄屏与深色样式，去掉监控、媒体审核等专用规则 |
| `web/src/theme.ts` | [theme.mjs](../../web/lib/theme.mjs) | 主题偏好键为 `nfm-downloader-theme`，与 Server 分开 |
| `web/src/settings/size-input.ts` | [size-input.mjs](../../web/lib/size-input.mjs) | 区分 MB 与 MiB，保留整数字节往返。去掉媒体配额默认值和过滤词逻辑 |
| `web/src/tasks/task-model.ts` | [pagination.mjs](../../web/lib/pagination.mjs) | 仅提取数组分页，移除服务端任务类型依赖 |
| `scripts/backup_restore.py` | [integrity.py](../../server/app/integrity.py) | 提取流式 SHA-256 和只读 SQLite 完整性检查。拒绝空快照或带 WAL、SHM、回滚日志的快照，未引入备份恢复命令 |
| `compose.yaml`、`.dockerignore`、`.gitignore` | [Compose 示例](../../deploy/compose.example.yaml)、[环境示例](../../deploy/.env.example)、根目录忽略规则 | 复用非特权用户、回环端口和容器权限约束，改用下载器的目录与变量 |

## 使用边界

- 源文件中的 TypeScript 工具已整理为浏览器可直接导入的 ES 模块。[样式入口](../../web/styles/index.css)按顺序引入基础、字号、任务与深色规则，深色主题由 `html[data-theme="dark"]` 启用。测试用例使用 Node 和 Python 标准库。
- 文件名提示只负责界面反馈。文件摘要只对已授权的本地路径使用，SQLite 检查只接受独立的离线快照。未复制 Server 的账号、权限、API 客户端和部署实例数据。
- Compose 示例要求显式指定本地镜像、专用 UID 和 GID。未提供可用镜像或默认密码。端口仅绑定回环地址，配置以 HTTPS 反向代理为前提。示例中的相对路径均相对于 `deploy/`。
- `deploy/.env`、`deploy/secrets/`、`deploy/config/` 与 `deploy/downloads/` 均为私有运行数据。对外共享只选已完成文件的子目录，不共享暂存区或凭据。

<img src="web/assets/nfm-app-icon.png" width="64" height="64" alt="NFM">

# NFM Downloader

NFM Downloader 是面向 NAS 的独立下载工具。用户在 Web 管理页提交任务，关闭浏览器后由 NAS 继续下载。成品可通过现有 SMB 或 WebDAV 共享访问，无需安装 NFM App、NFM Server 或 Media Worker。仅下载有权获取的内容。

**当前版本为 0.1.2。** 支持 ArtStation 作品和相册、X 单帖与账号媒体。画廊支持批量提交、站点授权、失败重试、进度恢复和两级限速。X 账号可选择全量、指定时间段或增量更新。管理页支持简体中文、繁體中文（香港）和英文，首次登录后在「设置」中开启画廊。目前未发布镜像。

**[0.2.0 实施文档](docs/0.2.0-implementation.md)** 统一记录文件直链、双通道调度、画廊扩站和 0.1.2 测试反馈的处理方式。新增能力待开发，进度和验收结果统一维护在该文档。独立视频通道、BT 和浏览器扩展留待后续版本。

[当前版本启动、部署与 API](docs/backend.md) · [组件与文件来源](docs/reuse.md) · [历史文档归档](docs/archive/README.md)

## 目录

| 目录 | 当前内容 |
| --- | --- |
| [server](server/) | FastAPI 接口、SQLite 队列、画廊适配器、下载执行器与 Dockerfile |
| [web](web/) | React 管理页，含下载队列、下载记录、账号更新、站点授权和下载设置 |
| [extension](extension/) | 浏览器扩展图标素材 |
| [deploy](deploy/) | 单容器 Compose 和环境变量示例 |
| [tests](tests/) | 后端离线集成、前端请求与预检、三语文案、构建产物及工具测试 |
| [docs](docs/) | 0.2.0 实施文档、运行与复用入口、历史归档 |

## 本地检查

在仓库根目录使用 Python 3.12 和 Node.js 24 运行。先构建管理页，入口测试会读取 `web/dist/`。Python 测试使用临时目录、合成凭据和受控响应。

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r server/requirements-dev.txt
(cd web && npm ci && npm run build)
node --test tests/*.test.mjs
.venv/bin/python -B -m unittest discover -s tests
```

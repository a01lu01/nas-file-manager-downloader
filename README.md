<img src="web/assets/nfm-app-icon.png" width="64" height="64" alt="NFM">

# NFM Downloader

NFM Downloader 是面向 NAS 的独立下载工具。用户在 Web 管理页提交任务，关闭浏览器后由 NAS 继续下载。成品可通过现有 SMB 或 WebDAV 共享访问，无需安装 NFM App、NFM Server 或 Media Worker。仅下载有权获取的内容。

**当前源码为 0.2.0-dev，尚未发布。** 管理页提供简体中文、繁體中文（香港）和英文。画廊和文件直链可单独开启。画廊支持 ArtStation 作品与相册、X 单帖与账号媒体，先清点再下载。文件支持批量添加、断点恢复、可选 SHA-256 校验和确认后换源重下。两类任务可同时运行，支持统一限速和通道限速。新安装时两个通道都关闭。

**[0.2.0 实施与验收](docs/0.2.0-implementation.md)** 记录本轮开发结果、升级流程与尚未完成的实测。Behance、哔哩哔哩和 Imgur 已有受控测试，可使用[独立验证命令](docs/backend.md#候选站点实测)核验授权样本。实站通过前不在管理页开放。视频站解析、BT 和浏览器扩展留待后续版本。

[当前版本启动、部署与 API](docs/backend.md) · [组件与文件来源](docs/reuse.md) · [历史文档归档](docs/archive/README.md)

## 目录

| 目录 | 当前内容 |
| --- | --- |
| [server](server/) | FastAPI 接口、SQLite 队列、画廊清点、文件直链、调度器与 Dockerfile |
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

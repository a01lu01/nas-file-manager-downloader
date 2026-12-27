<img src="web/assets/nfm-app-icon.png" width="64" height="64" alt="NFM">

# NFM Downloader

NFM 下载器是面向 NAS 的独立下载工具。计划提供画廊、视频、HTTP(S) 文件直链和 BT（种子、磁力链接）四个可选通道。各通道独立开关和限速，共享全局带宽上限。用户通过 Web 管理任务，后续可选用 Chrome 和 Edge 扩展。

下载器独立管理登录、任务和存储，无需安装 NFM App、NFM Server 或 Media Worker。下载完成的文件可通过已有的 SMB 或 WebDAV 共享访问。

**当前为 0.1.2 画廊开发版。** Web 管理页与 HTTP API 由同一服务提供，支持简体中文、繁體中文（香港）和英文。首次登录后在「设置」中开启画廊。详见[本地启动、Docker 部署与接口说明](docs/backend.md)。浏览器扩展尚未实现，暂未发布镜像。0.1.1 已在 NAS 上验证 X 账号全量下载，0.1.2 画廊主要流程初测通过，完整的站点和容器回归仍待确认。仅下载有权获取的内容。

**[0.2.0 开发计划 · 文件直链、双通道与画廊扩展](docs/0.2.0-plan.md)**　计划新增 Behance 作品、哔哩哔哩图文和 Imgur 单图与相册，补齐 X 媒体分享链接。[文件直链专项](docs/0.2.0-files-plan.md)涵盖批量下载、续传、完整性校验和跨通道限速。以上为下一版目标，尚未开发。

0.1.2 根据[上版测试反馈](docs/0.1.1-test-review.md)更新后端。X 账号新媒体按账号名平铺，保留旧目录和去重索引。添加链接时默认使用本站可用授权，可显式指定公开访问。任务接口补充已知媒体总数，下载中断或持续低速时可在当前媒体项内换源重试。升级、接口变化及重试次数见[后端说明](docs/backend.md)。

0.1.1 将站点规则集中到[内置注册表](server/app/sites.py)，管理页按服务端能力展示站点。站点授权支持在浏览器本地识别 Cookie 文件所属站点，再由用户确认上传。支持范围仍为 ArtStation 和 X。详见[站点接入与验证](docs/0.1.1-sites.md)。

**[0.1.0 首版计划 · 画廊批量下载与账号更新](docs/0.1.0-gallery-plan.md)** 首批聚焦画廊，支持站点 Cookie 授权、批量提交、自动重试、进度恢复及全局与画廊两级限速。X（Twitter）账号可下载全部可见媒体、指定时间段或只下载上次成功检查后的新增内容。独立视频、文件直链和 BT 通道留待后续版本。

[0.1.0 技术架构](docs/0.1.0-architecture.md) · [总体设计草案](docs/nas-file-manager-downloader-design.md) · [文件来源与使用说明](docs/reuse.md)

## 目录

| 目录 | 当前内容 |
| --- | --- |
| [server](server/) | FastAPI 接口、SQLite 队列、画廊适配器、下载执行器与 Dockerfile |
| [web](web/) | React 管理页，含下载队列、下载记录、账号更新、站点授权和下载设置 |
| [extension](extension/) | 浏览器扩展图标素材 |
| [deploy](deploy/) | 单容器 Compose 和环境变量示例 |
| [tests](tests/) | 后端离线集成、前端请求与预检、三语文案、构建产物及工具测试 |
| [docs](docs/) | 版本规划、测试反馈、技术架构、总体设计与来源记录 |

## 本地检查

在仓库根目录使用 Python 3.12 和 Node.js 24 运行。先构建管理页，入口测试会读取 `web/dist/`。Python 测试使用临时目录、合成凭据和受控响应。

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r server/requirements-dev.txt
(cd web && npm ci && npm run build)
node --test tests/*.test.mjs
.venv/bin/python -B -m unittest discover -s tests
```

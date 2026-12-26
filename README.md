<img src="web/assets/nfm-app-icon.png" width="64" height="64" alt="NFM">

# NFM Downloader

NFM 下载器是面向 NAS 的独立下载工具。设计目标是让用户通过 Web 提交图集、视频或大文件链接，由 NAS 在后台下载。Chrome 和 Edge 扩展可作为快捷入口。

下载器独立管理登录、任务和存储，无需安装 NFM App、NFM Server 或 Media Worker。下载完成的文件可通过已有的 SMB 或 WebDAV 共享访问。

**当前为仓库初版。** 已整理设计稿、可复用模块、品牌资源和配置示例。下载服务、管理页面和浏览器扩展尚未实现，暂无可部署镜像。仅用于下载有权获取的内容。

[设计文档](docs/nas-file-manager-downloader-design.md) · [文件来源与使用说明](docs/reuse.md)

## 目录

| 目录 | 当前内容 |
| --- | --- |
| [server](server/) | 文件摘要与 SQLite 离线快照校验 |
| [web](web/) | 图标、明暗主题、任务样式和 JavaScript 工具 |
| [extension](extension/) | 浏览器扩展图标素材 |
| [deploy](deploy/) | 单容器 Compose 和环境变量示例 |
| [tests](tests/) | 复用模块的单元测试 |
| [docs](docs/) | 设计稿与来源记录 |

## 本地检查

在仓库根目录使用 Node.js 24 和 Python 3.12 或更高版本运行，无需安装第三方依赖。

```sh
node --test tests/web.test.mjs
python3 -B -m unittest discover -s tests
```

# 组件与文件来源登记

[初版来源清单](archive/reuse.md)保留品牌资产、App 工具、Server 0.3.0 样式和部署文件的原始记录。以下补充[0.2.0 全站设计复核](0.2.0-implementation.md#设计复核)，覆盖当前下载器管理页。源文件名相对于各自仓库根目录，目标链接均在下载器仓库内。

## 0.2.0 对照基线

| 项目 | 源码快照 | 使用范围 |
| --- | --- | --- |
| NFM Server 0.3.1 | `nas-file-manager-server` · `380493ccf2998302f5d7e6b48d455341e1f89ee8` | `web/src/` 的管理页、公共控件、表格及主题 |
| Media Worker 0.3.1 build 3 | 同仓 `codex/media-worker` · `7e1d421acc47d11321283d34aa3c38e9707bd629` | `worker/console/src/` 的登录、任务、详情、外观及窄屏规则 |
| NFM Downloader 0.1.2 | `a2c91be` 上的 0.2.0 工作区 | 保留现有 API、站点能力、请求键和三语词典。版本号仍为运行基线 |

Media Worker 控制台直接引用 Server 的组件和样式。下载器将所需部分放在自身的 [web](../web/) 目录内，构建、容器和运行均无需检出来源仓库。本轮未新增依赖、远程资源或跨仓导入。媒体机的配对、主机监控、调度策略和 Server 的登录与权限逻辑各自保留。

## 复用与差异

| 范围 | 源文件与采用方式 | 下载器落点与取舍 |
| --- | --- | --- |
| 导航、登录、语言及刷新 | Server `web/src/{styles.css,components.tsx,App.tsx}`，Worker `worker/console/src/shell.tsx`。移植语言下拉、锁形登录按钮、刷新及当前页标记 | [应用外壳](../web/src/App.tsx)、[登录](../web/src/pages/LoginPage.tsx)、[控件](../web/src/components/Controls.tsx)、[基础样式](../web/styles/base.css)。保留下载器管理员密码登录、完整产品名与独立的语言和主题偏好键 |
| 首页、筛选与近期记录 | Server `web/src/{Tasks.tsx,tasks/tasks.css}`，Worker `worker/console/src/{dashboard.tsx,node.css}`。沿用渐变概览及右侧操作组，参考媒体机的紧凑指标布局 | [队列](../web/src/pages/QueuePage.tsx)、[标签页](../web/src/components/Tabs.tsx)。按反馈移除重复四格计数，只在筛选栏显示数量。与记录、详情共用方向键和 Home / End 移焦，回车或空格激活 |
| 任务、账号与文件列表 | Server `web/src/{tasks/tasks.css,admin-tables.css}`，Worker `worker/console/src/{tasks.tsx,node.css}`。移植单行短字段、表内滚动和带标签卡片 | [任务单元格](../web/src/components/TaskCells.tsx)、[记录](../web/src/pages/HistoryPage.tsx)、[列表样式](../web/styles/tasks.css)。桌面整组操作靠右，标题与保存目录省略，详情显示全值。账号目录可展开。手机保留全选，操作组可折行 |
| 设置与授权卡片 | Server `web/src/{admin-ui.tsx,settings.css}` 的 `CardHeading`、`OptionSwitch`，Worker `worker/console/src/{settings.tsx,node.css}` 的等高卡片和分段主题选择。移植并适配 | [设置](../web/src/pages/SettingsPage.tsx)、[授权](../web/src/pages/CredentialsPage.tsx)、[设置样式](../web/styles/settings.css)。卡片标题用 h2。原生开关和明暗单选保留键盘行为。保存条跟随表单底部，短屏回到正常文档流。授权卡片为多操作和日期信息保留通栏 |
| 日历、批量编辑与补查 | Server `web/src/{RecordFilters.tsx,Tasks.tsx}` 的原生日期控件。复用输入样式，下载器补充起止约束与分钟精度 | [日期控件](../web/src/components/DateRangeFields.tsx)、[日期规则](../web/src/utils/dateRange.ts)、[草稿预检](../web/src/utils/gallery.ts)、[添加](../web/src/components/AddGalleryModal.tsx)及记录页共用。按所选时区计算今天。整日含末日，分钟区间不含末时刻，切换精度清空起止以免改变范围。未填完整的行不发预检，保留行号并提示补齐 |
| 详情、导入预览和确认 | Server `web/src/components.tsx` 的原生对话框、空状态与报错，Worker `worker/console/src/tasks.tsx` 的编号复制反馈。移植并补充关闭保护 | [弹窗](../web/src/components/Modal.tsx)、[确认](../web/src/components/ConfirmModal.tsx)、[详情](../web/src/components/TaskDetailModal.tsx)、[弹窗与导入样式](../web/src/styles/downloader.css)。提交中禁止误关，卸载时归还焦点，触发项消失时回到当前导航。复制失败提示手动复制。Cookie 仍在本机拆分，预览不展示值 |
| 进度与状态 | Server `web/src/{admin-tables.css,theme.css}` 的语义胶囊，Worker `worker/console/src/{dashboard.tsx,tasks.tsx,node.css}` 的仪表轨道和可访问值为设计参考 | [进度](../web/src/components/TaskProgress.tsx)、[计数](../web/src/utils/format.ts)。已知总量用同一处理数计算文案和百分比，包含已核验的已有项。未知总量不设置当前值，减少动态效果时用静态斜纹。账号已接入先清点再下载。文件以写入字节和总量显示进度 |
| 主题与可读性 | Server `web/src/{styles.css,theme.css}`、Worker `worker/console/src/node.css` 的色板和明暗状态。保留色系并调整文字对比度 | [基础变量](../web/styles/base.css)、[深色变量](../web/styles/dark.css)、[样式入口](../web/styles/index.css)。深色主按钮使用较深的紫底承载白字，强调色保留给开关、焦点与进度。主控件 38 px，筛选 36 px，行内按钮 32 px。容量、速率、时间和计数用等宽数字 |

## 两通道管理页

[文件添加](../web/src/components/AddFilesModal.tsx)沿用同一弹窗、表单和错误反馈，复用画廊的分行读取和请求键生成。输入链接只保存在本次弹窗内。文件详情仅展示来源主机、保存位置、摘要和续传状态。[任务单元格](../web/src/components/TaskCells.tsx)与[进度条](../web/src/components/TaskProgress.tsx)按通道区分数据。队列概览保持三个主操作，通道暂停与筛选单列一组。

## 检查记录

`7324702` 的生产构建、41 项 Node 和 93 项 Python 测试通过。三语各 530 键。新增用例覆盖按通道展示添加入口、批量请求、未知文件大小、画廊清点和换源确认。五档宽度仍只做静态规则检查。补充后端恢复回归后，Python 测试增至 98 项。

### 初次设计迁移 b3e1abf

在 macOS、Node.js 24.14.0 和 Python 3.12.13 下按[本地检查](../README.md#本地检查)执行。类型检查、Vite 生产构建、36 项 Node 测试、71 项 Python 测试通过。三语各 464 个键，占位符一致。[静态渲染测试](../tests/web-design.test.mjs)覆盖页面和弹窗结构、标签与面板关联、日历边界、已知及未知进度。[请求测试](../tests/web-contract.test.mjs)覆盖不完整草稿、跨时区日期、同日和分钟边界。

静态检查覆盖两套主题的 41 个对应变量、每套 28 组常用文字与背景搭配，计算对比度均达到 4.5∶1。检查了下表涉及的媒体规则。实际像素、浏览器原生日历和交互仍待人工验收。

| 宽度 | 源码中的布局 | 人工检查重点 |
| --- | --- | --- |
| 1440、1280 px | 同行双卡等高，概览右侧操作成组，表格内部滚动 | 英文长标签、授权按钮、目录省略与详情全值 |
| 1024、761 px | 设置回到单列，仍保留桌面表格 | 翻到操作列、键盘滚动、页面无横向滚动 |
| 760、390 px | 带字段名的卡片，按钮可换行，保留全选 | 批量选择、长文件名、Cookie 导入预览和短屏弹窗 |

待使用者在简体中文、繁體中文（香港）和英文的明暗主题下复核上表，另查键盘焦点、Esc 关闭与提交中保护、减少动态效果及切换日期精度。结果回填[发布验收](0.2.0-implementation.md#发布验收)。

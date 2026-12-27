# 当前运行版本与接口

当前代码为 **0.1.2 画廊开发版**。可用站点为 ArtStation 和 X。首次登录后在「设置」开启画廊。下载器仍使用单个容器、一个调度器和一个下载卷。下表直达[该版本的完整操作手册](archive/backend.md)，保留原启动命令、配置项和请求示例。

| 要做的事 | 对应说明 |
| --- | --- |
| 在本机启动管理页和 API | [本地启动](archive/backend.md#本地启动) · [前端同源接入](archive/backend.md#前端同源接入) · [运行检查](../README.md#本地检查) |
| 在 NAS 构建、挂载、备份或升级 | [NAS 容器与升级](archive/backend.md#nas-容器) · [Compose](../deploy/compose.example.yaml) · [环境变量](../deploy/.env.example) |
| 接入 API 或排查任务 | [认证与接口](archive/backend.md#调用方式) · [管理页字段](archive/backend.md#管理页字段约定) · [批量请求](archive/backend.md#批量请求示例) |
| 管理站点授权 | [导入授权](archive/backend.md#导入授权) · [恢复待授权任务](archive/backend.md#恢复待授权任务) · [预检与授权选择](archive/backend.md#预检与授权选择) |
| 确认文件位置和失败处理 | [成品路径](archive/backend.md#成品路径与历史兼容) · [恢复与验证边界](archive/backend.md#恢复与验证边界) |

当前对外只共享成品目录 `downloads/galleries/`。配置卷、Cookie、密码文件和暂存区保持私有。API 路由以 [main.py](../server/app/main.py) 为准，站点以[内置注册表](../server/app/sites.py)为准。

[0.2.0 实施文档](0.2.0-implementation.md)中的文件直链、双通道和新站点仍待开发。发布时再按实测结果更新本入口。

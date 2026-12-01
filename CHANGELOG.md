# Changelog

## 0.6.4

- Web API 接入 DSH `connection.requestRejection`：在自定义头校验前先做 Host/Origin 与浏览器/API 认证，解决市场 listing 的安全警告。
- 保留 POST + `x-dsh-scope-ui` + 同 Host Origin 作为纵深防御。
## 0.6.3

- 会话级命令过滤：关闭插件后，它注册的 `/命令` 不再出现在输入提示，也不能执行。
- 会话级客户端 UI 过滤：按 slot 归属隐藏插件入口；terminal/pty 组件明确跳过，避免 0.6.0 的终端回归。
- 新增 `dsh.scope` / `dsh.pluginScope` 声明式分类，未声明的按注册能力判断；remote/market 通过 `scope-overrides.json` 标为仅全局。
- 启动 fail-open：作用域初始化失败只停用自身，不阻断 DSH 启动；支持 `DSH_SCOPE_DISABLE=1`。
- HTTP API 要求 POST + `x-dsh-scope-ui: 1` + 同 Host Origin。
- 移除 preset、托管加载、spawn/probe 等实验功能；只保留三级开关。

## 0.6.1

- 尝试 preset 级会话隔离；因桌面启动回归已回退，0.6.3 不再包含该路径。

## 0.5.2

- 分叉会话与子代理沿父链继承父会话的覆盖值（不复制）；父会话归档仍可解析，删除后回落到工作区。
- 会话窗口的“跟随”标签区分“跟随父会话”与“跟随工作区”；父会话有覆盖时显示父值。
- 读取持久化的会话头（`sessions/*/session.v4.jsonl.zstd`）作为非活跃会话的父链来源，并做进程内缓存。

## 0.5.1

- 工作区/会话右键菜单的「插件作用域…」增加与重命名、删除同级的 SVG 图标。

## 0.5.0

- npm 包名改为 `dsh-plugins-scope`（`dsh-plugin-scope` 被占用）；GitHub 仓库仍为 `ikun250501/dsh-plugin-scope`。
- 兼容旧名：profile 解析与保护名单同时识别 `dsh-plugin-scope`。

## 0.3.1

- 新增技能（skills）按作用域过滤：关闭的插件随包技能不再出现在该会话。
- 新增调试动作 `plugin_scope { action: "skills" }`。
- 文档补充技能与请求拦截的关闭语义。

## 0.3.0

- 表格列序调整为「插件 | 本层状态 | 开关」，开关放在最右。
- 移除“当前生效”列，避免与本层开关重复。
- 基础插件（base / web-app / web-ui-all / 本插件）强制为仅全局，不参与会话/工作区开关。
- 移除托管（compose）界面，保留过滤式作用域。

## 0.2.0

- 新增 `systemPrompt.context` 上下文过滤。
- 新增 `llm/stream` 请求拦截按作用域跳过（billion-context 这类插件）。
- 新增插件图标、详情页、中英文 locale。
- 类型判定改为读取插件描述，不再依赖“是否注册工具”。

## 0.1.0

- 首次可用版本：全局 / 工作区 / 会话三级继承。
- 工具（`ToolsService.resolve`）与提示词段（`SystemPrompt.assemble`）按作用域过滤。
- 插件管理页签、工作区与会话菜单、新建会话入口。

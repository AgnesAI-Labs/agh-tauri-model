---
name: tauri-model-config
description: 在本机桌面端读取模型能力预设与端点模型列表，按 settings 路径读写模型命名空间，并定位或打开模型配置文件。
---

# 桌面端模型配置

本技能配合 `agh-tauri-model` 插件使用。插件通过本机桌面端已暴露的 HTTP 接口读取模型能力与
配置文件位置，并对桌面端持有同一份 `settings.yaml` 执行等价的 settings 路径操作；AGH 侧
不自建配置存储，也不另建一套协议字段。

## 配置

- 默认接口地址：`http://127.0.0.1:1420`。
- 如桌面端监听其他端口，设置环境变量 `AGH_TAURI_MODEL_BASE_URL`（例如 `http://127.0.0.1:1520`）。
- 配置文件默认位于 `~/.dsh/settings.yaml`；如桌面端使用其他数据目录，设置 `DSH_HOME`
  （或插件的 `AGH_TAURI_MODEL_HOME`）指向该目录。
- 桌面端未启动时，HTTP 工具返回包含实际请求地址的可读错误文本，而不是抛出未捕获异常。

## 工具

| 工具 | 作用 | 风险 |
| --- | --- | --- |
| `tauri_model_presets` | 读取模型能力预设表（provider、输入模态、推理档位、上下文窗口、最大输出） | 只读 |
| `tauri_model_endpoint_models` | 拉取 OpenAI 兼容端点的 `/models` 列表 | 只读，可能携带凭据 |
| `tauri_model_config_path` | 解析 `settings.yaml` 的绝对路径 | 只读 |
| `tauri_model_config_open` | 在系统文件管理器中打开配置文件或其目录 | 本地窗口副作用 |
| `tauri_model_settings_read` | 读取 `settings.yaml` 中模型命名空间的值与 `revision` | 只读，本地文件 |
| `tauri_model_settings_mutate` | 对命名空间执行 `set`/`unset` 路径操作（等价 `remote.settings.mutate`） | 修改本地配置，写前留备份 |
| `tauri_model_credential_check` | 检查 `apiKeyEnv` 引用的凭据是否已就位 | 只读，不回显密钥 |
| `tauri_model_credential_set` | 保存 `apiKeyEnv` 引用的密钥（等价 `remote.credentials.set`） | 写入 0600 的本地引用表，不进 settings.yaml |
| `tauri_model_credential_unset` | 删除 `apiKeyEnv` 引用的密钥（等价 `remote.credentials.unset`） | 幂等，不存在时 `removed=false` |

## 使用流程

1. 需要判断模型是否支持图片输入或推理档位时，先调用 `tauri_model_presets`；
   结果中的 `source` 为 `pi-ai`、`litellm` 或 `merged`，`stale` 表示沿用了过期缓存。
2. 需要确认自定义端点可用哪些模型时，调用 `tauri_model_endpoint_models`：
   - `ns` 必填，对应桌面端 `settings.yaml` 的模型命名空间，例如 `models`；
   - `profilePath` 必须是与桌面端一致的 **JSON 数组字符串**，例如 `["providers","deepseek"]`；
     桌面端路由对该参数执行 `JSON.parse` 并要求数组，空串或非数组会下钻到命名空间根。
     点分写法（`providers.deepseek`）会被插件显式转换成数组后再发送，不会静默变成空路径；
   - `baseURL`、`apiKey`、`headers` 可临时覆盖 settings 中的配置，仅用于本次请求。
3. 需要修改模型配置（新增 provider、改 `baseURL`/`apiKeyEnv`、增删模型）时：
   - 先 `tauri_model_settings_read` 取得当前值与 `revision`；
   - 再用 `tauri_model_settings_mutate` 提交 `ops`，并把 `expectedRevision` 一起带上，
     文件在此期间被改动会以 `revision` 冲突拒绝写入；
   - `dryRun: true` 只返回变更后的文档，用于确认结果；
   - 明文密钥会被拒绝写入：配置里只保留 `apiKeyEnv` 之类的引用，密钥本身在桌面端凭据管理中保存。
4. 需要让用户手工编辑配置时，先用 `tauri_model_config_path` 取得路径并复述给用户，
   只有用户明确要求打开窗口时才调用 `tauri_model_config_open`。
5. 设置面板（`settings.section` 的「模型」页）提供同等的 provider 卡片、模型列表编辑与密钥保存/删除；
   面板通过 `ctx.agnes.services.call` 调用插件注册的 `model.settings.read` / `model.settings.mutate` /
   `model.credential.describe|set|unset` 服务，与同名工具共用同一后端实现（不依赖桌面端 `remote` 服务）。
6. `settings.yaml` 的写入是定点改写：只重写本次操作命中的子树，文件里的注释、空行、引号风格与其他键
   逐字节保留；改写结果会回读校验，与预期文档不一致时中止且不写文件。
6. 工具已把失败整理为 `isError` 文本：连接失败说明桌面端未启动或端口不对；
   `HTTP 401/403` 表示 API Key 无效；`model listing has no "data" array` 表示端点不是 OpenAI 兼容协议。

## 响应形状

- 预设：`{ "ok": true, "source": "pi-ai|litellm|merged", "fetchedAt": string, "stale": boolean, "count": number, "presets": { [id]: ModelCapabilityPreset } }`。
- 端点模型：`{ "ok": true, "url": string, "profilePath": string[], "models": [{ "id": string, "name"?: string, "contextWindow"?: number, "maxTokens"?: number }] }`。
- 配置文件路径：`{ "ok": true, "path": string }`；打开结果另带 `"opened": "file" | "directory"`。
- 设置读取：`{ "ok": true, "path": string, "ns": string, "profilePath": string[], "revision": string, "value": unknown }`。
- 设置写入：`{ "ok": true, "path": string, "ns": string, "revision": string, "applied": number, "backup"?: string }`。
- 失败：插件转换为带 `isError` 的文本结果，内容为可读的中文原因。

## 边界

- 不新建第二套模型配置：所有写入都落在桌面端读取的同一份 `settings.yaml` 上。
- 不把 `apiKey`、`headers` 回显到结果中；也不要把用户凭据写进说明文档或提交记录。
- `settings.yaml` 只支持块状映射、块状序列与标量；含锚点、标签、多行标量或流式集合的文档会被拒绝写入，
  请改用桌面端界面编辑。

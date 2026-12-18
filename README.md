# agh-tauri-model

桌面端模型选择与参数配置插件（AGH 社区插件版）。对应上游桌面端模型配置插件 1.0.0。

## 功能

- **模型能力预设**：读取 pi-ai 内置目录与 litellm 目录合并后的预设表（provider、输入模态、推理档位、上下文窗口、最大输出 token）。
- **端点模型列表**：按桌面端 `settings.yaml` 的模型命名空间、`profilePath`、`baseURL`、`apiKey`、`headers` 请求 OpenAI 兼容端点的 `/models`。
- **配置定位**：解析或打开桌面端 `settings.yaml`。
- **配置读写**：对 `settings.yaml` 的模型命名空间执行 `set` / `unset` 路径操作，语义与桌面端 `remote.settings.mutate` 一致（含 `revision` 冲突检测、明文密钥拒绝、写入前备份）。
- **设置面板**：`settings.section` 的「模型」页提供 provider 卡片与模型列表编辑。

## 配置

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AGH_TAURI_MODEL_BASE_URL` | `http://127.0.0.1:1420` | 本机桌面端 HTTP 接口地址 |
| `DSH_HOME` / `AGH_TAURI_MODEL_HOME` | `~/.dsh` | 桌面端数据目录，读取其中的 `settings.yaml` |

## 工具

| 工具 | 只读 | 说明 |
| --- | --- | --- |
| `tauri_model_presets` | 是 | `GET /api/tauri/model/presets` |
| `tauri_model_endpoint_models` | 是 | `GET /api/tauri/model/endpoint/models`（`profilePath` 为 JSON 数组字符串） |
| `tauri_model_config_path` | 是 | `POST /api/tauri/model/config/open?dry=1` |
| `tauri_model_config_open` | 否 | `POST /api/tauri/model/config/open` |
| `tauri_model_settings_read` | 是 | 读取命名空间值与 `revision` |
| `tauri_model_settings_mutate` | 否 | `set` / `unset` 路径操作 |
| `tauri_model_credential_check` | 是 | 检查 `apiKeyEnv` 引用是否已就位，不回显密钥 |
| `tauri_model_credential_set` | 否 | 保存 `apiKeyEnv` 引用的密钥（写入 0600 本地引用表，不进 settings.yaml） |
| `tauri_model_credential_unset` | 否 | 删除 `apiKeyEnv` 引用的密钥 |

设置面板通过插件注册的 profile 服务（`model.settings.read` / `model.settings.mutate` /
`model.credential.describe|set|unset`）读写上述数据，与工具共用同一实现。

## 边界

- 不复制模型配置：写入落在桌面端读取的同一份 `settings.yaml`。
- 桌面端未启动时返回可读错误文本，包含实际请求地址。
- `settings.yaml` 仅支持块状映射、块状序列与标量（含空集合 `[]` / `{}`）；含锚点、标签、多行标量或非空流式集合的文档会被拒绝写入。
- 写入是定点改写：只重写命中的子树，注释、空行、引号风格与其他键保持原样；改写后会回读校验。

## 许可证

MIT。见 `LICENSE`。

// 桌面端模型配置插件（AGH 版）。
//
// 能力（对应 source/ 的桌面端接口与客户端操作）：
//   1. 读取 pi-ai 与 litellm 合并的模型能力预设       → GET  /api/tauri/model/presets?force=true
//   2. 拉取 OpenAI 兼容端点的模型列表                 → GET  /api/tauri/model/endpoint/models?ns=&profilePath=&baseURL=&apiKey=&headers=
//   3. 解析 / 打开桌面端 settings.yaml                → POST /api/tauri/model/config/open[?dry=1]
//   4. 读写 settings.yaml 中的模型命名空间            → remote.settings.mutate(ns, ops, expectedRevision)
//   5. 检查 apiKeyEnv 引用的凭据是否已就位            → remote.credentials.describe([ref])
//   6. 「模型」设置面板（provider 卡片与模型列表编辑）→ clientDescriptors + slots（settings.section）
//
// 为什么用 AGH 社区插件表达：模型配置的读写与界面渲染由桌面端应用持有，桌面端已把这些能力
// 暴露为本机 HTTP 路由、settings 文档与凭据引用；AGH 侧只需同构地调用这些接口、对同一份
// settings.yaml 做等价的路径操作，并在 AGH Web 槽位里渲染设置面板，无需新增 AGH 宿主能力。
// 桌面端未启动时，HTTP 工具返回带实际地址的可读错误文本，而不是抛出未捕获异常。
//
// 设置文件的 YAML 子集读写见 ./lib/settings-file.mjs。
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  applyOps,
  isPlainObject,
  parseSettingsYaml,
  patchSettingsText,
  readPath,
  readSettingsFile,
  serializeSettingsYaml,
  writeSettingsFileText,
} from './lib/settings-file.mjs'
import {
  describeCredential,
  resolveCredential,
  setCredential,
  unsetCredential,
} from './lib/credentials.mjs'

const Kind = Symbol.for('TypeBox.Kind')

const DEFAULT_BASE_URL = 'http://127.0.0.1:1420'

const REQUEST_TIMEOUT_MS = 20_000

const SETTINGS_FILE_NAME = 'settings.yaml'

const SECRET_KEY_PATTERN = /^(api[-_]?key|apikey|token|secret|password|authorization)$/i

const SKILL_DIR = new URL('./skills/', import.meta.url)

const string = (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra })

const boolean = (extra = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...extra })

const integer = (extra = {}) => ({ [Kind]: 'Integer', type: 'integer', ...extra })

const object = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const noParameters = object({})

const presetsParameters = object({
  force: boolean({ description: '为 true 时跳过缓存，强制重新解析 litellm 模型能力目录。' }),
})

const profilePathDoc = 'settings 命名空间内部的 JSON 数组路径字符串，例如 ["providers","deepseek"]；'
  + '桌面端路由对该参数执行 JSON.parse 并要求数组，点分写法（providers.deepseek）会被转换为数组。'

const endpointModelsParameters = object(
  {
    ns: string({ minLength: 1, maxLength: 256, description: '桌面端 settings.yaml 中的模型命名空间，例如 models。' }),
    profilePath: string({ maxLength: 512, description: profilePathDoc }),
    baseURL: string({ maxLength: 2048, description: '直接指定 OpenAI 兼容端点地址，优先于 settings 中的配置。' }),
    apiKey: string({ maxLength: 4096, description: '临时 API Key；留空时按 apiKeyEnv 从本地凭据引用表解析（与桌面端按 settings 中的 apiKeyEnv 解析等价）。' }),
    apiKeyEnv: string({ maxLength: 256, description: '可选：凭据引用名（settings 中的 apiKeyEnv），例如 DEEPSEEK_API_KEY；未显式给 apiKey 时用它解析密钥，密钥不会出现在返回体中。' }),
    headers: string({ maxLength: 4096, description: '额外的请求头，JSON 对象字符串，例如 {"x-tenant":"demo"}。' }),
  },
  ['ns'],
)

const settingsReadParameters = object(
  {
    ns: string({ minLength: 1, maxLength: 256, description: 'settings.yaml 顶层的模型命名空间，例如 models。' }),
    profilePath: string({ maxLength: 512, description: profilePathDoc }),
  },
  ['ns'],
)

const settingsMutateParameters = object(
  {
    ns: string({ minLength: 1, maxLength: 256, description: 'settings.yaml 顶层的模型命名空间，例如 models。' }),
    ops: string({
      minLength: 2,
      maxLength: 65536,
      description: 'settings 路径操作数组的 JSON 字符串：'
        + '[{"op":"set","path":["providers","deepseek","baseURL"],"value":"https://api.deepseek.com"},'
        + '{"op":"unset","path":["providers","deepseek","models",0]}]。',
    }),
    expectedRevision: string({
      maxLength: 32,
      description: '可选：读取时拿到的 revision（内容摘要前 12 位）；与当前文件不一致时拒绝写入，避免覆盖他人改动。',
    }),
    dryRun: boolean({ description: '为 true 时只返回变更后的文档与 revision，不写入文件。' }),
  },
  ['ns', 'ops'],
)

const credentialParameters = object(
  {
    ref: string({ minLength: 1, maxLength: 256, description: 'settings 中 apiKeyEnv 引用的凭据名，例如 DEEPSEEK_API_KEY。' }),
  },
  ['ref'],
)

const credentialSetParameters = object(
  {
    ref: string({ minLength: 1, maxLength: 256, description: 'settings 中 apiKeyEnv 引用的凭据名，例如 DEEPSEEK_API_KEY。' }),
    value: string({ minLength: 1, maxLength: 8192, description: '密钥内容；只写入本地引用表（0600），不会写入 settings.yaml，也不会出现在任何返回体中。' }),
  },
  ['ref', 'value'],
)

const remoteReadMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: true,
}

const localReadMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const localOpenMeta = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
}

const localWriteMeta = {
  isReadOnly: false,
  isDestructive: true,
  isConcurrencySafe: false,
  isOpenWorld: false,
}

// 密钥写入只落在桌面端数据目录下的本地引用表，可重复覆盖同一引用，不销毁已有配置。
const localSecretWriteMeta = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: false,
}

function baseUrl() {
  const configured = typeof process.env.AGH_TAURI_MODEL_BASE_URL === 'string'
    ? process.env.AGH_TAURI_MODEL_BASE_URL.trim()
    : ''
  return (configured || DEFAULT_BASE_URL).replace(/\/+$/, '')
}

export function resolveSettingsFilePath(env = process.env) {
  const configured = typeof env.AGH_TAURI_MODEL_HOME === 'string' && env.AGH_TAURI_MODEL_HOME.trim().length > 0
    ? env.AGH_TAURI_MODEL_HOME.trim()
    : typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0
      ? env.DSH_HOME.trim()
      : join(homedir(), '.dsh')
  const home = configured === '~' ? homedir() : configured.startsWith('~/') ? join(homedir(), configured.slice(2)) : configured
  return join(resolve(home), SETTINGS_FILE_NAME)
}

// 桌面端路由对 profilePath 执行 JSON.parse 并要求字符串数组（见 source/src/host/service/endpoint-models.utils.ts）。
// 这里保留同一线上格式，同时把点分写法显式转换成数组，避免按点分传参时被静默解析成空路径。
export function normalizeProfilePath(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0)
    return { value: undefined, segments: [] }
  const text = raw.trim()
  if (text.startsWith('[')) {
    let parsed
    try {
      parsed = JSON.parse(text)
    }
    catch {
      throw new Error(`profilePath 必须是 JSON 数组字符串，例如 ["providers","deepseek"]，收到：${text}`)
    }
    if (!Array.isArray(parsed))
      throw new Error(`profilePath 的 JSON 必须是数组，收到：${text}`)
    const segments = parsed.filter(segment => typeof segment === 'string' && segment.length > 0)
    if (segments.length !== parsed.length)
      throw new Error('profilePath 数组只能包含非空字符串')
    return { value: JSON.stringify(segments), segments }
  }
  const segments = text.split('.').map(segment => segment.trim()).filter(segment => segment.length > 0)
  if (segments.length === 0)
    return { value: undefined, segments: [] }
  return { value: JSON.stringify(segments), segments }
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

function secretPathRejected(ops) {
  for (const op of ops) {
    if (op?.op !== 'set')
      continue
    const last = Array.isArray(op.path) ? op.path[op.path.length - 1] : undefined
    if (typeof last !== 'string' || !SECRET_KEY_PATTERN.test(last))
      continue
    if (typeof op.value === 'string' && /^\$\{|^env:/i.test(op.value.trim()))
      continue
    return last
  }
  return undefined
}

async function request(path, { method = 'GET', query, body } = {}) {
  const url = new URL(`${baseUrl()}${path}`)
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== '')
      url.searchParams.set(key, String(value))
  }
  const target = url.toString()
  let response
  try {
    response = await fetch(target, {
      method,
      headers: body === undefined
        ? { accept: 'application/json' }
        : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  }
  catch (error) {
    throw new Error(
      `无法连接本机桌面端模型配置接口 ${target}：${describeError(error)}。`
      + '请先启动桌面端应用，或通过 AGH_TAURI_MODEL_BASE_URL 指定正确地址。',
    )
  }
  const raw = await response.text()
  let payload
  try {
    payload = raw ? JSON.parse(raw) : {}
  }
  catch {
    throw new Error(`桌面端模型配置接口返回了非 JSON 响应（HTTP ${response.status}）：${raw.slice(0, 500)}`)
  }
  if (!response.ok) {
    const detail = isPlainObject(payload) && typeof payload.error === 'string' ? payload.error : raw.slice(0, 500)
    throw new Error(`桌面端模型配置接口返回 HTTP ${response.status}：${detail}`)
  }
  if (isPlainObject(payload) && payload.ok === false)
    throw new Error(`桌面端模型配置接口返回失败：${payload.error ?? '未知原因'}`)
  return payload
}

function textResult(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }
}

function errorResult(message) {
  return { content: [{ type: 'text', text: message }], isError: true }
}

async function guard(run) {
  try {
    return textResult(await run())
  }
  catch (error) {
    return errorResult(describeError(error))
  }
}

function skillBody(name) {
  return readFileSync(fileURLToPath(new URL(`${name}/SKILL.md`, SKILL_DIR)), 'utf8')
}

// settings 读取：工具与 profile 服务共用同一实现，保证面板与工具语义一致。
async function readNamespace(ns, profilePath) {
  const normalized = normalizeProfilePath(profilePath)
  const path = resolveSettingsFilePath()
  const file = await readSettingsFile(path)
  if (!file.exists)
    throw new Error(`未找到桌面端配置文件 ${path}：请先运行桌面端应用并保存一次模型配置。`)
  const namespace = isPlainObject(file.value) ? file.value[ns] : undefined
  if (namespace === undefined)
    throw new Error(`settings.yaml 中没有命名空间 "${ns}"。`)
  const scoped = normalized.segments.length === 0 ? namespace : readPath(namespace, normalized.segments)
  return {
    ok: true,
    path,
    ns,
    profilePath: normalized.segments,
    revision: file.revision,
    value: scoped === undefined ? null : scoped,
  }
}

// settings 写入：等价于桌面端 remote.settings.mutate，写入时只重写命中的子树。
async function mutateNamespace(ns, ops, expectedRevision, dryRun) {
  const parsed = Array.isArray(ops) ? ops : JSON.parse(String(ops ?? ''))
  if (!Array.isArray(parsed) || parsed.length === 0)
    throw new Error('ops 必须是非空数组。')
  const secretKey = secretPathRejected(parsed)
  if (secretKey !== undefined) {
    throw new Error(`拒绝把明文密钥写入 settings.yaml（字段 ${secretKey}）：请改用 tauri_model_credential_set 保存密钥，settings 里只保留 apiKeyEnv 之类的引用。`)
  }
  const path = resolveSettingsFilePath()
  const file = await readSettingsFile(path)
  if (file.exists && typeof expectedRevision === 'string' && expectedRevision.trim().length > 0
    && expectedRevision.trim() !== file.revision) {
    throw new Error(`settings.yaml 已被修改（revision ${file.revision}，期望 ${expectedRevision.trim()}）：请先重新读取再提交。`)
  }
  const document = isPlainObject(file.value) ? file.value : {}
  if (!isPlainObject(document[ns]))
    document[ns] = {}
  applyOps(document[ns], parsed)
  if (dryRun === true)
    return { ok: true, path, ns, dryRun: true, revision: file.revision, document: serializeSettingsYaml(document) }
  const patched = file.exists ? patchSettingsText(file.text, ns, parsed) : serializeSettingsYaml(document)
  const written = await writeSettingsFileText(path, patched, { backup: file.exists })
  return {
    ok: true,
    path,
    ns,
    revision: written.revision,
    applied: parsed.length,
    ...file.exists ? { backup: `${path}.agh-backup` } : {},
  }
}

export const tauriModelPlugin = {
  name: 'agh-tauri-model',
  inject: ['tools', 'skills', 'services'],

  apply(ctx) {
    ctx.tools.register({
      name: 'tauri_model_presets',
      description: '读取桌面端模型能力预设表（pi-ai 内置目录与 litellm 目录合并），返回每个模型的 provider、输入模态、推理档位、上下文窗口与最大输出 token。',
      parameters: presetsParameters,
      meta: remoteReadMeta,
      async execute({ force } = {}) {
        return guard(() => request('/api/tauri/model/presets', {
          query: force === true ? { force: 'true' } : {},
        }))
      },
    })

    ctx.tools.register({
      name: 'tauri_model_endpoint_models',
      description: '按桌面端 settings.yaml 中的模型命名空间（可叠加 profilePath、baseURL、apiKey、headers）请求 OpenAI 兼容端点的 /models 列表，返回可用模型卡片。profilePath 使用与桌面端一致的 JSON 数组字符串。',
      parameters: endpointModelsParameters,
      meta: remoteReadMeta,
      async execute({ ns, profilePath, baseURL, apiKey, apiKeyEnv, headers } = {}) {
        return guard(async () => {
          const normalized = normalizeProfilePath(profilePath)
          const resolvedKey = typeof apiKey === 'string' && apiKey.trim().length > 0
            ? apiKey
            : apiKeyEnv === undefined || String(apiKeyEnv).trim().length === 0
              ? undefined
              : await resolveCredential(apiKeyEnv)
          const payload = await request('/api/tauri/model/endpoint/models', {
            query: { ns, profilePath: normalized.value, baseURL, apiKey: resolvedKey, headers },
          })
          return normalized.segments.length === 0
            ? payload
            : { ...payload, profilePath: normalized.segments }
        })
      },
    })

    ctx.tools.register({
      name: 'tauri_model_config_path',
      description: '解析桌面端模型配置文件名（settings.yaml）的绝对路径，不打开、不修改文件。',
      parameters: noParameters,
      meta: localReadMeta,
      async execute() {
        return guard(() => request('/api/tauri/model/config/open', { method: 'POST', query: { dry: '1' } }))
      },
    })

    ctx.tools.register({
      name: 'tauri_model_config_open',
      description: '在系统文件管理器中打开桌面端模型配置文件；文件不存在时改为打开其所在目录。只影响本机窗口，不修改配置内容。',
      parameters: noParameters,
      meta: localOpenMeta,
      async execute() {
        return guard(() => request('/api/tauri/model/config/open', { method: 'POST' }))
      },
    })

    ctx.tools.register({
      name: 'tauri_model_settings_read',
      description: '读取桌面端 settings.yaml 中模型命名空间的值与 revision（内容摘要前 12 位）；profilePath 用于下钻，如 ["providers","deepseek"]。',
      parameters: settingsReadParameters,
      meta: localReadMeta,
      async execute({ ns, profilePath } = {}) {
        return guard(() => readNamespace(ns, profilePath))
      },
    })

    ctx.tools.register({
      name: 'tauri_model_settings_mutate',
      description: '对桌面端 settings.yaml 的模型命名空间执行路径操作（set/unset），等价于桌面端 remote.settings.mutate：写入前校验 expectedRevision，拒绝把明文密钥写入配置文件，并保留备份。',
      parameters: settingsMutateParameters,
      meta: localWriteMeta,
      async execute({ ns, ops, expectedRevision, dryRun } = {}) {
        return guard(async () => {
          let parsed
          try {
            parsed = JSON.parse(String(ops ?? ''))
          }
          catch {
            throw new Error('ops 必须是 JSON 数组字符串，例如 [{"op":"set","path":["providers","deepseek","baseURL"],"value":"https://api.deepseek.com"}]')
          }
          return mutateNamespace(ns, parsed, expectedRevision, dryRun)
        })
      },
    })

    ctx.tools.register({
      name: 'tauri_model_credential_check',
      description: '检查 settings 中 apiKeyEnv 引用的凭据是否已就位（等价于桌面端 remote.credentials.describe），只返回是否配置与来源，不回显任何密钥内容。',
      parameters: credentialParameters,
      meta: localReadMeta,
      async execute({ ref } = {}) {
        return guard(async () => {
          const info = await describeCredential(ref)
          return { ok: true, ref: info.ref, configured: info.configured, source: info.source }
        })
      },
    })

    ctx.tools.register({
      name: 'tauri_model_credential_set',
      description: '保存 apiKeyEnv 引用的密钥（等价于桌面端 remote.credentials.set）。密钥只写入桌面端数据目录下权限 0600 的引用表，不写入 settings.yaml，也不回显。',
      parameters: credentialSetParameters,
      meta: localSecretWriteMeta,
      async execute({ ref, value } = {}) {
        return guard(async () => {
          const stored = await setCredential(ref, value)
          return { ok: true, ref: stored.ref, configured: true, path: stored.path }
        })
      },
    })

    ctx.tools.register({
      name: 'tauri_model_credential_unset',
      description: '删除 apiKeyEnv 引用的密钥（等价于桌面端 remote.credentials.unset）；不存在时返回 removed=false，不报错。',
      parameters: credentialParameters,
      meta: localSecretWriteMeta,
      async execute({ ref } = {}) {
        return guard(async () => {
          const removed = await unsetCredential(ref)
          return { ok: true, ref: removed.ref, removed: removed.removed, path: removed.path }
        })
      },
    })

    // 面板与工具共用同一批 profile 服务：客户端通过 ctx.agnes.services.call 走宿主同源中继，
    // 而不是依赖桌面端专用的 `remote` 服务。
    ctx.services.register({
      name: 'model.settings.read',
      scope: 'profile',
      kind: 'query',
      inputSchema: {
        type: 'object',
        properties: {
          ns: { type: 'string', minLength: 1, maxLength: 256 },
          profilePath: { type: 'string', maxLength: 512 },
        },
        required: ['ns'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, path: { type: 'string' }, ns: { type: 'string' }, revision: { type: 'string' }, value: {} }, required: ['ok'] },
      timeoutMs: 15000,
      maxResultBytes: 1048576,
      async handler({ ns, profilePath }) {
        return readNamespace(ns, profilePath)
      },
    })

    ctx.services.register({
      name: 'model.settings.mutate',
      scope: 'profile',
      kind: 'effect',
      inputSchema: {
        type: 'object',
        properties: {
          ns: { type: 'string', minLength: 1, maxLength: 256 },
          ops: { type: 'array', items: { type: 'object' }, minItems: 1, maxItems: 200 },
          expectedRevision: { type: 'string', maxLength: 32 },
          dryRun: { type: 'boolean' },
        },
        required: ['ns', 'ops'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, path: { type: 'string' }, ns: { type: 'string' }, revision: { type: 'string' }, applied: { type: 'integer' } }, required: ['ok'] },
      effectPolicy: {
        isDestructive: true,
        isOpenWorld: false,
        replay: 'never',
        requiresApproval: 'always',
        approvalScopes: ['profile'],
      },
      timeoutMs: 15000,
      maxResultBytes: 65536,
      async handler({ ns, ops, expectedRevision, dryRun }) {
        return mutateNamespace(ns, ops, expectedRevision, dryRun)
      },
    })

    for (const [name, handler] of [
      ['model.credential.describe', async ({ ref }) => {
        const info = await describeCredential(ref)
        return { ok: true, ref: info.ref, configured: info.configured, source: info.source }
      }],
      ['model.credential.set', async ({ ref, value }) => {
        const stored = await setCredential(ref, value)
        return { ok: true, ref: stored.ref, configured: true }
      }],
      ['model.credential.unset', async ({ ref }) => {
        const removed = await unsetCredential(ref)
        return { ok: true, ref: removed.ref, removed: removed.removed }
      }],
    ]) {
      const write = name !== 'model.credential.describe'
      ctx.services.register({
        name,
        scope: 'profile',
        kind: write ? 'effect' : 'query',
        inputSchema: {
          type: 'object',
          properties: {
            ref: { type: 'string', minLength: 1, maxLength: 256 },
            ...write && name === 'model.credential.set' ? { value: { type: 'string', minLength: 1, maxLength: 8192 } } : {},
          },
          required: write && name === 'model.credential.set' ? ['ref', 'value'] : ['ref'],
          additionalProperties: false,
        },
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, ref: { type: 'string' }, configured: { type: 'boolean' }, removed: { type: 'boolean' } }, required: ['ok'] },
        ...write
          ? {
              effectPolicy: {
                isDestructive: false,
                isOpenWorld: false,
                replay: 'never',
                requiresApproval: 'always',
                approvalScopes: ['profile'],
              },
            }
          : {},
        timeoutMs: 15000,
        maxResultBytes: 65536,
        handler,
      })
    }

    ctx.skills.register({
      name: 'tauri-model-config',
      description: '在本机桌面端读取模型能力预设与端点模型列表，按 settings 路径读写模型命名空间，并定位或打开模型配置文件。',
      body: skillBody('tauri-model-config'),
    })
  },
}

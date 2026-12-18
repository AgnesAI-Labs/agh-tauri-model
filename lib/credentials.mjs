// 凭据引用的本地存储（对应 source/src/client/models/operations.ts 的
// remote.credentials.set / unset，以及 src/host/service/endpoint-models.ts 里
// `credentials.resolve(ref)` 的解析语义）。
//
// 桌面端把密钥交给它自己的凭据服务（位于 Tauri 宿主进程的钥匙串中）。AGH 社区插件无法
// 访问该进程内服务，因此这里在桌面端数据目录下维护一份权限收紧到 0600 的引用表
// `$DESKTOP_HOME/model-credentials.json`：
//   { "DEEPSEEK_API_KEY": { "value": "...", "updatedAt": "..." } }
// 插件用它解析 settings.yaml 中 `apiKeyEnv` 指向的密钥，并提供与桌面端等价的
// set / unset / describe 三个操作；任何工具的返回体都只报告「是否已配置」，不回显密钥。
//
// 该文件不属于 AGH 自己的凭据目录（不读写 AGH_HOME / ~/.agh / secrets），也不写入
// settings.yaml，避免明文密钥进入桌面端配置文件。
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import process from 'node:process'

const CREDENTIAL_FILE_NAME = 'model-credentials.json'

const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

export function resolveCredentialFilePath(env = process.env) {
  const configured = typeof env.AGH_TAURI_MODEL_HOME === 'string' && env.AGH_TAURI_MODEL_HOME.trim().length > 0
    ? env.AGH_TAURI_MODEL_HOME.trim()
    : typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim().length > 0
      ? env.DSH_HOME.trim()
      : join(homedir(), '.dsh')
  const home = configured === '~'
    ? homedir()
    : configured.startsWith('~/')
      ? join(homedir(), configured.slice(2))
      : configured
  return join(home, CREDENTIAL_FILE_NAME)
}

async function readStore(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  }
  catch (error) {
    if (error?.code === 'ENOENT')
      return {}
    throw error
  }
  if (text.trim().length === 0)
    return {}
  const parsed = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error(`凭据文件 ${path} 不是 JSON 对象，拒绝读写。`)
  return parsed
}

async function writeStore(path, store) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.agh-${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, path)
  await chmod(path, 0o600)
}

export function assertRef(ref) {
  const name = String(ref ?? '').trim()
  if (!REF_PATTERN.test(name))
    throw new Error(`凭据引用名不合法：${name.length === 0 ? '(空)' : name}，只允许字母、数字与下划线。`)
  return name
}

// describe：只返回引用是否已配置及其来源，绝不返回密钥内容。
export async function describeCredential(ref, env = process.env) {
  const name = assertRef(ref)
  const path = resolveCredentialFilePath(env)
  const store = await readStore(path)
  const stored = Object.hasOwn(store, name)
  const fromEnv = typeof env[name] === 'string' && env[name].length > 0
  return {
    ref: name,
    configured: stored || fromEnv,
    source: stored ? 'plugin-store' : fromEnv ? 'process-env' : undefined,
    path,
  }
}

export async function setCredential(ref, value, env = process.env) {
  const name = assertRef(ref)
  const text = String(value ?? '')
  if (text.trim().length === 0)
    throw new Error('密钥内容不能为空。')
  const path = resolveCredentialFilePath(env)
  const store = await readStore(path)
  store[name] = { value: text, updatedAt: new Date().toISOString() }
  await writeStore(path, store)
  return { ref: name, path, configured: true }
}

export async function unsetCredential(ref, env = process.env) {
  const name = assertRef(ref)
  const path = resolveCredentialFilePath(env)
  const store = await readStore(path)
  const existed = Object.hasOwn(store, name)
  if (existed) {
    delete store[name]
    await writeStore(path, store)
  }
  return { ref: name, path, removed: existed }
}

// 解析 settings 中 apiKeyEnv 的引用值，供端点模型列表请求使用；无值时返回 undefined。
export async function resolveCredential(ref, env = process.env) {
  let name
  try {
    name = assertRef(ref)
  }
  catch {
    return undefined
  }
  const store = await readStore(resolveCredentialFilePath(env))
  const stored = store[name]
  if (stored !== undefined && typeof stored.value === 'string' && stored.value.length > 0)
    return stored.value
  const fromEnv = env[name]
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : undefined
}

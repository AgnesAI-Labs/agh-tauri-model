// 桌面端 settings.yaml 的定点读写（settings 路径操作的最小实现）。
//
// 来源依据：source/src/client/models/operations.ts 的 `remote.settings.mutate(ns, ops, expectedRevision)`，
// 其中 ops 的形状为 SettingsPathOpView：
//   { op: 'set',   path: string[], value: JsonValue }
//   { op: 'unset', path: string[] }
// 桌面端把配置保存在 `$DSH_HOME/settings.yaml`（source/src/host/utils/paths.ts），
// 因此 AGH 侧对同一文件做等价的路径操作，并沿用 revision 冲突检测语义：
// revision 取文件内容的 SHA-256 前 12 个十六进制字符，写入前现场复算，不一致即拒绝写入。
//
// 只支持 settings.yaml 实际使用的 YAML 子集（块状映射、块状序列、标量）；
// 遇到锚点、标签、多行标量、流式集合等文档直接拒绝，而不是猜测后写坏用户配置。
import { createHash } from 'node:crypto'
import { copyFile, readFile, rename, writeFile } from 'node:fs/promises'

export function digestOf(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12)
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stripComment(line) {
  let quote
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quote !== undefined) {
      if (char === '\\') index += 1
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === '\'') {
      quote = char
      continue
    }
    if (char === '#' && (index === 0 || /\s/.test(line[index - 1])))
      return line.slice(0, index)
  }
  return line
}

function parseScalar(raw) {
  const text = raw.trim()
  if (text.length === 0)
    return undefined
  if (/^["']/.test(text)) {
    if (text.startsWith('"')) {
      try {
        return JSON.parse(text)
      }
      catch {
        throw new Error(`无法解析的带引号标量：${text}`)
      }
    }
    if (!text.endsWith('\'') || text.length < 2)
      throw new Error(`无法解析的带引号标量：${text}`)
    return text.slice(1, -1).replace(/''/g, '\'')
  }
  if (text === '[]')
    return []
  if (text === '{}')
    return {}
  if (/^[[{&*!|>%@`]/.test(text))
    throw new Error(`settings.yaml 含不受支持的 YAML 语法：${text}`)
  if (text === 'true') return true
  if (text === 'false') return false
  if (text === 'null' || text === '~') return null
  if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text))
    return Number(text)
  return text
}

function splitKey(text) {
  const match = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^:]+):(?:\s+(.*))?$/.exec(text)
  if (match === null)
    throw new Error(`settings.yaml 行不是合法的映射项：${text}`)
  const keyText = match[1].trim()
  const key = /^["']/.test(keyText) ? parseScalar(keyText) : keyText
  return { key, rest: match[2] }
}

function prepare(text) {
  const raw = text.split(/\r?\n/)
  const entries = []
  for (let index = 0; index < raw.length; index += 1) {
    const line = stripComment(raw[index]).replace(/\s+$/, '')
    if (line.trim().length === 0)
      continue
    if (/^\t/.test(line) || /^ *\t/.test(line))
      throw new Error('settings.yaml 使用了制表符缩进，拒绝写入以免破坏文档')
    const indent = line.length - line.trimStart().length
    entries.push({ indent, text: line.trim(), line: index + 1 })
  }
  return entries
}

function parseNode(entries, start, indent) {
  if (entries[start].text.startsWith('- ') || entries[start].text === '-')
    return parseSequence(entries, start, indent)
  return parseMapping(entries, start, indent)
}

function parseMapping(entries, start, indent) {
  const value = {}
  let index = start
  while (index < entries.length) {
    const entry = entries[index]
    if (entry.indent < indent)
      break
    if (entry.indent > indent)
      throw new Error(`第 ${entry.line} 行缩进异常`)
    if (entry.text.startsWith('- '))
      break
    const { key, rest } = splitKey(entry.text)
    if (rest === undefined || rest.trim().length === 0) {
      const next = entries[index + 1]
      if (next !== undefined && next.indent > indent) {
        const parsed = parseNode(entries, index + 1, next.indent)
        value[key] = parsed.value
        index = parsed.next
      }
      else {
        value[key] = null
        index += 1
      }
      continue
    }
    if (rest.trim() === '|' || rest.trim() === '>')
      throw new Error(`第 ${entry.line} 行使用了多行标量，拒绝写入`)
    value[key] = parseScalar(rest)
    index += 1
  }
  return { value, next: index }
}

function parseSequence(entries, start, indent) {
  const value = []
  let index = start
  while (index < entries.length) {
    const entry = entries[index]
    if (entry.indent < indent)
      break
    if (entry.indent === indent && !entry.text.startsWith('- '))
      break
    if (entry.indent > indent)
      throw new Error(`第 ${entry.line} 行缩进异常`)
    const body = entry.text === '-' ? '' : entry.text.slice(2).trim()
    if (body.length === 0) {
      const next = entries[index + 1]
      if (next === undefined || next.indent <= indent) {
        value.push(null)
        index += 1
        continue
      }
      const parsed = parseNode(entries, index + 1, next.indent)
      value.push(parsed.value)
      index = parsed.next
      continue
    }
    if (/:(\s|$)/.test(body)) {
      // 行内映射项：把 "- key: value" 改写成同级缩进的映射再递归解析
      const inner = [{ indent: indent + 2, text: body, line: entry.line }]
      let cursor = index + 1
      while (cursor < entries.length && entries[cursor].indent > indent) {
        inner.push(entries[cursor])
        cursor += 1
      }
      const parsed = parseMapping(inner, 0, indent + 2)
      value.push(parsed.value)
      index = cursor
      continue
    }
    value.push(parseScalar(body))
    index += 1
  }
  return { value, next: index }
}

export function parseSettingsYaml(text) {
  const entries = prepare(text)
  if (entries.length === 0)
    return {}
  const parsed = parseNode(entries, 0, entries[0].indent)
  if (parsed.next !== entries.length)
    throw new Error(`第 ${entries[parsed.next].line} 行无法归入文档结构，拒绝写入`)
  return parsed.value
}

function quoteString(text) {
  if (text.length === 0)
    return '""'
  const needsQuote = /^[\s"']|[\s:]$|^[-?:,[\]{}#&*!|>'"%@`]|:\s|\s#|\n/.test(text)
    || ['true', 'false', 'null', '~'].includes(text)
    || /^-?\d+(?:\.\d+)?$/i.test(text)
  return needsQuote ? JSON.stringify(text) : text
}

function scalarToYaml(value) {
  if (value === null || value === undefined)
    return 'null'
  if (typeof value === 'boolean' || typeof value === 'number')
    return String(value)
  if (typeof value === 'string')
    return quoteString(value)
  throw new Error('settings 值只能是字符串、数字、布尔、null、数组或对象')
}

function emitNode(value, indent) {
  const pad = ' '.repeat(indent)
  if (Array.isArray(value)) {
    if (value.length === 0)
      return [`${pad}[]`]
    return value.flatMap((item) => {
      if (isPlainObject(item) || Array.isArray(item)) {
        const nested = emitNode(item, indent + 2)
        nested[0] = `${pad}- ${nested[0].slice(indent + 2)}`
        return nested
      }
      return [`${pad}- ${scalarToYaml(item)}`]
    })
  }
  const keys = Object.keys(value)
  if (keys.length === 0)
    return [`${pad}{}`]
  return keys.flatMap((key) => {
    const child = value[key]
    if (isPlainObject(child) || Array.isArray(child))
      return [`${pad}${quoteString(key)}:`, ...emitNode(child, indent + 2)]
    return [`${pad}${quoteString(key)}: ${scalarToYaml(child)}`]
  })
}

export function serializeSettingsYaml(value) {
  if (!isPlainObject(value))
    throw new Error('settings.yaml 顶层必须是映射对象')
  return `${emitNode(value, 0).join('\n')}\n`
}

export function readPath(root, path) {
  let current = root
  for (const segment of path) {
    if (Array.isArray(current)) {
      const index = Number(segment)
      if (!Number.isInteger(index) || index < 0 || index >= current.length)
        return undefined
      current = current[index]
      continue
    }
    if (!isPlainObject(current))
      return undefined
    if (!Object.hasOwn(current, segment))
      return undefined
    current = current[segment]
  }
  return current
}

export function applyOps(root, ops) {
  for (const op of ops) {
    if (!Array.isArray(op.path) || op.path.length === 0)
      throw new Error('每个 settings 路径操作都必须给出非空且为数组的 path')
    const path = op.path.map(segment => String(segment))
    if (op.op === 'unset') {
      const parent = readPath(root, path.slice(0, -1))
      const key = path[path.length - 1]
      if (Array.isArray(parent)) {
        const index = Number(key)
        if (Number.isInteger(index) && index >= 0 && index < parent.length)
          parent.splice(index, 1)
        continue
      }
      if (isPlainObject(parent))
        delete parent[key]
      continue
    }
    if (op.op !== 'set')
      throw new Error(`不支持的 settings 操作：${String(op.op)}，只接受 set 与 unset`)
    let cursor = root
    for (const segment of path.slice(0, -1)) {
      const next = isPlainObject(cursor) ? cursor[segment] : undefined
      if (!isPlainObject(next) && !Array.isArray(next)) {
        if (!isPlainObject(cursor))
          throw new Error(`路径 ${path.join('.')} 的父级不是对象，无法写入`)
        cursor[segment] = {}
      }
      cursor = cursor[segment]
    }
    const last = path[path.length - 1]
    if (Array.isArray(cursor)) {
      const index = Number(last)
      if (!Number.isInteger(index) || index < 0)
        throw new Error(`数组下标必须是非负整数：${last}`)
      cursor[index] = op.value
      continue
    }
    if (!isPlainObject(cursor))
      throw new Error(`路径 ${path.join('.')} 的父级不是对象，无法写入`)
    cursor[last] = op.value
  }
  return root
}

export async function readSettingsFile(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  }
  catch (error) {
    if (error?.code === 'ENOENT')
      return { exists: false, text: '', value: {}, revision: digestOf('') }
    throw error
  }
  return { exists: true, text, value: parseSettingsYaml(text), revision: digestOf(text) }
}

export async function writeSettingsFileText(path, text, { backup = false } = {}) {
  if (backup)
    await copyFile(path, `${path}.agh-backup`)
  const temporary = `${path}.agh-${process.pid}.tmp`
  await writeFile(temporary, text, 'utf8')
  await rename(temporary, path)
  return { text, revision: digestOf(text) }
}

export async function writeSettingsFile(path, value, { backup = false } = {}) {
  return writeSettingsFileText(path, serializeSettingsYaml(value), { backup })
}

// ---------------------------------------------------------------------------
// 定点改写：只重写被本次操作命中的子树，文件其余部分（注释、空行、引号风格、
// 桌面端自己写的键）逐字节保留。桌面端通过 settings 服务写入时同样不会重排整份文档，
// 因此这里不再用 serializeSettingsYaml 覆盖整个文件。
// ---------------------------------------------------------------------------

function scanDocument(text) {
  const raw = text.split('\n')
  const entries = []
  for (let index = 0; index < raw.length; index += 1) {
    const line = stripComment(raw[index]).replace(/\s+$/, '')
    if (line.trim().length === 0)
      continue
    const indent = line.length - line.trimStart().length
    entries.push({ indent, text: line.trim(), line: index, raw: raw[index] })
  }
  return { raw, entries }
}

// entry 的子树在 entries 中的结束下标（不含），即其后的兄弟或更上层节点。
function blockEnd(entries, index) {
  const indent = entries[index].indent
  let cursor = index + 1
  while (cursor < entries.length && entries[cursor].indent > indent)
    cursor += 1
  return cursor
}

function keyOf(entry) {
  if (entry.text.startsWith('- ') || entry.text === '-')
    return undefined
  return splitKey(entry.text).key
}

function findChild(entries, from, to, indent, key) {
  for (let index = from; index < to; index += 1) {
    if (entries[index].indent !== indent)
      continue
    if (keyOf(entries[index]) === key)
      return index
  }
  return -1
}

function childIndent(entries, from, to, fallback) {
  for (let index = from; index < to; index += 1) {
    if (entries[index].indent > fallback)
      return entries[index].indent
  }
  return fallback + 2
}

function emitEntryLines(key, value, indent) {
  const pad = ' '.repeat(indent)
  const head = `${pad}${quoteString(String(key))}:`
  if (isPlainObject(value) || Array.isArray(value)) {
    if ((Array.isArray(value) && value.length === 0) || (isPlainObject(value) && Object.keys(value).length === 0))
      return [`${head} ${Array.isArray(value) ? '[]' : '{}'}`]
    return [head, ...emitNode(value, indent + 2)]
  }
  return [`${head} ${scalarToYaml(value)}`]
}

function sequenceItemBlock(value, indent) {
  const pad = ' '.repeat(indent)
  if (isPlainObject(value) || Array.isArray(value)) {
    if ((Array.isArray(value) && value.length === 0) || (isPlainObject(value) && Object.keys(value).length === 0))
      return [`${pad}- ${Array.isArray(value) ? '[]' : '{}'}`]
    const nested = emitNode(value, indent + 2)
    return [`${pad}- ${nested[0].slice(indent + 2)}`, ...nested.slice(1)]
  }
  return [`${pad}- ${scalarToYaml(value)}`]
}

function sequenceItems(entries, from, to, indent) {
  const items = []
  for (let index = from; index < to; index += 1) {
    if (entries[index].indent === indent && (entries[index].text.startsWith('- ') || entries[index].text === '-'))
      items.push(index)
  }
  return items
}

// 在 text 上执行以命名空间为根的路径操作，返回新的文件文本。
// 每个操作只替换其命中的行区间，未命中的行原样保留。
export function patchSettingsText(text, ns, ops) {
  const document = parseSettingsYaml(text)
  const full = structuredClone(isPlainObject(document) ? document : {})
  if (!isPlainObject(full[ns]))
    full[ns] = {}
  const expected = applyOps(full[ns], ops)
  full[ns] = expected
  let lines = null
  let entries = null

  const reload = () => {
    const scanned = scanDocument(lines === null ? text : lines.join('\n'))
    entries = scanned.entries
  }
  reload()

  const spliceLines = (startLine, endLine, replacement) => {
    lines = lines === null ? text.split('\n') : lines
    lines.splice(startLine, endLine - startLine, ...replacement)
    reload()
  }

  const nsIndex = findChild(entries, 0, entries.length, entries.length > 0 ? entries[0].indent : 0, ns)
  const nsHasChildren = nsIndex !== -1 && blockEnd(entries, nsIndex) > nsIndex + 1
  if (nsIndex === -1 || !nsHasChildren) {
    if (nsIndex !== -1) {
      // 命名空间存在但为空值：只替换该行为完整子树，其余内容保持不动。
      const at = entries[nsIndex]
      const block = emitEntryLines(ns, full[ns], at.indent)
      spliceLines(at.line, at.line + 1, block)
    }
    else {
      const base = lines === null ? text.split('\n') : lines
      while (base.length > 0 && base[base.length - 1] === '') base.pop()
      base.push(...emitEntryLines(ns, full[ns], 0))
      lines = base
    }
    reload()
  }

  for (const op of ops) {
    if (!Array.isArray(op.path) || op.path.length === 0)
      throw new Error('每个 settings 路径操作都必须给出非空且为数组的 path')
    const path = op.path.map(segment => String(segment))
    const nsAt = findChild(entries, 0, entries.length, entries[0]?.indent ?? 0, ns)
    if (nsAt === -1)
      throw new Error(`settings.yaml 中没有命名空间 "${ns}"`)
    let from = nsAt + 1
    let to = blockEnd(entries, nsAt)
    let indent = childIndent(entries, from, to, entries[nsAt].indent)

    for (let step = 0; step < path.length; step += 1) {
      const segment = path[step]
      const last = step === path.length - 1
      const sequence = sequenceItems(entries, from, to, indent)
      const isSequence = sequence.length > 0

      if (isSequence) {
        const index = Number(segment)
        if (!Number.isInteger(index) || index < 0)
          throw new Error(`数组下标必须是非负整数：${segment}`)
        if (last) {
          if (op.op === 'unset') {
            if (index < sequence.length) {
              const at = sequence[index]
              spliceLines(entries[at].line, entries[blockEnd(entries, at) - 1].line + 1, [])
            }
            break
          }
          if (index < sequence.length) {
            const at = sequence[index]
            spliceLines(entries[at].line, entries[blockEnd(entries, at) - 1].line + 1, sequenceItemBlock(op.value, indent))
          }
          else {
            if (index !== sequence.length)
              throw new Error(`数组下标越界：${path.join('.')}`)
            const anchor = entries[blockEnd(entries, sequence[sequence.length - 1]) - 1]
            spliceLines(anchor.line + 1, anchor.line + 1, sequenceItemBlock(op.value, indent))
          }
          break
        }
        if (index >= sequence.length)
          throw new Error(`数组下标越界：${path.slice(0, step + 1).join('.')}`)
        const at = sequence[index]
        from = at + 1
        to = blockEnd(entries, at)
        indent = childIndent(entries, from, to, indent)
        if (from === to)
          throw new Error(`路径 ${path.slice(0, step + 1).join('.')} 还不是对象，无法继续写入`)
        continue
      }

      const at = findChild(entries, from, to, indent, segment)
      if (last) {
        if (op.op === 'unset') {
          if (at !== -1)
            spliceLines(entries[at].line, entries[blockEnd(entries, at) - 1].line + 1, [])
          break
        }
        const block = emitEntryLines(segment, op.value, indent)
        if (at !== -1) {
          spliceLines(entries[at].line, entries[blockEnd(entries, at) - 1].line + 1, block)
        }
        else {
          const insertAt = to < entries.length ? entries[to].line : (lines === null ? text.split('\n') : lines).length
          spliceLines(insertAt, insertAt, block)
        }
        break
      }

      if (at === -1) {
        // 中间层不存在：把剩余路径整体写成子树追加到当前块末尾，避免逐层重排。
        const rest = path.slice(step)
        let value = op.op === 'unset' ? undefined : op.value
        if (op.op === 'unset')
          break
        for (let cursor = rest.length - 1; cursor > 0; cursor -= 1)
          value = { [rest[cursor]]: value }
        const block = emitEntryLines(rest[0], value, indent)
        const insertAt = to < entries.length ? entries[to].line : (lines === null ? text.split('\n') : lines).length
        spliceLines(insertAt, insertAt, block)
        break
      }

      from = at + 1
      to = blockEnd(entries, at)
      if (from === to) {
        // 现有值写在同一行（例如 `models: []`）：用剩余路径构造子树替换该行。
        if (op.op === 'unset')
          break
        const rest = path.slice(step)
        let value = op.value
        for (let cursor = rest.length - 1; cursor > 0; cursor -= 1)
          value = /^\d+$/.test(rest[cursor]) ? [value] : { [rest[cursor]]: value }
        spliceLines(entries[at].line, entries[at].line + 1, emitEntryLines(rest[0], value, indent))
        break
      }
      indent = childIndent(entries, from, to, entries[at].indent)
    }
  }

  const patchedText = (lines === null ? text.split('\n') : lines).join('\n')
  if (process.env.AGH_TAURI_MODEL_DEBUG_PATCH === '1')
    console.error(patchedText)
  const patched = parseSettingsYaml(patchedText)
  if (JSON.stringify(patched) !== JSON.stringify(full)) {
    if (process.env.AGH_TAURI_MODEL_DEBUG_PATCH === '1') {
      console.error('EXPECTED', JSON.stringify(full))
      console.error('PATCHED ', JSON.stringify(patched))
    }
    throw new Error('settings 定点改写结果与预期文档不一致，已中止写入（未修改文件）')
  }
  return patchedText
}

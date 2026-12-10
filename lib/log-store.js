/**
 * dsh-session-delete —— 日志文件定位与删除。
 *
 * Host 路由需要一件 Session 服务给不了的东西：某个会话在磁盘上存放日志的目录。
 * 本版本的会话持久化没有对外暴露删除入口，所以这里不改猜后端方法，而是按它公开的
 * 目录结构直接定位并删除文件：
 *
 *   <根目录>/<项目键>/<编码后的会话 id>/session.<格式>.jsonl[.zstd]
 *
 * 根目录取自已经挂载的持久化后端自身的配置，取不到时退回运行中 Host 的 DSH_HOME。
 * 路径里没有任何一段来自请求体：调用方只能给一个 id，这个 id 先被校验、再被编码、
 * 最后还必须与目录里那份日志首行记录的 id 完全一致，才算命中。
 */

import { closeSync, openSync, readSync, readdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { constants as zlibConstants, zstdDecompressSync } from 'node:zlib'

/**
 * 会话 id 的形状。Host 的规则只有一条：非空。
 *   - 顶层会话：`session-<uuid>`；
 *   - 子代理会话：裸 `randomUUID()`（例如 b2747d1f-2cce-41d9-be5c-1a12c212a803）；
 *   - 分叉会话：沿用上面的形状。
 * 所以这里只挡掉明显不该放进路径的东西，不做「必须以 session- 开头」这类假设 ——
 * 那种假设会让子代理会话永远删不掉。真正的安全边界是后面「日志首行 id 必须完全一致」，
 * 以及落盘前经过 encodeSegment：`/`、`\`、`..` 都会被转义，拼不出目录穿越。
 */
export const SESSION_ID = /^(?!\.{1,2}$)[A-Za-z0-9][A-Za-z0-9._:~-]{0,199}$/

/** 一份已提交的会话日志世代文件，以及它旁边那把每会话写锁。 */
const SESSION_FILE = /^session\.(?!lock$)[A-Za-z0-9.]+$/
const LOCK_FILE = /^session(\.[A-Za-z0-9]+)?\.lock$/

/** 校验日志首行时最多读多少字节（首行总是很短，这里留足余量）。 */
const HEADER_BYTES = 256 * 1024

/**
 * 按 JSONL 后端的规则编码一个路径片段：ASCII 字母、数字、`.`、`_`、`-` 原样保留，
 * 其余字符一律转成 `~XXXX`。
 * @param raw - 原始片段文本。
 * @returns 可直接落盘的片段。
 */
export function encodeSegment(raw) {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * 按 JSONL 后端的规则编码项目目录名：连续的路径分隔符压成一个 `-`，异常字符转义，
 * 可读部分最多保留 251 个码元。
 * @param cwd - 会话的工作目录。
 * @returns 单个项目目录名。
 */
export function projectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (let index = 0; index < cwd.length; index += 1) {
    const code = cwd.charCodeAt(index)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

/** 读出 zstd 帧解压后的第一行；读不到返回 null。 */
function zstdFirstLine(path) {
  try {
    const descriptor = openSync(path, 'r')
    try {
      const buffer = Buffer.alloc(HEADER_BYTES)
      const read = readSync(descriptor, buffer, 0, buffer.length, 0)
      if (read === 0) return null
      const out = zstdDecompressSync(buffer.subarray(0, read), { finishFlush: zlibConstants.ZSTD_e_flush })
      return out.toString('utf8').split('\n', 1)[0]
    } finally {
      closeSync(descriptor)
    }
  } catch {
    return null
  }
}

/** 读出普通 JSONL 文件的第一行；读不到返回 null。 */
function plainFirstLine(path) {
  try {
    const descriptor = openSync(path, 'r')
    try {
      const buffer = Buffer.alloc(HEADER_BYTES)
      const read = readSync(descriptor, buffer, 0, buffer.length, 0)
      if (read === 0) return null
      return buffer.subarray(0, read).toString('utf8').split('\n', 1)[0]
    } finally {
      closeSync(descriptor)
    }
  } catch {
    return null
  }
}

/**
 * 从日志首行读出这份日志属于哪个会话。
 * @param path - 日志文件的绝对路径。
 * @returns 首行里的 id；读不出或没有 id 时返回 null。
 */
export function headerIdOf(path) {
  const line = path.endsWith('.zstd') ? zstdFirstLine(path) : plainFirstLine(path)
  if (line === null || line === '') return null
  try {
    const parsed = JSON.parse(line)
    return typeof parsed?.id === 'string' ? parsed.id : null
  } catch {
    return null
  }
}

/** 列出某个会话目录里属于日志的文件（日志世代 + 写锁）。 */
export function sessionFilesOf(directory) {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter(entry => entry.isFile() && (SESSION_FILE.test(entry.name) || LOCK_FILE.test(entry.name)))
    .map(entry => entry.name)
    .sort()
}

/**
 * 值得去找会话目录的根：最具体的在前 —— 持久化后端自己配的根，其次运行中 Host 的家目录。
 */
function rootsOf(persistence) {
  const roots = []
  const configured = persistence?.config?.root ?? persistence?.root
  if (typeof configured === 'string' && isAbsolute(configured)) roots.push(resolve(configured))
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && isAbsolute(home)) roots.push(resolve(join(home, 'sessions')))
  return [...new Set(roots)]
}

/**
 * 定位某个会话存放日志的目录，并核对里面那份日志确实属于这个 id。
 * @param persistence - 已挂载的持久化后端，只用来读它的根目录。
 * @param sessionId - 已校验的会话标识。
 * @param cwdHint - 调用方已知的工作目录，用来优先试它对应的项目目录。
 * @returns 目录、目录里的日志文件与项目名；没有落盘日志时返回 null。
 */
export function locate(persistence, sessionId, cwdHint) {
  const segId = encodeSegment(sessionId)
  for (const root of rootsOf(persistence)) {
    let projects
    try {
      projects = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
    } catch {
      continue
    }
    // 先试提示的项目目录：会话自己的日志就在它自己的目录里。
    const ordered = cwdHint === undefined || typeof cwdHint !== 'string'
      ? projects
      : [projectKey(cwdHint), ...projects.filter(name => name !== projectKey(cwdHint))]
    for (const project of ordered) {
      const directory = join(root, project, segId)
      const files = sessionFilesOf(directory)
      if (files.length === 0) continue
      const logs = files.filter(name => SESSION_FILE.test(name))
      if (logs.length === 0) {
        // 只剩下锁：日志已经被删过了，这个目录是残渣。
        return { directory, files, project, verified: false }
      }
      const matches = logs.some(name => headerIdOf(join(directory, name)) === sessionId)
      if (matches) return { directory, files, project, verified: true }
    }
  }
  return null
}

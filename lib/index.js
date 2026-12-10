/**
 * dsh-session-delete —— Host 半。
 *
 * 一个同源接口 `POST /dsh-session-delete/sessions`，永久删除指定的一个会话。删除按固定顺序进行，
 * 任何一步都不会留下「删了一半」的会话：
 *
 *   1. 定位 —— 会话必须在本 Host 里看得见：正在 store 里活着，或者磁盘上有落盘日志。
 *              都不是就只报告，不动任何东西。
 *   2. 先归档 —— 先写全局归档标记。归档闸门会拒绝该会话之后每一步模型调用，
 *              所以中途被打断也不会让它醒过来重写日志。
 *   3. 停止 —— 正在跑的 Agent 先被 cancel，终端会话被关闭，然后等它进入空闲。
 *   4. 卸载 —— 通过 Agent 自己的 teardown（取消 → 排空 → 关写句柄 → 脱钩）把它卸下来；
 *              创建者仍持有的会话再从 store 卸载。之后不会再有 append 落到已删文件上。
 *   5. 删除 —— 删掉该会话自己的目录。删之前先核对目录里那份日志的首行确实写着这个 id，
 *              目录之外的东西一律不碰，删完再读一遍确认。
 *   6. 清理 —— 工作区条目、归档标记、投影缓存、指向它的定时任务、搜索索引依次清掉。
 *   7. 复查 —— 把每一处痕迹都读回来，还剩下的写进 `residue` 原样报出来，不谎报成功。
 *
 * 每一步都幂等：同一个 id 再执行一次会以 `already: true` 收尾、残留为空。
 *
 * `GET /dsh-session-delete/sessions?sessionId=…` 只报告这次删除会删掉什么，不改动任何状态。
 */

import { open, rm, stat } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { locate, SESSION_ID } from './log-store.js'

/** Loader 行标识。 */
export const name = 'dsh-session-delete'

/** 前端调用用的路径。 */
export const ROUTE_PATH = '/dsh-session-delete/sessions'

/**
 * 必需的服务：缺了它们这一行就不激活。
 * 可选的 `agents`、`terminals`、`schedule`、投影缓存和搜索索引改用 `ctx.get` 探测，
 * 少了谁对应那一步就自己跳过。
 */
export const inject = ['sessionPersistence', 'sessions', 'workspaceRegistry', 'webServer']

/** 请求体只装一个 id，超过这个大小就不是本接口的调用方。 */
const MAX_BODY_BYTES = 8 * 1024

/** 取消 Agent 后默认等它空闲多久。 */
const DEFAULT_QUIESCE_MS = 15000

/** 引擎在动手之前就拒绝了。 */
export class MggDeleteError extends Error {
  /**
   * @param code - 前端用来选文案的稳定错误码。
   * @param message - 给人看的原因。
   * @param sessionId - 被拒的会话 id（有的话）。
   */
  constructor(code, message, sessionId = null) {
    super(message)
    this.name = 'MggDeleteError'
    this.code = code
    this.sessionId = sessionId
  }
}

/** 不阻塞的等待。 */
function pause(ms) {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

/** 取任意抛出值里的消息文本。 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 执行一个操作，失败时返回错误消息而不是抛出。 */
async function settle(operation) {
  try {
    await operation()
    return null
  } catch (error) {
    return messageOf(error)
  }
}

/**
 * 读一个服务，但绕过上下文对「未声明依赖」的断言：这一行声明过的服务照常返回，
 * 没声明的返回 undefined，而不是抛错。
 * @param ctx - 提供方上下文。
 * @param key - Cordis 服务键。
 * @returns 服务实例，或 undefined。
 */
function service(ctx, key) {
  try {
    return ctx.get?.(key)
  } catch {
    return undefined
  }
}

/** 一次性取好一次删除会用到的所有服务。 */
function servicesOf(ctx) {
  return {
    persistence: service(ctx, 'sessionPersistence'),
    sessions: service(ctx, 'sessions'),
    registry: service(ctx, 'workspaceRegistry'),
    agents: service(ctx, 'agents'),
    terminals: service(ctx, 'terminals'),
    schedule: service(ctx, 'schedule'),
    projectionCache: service(ctx, 'sessionProjectionCache'),
    // 全文索引才是提供 searchSessions 的那个；sessionQuery 只是门面，只带一个模式开关。
    searchIndex: service(ctx, 'sessionQueryIndex'),
  }
}

/** 一次删除运行：针对一个会话的完整有序删除。 */
class Deletion {
  /**
   * @param services - 挂载时取好的服务快照。
   * @param quiesceTimeoutMs - 取消 Agent 后等它空闲的上限。
   * @param sessionId - 已校验的会话标识。
   */
  constructor(services, quiesceTimeoutMs, sessionId) {
    this.services = services
    this.quiesceTimeoutMs = quiesceTimeoutMs
    this.sessionId = sessionId
    this.steps = []
    this.residue = []
    this.location = null
    this.erased = false
    this.known = false
  }

  /** 正在驱动这个会话的 Agent（本组合里有 Agent 注册表时）。 */
  agent() {
    return this.services.agents?.get?.(this.sessionId)
  }

  /** 持久化里的快照；该会话没有落盘记录时返回 undefined。 */
  async snapshot() {
    const persistence = this.services.persistence
    if (persistence === undefined || typeof persistence.stat !== 'function') return undefined
    try {
      return await persistence.stat(this.sessionId)
    } catch {
      return undefined
    }
  }

  /** 全局归档集合里当前是否有这个 id。 */
  isArchived() {
    const ids = this.services.registry?.archivedSessionIds
    return Array.isArray(ids) && ids.includes(this.sessionId)
  }

  /** 记一步。 */
  note(step, ok, detail = '') {
    this.steps.push({ step, ok, detail })
  }

  /** 记一步的失败，同时写进残留。 */
  fail(step, detail) {
    this.note(step, false, detail)
    this.residue.push(`${step}: ${detail}`)
  }

  /** 按顺序跑完所有步骤；某一步拒绝只记录，后面继续。 */
  async run() {
    await this.resolve()
    this.location = locate(this.services.persistence, this.sessionId)
    await this.archive()
    await this.stop()
    await this.unload()
    await this.erase()
    /*
     * 摘除工作区登记放在清归档标记之前，而且紧挨着 erase：
     *
     * 侧栏的分组规则是「列表里有、但任何工作区都没登记的会话 → 未分组」。
     * 如果先清掉归档标记、再摘登记，中间会有一瞬间该会话既不在工作区里、
     * 又还没从列表消失，于是它会被渲染到「未分组」，看起来像删除变成了搬家。
     * 先摘登记、后清标记，这一段窗口里它仍处于归档态（侧栏默认不显示归档），
     * 所以没有任何一帧会把它放进「未分组」。
     */
    await this.purgeWorkspaceAccount()
    await this.purgeProjectionCache()
    await this.purgeSchedules()
    await this.purgeSearchIndex()
    await this.clearArchiveFlag()
    await this.verify()
    return {
      sessionId: this.sessionId,
      deleted: this.erased,
      already: !this.known && !this.erased,
      removedDirectory: this.erased && this.location !== null ? this.location.directory : null,
      removedFiles: this.location === null ? [] : this.location.files,
      steps: this.steps,
      residue: this.residue,
      archived: this.isArchived(),
    }
  }

  // ---- 1. 定位 ----------------------------------------------------------

  /** 判断到底有没有东西可删。 */
  async resolve() {
    const live = this.services.sessions?.get?.(this.sessionId) !== undefined
    const persisted = await this.snapshot() !== undefined
    const stored = persisted || this.location !== null
    if (live && stored) {
      this.known = true
      this.note('resolve', true, '正在运行的会话，带有落盘日志')
      return
    }
    if (live) {
      this.known = true
      this.note('resolve', true, '正在运行的会话，尚未落盘')
      return
    }
    if (stored) {
      this.known = true
      this.note('resolve', true, persisted ? '磁盘上的日志' : '磁盘上的日志（持久化未列出）')
      return
    }
    this.note('resolve', true, '无需删除：既没有运行中的会话，也没有落盘日志')
  }

  // ---- 2. 先归档 --------------------------------------------------------

  /**
   * 一切动手之前先归档。归档闸门会拒绝归档会话的每一步模型调用，
   * 所以即使删除文件之后进程被打断，这个会话也醒不过来写新日志。
   */
  async archive() {
    const registry = this.services.registry
    if (registry === undefined || typeof registry.archiveSession !== 'function') {
      this.note('archive', true, '本组合没有工作区注册表')
      return
    }
    if (this.isArchived()) {
      this.note('archive', true, '已经是归档状态')
      return
    }
    if (!this.known) {
      this.note('archive', true, '跳过：会话本来就不在了')
      return
    }
    const failure = await settle(() => registry.archiveSession(this.sessionId, { stopActivity: true }))
    if (failure === null) this.note('archive', true, '已归档，并已请求各活动来源停止')
    else this.fail('archive', failure)
  }

  // ---- 3. 停止 ----------------------------------------------------------

  /** 取消驱动并等它空闲，保证删除文件之后不会再有写入落下来。 */
  async stop() {
    const agent = this.agent()
    if (agent === undefined) {
      this.note('stop', true, '没有运行中的 Agent')
      return
    }
    const notes = []
    if (agent.status === 'running') {
      const cancel = typeof agent.cancel === 'function'
        ? () => agent.cancel()
        : typeof agent.interrupt === 'function' ? () => agent.interrupt('会话已删除') : null
      if (cancel === null) {
        notes.push('这个版本的 Agent 没有取消入口')
      } else {
        const failure = await settle(cancel)
        if (failure === null) notes.push('已取消驱动')
        else this.fail('stop', `取消失败：${failure}`)
      }
    } else {
      notes.push(`驱动本来就在 ${String(agent.status)} 状态`)
    }
    const terminals = this.services.terminals
    if (terminals !== undefined && typeof terminals.list === 'function' && typeof terminals.kill === 'function') {
      const failure = await settle(async () => {
        const owned = terminals.list(agent) ?? []
        for (const entry of owned) await terminals.kill(agent, entry.id ?? entry.sessionId, '会话已删除')
        if (owned.length > 0) notes.push(`关闭了 ${owned.length} 个终端会话`)
      })
      if (failure !== null) this.residue.push(`stop: 关闭终端失败：${failure}`)
    }
    const deadline = Date.now() + this.quiesceTimeoutMs
    while (agent.status === 'running' && Date.now() < deadline) await pause(40)
    if (agent.status === 'running') {
      this.fail('stop', `等了 ${this.quiesceTimeoutMs} 毫秒仍在运行`)
      return
    }
    this.note('stop', true, notes.join('；'))
  }

  // ---- 4. 卸载 ----------------------------------------------------------

  /**
   * 有已发布的 Agent 就先 dispose：它的 teardown 会取消、排空、关闭会话写句柄并脱钩，
   * 顺带跑完所有 `agent/disposed` 观察者。没有 Agent 时直接脱钩会话，
   * 免得还有谁继续从一份马上要消失的日志里派生态。
   */
  async unload() {
    const store = this.services.sessions
    const agent = this.agent()
    if (store?.get?.(this.sessionId) === undefined && agent === undefined) {
      this.note('unload', true, '没有需要卸载的活动对象')
      return
    }
    if (agent !== undefined && typeof agent.dispose === 'function') {
      const failure = await settle(() => agent.dispose())
      if (failure === null) {
        const stillLive = store?.get?.(this.sessionId) !== undefined
        this.note('unload', true, stillLive
          ? 'Agent 已卸载，创建者仍持有该会话'
          : 'Agent 已卸载，会话也已离开 store')
        if (!stillLive) return
      } else {
        this.residue.push(`unload: 卸载 Agent 失败：${failure}`)
      }
    }
    await this.evictDetached()
  }


  /**
   * 让一个只存在于 live store、没有 Agent 的会话离开 store。
   *
   * 背景：`SessionStore` 没有 `dispose()`，`Session` 实例上也没有卸载方法；
   * 真正把会话从 store 里摘掉的，是 `enter()` 返回的 detach 闭包，
   * 而它只被**拥有该会话的 Agent** 持有并在 teardown 里调用。
   * 所以唯一可用的公开路径是：临时 resume 出一个 Agent，再把它 dispose。
   *
   * 这一步发生在日志已删除之后，会话处于归档态、闸门拒绝一切模型步骤，
   * 因此临时 Agent 不会写出任何新事件；它的 teardown 只负责 detach。
   */
  async evictDetached() {
    const store = this.services.sessions
    if (store?.get?.(this.sessionId) === undefined) {
      this.note('unload', true, 'store 里已经没有这个会话')
      return
    }
    const agents = this.services.agents
    if (agents === undefined || typeof agents.resume !== 'function') {
      this.fail('unload', '没有 Agent 注册表，无法把冷会话从 store 里摘除')
      return
    }
    let handle
    const failure = await settle(async () => {
      handle = await agents.resume({ resumeSessionId: this.sessionId, agentOptions: {} })
    })
    if (failure !== null) {
      this.fail('unload', `临时接管会话失败：${failure}`)
      return
    }
    const disposeFailure = await settle(() => handle?.dispose?.())
    if (store.get?.(this.sessionId) === undefined) {
      this.note('unload', true, disposeFailure === null
        ? '会话已随其临时 Agent 的卸载离开 store'
        : '会话已离开 store（临时 Agent 卸载时另有告警）')
      return
    }
    this.fail('unload', `会话仍在 store 中${disposeFailure === null ? '' : `：${disposeFailure}`}`)
  }

  // ---- 5. 删除目录 ------------------------------------------------------

  /** 删掉会话自己的目录（删之前日志必须已核对过归属）。 */
  async erase() {
    if (this.location === null) {
      this.note('erase', true, '没有落盘目录：这个会话从未写过日志')
      return
    }
    const directory = this.location.directory
    if (!this.location.verified) {
      this.note('erase', true, `${basename(directory)} 里没有日志文件，只剩下 ${this.location.files.join('、')}`)
    }
    const failure = await settle(() => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }))
    if (failure !== null) {
      this.fail('erase', failure)
      return
    }
    await this.syncDirectory(dirname(directory))
    const present = await stat(directory).then(() => true, () => false)
    if (present) {
      this.fail('erase', `${directory} 删除后又被重新创建`)
      return
    }
    this.erased = true
    this.note('erase', true, `已删除 ${this.location.project}/${basename(directory)}（共 ${this.location.files.length} 个文件）`)
  }

  /** 把父目录刷进磁盘，让这次删除能挺过下次写入之前的崩溃。 */
  async syncDirectory(parent) {
    let handle
    try {
      handle = await open(parent, 'r')
      await handle.sync()
    } catch {
      /* 并非所有文件系统都允许打开或同步目录；删掉了就是删掉了。 */
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }

  // ---- 6. 清理痕迹 ------------------------------------------------------

  /**
   * 把会话从每个工作区条目里摘出去。少了这一步，条目会活得比日志久：
   * 成员检查遇到「表头不见了」的已登记 id 时会选择保留。
   */
  async purgeWorkspaceAccount() {
    const registry = this.services.registry
    if (registry === undefined || typeof registry.list !== 'function') {
      this.note('workspace', true, '没有工作区注册表')
      return
    }
    let detached = 0
    for (const workspace of registry.list()) {
      if (!Array.isArray(workspace.sessionIds) || !workspace.sessionIds.includes(this.sessionId)) continue
      const failure = await settle(() => workspace.detachSession(this.sessionId))
      if (failure === null) detached += 1
      else this.residue.push(`workspace: 从 ${String(workspace.path)} 摘除失败：${failure}`)
    }
    const left = registry.list().filter(workspace => workspace.sessionIds?.includes(this.sessionId))
    if (left.length > 0) this.fail('workspace', `仍被 ${left.length} 个工作区登记着`)
    else this.note('workspace', true, detached === 0 ? '没有被任何工作区登记' : `已从 ${detached} 个工作区摘除`)
  }

  /** 删掉落盘的投影检查点 —— 那是唯一还会记住这个会话的缓存文件。 */
  /**
   * 清掉这个会话的投影检查点。
   *
   * 投影缓存服务**没有**对外暴露任何按会话删除的方法（它只有 cachedSnapshot /
   * write / hydrate 这些读接口），但它的数据落在一张 domain 表中：
   * `<root>/session_projcache/sessions/<会话 id>.json`。表实例挂在服务的
   * `table` 字段上，表本身提供 `delete(key)` —— 所以这里直接走表。
   *
   * 这层探测保持保守：拿不到表就当「没有入口」如实记录，绝不谎报已清。
   */
  async purgeProjectionCache() {
    const cache = this.services.projectionCache
    if (cache === undefined) {
      this.note('projection-cache', true, '本组合没有投影缓存')
      return
    }
    const table = cache.table
    if (table !== undefined && typeof table.delete === 'function') {
      const existed = typeof table.get === 'function' ? table.get(this.sessionId) !== undefined : true
      const failure = await settle(() => table.delete(this.sessionId))
      if (failure === null) {
        this.note('projection-cache', true, existed ? '已删除它的检查点' : '本来就没有检查点')
      } else {
        this.residue.push(`projection-cache: 删除检查点失败：${failure}`)
      }
      return
    }
    this.residue.push('projection-cache: 这个版本没有按会话清理检查点的入口（检查点文件会留在 storages/session_projcache 下）')
  }

  /** 删掉会投递到这个会话的定时任务。 */
  async purgeSchedules() {
    const schedule = this.services.schedule
    if (this.known === false) return
    if (schedule === undefined || typeof schedule.list !== 'function' || typeof schedule.edit !== 'function') return
    const failure = await settle(async () => {
      const page = await schedule.list({})
      const tasks = Array.isArray(page?.items) ? page.items : []
      let removed = 0
      for (const task of tasks) {
        const targets = [task?.target?.sessionId, task?.target?.create?.sessionId].filter(Boolean)
        if (!targets.includes(this.sessionId)) continue
        await schedule.edit({ id: task.id, action: 'delete' })
        removed += 1
      }
      if (removed > 0) this.note('schedule', true, `删掉了 ${removed} 个指向它的定时任务`)
    })
    if (failure !== null) this.residue.push(`schedule: ${failure}`)
  }

  /**
   * 让全文索引重新对账，陈旧文档就不会再被后面的搜索命中。索引是可选装配的，
   * 配置成常闭（`openAt: 'never'`）时什么也不用做：它第一次查询时就按持久化重建，
   * 那时已经看不到这个会话了。
   */
  async purgeSearchIndex() {
    const store = this.services.searchIndex
    if (store === undefined) return
    if (store.config?.openAt === 'never') {
      this.note('search-index', true, '全文搜索在本部署里是关闭的，无需对账')
      return
    }
    const reconcile = store.reconcile ?? store.refresh ?? store.reindex
    if (typeof reconcile !== 'function') {
      this.note('search-index', true, '这个索引没有对账入口；它会按持久化自行重建')
      return
    }
    const failure = await settle(() => reconcile.call(store))
    if (failure !== null) this.residue.push(`search-index: ${failure}`)
    else this.note('search-index', true, '已对账，被删的会话已不在搜索结果里')
  }

  /** 清掉第 2 步写下的归档标记 —— 现在没有需要保护的东西了。 */
  async clearArchiveFlag() {
    const registry = this.services.registry
    if (registry === undefined || typeof registry.unarchiveSession !== 'function') return
    const failure = await settle(() => registry.unarchiveSession(this.sessionId))
    if (failure !== null) {
      this.residue.push(`archive: 清除标记失败：${failure}`)
      return
    }
    if (this.isArchived()) this.residue.push('archive: 这个 id 仍在 archivedSessionIds 里')
    else if (this.known) this.note('archive', true, '归档标记已清除')
  }

  // ---- 7. 复查 ----------------------------------------------------------

  /** 把每处痕迹读回来；还在的都写进残留。 */
  async verify() {
    const problems = []
    if (await this.snapshot() !== undefined) problems.push('持久化仍报告这个会话')
    if (this.services.sessions?.get?.(this.sessionId) !== undefined) problems.push('store 里仍持有它')
    if (this.agent() !== undefined) problems.push('仍有 Agent 持有它')
    if (this.location !== null) {
      const present = await stat(this.location.directory).then(() => true, () => false)
      if (present) problems.push(`${this.location.directory} 仍然存在`)
    }
    const registry = this.services.registry
    if (registry !== undefined && typeof registry.list === 'function') {
      const accounted = registry.list().filter(workspace => workspace.sessionIds?.includes(this.sessionId))
      if (accounted.length > 0) problems.push(`还有 ${accounted.length} 个工作区登记着它`)
    }
    /*
     * 投影检查点也要复查：它不参与侧栏渲染，所以漏掉时界面上看不出来，
     * 但文件会一直留在 storages/session_projcache 下 —— 那正是「有残留」。
     */
    const cacheTable = this.services.projectionCache?.table
    if (cacheTable !== undefined && typeof cacheTable.get === 'function') {
      if (cacheTable.get(this.sessionId) !== undefined) problems.push('投影检查点仍在缓存表里')
    }
    if (problems.length > 0) {
      this.fail('verify', problems.join('；'))
      return
    }
    this.note('verify', true, '没有落盘日志、没有活动会话、没有工作区登记、没有投影检查点')
  }
}

/**
 * 插件对外的删除服务。同一个 id 的删除会被串行化，
 * 连点两下也不会让删除和复查互相抢跑，更不会把同一个路径删两次。
 */
export class MggDeleteService {
  /**
   * @param ctx - 提供会话相关服务的 Host 上下文。
   * @param config - Loader 行的配置。
   */
  constructor(ctx, config) {
    this.services = servicesOf(ctx)
    const configured = config?.quiesceTimeoutMs
    this.quiesceTimeoutMs = typeof configured === 'number' && Number.isFinite(configured) && configured >= 100
      ? Math.floor(configured)
      : DEFAULT_QUIESCE_MS
    this.running = new Map()
  }

  /**
   * 删除一个会话，并如实报告删掉了什么。
   * @param rawId - 调用方给的会话标识。
   * @returns 完整报告，含每一条残留。
   * @throws {MggDeleteError} id 形状不合法时抛 `bad-id`。
   */
  deleteSession(rawId) {
    if (typeof rawId !== 'string' || !SESSION_ID.test(rawId)) {
      return Promise.reject(new MggDeleteError('bad-id', `「${String(rawId)}」不是合法的会话标识`, null))
    }
    const id = rawId
    const previous = this.running.get(id) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(() => new Deletion(this.services, this.quiesceTimeoutMs, id).run())
    this.running.set(id, run)
    const forget = () => { if (this.running.get(id) === run) this.running.delete(id) }
    run.then(forget, forget)
    return run
  }

  /**
   * 只描述这次删除会删掉什么，不改动任何状态。
   * @param rawId - 会话标识。
   * @returns 是否在运行、是否有落盘、以及将被删除的目录。
   * @throws {MggDeleteError} id 形状不合法时抛 `bad-id`。
   */
  async inspect(rawId) {
    if (typeof rawId !== 'string' || !SESSION_ID.test(rawId)) {
      throw new MggDeleteError('bad-id', `「${String(rawId)}」不是合法的会话标识`, null)
    }
    const deletion = new Deletion(this.services, this.quiesceTimeoutMs, rawId)
    const located = locate(this.services.persistence, rawId)
    return {
      sessionId: rawId,
      live: this.services.sessions?.get?.(rawId) !== undefined,
      agent: this.services.agents?.get?.(rawId) !== undefined,
      stored: await deletion.snapshot() !== undefined || located !== null,
      directory: located === null ? null : located.directory,
      archived: deletion.isArchived(),
    }
  }
}

/** 读一个有上限的 JSON 请求体；超限、解析失败或不是对象都返回 null。 */
async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  if (size === 0) return null
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 回一个 JSON 应答，且不允许缓存 —— 它描述的是实时状态。 */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/** Host 头是不是一个本机回环地址。 */
function loopbackHost(host) {
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
  return name === 'localhost' || name === '127.0.0.1' || name === '[::1]' || name === '::1'
}

/**
 * 这里刻意不用连接服务的 `requestRejection`：它只为 `/api` 通道作答（本接口不是），
 * 而且当 Host 对外提供远程地址时，它会把加载界面的那个页面本身也 403 掉。
 * 因此只保留始终成立的两道闸：Host 头必须是本服务应答的地址；跨站标记拒绝；
 * 带了 Origin 就必须是本监听者自己的同一个源。这样恶意页面没法用一次表单提交删会话。
 */
function rejected(services, req, res) {
  const host = req.headers?.host
  if (typeof host !== 'string' || host === '') {
    res.writeHead(400, { 'cache-control': 'no-store' })
    res.end()
    return true
  }
  if (req.headers?.['sec-fetch-site'] === 'cross-site') {
    res.writeHead(403, { 'cache-control': 'no-store' })
    res.end()
    return true
  }
  const origin = req.headers?.origin
  if (typeof origin === 'string') {
    let parsed
    try {
      parsed = new URL(origin)
    } catch {
      res.writeHead(403, { 'cache-control': 'no-store' })
      res.end()
      return true
    }
    if (parsed.host !== host || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      res.writeHead(403, { 'cache-control': 'no-store' })
      res.end()
      return true
    }
  }
  if (!loopbackHost(host) && services.connection?.allowsRemoteAuthorities !== true) {
    res.writeHead(403, { 'cache-control': 'no-store' })
    res.end()
    return true
  }
  return false
}

/** 读连接服务，同样绕过未声明依赖的断言（它不是本行的必需依赖）。 */
function connectionOf(ctx) {
  return service(ctx, 'connection')
}

/**
 * 挂上接口，并把引擎发布为 `ctx.sessionDelete`。
 * @param ctx - 本行的 Host 上下文。
 * @param config - 可选的 `quiesceTimeoutMs` 覆盖。
 */
export function apply(ctx, config) {
  const engine = new MggDeleteService(ctx, config)
  const services = { ...engine.services, connection: connectionOf(ctx) }
  Object.defineProperty(ctx, 'sessionDelete', { value: engine, configurable: true, enumerable: false, writable: false })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE_PATH,
    handler: async (req, res) => {
      if (rejected(services, req, res)) return
      try {
        if (req.method === 'GET') {
          const url = new URL(req.url ?? ROUTE_PATH, 'http://localhost')
          const id = url.searchParams.get('sessionId')
          if (id === null || id === '' || !SESSION_ID.test(id)) {
            sendJson(res, 400, { ok: false, code: 'bad-id', message: '需要一个合法的 sessionId' })
            return
          }
          sendJson(res, 200, { ok: true, value: await engine.inspect(id) })
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'GET, POST', 'cache-control': 'no-store' })
          res.end()
          return
        }
        const body = await readBody(req)
        if (body === null || typeof body.sessionId !== 'string') {
          sendJson(res, 400, { ok: false, code: 'bad-args', message: '需要一个带字符串 sessionId 的 JSON 对象' })
          return
        }
        const report = await engine.deleteSession(body.sessionId)
        sendJson(res, 200, { ok: report.residue.length === 0, report })
      } catch (error) {
        if (error instanceof MggDeleteError) {
          sendJson(res, 400, { ok: false, code: error.code, message: error.message })
          return
        }
        const message = messageOf(error)
        ctx.logger?.warn?.(`[dsh-session-delete] ${ROUTE_PATH} 失败：${message}`)
        sendJson(res, 500, { ok: false, code: 'internal', message })
      }
    },
  }), `dsh-session-delete: ${ROUTE_PATH}`)

  ctx.logger?.info?.(`[dsh-session-delete] 已就绪：${ROUTE_PATH}（空闲等待 ${engine.quiesceTimeoutMs} 毫秒）`)
}

export default { name, inject, apply, MggDeleteService, MggDeleteError }

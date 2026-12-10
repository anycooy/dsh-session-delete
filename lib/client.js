/**
 * dsh-session-delete —— Client 半（Web 端 bundle）。
 *
 * 只用 DSH 自己的扩展点来提供「彻底删除会话」：
 *
 *   - `ctx.contextMenus.register` 加一个针对 `session` 目标的操作，所以它是和内置项
 *     一起排序、由共享弹层渲染的真菜单项（危险色，自带分隔线）；
 *   - `ctx.slots.inject('sidebar.workspaces.session.row.action', () => ctx.slots.register(…))`
 *     在内置的置顶、归档按钮旁边加一个同样的悬停按钮；
 *   - `ctx.slots.inject('shell.overlay', () => ctx.slots.register(…))` 把确认对话框放在
 *     打开它的菜单之外。这两个槽都由别的包声明，所以用 `inject` 等声明就绪再注册。
 *
 * 点确认后把 id POST 给 Host 半的 `/dsh-session-delete/sessions`。失败时对话框不关闭，并把 Host
 * 自己报的残留原样列出来 —— 删了一半绝不当作成功。
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')
    var jsx = require('react/jsx-runtime')
    /*
     * react/jsx-runtime 有两个工厂：`jsx(element, props)` 只接受零个或一个子节点，
     * 多子节点必须用 `jsxs`。用 `jsx` 传数组会让 React 在渲染期读到 null 的 key
     * 而整段抛错（"Cannot read properties of null (reading 'key')"），
     * 这正是对话框一弹就崩、外层槽报 "slot entry crashed" 的原因。
     */
    /*
     * react/jsx-runtime 的工厂只接受 `(type, props)` 两个参数 —— 子节点必须放在
     * `props.children` 里，第三个及之后的参数会被直接忽略。
     *
     * 下面这两个包装层把「排版方便的多参数写法」翻译成正确形状：
     *   - 不传子节点        → { ...props }
     *   - 传一个子节点      → { ...props, children: 该节点 }
     *   - 传数组（多子节点）→ { ...props, children: 数组 }
     * 这样既能一个子节点用一个 h(...)，也能一批子节点用 hx(..., [...])，
     * 不会再出现「图标空白」「对话框崩在读 children」这类只差一个参数位置的错误。
     */
    function 组装(props, children) {
      var 基础 = props === null || props === undefined ? {} : props
      if (children.length === 0) return 基础
      if (children.length === 1 && !Array.isArray(children[0]) && 基础.children === undefined) {
        return Object.assign({}, 基础, { children: children[0] })
      }
      var 平 = []
      for (var i = 0; i < children.length; i += 1) {
        if (Array.isArray(children[i])) 平 = 平.concat(children[i])
        else 平.push(children[i])
      }
      return Object.assign({}, 基础, { children: 平 })
    }
    function h(type, props) {
      var children = Array.prototype.slice.call(arguments, 2)
      return jsx.jsx(type, 组装(props, children))
    }
    function hx(type, props) {
      var children = Array.prototype.slice.call(arguments, 2)
      return jsx.jsxs(type, 组装(props, children))
    }

    var NS = 'dsh-session-delete'
    var ROUTE = '/dsh-session-delete/sessions'

    /* 对话框可能报出的 Host 步骤名；不认识的步骤名原样显示。 */
    var STEPS_ZH = {
      resolve: '定位会话',
      archive: '归档并阻止继续运行',
      stop: '停止运行',
      unload: '卸载会话',
      erase: '删除日志目录',
      workspace: '移出工作区',
      'projection-cache': '清理投影缓存',
      schedule: '清理定时任务',
      'search-index': '清理搜索索引',
      verify: '复查残留'
    }
    var STEPS_EN = {
      resolve: 'Locating the session',
      archive: 'Archiving and blocking further steps',
      stop: 'Stopping the run',
      unload: 'Unloading the session',
      erase: 'Removing the log directory',
      workspace: 'Removing the workspace entry',
      'projection-cache': 'Clearing the projection checkpoint',
      schedule: 'Clearing scheduled deliveries',
      'search-index': 'Clearing the search index',
      verify: 'Re-checking for leftovers'
    }

    var DICT = {
      zh: {
        label: '删除会话',
        action: '彻底删除会话',
        title: '彻底删除会话？',
        description: function (title) {
          return '会话「' + title + '」的全部本地记录都会被永久删除：对话日志、工作区条目与侧栏列表同时消失，无法恢复。'
        },
        descriptionUntitled: '该会话的全部本地记录都会被永久删除：对话日志、工作区条目与侧栏列表同时消失，无法恢复。',
        warning: '删除后没有撤销入口。',
        cancel: '取消',
        confirm: '永久删除',
        busy: '正在删除…',
        done: '已删除，侧栏列表已刷新。',
        doneWithLeftovers: '会话已从侧栏移除，但仍有以下项目未能清除：',
        close: '关闭',
        fromRow: '也可以直接在侧栏会话行上点垃圾桶图标。',
        errBadId: '会话标识无效。',
        errNotFound: '未找到该会话，可能已被删除。',
        errNetwork: '请求失败，服务不可达。',
        errServer: '服务端拒绝了这次删除：',
        errUnknown: '删除失败。',
        steps: STEPS_ZH,
        failed: '删除会话失败'
      },
      en: {
        label: 'Delete session',
        action: 'Delete session permanently',
        title: 'Delete this session permanently?',
        description: function (title) {
          return 'Every local record of “' + title + '” is deleted for good: its conversation log, its workspace entry and its sidebar row all disappear, and nothing can restore them.'
        },
        descriptionUntitled: 'Every local record of this session is deleted for good: its conversation log, its workspace entry and its sidebar row all disappear, and nothing can restore them.',
        warning: 'There is no undo.',
        cancel: 'Cancel',
        confirm: 'Delete permanently',
        busy: 'Deleting…',
        done: 'Deleted. The sidebar list has been refreshed.',
        doneWithLeftovers: 'The session is gone from the sidebar, but these items could not be cleared:',
        close: 'Close',
        fromRow: 'Next time, the trash button on the session row does the same thing.',
        errBadId: 'That session id is not valid.',
        errNotFound: 'No such session; it may already be deleted.',
        errNetwork: 'The request failed; the service is unreachable.',
        errServer: 'The Host refused the deletion: ',
        errUnknown: 'Deletion failed.',
        steps: STEPS_EN,
        failed: 'Deleting the session failed'
      }
    }

    /** 取实时语言字典：除非界面报的是英文，一律用中文。 */
    function dictionaryOf(ctx) {
      try {
        var locale = ctx.locale
        var id = ''
        if (locale !== undefined && typeof locale.getLocale === 'function') {
          var snapshot = locale.getLocale()
          id = typeof snapshot === 'string' ? snapshot : String(snapshot && snapshot.id ? snapshot.id : '')
        }
        return id.toLowerCase().indexOf('en') === 0 ? DICT.en : DICT.zh
      } catch (error) {
        return DICT.zh
      }
    }

    /** 发一次删除请求，把各种结果统一成 `{ ok, report, code, message }`。 */
    function requestDelete(sessionId) {
      return fetch(ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify({ sessionId: sessionId })
      }).then(function (response) {
        return response.json().then(function (body) {
          if (body && body.report) {
            return {
              ok: body.ok === true,
              report: body.report,
              code: body.ok === true ? '' : 'residue',
              message: String((body && body.message) || '')
            }
          }
          return {
            ok: false,
            report: null,
            code: String((body && body.code) || 'http-' + response.status),
            message: String((body && body.message) || '')
          }
        }, function () {
          return { ok: false, report: null, code: 'http-' + response.status, message: '' }
        })
      }, function () {
        return { ok: false, report: null, code: 'network', message: '' }
      })
    }

    /** 把 Host 的一次拒绝翻成一句话。 */
    function failureText(L, result) {
      switch (result.code) {
        case 'bad-id':
        case 'bad-args':
          return L.errBadId
        case 'not-found':
          return L.errNotFound
        case 'network':
          return L.errNetwork
        case 'internal':
          return L.errServer + (result.message ? String(result.message).slice(0, 300) : L.errUnknown)
        default:
          return L.errUnknown + (result.code ? ' (' + result.code + ')' : '')
      }
    }

    /** 翻译一行 Host 残留（原文形如 `<步骤>: <说明>`）。 */
    function residueLine(L, line) {
      var text = String(line)
      var at = text.indexOf(': ')
      if (at <= 0) return text
      var step = text.slice(0, at)
      var detail = text.slice(at + 2)
      var label = L.steps !== undefined && Object.prototype.hasOwnProperty.call(L.steps, step) ? L.steps[step] : step
      return label + '：' + detail
    }

    /** 待确认单元格：菜单项、行内按钮和浮层共用同一份。 */
    function createPendingSource() {
      var value = null
      var listeners = new Set()
      return {
        getSnapshot: function () { return value },
        subscribe: function (listener) {
          listeners.add(listener)
          return function () { listeners.delete(listener) }
        },
        set: function (next) {
          value = next
          Array.from(listeners).forEach(function (listener) { listener() })
        }
      }
    }

    var STYLE = {
      trigger: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 24,
        height: 24,
        margin: -4,
        padding: 0,
        border: 'none',
        borderRadius: 4,
        background: 'transparent',
        cursor: 'pointer',
        color: 'var(--dsw-alias-label-tertiary, #81858C)',
        flex: 'none',
        outlineOffset: -2,
        outlineOffset: -2
      },
      panel: { display: 'grid', gap: 8 },
      body: { margin: 0, fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-primary, #1F2329)' },
      hint: { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, #4E5561)' },
      status: { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, #4E5561)' },
      error: { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary, #D92D20)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
      list: { margin: '4px 0 0', paddingLeft: 18, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary, #D92D20)', overflowWrap: 'anywhere' },
      button: {
        height: 32,
        padding: '0 14px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2, #E3E5E8)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary, #1F2329)',
        cursor: 'pointer',
        font: 'inherit'
      },
      danger: {
        height: 32,
        padding: '0 14px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2, #E3E5E8)',
        background: 'transparent',
        color: 'var(--dsw-alias-state-error-primary, #D92D20)',
        cursor: 'pointer',
        font: 'inherit'
      },
      disabled: { opacity: 0.55, cursor: 'default' }
    }

    /** DSH 自己给删除操作画的垃圾桶图标，按行内按钮的 14px 尺寸。 */
    function TrashIcon() {
      return hx('svg', {
        xmlns: 'http://www.w3.org/2000/svg',
        viewBox: '0 0 16 16',
        width: 14,
        height: 14,
        fill: 'none',
        strokeWidth: 1,
        stroke: 'currentColor',
        'aria-hidden': 'true'
      }, [
        h('path', { key: 'p1', d: 'M1.28149 3.88831H14.7187' }),
        h('path', { key: 'p2', d: 'M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833' }),
        h('path', { key: 'p3', d: 'M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831' }),
        h('path', { key: 'p4', d: 'M6.44946 6.98926V11.1238' }),
        h('path', { key: 'p5', d: 'M9.55054 6.98926V11.1238' })
      ])
    }

    /**
     * 确认对话框，结束时只会落在四种状态之一：确认中、被拒绝（对话框留着并写明原因）、
     * 删除完成、删除完成但有残留 —— 后两种会话都已经从侧栏消失，残留会被点名而不是藏起来。
     *
     * 这个对话框不 portal，宿主的浮层槽也不做焦点陷阱，所以这两件事由它自己负责：
     * Escape 和 Tab 在 `document` 的捕获阶段处理（宿主对话框监听的是冒泡阶段），
     * 关闭时把焦点还给打开它的那个元素。
     */
    function ConfirmDialog(props) {
      var request = props.request
      var L = props.text
      var state = React.useState({ phase: 'idle', code: '', message: '', residue: [], acknowledged: false })
      var view = state[0]
      var setView = state[1]
      var busy = view.phase === 'busy'
      var settled = view.phase === 'done' || view.phase === 'partial'
      var description = request.displayTitle ? L.description(request.displayTitle) : L.descriptionUntitled
      var panelRef = React.useRef(null)
      var previousFocus = React.useRef(null)
      var requestKey = request.requestKey

      // 打开时聚焦面板本身（不是某个按钮：这样按 Tab 也进不到后面的侧栏），
      // 关闭时把焦点还给打开它的元素。
      React.useEffect(function () {
        previousFocus.current = document.activeElement
        var node = panelRef.current
        if (node !== null) node.focus()
        return function () {
          var opener = previousFocus.current
          previousFocus.current = null
          if (opener !== null && typeof opener.focus === 'function' && document.contains(opener)) opener.focus()
        }
      }, [])

      // 删除进行中时 Escape 不关闭；Tab 始终留在面板内部。
      React.useEffect(function () {
        function onKeyDown(event) {
          if (event.key === 'Escape') {
            if (busy) return
            event.preventDefault()
            event.stopPropagation()
            props.close()
            return
          }
          if (event.key !== 'Tab') return
          var node = panelRef.current
          if (node === null) return
          var focusable = node.querySelectorAll('button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
          if (focusable.length === 0) {
            event.preventDefault()
            node.focus()
            return
          }
          var first = focusable[0]
          var last = focusable[focusable.length - 1]
          var active = document.activeElement
          if (!node.contains(active)) {
            event.preventDefault()
            first.focus()
            return
          }
          if (event.shiftKey && active === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && active === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return function () { document.removeEventListener('keydown', onKeyDown, true) }
      }, [busy])

      function confirm() {
        if (busy) return
        setView({ phase: 'busy', code: '', message: '', residue: [], acknowledged: false })
        props.remove(request.sessionId).then(function (result) {
          // 同一个会话已经有更新的对话框接管了视图，这个实例的迟到结果不许写进去。
          if (requestKey !== undefined && props.currentKey() !== requestKey) return
          if (result.ok) {
            // 等列表真正收敛再报「已删除」，避免中间态一闪而过。
            Promise.resolve(props.settle(request.sessionId)).then(function () {
              setView({ phase: 'done', code: '', message: '', residue: [], acknowledged: false })
            })
            return
          }
          var leftovers = result.report && Array.isArray(result.report.residue) ? result.report.residue : []
          if (leftovers.length > 0) {
            Promise.resolve(props.settle(request.sessionId)).then(function () {
              setView({ phase: 'partial', code: '', message: '', residue: leftovers.slice(), acknowledged: false })
            })
            return
          }
          setView({ phase: 'error', code: result.code, message: result.message, residue: [], acknowledged: false })
        }, function (error) {
          if (requestKey !== undefined && props.currentKey() !== requestKey) return
          setView({
            phase: 'error',
            code: 'client',
            message: String(error && error.message ? error.message : error),
            residue: [],
            acknowledged: false
          })
        })
      }

      var armed = view.acknowledged === true || busy || settled
      var footer = settled
        ? h('button', {
          type: 'button',
          style: STYLE.button,
          onClick: function () { props.close() }
        }, L.close)
        : hx('div', {
          style: { display: 'flex', justifyContent: 'flex-end', gap: 8 }
        }, [
          h('button', {
            key: 'cancel',
            type: 'button',
            style: busy ? Object.assign({}, STYLE.button, STYLE.disabled) : STYLE.button,
            disabled: busy,
            onClick: function () { if (!busy) props.close() }
          }, L.cancel),
          h('button', {
            key: 'confirm',
            type: 'button',
            style: busy || !armed
              ? Object.assign({}, STYLE.danger, STYLE.disabled)
              : STYLE.danger,
            disabled: busy || !armed,
            onClick: confirm
          }, busy ? L.busy : L.confirm)
        ])

      var bodyText = view.phase === 'done'
        ? L.done
        : view.phase === 'partial' ? L.doneWithLeftovers : description

      var children = [
        h('p', { key: 'body', style: STYLE.body }, bodyText),
        settled
          ? null
          : hx('label', {
            key: 'ack',
            style: {
              display: 'flex',
              gap: 8,
              alignItems: 'flex-start',
              fontSize: 12,
              lineHeight: '18px',
              color: 'var(--dsw-alias-label-secondary, #4E5561)',
              cursor: busy ? 'default' : 'pointer'
            }
          }, [
            h('input', {
              key: 'box',
              type: 'checkbox',
              checked: view.acknowledged === true,
              disabled: busy,
              onChange: function (event) {
                var next = event.target.checked === true
                setView(Object.assign({}, view, { acknowledged: next }))
              },
              style: { marginTop: 2, flex: 'none' }
            }),
            h('span', { key: 'text' }, L.warning)
          ]),
        settled || busy ? null : h('p', { key: 'fromRow', style: STYLE.status }, L.fromRow),
        busy ? h('p', { key: 'busy', style: STYLE.status, role: 'status' }, L.busy) : null,
        view.phase === 'error'
          ? h('p', { key: 'error', style: STYLE.error, role: 'alert' }, failureText(L, view))
          : null,
        view.residue.length > 0
          ? h('ul', { key: 'residue', style: STYLE.list, role: 'alert' }, view.residue.map(function (line, index) {
            return h('li', { key: String(index) }, residueLine(L, line))
          }))
          : null
      ]

      return hx('div', {
        role: 'presentation',
        'data-dsh-session-delete-dialog': '',
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 1000,
          display: 'grid',
          placeItems: 'center',
          background: 'rgba(15, 17, 20, 0.32)'
        },
        onClick: function (event) {
          // 点遮罩关闭；删除进行中则保持打开。
          if (event.target === event.currentTarget && !busy) props.close()
        }
      }, [
        h('div', {
          key: 'panel',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': L.title,
          tabIndex: -1,
          ref: panelRef,
          style: {
            width: 'min(420px, calc(100vw - 32px))',
            maxHeight: 'calc(100vh - 48px)',
            overflowY: 'auto',
            display: 'grid',
            gap: 12,
            padding: '18px 20px',
            borderRadius: 12,
            background: 'var(--dsw-alias-bg-layer-2, #FFFFFF)',
            border: '1px solid var(--dsw-alias-border-l2, #E3E5E8)',
            boxShadow: '0 12px 32px rgba(15, 17, 20, 0.18)',
            outline: 'none'
          }
        }, [
          h('h2', {
            key: 'title',
            style: { margin: 0, fontSize: 16, lineHeight: '24px', fontWeight: 600, color: 'var(--dsw-alias-label-primary, #1F2329)' }
          }, L.title),
          hx('div', { key: 'panel', style: STYLE.panel }, children.filter(Boolean)),
          h('div', { key: 'footer' }, footer)
        ])
      ])
    }

    /** 浮层宿主：只有存在待确认目标时才渲染，一次请求一个对话框。 */
    function makeDialogHost(text, close, remove, settle, pending) {
      return function DialogHost(props) {
        var request = props.useRequest(function (value) { return value })
        if (request === null) return null
        return h(ConfirmDialog, {
          key: request.sessionId + ':' + String(request.requestKey),
          request: request,
          text: text,
          close: close,
          remove: remove,
          settle: settle,
          // 让迟到的结果能判断出：对话框已经归更新的那次请求了。
          currentKey: function () {
            var live = pending.getSnapshot()
            return live === null ? undefined : live.requestKey
          }
        })
      }
    }

    /** 注册失败时把原因交给宿主日志，不让它静默消失。 */
    function report(ctx, where, error) {
      var message = String(error && error.stack ? error.stack : error)
      if (ctx !== undefined && ctx.logger !== undefined && typeof ctx.logger.error === 'function') {
        ctx.logger.error('[dsh-session-delete] ' + where + ': ' + message)
      }
    }

    function apply(ctx) {
      var L = dictionaryOf(ctx)
      var pending = createPendingSource()
      var sequence = 0

      function remove(sessionId) {
        return requestDelete(sessionId)
      }

      /**
       * 在本页面让这一行真正消失，顺序不能反：
       *
       *   1. 先给驻留的会话视图打 `removed` 标记 —— 它只影响会话自己的输入区（不会再有人往里打字），
       *      本身不会移除列表行；
       *   2. 再 `refresh()` 从 Host 重拉列表 —— 这时 Host 已经不再列出这个会话，
       *      合并规则会把「不在 Host 列表里的行」剔掉，侧栏当场少一行。
       *
       * 反过来做（先 refresh 再标记）会让 refresh 与该标记抢时序，行可能留一会儿。
       * 每一步都包在 try 里：某个版本没有对应入口就跳过，不影响另一步。
       */
      /**
       * 在本页面让这一行真正消失。
       *
       * 顺序与原因：
       *   1. 先给驻留会话打 `removed` 标记（只影响该会话自己的输入区）；
       *   2. 再 `refresh()` 从 Host 重拉列表 —— Host 已经不再列出这个会话，
       *      合并规则会把它剔除。
       *
       * 关键是 `refresh()` 的返回值要**等它落地**：这里返回 Promise，
       * 由调用方 await，保证对话框进入「已删除」时列表已经收敛。
       * 之前是发出请求就走了，界面在那一瞬间读到的是「列表还有它、工作区已摘掉」，
       * 于是它被渲染进「未分组」——这就是你看到的那个中间态。
       */
      function settle(sessionId) {
        try {
          if (ctx.sessions !== undefined && typeof ctx.sessions.scope === 'function') {
            var scope = ctx.sessions.scope(sessionId)
            var session = typeof ctx.sessions.sessionOf === 'function' && scope !== undefined
              ? ctx.sessions.sessionOf(scope)
              : undefined
            if (session !== undefined && typeof session.handleRemoved === 'function') session.handleRemoved()
          }
        } catch (error) { /* 列表重拉仍然会把它剔掉 */ }
        try {
          if (ctx.sessions !== undefined && typeof ctx.sessions.refresh === 'function') {
            var refreshing = ctx.sessions.refresh()
            return refreshing !== undefined && typeof refreshing.then === 'function'
              ? refreshing.catch(function () {})
              : Promise.resolve()
          }
        } catch (error) { /* 下一次列表刷新同样会把它剔掉 */ }
        return Promise.resolve()
      }

      function open(sessionId, displayTitle) {
        sequence += 1
        pending.set({
          sessionId: sessionId,
          displayTitle: displayTitle || '',
          requestKey: sequence
        })
      }

      function close() { pending.set(null) }

      /* 1) 右键菜单项：危险色，排在所有内置项之后，与它们用分隔线隔开。 */
      try {
        ctx.effect(function () {
          return ctx.contextMenus.register({
            id: 'session.dshDelete',
            target: 'session',
            order: 700,
            resolve: function (target) {
              return [{
                id: 'dsh-session-delete-row',
                label: L.action,
                icon: { key: 'workspace.delete' },
                danger: true,
                separatorBefore: true,
                failureLabel: L.failed,
                run: function () { open(target.sessionId, target.displayTitle) }
              }]
            }
          })
        }, NS + ': session menu action')
      } catch (error) { report(ctx, '菜单注册', error) }

      /*
       * 2) 会话行悬停按钮：挨着内置的置顶（200）和归档（100）。
       *
       * 该动作条默认 `display: none`，鼠标悬停该行（或行菜单打开）时才显示，
       * 所以它是鼠标用户的快捷入口；键盘和触屏走右键菜单那条路。
       */
      try {
        ctx.slots.inject('sidebar.workspaces.session.row.action', function () {
          return ctx.slots.register({
            name: 'sidebar.workspaces.session.row.action',
            id: 'dsh-session-delete-row',
            order: 300
          }, function (props) {
            return h('button', {
              type: 'button',
              'aria-label': L.label,
              title: L.label,
              style: STYLE.trigger,
              onClick: function () { open(props.sessionId, props.displayTitle) }
            }, h(TrashIcon, {}))
          })
        })
      } catch (error) { report(ctx, '行内按钮注册', error) }

      /*
       * 3) 确认对话框：挂在 `shell.overlay`。
       *
       * 这个槽由 ui-layout 声明、不在本包内，所以必须走 `slots.inject`：
       * 槽已声明时同步执行，尚未声明时等声明提交后再执行 —— 直接 `register`
       * 会在槽还不存在时注册，条目丢失，对话框永远弹不出来。
       * 宿主自己的 ui-workspace 注册同一层时也是这个写法。
       */
      try {
        ctx.slots.inject('shell.overlay', function () {
          return ctx.slots.register({
            name: 'shell.overlay',
            id: NS + '.confirm',
            inject: function () { return { hooks: { request: pending } } }
          }, makeDialogHost(L, close, remove, settle, pending))
        })
      } catch (error) { report(ctx, '对话框注册', error) }

    }

    exports.apply = apply
    /*
     * 客户端插件声明的 `inject` 是「本页面的客户端服务」，不是 Host 服务名 ——
     * 两者是不同的层：Host 那一半在本文件之外的 lib/index.js 里声明 Host 服务。
     * 这里等 contextMenus 和 slots 就绪后再 apply，否则 apply 会在它们还没注册时执行，
     * `ctx.contextMenus.register` 直接抛错，菜单项也就不会出现。
     */
    exports.inject = ['contextMenus', 'slots']
    return module.exports
  }
})

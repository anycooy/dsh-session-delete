# dsh-session-delete

彻底删除当前 DSH 工作区里的一个会话：即时生效，不留残留。

[English](README.en.md)

## 入口在哪

- **会话右键菜单** — 主入口。一个危险色的菜单项，排在所有内置项之后，与它们用分隔线隔开；鼠标、键盘、触屏都能用。
- **侧栏会话行** — 内置「置顶」「归档」旁边的垃圾桶按钮。这一条动作栏只在鼠标悬停该行时显示（侧栏自己也定义了键盘 `focus-within` 规则），所以它是鼠标用户的快捷方式。

两个入口打开的是同一个确认对话框：写明是哪个会话、说明删除不可撤销，并且**勾选「不可撤销」之后删除按钮才会亮起**。

## 删除依次做什么

1. **定位** —— 会话必须在 store 里活着，或者磁盘上有落盘日志；都不是就只报告，什么都不动。
2. **先归档** —— 先带 `stopActivity` 写全局归档标记，各活动来源随之停止，归档闸门拒绝该会话之后每一步模型调用。所以中途被打断，它也无法把日志写回来。
3. **停止** —— 正在跑的 Agent 被 cancel，终端会话被关闭；最多等 `quiesceTimeoutMs` 让它进入空闲。
4. **卸载** —— 有 Agent 就走它自己的 teardown（取消 → 排空 → 关写句柄 → 脱钩）；只剩冷会话时，临时接管一个 Agent 再立刻卸载，因为 detach 闭包只被拥有会话的 Agent 持有——这是让会话离开内存的唯一公开路径。
5. **删除目录** —— 删掉持久化根下该会话自己的目录。路径由持久化后端配置的根加编码后的会话 id 拼成，并且目录里那份日志的首行必须对得上这个 id；目录之外的东西一律不碰。删完逐个复核文件已消失，并刷新父目录。
6. **清理痕迹** —— 工作区条目、投影检查点、指向该会话的定时任务、搜索索引依次清掉，最后把归档标记抹掉。
7. **复查** —— 持久化、store、Agent 注册表、目录、每个工作区的登记、投影检查点全部读回来。还剩下的写进 `residue`，在对话框里原样列出，而不是报成功。

删除成功后页面立刻重拉会话列表、并丢掉驻留的会话视图，所以侧栏那一行和已打开的标签页会当场消失，不用刷新页面。

## 目录是核对出来的，不是猜出来的

删除路径由持久化根和编码后的会话 id 拼出，然后**再核对一遍**：找到的日志首行必须写着完全相同的 id（zstd 日志只解压到够读首行）。属于别的会话的目录永远不会被碰。找不到日志时，后续记账步骤照常跑完，并报告 `already: true`。

## 接口

`POST /dsh-session-delete/sessions`，请求体 `{ "sessionId": "…" }`，返回：

```json
{ "ok": true, "report": { "sessionId": "…", "deleted": true, "already": false,
  "removedDirectory": "…", "removedFiles": ["session.v4.jsonl.zstd", "session.lock"],
  "steps": [{ "step": "erase", "ok": true, "detail": "已删除 …" }], "residue": [], "archived": false } }
```

`GET /dsh-session-delete/sessions?sessionId=…` 只描述这次删除会删掉什么，不改任何状态。

两个应答都只对本机同源开放：没有 `Host` 头返回 400；带 `sec-fetch-site: cross-site`，或 `Origin` 不是本监听者自己的源，返回 403。这里刻意没用连接服务的 `requestRejection` —— 它只为 `/api` 通道作答，而且在 Host 对外提供远程地址时，它会把加载界面的那个页面本身也 403 掉。

## 配置

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `quiesceTimeoutMs` | `15000` | 取消 Agent 后等它空闲多久，超时就记一条残留。 |

## 边界

- 只动本 Host 自己的 `sessions` 目录，而且只动你选中的那个会话的目录。
- 目录里只剩锁、没有日志时，视为已经删过：目录一并清掉，并报告 `already`。
- 删除你正在对话的那个会话，等于停掉那段对话。

## 安装

从 GitHub 直接装进某个 profile（把 `desktop` 换成你自己的 profile 名）：

```bash
cd ~/.dsh/profiles/desktop
pnpm add github:anycooy/dsh-session-delete
```

然后把包名加进该 profile `package.json` 的 `dsh.profile.bundles` 末尾：

```json
"bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-session-delete"]
```

或者用插件市场 / `plugin_manager` 安装，效果一样。

## 生效

- 装好后需要**重启 DeepSeek Harness**：Web 端的插件表只在启动时组合一次，运行中途装上的插件不会进入当前页面。
- 本机已验证：`POST` 删除真实 zstd 会话日志目录、幂等重放、跨站与外源 Origin 拦截、含运行中 Agent 的停止→卸载→删除顺序，以及真实 profile 中其余会话目录不受影响。
- 端到端实测九步全部通过、`residue` 为空，删除后磁盘目录、工作区登记、归档标记、投影检查点四处均已清空。
- 未验证：真实浏览器里的视觉呈现（没有浏览器控制时无法核对）。

# dsh-session-delete

Permanently deletes one Session of the running DSH workspace: live, with no leftovers.

[中文说明](README.md)

## Where it appears

- **Session right-click menu** — the primary entry. A danger-tier item after all the built-in actions, separated from them by a rule; works with mouse, keyboard and touch.
- **Sidebar session row** — a trash button beside the built-in pin and archive buttons. That strip is revealed only while the row is hovered (the sidebar also defines a keyboard `focus-within` rule), so it is the pointer user's shortcut.

Both entries open the same confirmation dialog: it names the Session, says the deletion cannot be undone, and **keeps the delete button disabled until you tick "no undo"**.

## What a deletion does, in order

1. **Resolve** — the Session must be live in the store or have a stored log on disk. Otherwise nothing is touched and the run just reports that.
2. **Archive first** — the global archived flag is written with `stopActivity`, so every activity provider stops and the archive gate refuses every later model step. A run interrupted half way therefore cannot let the Session write its log back.
3. **Stop** — a running Agent is cancelled and its terminal sessions are closed; the run waits up to `quiesceTimeoutMs` for it to go idle.
4. **Unload** — a live Agent runs its own teardown (cancel → drain → close the write handle → detach); when only a cold Session is left, a temporary Agent is resumed and disposed at once, because the detach closure is held only by the Agent that owns the Session — that is the one public path out of the store.
5. **Erase the directory** — the Session's own directory under the persistence root is removed. The path is built from the persistence backend's configured root plus the encoded Session id, and the log inside must carry that exact id in its first row; nothing outside that directory is ever touched. Every file is then verified gone and the parent directory is flushed.
6. **Purge traces** — workspace account, projection checkpoint, scheduled deliveries aimed at the Session and the search index are cleared, then the archive flag is written back off.
7. **Verify** — persistence, the store, the Agent registry, the directory, every Workspace account and the projection checkpoint are read back. Anything still present is returned as `residue` and listed verbatim in the dialog instead of being reported as success.

After a successful deletion the page reopens the Session list and drops the resident Session view, so the row and any open tab disappear at once — no page reload needed.

## Discovery is verified, not guessed

The removal path is built from the persistence root and the encoded Session id, and then **checked again**: the log found there must carry exactly that id in its first row (a zstd log is decompressed just far enough to read it). A directory belonging to another Session is never touched. When no log is found, the bookkeeping steps still run to completion and the run reports `already: true`.

## Endpoint

`POST /dsh-session-delete/sessions` with `{ "sessionId": "…" }` deletes and answers:

```json
{ "ok": true, "report": { "sessionId": "…", "deleted": true, "already": false,
  "removedDirectory": "…", "removedFiles": ["session.v4.jsonl.zstd", "session.lock"],
  "steps": [{ "step": "erase", "ok": true, "detail": "…" }], "residue": [], "archived": false } }
```

`GET /dsh-session-delete/sessions?sessionId=…` describes what a deletion would remove without changing anything.

Both answers are same-origin only: a missing `Host` header is refused with 400, and a `sec-fetch-site: cross-site` marker or an `Origin` other than this listener's own authority with 403. The connection service's own `requestRejection` is deliberately not used — it decides only for the `/api` channel, and it refuses the very page that loaded the UI when the Host serves a remote authority.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `quiesceTimeoutMs` | `15000` | How long to wait for a cancelled Agent to reach idle before recording a residue. |

## Scope

- Only this Host's own `sessions` directory is touched, and only the directory of the Session you picked.
- A directory holding only a lock and no log is treated as already erased: the directory is cleaned up and the run reports `already`.
- Deleting the Session you are talking in stops that conversation.

## Install

Install straight from GitHub into a profile (swap `desktop` for your profile name):

```bash
cd ~/.dsh/profiles/desktop
pnpm add github:anycooy/dsh-session-delete
```

Then add the package name to the end of `dsh.profile.bundles` in that profile's `package.json`:

```json
"bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-session-delete"]
```

Installing through the plugin market or `plugin_manager` works the same way.

## Activation

- After installing, **restart DeepSeek Harness**: the Web plugin table is composed once at startup, and a plugin installed mid-run does not reach the current page.
- Verified on this machine: `POST` deleting a real zstd Session log directory, idempotent replay, cross-site and foreign-`Origin` rejection, the stop → unload → erase order with a running Agent, and that every other Session directory in the real profile is untouched.
- End-to-end run: all nine steps passed with an empty `residue`; after deletion the log directory, workspace entry, archive flag and projection checkpoint were all empty.
- Not verified: the rendered appearance in a real browser (no browser control was available).

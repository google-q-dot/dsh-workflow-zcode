# dsh-workflow-zcode

[English](#english) | [中文](#中文)

---

## English

A DeepSeek Harness (DSH) plugin that runs **ZCode `.dwf.ts` dynamic workflows**: a TypeScript orchestration script fans work out across named, persistent subagents, executes workspace commands inside the host's sandboxed subprocess service, and records every run in a local SQLite journal. Runs are **background-first**: the tool returns a run id, and the parent session is woken when the run settles or a subagent needs a decision. The plugin also ships a ZCode-style sidebar panel for observing, answering and controlling runs.

### What it actually does

- **Compiles and type-checks workflows.** A `.dwf.ts` file (body + optional front matter declaring arguments) is compiled against a virtual facade, type-checked with TypeScript, and lowered into host calls before execution.
- **Persistent named actors.** `agent(name, persona)` creates a named subagent whose session survives later asks, so context accumulates. `await actor.ask<T>(text)` returns schema-validated JSON when `T` is a local interface.
- **Sandboxed execution.** The workflow body runs in a separate child process with a `node:vm` scope. Workspace helpers (`world.run`, `files.*`, `git.*`) are read-oriented and go through the host's subprocess/sandbox services; the plugin does not spawn a shell on its own.
- **Durable journal.** Runs, actors, nodes, artifacts and events are stored in SQLite at `~/.dsh/zcode-workflow/runs.db` (configurable). A failed or cancelled run can be resumed: completed nodes replay from the journal without another model call, and recorded subagent sessions are reattached.
- **Real concurrency control.** `maxConcurrency` caps simultaneous subagent turns (default 13); `maxTotalAgents` caps the lifetime number of subagents (default 200). Both are per run and can be changed from the panel.
- **Pre-execution confirmation gate.** When `confirmExecution` is `'ask'` (default) and the Host exposes `userQuestions`, compiling/resuming a workflow previews phases, actors, commands and source before asking to: allow once, allow all workflows in the current session, decline, or submit revision feedback (persisted per session in SQLite and revocable from the sidebar panel). A second question selects the subagent model for this run: the current setting, follow-the-session, a route from the Host's model catalog, or a typed `provider/model`. An invalid route or a declined/revised answer leaves the journal untouched.
- **Optional subagent model.** `subagentModel` follows the calling session by default, or pins a `provider/model`.
- **Session lifecycle.** Each released actor session is archived by default once its handle is disposed, so a long-running workflow does not leave `sess_dwf-*` sessions in the list. `actor.close()` releases one role early; `reuse_subagents: true` may continue a *named* actor from a settled run in the same calling session. `zcodeWorkflow.archiveSettledSubagents({ sessionId, dryRun })` previews or archives leftover actor sessions of settled runs.
- **Background-first runs (0.2.8).** `run_zcode_workflow` and `resume_zcode_workflow` start an attempt and return immediately by default (`wait: false`). The parent session is woken when the attempt settles; pass `wait: true` to block the tool call until it settles.
- **Explicit cancellation and parent questions (0.2.8).** Stop a live run with `cancel_zcode_workflow` or the panel; stopping the parent *turn* does not cancel a background run. A subagent can call its own `ask_parent_session` tool and wait for the parent, which answers through `reply_zcode_workflow` or the panel.
- **Bulk cleanup of finished runs (0.2.4).** `pruneRuns` reclaims old finished runs — journal rows and artifact snapshots — while never touching a run that is still live. It reports by default and deletes only when asked.

### Version boundary in this checkout

The private package manifest in this checkout (`private: true`, exact name in `package.json`) is **version 0.2.8**. The Cordis service contract it publishes is still named **`version` 0.2.4** (`ZCODE_SERVICE_VERSION`): the background/question/cancellation work did not rename or bump that contract string. Consumers should feature-detect newer members (notably `replyQuestion`) instead of inferring them from the version. Nothing in this document asserts that version 0.2.8 — or the feature set below — has been published to a registry or installed successfully anywhere.

### What's new in 0.2.8

- **Default background execution.** `run_zcode_workflow` / `resume_zcode_workflow` take a `wait` boolean, default `false`: the call acknowledges the started attempt with a run id and returns. `wait: true` keeps the previous synchronous behaviour.
- **Settlement wakeup.** A background attempt wakes its parent session once per attempt when it reaches a terminal state; the notice carries status, duration, an error/result preview and up to five artifact labels. A resumed attempt is a new attempt and notifies again.
- **Explicit cancellation only.** `cancel_zcode_workflow({ run_id })`, the panel's **停止运行**, and `zcodeWorkflow.cancelRun` stop a run. Stopping the parent turn (the tool step) does not cancel a background attempt; stopping or archiving the parent *session* does.
- **Parent questions.** A subagent gets an `ask_parent_session` tool during its own turn. The parent answers either through the `reply_zcode_workflow` tool or in the workflow panel; the subagent's call resolves with the answer or a typed error.
- **`questionDelivery`.** New config key: `'followup'` (default) or `'steer'`, selecting the inbox used for the question wake. Settlement notices are always follow-ups.
- **Crash convergence.** On load the journal settles this host's interrupted `pending`/`running` runs as `failed` with code `host_restart`, cancels their pending questions, and leaves runs owned by another live host process alone.

### Tools

| Tool | Purpose |
| --- | --- |
| `run_zcode_workflow` | Run a workflow from an inline `script` or a saved `path`. Supports `args`, `name`, `max_total_agents`, `max_concurrency`, `subagent_model`, `reuse_subagents`, `dry_run` and `wait` (default `false` = background). |
| `list_zcode_workflows` | List `.dwf.ts` files visible from the session (project `.zcode/workflows` and the global ZCode workflow directory), with their declared arguments. |
| `resume_zcode_workflow` | Resume a failed or cancelled run, reusing completed nodes and recorded subagent sessions. Also takes `wait` (default `false`). |
| `reply_zcode_workflow` | Answer a pending `ask_parent_session` question: `{ run_id, request_id, answer }`. Only the run's parent session may answer, and only while the run is live. |
| `cancel_zcode_workflow` | Stop a live run owned by the calling session: `{ run_id }`. Pending questions of that run are cancelled. |

### Background runs, cancellation and parent questions

#### `wait`: background by default, synchronous on request

Both `run_zcode_workflow` and `resume_zcode_workflow` take a **`wait`** boolean:

- **`wait: false` (default).** The attempt is started and the tool returns an acknowledgement — `{ runId, status: 'running', background: true, workflow, phases, actors, message }` (a resume also adds `resumed: true`). It is an acknowledgement that the attempt started, not a claim that it will succeed. Do not poll it: the parent session is woken when the attempt settles or a subagent asks a question.
- **`wait: true`.** The tool call blocks until this attempt settles and returns the normal run envelope (status, value, reports, artifacts, or the error). Only this mode is coupled to the caller's cancellation: stopping the turn aborts the foreground attempt.

The confirmation gate still runs before a background attempt is acknowledged, so a declined or revised card starts nothing. `dry_run` returns the compile report and never starts a run, whatever `wait` says.

#### Stopping work: three distinct events

1. **Stopping the parent turn** (interrupting the assistant step/tool call) cancels a foreground `wait: true` attempt, but **does not cancel a background attempt**. The background attempt is no longer owned by that tool step.
2. **Stopping the run** is explicit: `cancel_zcode_workflow({ run_id })` from the model, **停止运行** in the panel, or `zcodeWorkflow.cancelRun({ runId, sessionId })` from another plugin. The run settles as `cancelled`; pending questions of that run are cancelled and their subagents are released.
3. **Stopping or archiving the owning session** stops the runs it started, because their subagent sessions hold write locks. While a background run is live it also reports itself as session activity, so an archive cannot silently drop it. A parent-session stop suppresses the settlement wakeup; a run cancelled through the tool or the panel still settles and keeps its trace.

The panel and journal remain authoritative for what actually happened; the background acknowledgement is only the starting point.

#### Parent questions: `ask_parent_session` and two reply channels

During its own turn, a subagent has a host tool **`ask_parent_session`** with:

```json
{ "question": "string (required)", "context": "string (optional)", "options": ["string (optional)"] }
```

It blocks until the parent answers, the question is cancelled, or the run ends, and returns either `{ ok: true, requestId, answer, answeredBy }` or `{ ok: false, error: { code, message } }`. The actor identity and child session are supplied by the host, not by the tool arguments, so one subagent cannot impersonate another. `options` are advisory; the parent may answer freely.

`ask_parent_session` belongs to the subagent's agent session. It is **not** a workflow-script global: a `.dwf.ts` body cannot call it, and the facade does not declare it. A script that needs a decision asks the subagent to obtain it (for example in the `ask` instructions), and the subagent decides whether to call the tool.

A question can be answered through either of two channels:

- **The parent model**, with `reply_zcode_workflow({ run_id, request_id, answer })`; the answer is recorded as `answeredBy: 'parent-model'`. The wake notice tells the parent to reply directly when the answer is already clear from session context, or ask the user first when a human decision is needed.
- **The workflow panel**, where the pending question appears as a card with the question, context, options and a reply box; the answer is recorded as `answeredBy: 'user'`.

Both channels address the same pending request. Only the session that owns the run may answer, and only while the run is live; a second or late answer is refused. By default, a question that is not answered within **30 minutes** (`questionTimeoutMs`, set to `0` to disable) is cancelled as `timed_out`, so the subagent never waits forever.

`questionDelivery` selects how the parent is woken for a question:

- **`'followup'` (default).** The wake is queued after the parent's current turn, so it never interrupts work in progress.
- **`'steer'`.** The wake is injected at the parent's next step, but only when the parent is running; an idle parent still receives a follow-up. Settlement notices are always follow-ups, never steers.

A parent that is archived is never woken and is never unarchived just to be notified. A parent that was stopped, or a host that unloaded the plugin, is not woken again for that run. If the parent cannot be resolved at all, the question's wake is refused and the question is cancelled; the subagent receives that error in its tool result.

#### Settlement notices

A background attempt (fresh or resumed) wakes its parent **once per attempt** when it reaches a terminal state. The notice names the run, status, duration, an error/result preview, and up to five artifact labels (the unlisted remainder is counted). It is delivered as a user-role `zcode-workflow` notice, not as a fabricated tool result, and the message is bounded (2000 characters). A duplicate settlement does not send a second notice; a resume is a new attempt and notifies again. Background attempts are observed internally, so a failure never becomes an unhandled rejection that takes the host down.

#### Host restart and crash convergence

A background attempt lives in the host process. When the plugin loads its journal, it closes out work a previous process left behind:

- this host's interrupted `pending`/`running` runs are settled as **`failed`** with code **`host_restart`**, their running nodes fail, a `run-settled` event is appended, and their pending questions are cancelled (`run_settled`);
- runs owned by another **live** host process (verified through the run lease) are left alone;
- stale actor-session and run leases are released, so cleanup and a later resume cannot be blocked by a process that no longer exists.

Such a run appears in the panel as failed; it is not automatically resumed, and the crash itself does not produce a settlement wakeup. Resume it explicitly with `resume_zcode_workflow`; completed nodes replay from the journal and recorded actor sessions are reattached.

### Service contract (for other plugins)

The plugin registers a Cordis service named **`zcodeWorkflow`** (`version` 0.2.4, while the package itself is 0.2.8). It is an optional capability, not a dependency for the plugin itself: the sidebar, journal and tools work without any consumer. Other plugins (notably `dsh-mcp-bridge`) discover it with `ctx.get('zcodeWorkflow')` and never import this package. Because the contract string did not move with the package, feature-detect later members such as `replyQuestion` rather than comparing versions.

| Method | Purpose |
| --- | --- |
| `listRuns({ sessionId?, cwd?, status?, limit? })` | Compact run rows (status, phase, node counts, spent tokens), scoped when a session or cwd is given. |
| `getRun({ runId, sessionId, includeScript?, includeTrace?, maxNodes?, maxEvents? })` | One run's phase, bounded nodes, actors (with subagent `sessionId`), artifact metadata, error. Script/trace are opt-in. |
| `progress({ sessionId, limit? })` | Compact active runs for `dsh_wait_session` / `dsh_get_session` summaries. |
| `cancelRun({ runId, sessionId })` | Abort exactly one live run; the parent session is untouched. |
| `replyQuestion({ runId, requestId, sessionId, answer, answeredBy? })` | Answer one pending parent question. Only the run's parent session may answer; `answeredBy` is `'parent-model'` (default) or `'user'`. Failures use stable `WORKFLOW_*` codes (`WORKFLOW_QUESTION_*`, `WORKFLOW_FORBIDDEN`, `WORKFLOW_BAD_REQUEST`, `WORKFLOW_NOT_RUNNING`, …). |
| `resumeRun({ runId, sessionId, allowRehydrate?, maxConcurrency?, subagentModel? })` | Resume a failed/cancelled run (reuses journal nodes and actor sessions). |
| `configureRun({ runId, sessionId, maxConcurrency?, subagentModel? })` | Update plan/caps. **Never starts, stops, or replays a run.** A pending/running run is updated in place and its live handle applies the new window/model; completed runs are immutable. |
| `deleteRun({ runId, sessionId })` | Remove one settled run and its journal rows. |
| `pruneRuns({ dryRun?, olderThanMs?, statuses?, maxDelete?, sessionId? })` | Bulk-remove old finished runs (journal rows + artifact snapshots). See below. |
| `archiveSettledSubagents({ runId?, sessionId, dryRun? })` | Preview or archive leftover `sess_dwf-*` sessions of a settled run, or every settled run in one session. Never touches a live run. |
| `getSessionPolicy({ sessionId })` / `setSessionPolicy({ sessionId, autoApprove })` | Read/write the workflow auto-execution policy. |

All control methods require the owning `sessionId`; a run whose `parentSessionId` differs answers `WORKFLOW_FORBIDDEN`. Failures carry a stable `WORKFLOW_*` code. The service is unregistered automatically when the plugin fiber unloads.

#### `pruneRuns` — reclaiming old finished runs (0.2.4)

A workflow journal only grows: every run keeps its script, node rows, trace and published artifacts forever. On a machine that runs workflows daily that becomes gigabytes under `~/.dsh/zcode-workflow` with no way to reclaim them. `pruneRuns` is the reclaim, and it is deliberately conservative.

```js
const { dryRun, matchedCount, deletedCount, skippedActiveCount, runs, freedBytes } =
  await zcodeWorkflow.pruneRuns({ dryRun: true, olderThanMs: 30 * 24 * 3600 * 1000 })
```

| Option | Default | Meaning |
| --- | --- | --- |
| `dryRun` | `true` | Report what *would* be removed; delete nothing. Set `false` to actually remove. |
| `olderThanMs` | — | Only runs whose terminal-state time is older than this many milliseconds. |
| `statuses` | all finished | Only these statuses. A non-terminal status is **rejected**, never silently ignored. |
| `maxDelete` | no cap | Maximum number of runs one call may remove. |
| `sessionId` | all sessions | Only runs owned by this session. |

The response is `{ dryRun, matchedCount, deletedCount, skippedActiveCount, runs, skippedRuns?, freedBytes? }`. Each entry of `runs` is `{ runId, status, sessionId, createdAt, updatedAt, spentTokens, artifactBytes, deleted? }`.

Safety rules, in order of importance:

1. **Only finished runs are removed.** `pending` and `running` runs are skipped and counted in `skippedActiveCount` — they are somebody's live work. A run the host still holds an open controller for is skipped even if its row says `completed`.
2. **The default call deletes nothing.** `dryRun` defaults to `true`.
3. **A caller cannot widen the scope by accident.** `statuses` naming a non-terminal status raises `WORKFLOW_BAD_REQUEST` instead of being silently dropped.
4. **Deletion is bounded and deterministic.** `maxDelete` caps the count, and the oldest runs go first.
5. **Disk cleanup happens before the row is deleted.** If a run's snapshot directory cannot be removed — because the path cannot be proved to be inside the artifact root, or because the disk refused — the journal row is *kept*, so the run stays visible and the cleanup can be retried instead of leaving orphaned bytes behind.
6. **Nothing outside the artifact root is ever deleted.** A run's snapshots live in exactly one directory, `<artifact root>/<sanitised run id>`. Before removal, both the root and the target are resolved through their symlinks and the target must be *strictly inside* the root.

`olderThanMs` is measured against the run's terminal-state time (`updatedAt`), not its creation time.

### Sidebar panel

The plugin registers a right-column **工作流 (Workflow)** tab and a sidebar entry. The panel shows the live run trace: phases and nodes, subagent roster, token usage, artifacts, and run lineage. It supports:

- session / working-directory / all scope filtering (session scope by default);
- `⚙ 配置` to change `maxConcurrency` and the subagent model — a live run is reconfigured in place (same run id; running turns finish normally, queued turns use the new window);
- `↻ 续跑` for failed or cancelled runs (the panel starts the resume and keeps polling its own projection; it does not wait for the model);
- `■ 停止运行` for a live run — the same explicit cancellation path as `cancel_zcode_workflow`;
- **子代理提问** cards: pending `ask_parent_session` questions with context, optional candidate answers and a reply box; answering there records `answeredBy: 'user'`;
- opening a subagent's own transcript (when the host exposes session navigation).

The browser half registers only sidebar slots and reads run projections over the plugin's panel routes. It does not register or invoke agent tools, and it cannot install, publish, upgrade or otherwise modify the plugin. Everything it displays has already been written to the journal by the host half.

### Requirements

- **Node.js >= 22** (`node:sqlite` is used for the journal).
- DeepSeek Harness **>= 0.2.1-rc.2 < 0.3.0**.
- **Required host services:** `tools`, `agents`, `subagents`, `sandbox`, `sandboxPolicy`, `subprocess`. If one of these is missing, the plugin stays inactive instead of half-working.
- The browser half needs the sidebar slot services (`slots`, and `sidebarRightTabs` for the right-column tab type). Without them the panel does not mount; the host tools, journal and service still work.
- No other plugin is required. `zcodeWorkflow` is provided for consumers; `@local/dsh-mcp-bridge` may consume it when both are installed.

Optional services are read defensively. What degrades without each:

| Service | Behaviour when absent |
| --- | --- |
| `userQuestions` | The confirmation gate is skipped (`scope: 'no-service'`): with `confirmExecution: 'ask'` the run starts without showing a card. |
| `workspaceRegistry` | Auto-archiving a released actor session is a safe no-op. There is no archive set to consult, so an archived parent cannot be detected and wakeups resolve the parent normally (live Agent, or `sessionController` when present). Nothing is ever unarchived just to notify it. |
| `sessionController` | Only an already-live parent can be woken. A cold parent cannot be resolved: a question's wake is refused and the question is cancelled, and a settlement notice is skipped. |
| `sessionQuery` | The panel cannot open an archived subagent's transcript. |
| `connection` | The panel routes (`runs`, `run`, `cancel`, `reply`, …) are not registered, so the panel cannot list, cancel or answer anything. |
| `llm` | The confirmation card cannot list the host's model catalog; a manually typed `provider/model` still works. |
| `sessions` | A wake notice is still admitted to the parent inbox, but no durability flush is performed (the delivery reports a flush warning). |
| `workingDirectory` | The run falls back to the host process working directory. |

### Install

```sh
dsh plugin add dsh-workflow-zcode
```

This installs from the registry. The private package in this checkout is version 0.2.8 (name per `package.json`); a local profile links that checkout instead (a `link:` dependency in the profile's package manifest). The registry release is a separate artifact and may be older than this checkout — this README does not claim that the 0.2.8 feature set has been published, nor that any particular install has been verified.

After DSH loads the host bundle and the client module, open **工作流 (Workflow)** in the right column or the sidebar entry. A newly installed or updated bundle needs a reload/restart: the browser half only mounts the panel, so it cannot make a new host registration take effect on its own.

### Configuration

All keys are optional; the defaults are shown.

```yaml
runToolName: run_zcode_workflow
listToolName: list_zcode_workflows
resumeToolName: resume_zcode_workflow
replyToolName: reply_zcode_workflow
cancelToolName: cancel_zcode_workflow
typeCheck: true
confirmExecution: 'ask'    # 'ask' | 'never'
maxTotalAgents: 200
maxConcurrency: 13
subagentModel: ''           # '' or 'session' follows the calling session
autoArchiveSubagents: true  # archive each released actor session by default
reuseSubagents: false       # opt-in: reuse a named actor from a settled run
questionDelivery: 'followup' # 'followup' (default) | 'steer'
journalFile: ''             # '' -> ~/.dsh/zcode-workflow/runs.db
globalWorkflowDir: ''       # '' -> ~/.zcode/workflows
projectWorkflowDir: ''      # '' -> .zcode/workflows
snapshotDir: ''             # '' -> <the journal's directory>/artifacts
```

`questionDelivery` only affects how the *question* wake reaches the parent: `'followup'` queues it after the current turn, `'steer'` interjects at the next step when the parent is running. Values other than `'steer'` fall back to `'followup'`. Settlement notices are always follow-ups.

`wait` is a per-call tool parameter, not a config key. Tool names are configurable, but the wake notice names the reply tool it was configured with; renaming only one side is a configuration error, not a compatibility feature.

`snapshotDir` is where a run's published artifacts are copied. It is also the **deletion boundary** for `pruneRuns`: nothing outside it is ever removed. Leaving it empty keeps it next to the journal file, which is the default `~/.dsh/zcode-workflow/artifacts`.

### Privacy

The plugin writes only to its local journal (and optionally the configured snapshot directory). It contains no telemetry and makes no network requests of its own; model traffic goes through DSH's Agent service.

### Development

```sh
node --test test/*.test.mjs
node scripts/prepare-publish.mjs --name dsh-workflow-zcode \
  --repository https://github.com/google-q-dot/dsh-workflow-zcode --pack
```

### License

MIT © qiaozhao

---

## 中文

这是一个 DeepSeek Harness（DSH）插件，用来运行 **ZCode 的 `.dwf.ts` 动态工作流**：TypeScript 编排脚本把任务分发给具名、可续聊的多个子代理，通过宿主的沙箱子进程服务执行工作区命令，并把每次运行记录到本地 SQLite 运行日志。运行默认在**后台**启动：工具先返回 run id，父会话在运行结算或子代理需要决策时被唤醒。插件同时提供 ZCode 风格的右侧栏面板，用于观察、回复和控制运行。

### 实际能力

- **编译与类型检查**：`.dwf.ts`（脚本正文 + 可选 front matter 声明参数）会针对虚拟 facade 编译、用 TypeScript 做类型检查，再降级为宿主调用后执行。
- **持久具名 Actor**：`agent(name, persona)` 创建具名子代理，会话会持续保留，后续 `ask` 能继承上下文；`await actor.ask<T>(text)` 在 `T` 为本地 interface 时返回经 JSON Schema 校验的对象。
- **沙箱执行**：工作流正文在独立子进程 + `node:vm` 作用域中运行；`world.run`、`files.*`、`git.*` 等只读/受限能力通过宿主的 subprocess 与 sandbox 服务执行，插件自身不另起 shell。
- **持久运行日志**：run、actor、node、artifact 与事件写入 SQLite（默认 `~/.dsh/zcode-workflow/runs.db`，可配置）。失败或取消的运行可以续跑：已完成的节点直接从日志回放、不再调用模型，记录过的子代理会话会被重新接上。
- **真实并发控制**：`maxConcurrency` 限制同时进行的子代理轮次（默认 13）；`maxTotalAgents` 限制整个 run 创建的代理总数（默认 200）。两者都是 per-run 设置，并可在面板中修改。
- **执行前确认门禁**：默认 `confirmExecution: 'ask'` 且宿主提供 `userQuestions` 服务时，编译/续跑前会先展示阶段、子代理、命令、参数与源码预览，供用户选择「允许这一次」「允许本 Session 自动执行」「拒绝执行」或「填写修改意见退回重写」（会话级自动执行持久化于 SQLite，并可在右侧栏面板一键关闭）。同一张卡片的第二个问题用于选择本次运行的子代理模型：当前设置、跟随会话、宿主机模型目录中的路由，或直接输入 `provider/model`。模型非法或选择拒绝/改写时，journal 不会被改动。
- **可选子代理模型**：默认跟随发起会话的模型，也可以固定为某个 `provider/model`。
- **会话生命周期**：actor 释放并完成 `handle.dispose()` 后默认自动归档其 `sess_dwf-*` 会话，长工作流不会把子代理会话留在列表里。`actor.close()` 可在阶段结束时提前释放某个角色；`reuse_subagents: true` 可按名字与 persona 复用同一调用会话下最近已结算 run 的具名 actor。`zcodeWorkflow.archiveSettledSubagents({ sessionId, dryRun })` 可预览或清理已结算 run 遗留的 actor 会话。
- **默认后台运行（0.2.8）**：`run_zcode_workflow` 与 `resume_zcode_workflow` 默认启动一次尝试后立即返回（`wait: false`）；运行结算时唤醒父会话。传 `wait: true` 才会阻塞到本次尝试结算。
- **显式取消与子代理提问（0.2.8）**：用 `cancel_zcode_workflow` 或面板停止活动中的 run；停下父会话的**当前回合**不会取消后台运行。子代理可以在自己的回合里调用 `ask_parent_session` 等待父会话，父会话通过 `reply_zcode_workflow` 或面板回复。
- **批量清理已结束的运行（0.2.4）**：`pruneRuns` 可回收旧的已结束运行（journal 行与产物快照），且绝不碰还在进行中的运行。默认只报告不删除，需要显式要求才真正执行。

### 本源码包的版本边界

本 checkout 的私有包清单（`private: true`，包名以 `package.json` 为准）版本是 **0.2.8**。它注册的 Cordis 服务契约版本字符串仍是 **`0.2.4`**（`ZCODE_SERVICE_VERSION`）：后台运行、子代理提问与取消这批工作没有重命名或提升该契约字符串。消费方应探测具体成员（尤其 `replyQuestion`），而不是从版本号推断能力。本文不声称 0.2.8 或下文这批能力已经发布到任何 registry，也不声称任何一次安装已经验证成功。

### 0.2.8 更新内容

- **默认后台执行。** `run_zcode_workflow` / `resume_zcode_workflow` 新增 `wait` 布尔参数，默认 `false`：调用确认尝试已启动并返回 run id。`wait: true` 保持原来的同步行为。
- **结算唤醒。** 后台尝试每次结算唤醒父会话一次；通知包含状态、耗时、错误/结果摘要以及至多 5 个产物标签。续跑是一次新的尝试，会再次通知。
- **只有显式取消才停。** `cancel_zcode_workflow({ run_id })`、面板的 **停止运行** 与 `zcodeWorkflow.cancelRun` 会停止 run；停下父会话当前回合（工具调用）不会取消后台尝试，停止或归档父**会话**才会。
- **子代理提问。** 子代理在自己的回合里拥有 `ask_parent_session` 工具；父会话可用 `reply_zcode_workflow` 工具或工作流面板回答，子代理的调用会以答案或类型化错误返回。
- **`questionDelivery`。** 新配置项：`'followup'`（默认）或 `'steer'`，选择问题唤醒使用的收件箱；结算通知始终是 follow-up。
- **崩溃收敛。** 插件加载时会把本宿主遗留的 `pending`/`running` 运行结算为 `failed`（错误码 `host_restart`），取消其 pending 问题，并保留另一个仍存活的宿主进程所拥有的运行。

### 工具

| 工具 | 用途 |
| --- | --- |
| `run_zcode_workflow` | 用内联 `script` 或已保存的 `path` 运行工作流；支持 `args`、`name`、`max_total_agents`、`max_concurrency`、`subagent_model`、`reuse_subagents`、`dry_run` 与 `wait`（默认 `false`，即后台）。 |
| `list_zcode_workflows` | 列出当前会话可见的 `.dwf.ts`（项目 `.zcode/workflows` 与全局 ZCode 工作流目录），并返回声明的参数。 |
| `resume_zcode_workflow` | 续跑失败或取消的运行，复用已完成节点与已记录的子代理会话；同样接受 `wait`（默认 `false`）。 |
| `reply_zcode_workflow` | 回答 `ask_parent_session` 的 pending 问题：`{ run_id, request_id, answer }`。只有 run 的父会话能回答，且 run 必须仍在运行。 |
| `cancel_zcode_workflow` | 停止当前会话拥有的活动 run：`{ run_id }`；该 run 的 pending 问题一并取消。 |

### 后台运行、取消与子代理提问

#### `wait`：默认后台，显式同步

`run_zcode_workflow` 与 `resume_zcode_workflow` 都接受 **`wait`** 布尔参数：

- **`wait: false`（默认）**：启动尝试后立即返回确认 —— `{ runId, status: 'running', background: true, workflow, phases, actors, message }`（续跑另有 `resumed: true`）。这是「已启动」的回执，不是「会成功」的承诺。不要轮询：运行结算或子代理提问时，父会话会被唤醒。
- **`wait: true`**：工具调用阻塞到本次尝试结算，返回常规结果封套（状态、value、reports、artifacts，或错误）。只有这个模式与调用方取消耦合：停止回合会中止前台尝试。

确认门禁仍然在后台尝试启动之前执行，所以被拒绝或被退回修改的卡片不会启动任何东西。`dry_run` 只返回编译报告、绝不启动运行，与 `wait` 无关。

#### 停止工作的三种不同事件

1. **停止父会话当前回合**（中断助手步骤/工具调用）会取消前台 `wait: true` 尝试，但**不会取消后台尝试** —— 后台尝试已不再属于那个工具步骤。
2. **停止 run** 是显式的：模型调用 `cancel_zcode_workflow({ run_id })`、面板的 **停止运行**，或其他插件调用 `zcodeWorkflow.cancelRun({ runId, sessionId })`。run 结算为 `cancelled`；该 run 的 pending 问题被取消，等待中的子代理被释放。
3. **停止或归档所属会话**会停止它启动的 run，因为子代理会话持有写锁；后台 run 存活期间也会作为会话活动上报，归档不能悄悄丢掉它。父会话被停止会抑制结算唤醒；通过工具或面板取消的 run 仍会结算并保留轨迹。

面板与 journal 始终是「实际发生了什么」的权威；后台回执只是起点。

#### 子代理提问：`ask_parent_session` 与两条回复通道

子代理在自己的回合里拥有宿主工具 **`ask_parent_session`**：

```json
{ "question": "string（必填）", "context": "string（可选）", "options": ["string（可选）"] }
```

它阻塞到父会话回答、问题被取消或 run 结束，返回 `{ ok: true, requestId, answer, answeredBy }` 或 `{ ok: false, error: { code, message } }`。actor 身份与子会话由宿主注入、不由工具参数提供，所以一个子代理无法冒充另一个；`options` 只是候选答案，父会话可以自由作答。

`ask_parent_session` 属于子代理的 agent 会话，**不是 workflow 脚本的全局函数**：`.dwf.ts` 正文无法直接调用它，facade 也不声明它。脚本需要决策时，应在 `ask` 的指令里让子代理自行决定是否提问。

问题有两条回复通道：

- **父会话模型**：调用 `reply_zcode_workflow({ run_id, request_id, answer })`，答案记为 `answeredBy: 'parent-model'`。唤醒通知会提示父模型：若当前会话上下文已有明确答案可直接回复；若需要人工拍板或缺失偏好信息，先询问用户再回复。
- **工作流面板**：pending 问题以卡片展示问题、上下文、候选答案与回复框，答案记为 `answeredBy: 'user'`。

两条通道指向同一个 pending 请求。只有拥有该 run 的父会话能回答，且 run 必须仍在运行；第二个或迟到的答案会被拒绝。默认 **30 分钟**（可通过 `questionTimeoutMs` 配置，设为 `0` 关闭超时）内无人回答的问题会以 `timed_out` 取消，子代理不会无限等待。

`questionDelivery` 决定问题唤醒如何到达父会话：

- **`'followup'`（默认）**：排在父会话当前回合之后，不打断正在进行的工作。
- **`'steer'`**：在父会话下一个步骤注入，但仅当父会话正在运行；空闲父会话仍收到 follow-up。结算通知始终是 follow-up，绝不会 steer。

已归档的父会话不会被唤醒，也不会为了通知而取消归档。父会话被停止、或宿主卸载插件时，不会为该 run 再次唤醒父会话。父会话完全无法解析时，问题的唤醒会被拒绝、问题被取消，子代理在工具结果里收到该错误。

#### 结算通知

后台尝试（新建或续跑）到达终态时，每次尝试唤醒父会话**一次**。通知包含 run、状态、耗时、错误/结果摘要以及至多 5 个产物标签（未列出的剩余数量会注明）。它以 user 角色的 `zcode-workflow` notice 形式投递，不是伪造的工具结果；正文上限 2000 字符。重复结算不会发第二条；续跑是新尝试，会再次通知。后台尝试由插件内部观察，失败不会变成未处理的 rejection 把宿主拖垮。

#### 宿主重启与崩溃收敛

后台尝试只活在宿主进程里。插件加载 journal 时会收尾上一个进程留下的工作：

- 本宿主遗留的 `pending`/`running` 运行被结算为 **`failed`**，错误码 **`host_restart`**；运行中的节点失败，追加 `run-settled` 事件，其 pending 问题被取消（`run_settled`）；
- 另一个**仍存活**宿主进程通过 run lease 拥有的运行会被保留；
- 释放过期的 actor 会话与 run lease，避免清理或后续续跑被已经不存在的进程阻塞。

这类 run 在面板里显示为 failed；不会被自动续跑，崩溃本身也不会产生结算唤醒。需要显式调用 `resume_zcode_workflow`：已完成节点从 journal 回放，记录过的 actor 会话被重新接上。

### 服务契约（供其他插件使用）

插件注册 Cordis 服务 **`zcodeWorkflow`**（`version` 0.2.4，而包本身是 0.2.8）。它是可选能力，本插件不依赖任何消费者；右侧栏、journal 与工具在没有消费者时照常工作。其他插件（如 `dsh-mcp-bridge`）通过 `ctx.get('zcodeWorkflow')` 发现它，不 import 本包。由于契约字符串没有随包版本推进，消费方应探测 `replyQuestion` 等较新成员，而不是比较版本号。方法包括 `listRuns`、`getRun`、`progress`、`cancelRun`、`replyQuestion`、`resumeRun`、`configureRun`（只改配置，绝不启动/停止/重放运行；运行中的 run 就地热更新）、`deleteRun`、`pruneRuns`、`archiveSettledSubagents`、`getSessionPolicy`/`setSessionPolicy`。控制类方法必须带所属 `sessionId`；跨会话返回 `WORKFLOW_FORBIDDEN`，失败使用稳定的 `WORKFLOW_*` 错误码。插件卸载时服务自动注销。

#### `pruneRuns` —— 回收旧的已结束运行（0.2.4）

工作流 journal 只会增长：每个 run 的脚本、节点行、trace 与发布的产物都会一直留着。在每天跑工作流的机器上，`~/.dsh/zcode-workflow` 会涨到几个 GB，而且没有办法回收。`pruneRuns` 就是这个回收入口，它的策略刻意保守。

```js
const { dryRun, matchedCount, deletedCount, skippedActiveCount, runs, freedBytes } =
  await zcodeWorkflow.pruneRuns({ dryRun: true, olderThanMs: 30 * 24 * 3600 * 1000 })
```

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `dryRun` | `true` | 只报告「将会删除什么」，不动任何东西；设为 `false` 才真正删除。 |
| `olderThanMs` | — | 只处理「终态时间」早于这个毫秒数的运行。 |
| `statuses` | 全部已结束状态 | 只处理这些状态。传入非终态状态会被**拒绝**，而不是被悄悄忽略。 |
| `maxDelete` | 不限 | 单次调用最多删除多少个运行。 |
| `sessionId` | 全部会话 | 只处理属于该会话的运行。 |

返回值为 `{ dryRun, matchedCount, deletedCount, skippedActiveCount, runs, skippedRuns?, freedBytes? }`。`runs` 中每一项是 `{ runId, status, sessionId, createdAt, updatedAt, spentTokens, artifactBytes, deleted? }`。

安全规则，按重要性排序：

1. **只删已结束的运行。** `pending` 与 `running` 会被跳过并计入 `skippedActiveCount` —— 那是别人正在进行的工作。宿主仍持有活动控制器的运行即使状态是 `completed` 也会被跳过。
2. **默认调用不删除任何东西。** `dryRun` 默认 `true`。
3. **调用方无法意外扩大范围。** `statuses` 里出现非终态状态会抛 `WORKFLOW_BAD_REQUEST`，而不是被静默丢弃。
4. **删除有上限且顺序确定。** `maxDelete` 限制数量，最旧的先删。
5. **先清磁盘，再删数据库行。** 如果某个 run 的快照目录删不掉 —— 路径无法被证明在产物根目录之内，或磁盘拒绝写入 —— **journal 行会被保留**，这样运行仍然可见、清理可以重试，而不是留下没人指认的孤儿文件。
6. **产物根目录之外的文件永不删除。** 一个 run 的快照只存在于一个目录：`<产物根目录>/<净化后的 run id>`。删除前会把根目录与目标目录的符号链接一并解析，要求目标**严格位于**根目录内部。

`olderThanMs` 以运行的终态时间（`updatedAt`）为准，不是创建时间。

### 右侧栏面板

插件会注册右侧栏的 **工作流（Workflow）** 标签页与侧边栏入口。面板展示实时运行轨迹：阶段与节点、子代理花名册、token 用量、产物以及运行血缘，并支持：

- 「当前会话 / 当前目录 / 全部」作用域筛选（默认锁定当前会话）；
- `⚙ 配置` 修改 `maxConcurrency` 与子代理模型；运行中的 run 就地热更新（同一个 run id，正在跑的轮次正常结束，排队轮次使用新窗口）；
- `↻ 续跑` 失败/取消的运行（面板只负责发起并轮询自己的投影，不等待模型）；
- `■ 停止运行` 正在运行的 run —— 与 `cancel_zcode_workflow` 相同的显式取消路径；
- **子代理提问**卡片：pending 的 `ask_parent_session` 问题，带上下文、可选候选答案与回复框；在这里回答记为 `answeredBy: 'user'`；
- 在宿主提供会话导航能力时，打开某个子代理自己的对话记录。

浏览器端只注册侧边栏 slot，并通过插件面板路由读取运行投影。它不注册也不调用 agent 工具，不能安装、发布、升级或以其他方式修改插件；面板显示的一切内容都先由宿主端写入 journal。

### 环境要求

- **Node.js >= 22**（运行日志使用 `node:sqlite`）。
- DeepSeek Harness **>= 0.2.1-rc.2 < 0.3.0**。
- **必需宿主服务**：`tools`、`agents`、`subagents`、`sandbox`、`sandboxPolicy`、`subprocess`。缺少任何一个时插件保持 inactive，而不是半可用。
- 浏览器端需要侧边栏 slot 服务（`slots`，右侧栏标签页类型还需要 `sidebarRightTabs`）。缺少它们时面板不挂载，但宿主工具、journal 与服务仍照常工作。
- 不需要其他插件。`zcodeWorkflow` 是提供给消费方的能力；两者都安装时 `@local/dsh-mcp-bridge` 可以选择消费。

可选服务都按缺失处理，各自的退化行为：

| 服务 | 缺失时的行为 |
| --- | --- |
| `userQuestions` | 跳过确认门禁（`scope: 'no-service'`）：`confirmExecution: 'ask'` 时运行也会不弹卡片直接开始。 |
| `workspaceRegistry` | 释放 actor 会话时的自动归档变成安全 no-op。没有归档集合可查，已归档父会话无法被识别，唤醒按正常路径解析父会话（仍存活的 Agent，或存在时的 `sessionController`）；绝不会为了通知而取消归档。 |
| `sessionController` | 只能唤醒仍存活的父会话。冷父会话无法解析：问题的唤醒被拒绝、问题被取消，结算通知被跳过。 |
| `sessionQuery` | 面板无法打开已归档子代理的对话记录。 |
| `connection` | 面板路由（`runs`、`run`、`cancel`、`reply` 等）不会注册，面板无法列出、取消或回答任何内容。 |
| `llm` | 确认卡片无法列出宿主模型目录；仍可手填 `provider/model`。 |
| `sessions` | 唤醒消息仍会进入父会话收件箱，但不执行持久化 flush（投递结果会带 flush 警告）。 |
| `workingDirectory` | 运行回退到宿主进程的工作目录。 |

### 安装

```sh
dsh plugin add dsh-workflow-zcode
```

这是从 registry 安装。本 checkout 里的私有包版本是 0.2.8（包名以 `package.json` 为准）；本地 profile 应改为 link 这个 checkout（在 profile 的包清单里使用 `link:` 依赖）。registry 上的发布物是另一份产物，可能落后于本 checkout —— 本文不声称 0.2.8 这批能力已经发布，也不声称任何一次安装已经验证成功。

DSH 加载宿主 bundle 与客户端模块后，在右侧栏或侧边栏入口打开 **工作流（Workflow）**。新安装或更新后的 bundle 需要重新加载/重启：浏览器端只负责挂载面板，无法让新的宿主注册自行生效。

### 配置

全部可选，括号内为默认值。

```yaml
runToolName: run_zcode_workflow
listToolName: list_zcode_workflows
resumeToolName: resume_zcode_workflow
replyToolName: reply_zcode_workflow
cancelToolName: cancel_zcode_workflow
typeCheck: true
confirmExecution: 'ask'    # 'ask' | 'never'
maxTotalAgents: 200
maxConcurrency: 13
subagentModel: ''           # '' 或 'session' 表示跟随调用会话
autoArchiveSubagents: true  # 默认在 actor 释放后归档其子代理会话
reuseSubagents: false       # 可选：跨已结算 run 复用同名角色
questionDelivery: 'followup' # 'followup'（默认）| 'steer'
journalFile: ''             # '' -> ~/.dsh/zcode-workflow/runs.db
globalWorkflowDir: ''       # '' -> ~/.zcode/workflows
projectWorkflowDir: ''      # '' -> .zcode/workflows
snapshotDir: ''             # '' -> <journal 所在目录>/artifacts
```

`questionDelivery` 只影响**问题**唤醒如何到达父会话：`'followup'` 排在当前回合之后，`'steer'` 在父会话运行时于下一个步骤注入；非 `'steer'` 的值一律回退为 `'followup'`。结算通知始终是 follow-up。

`wait` 是单次工具调用参数，不是配置项。工具名可以改，但唤醒通知会使用配置的回复工具名；只改一边属于配置错误，不是兼容能力。

`snapshotDir` 是运行产物快照的存放目录，同时也是 `pruneRuns` 的**删除边界**：这个目录之外的文件永远不会被删除。留空表示与 journal 文件同目录，即默认的 `~/.dsh/zcode-workflow/artifacts`。

### 隐私

插件只写入本地运行日志（以及可选的快照目录），没有遥测，也不自行发起网络请求；模型流量通过 DSH 的 Agent 服务。

### 开发

```sh
node --test test/*.test.mjs
node scripts/prepare-publish.mjs --name dsh-workflow-zcode \
  --repository https://github.com/google-q-dot/dsh-workflow-zcode --pack
```

### 许可证

MIT © qiaozhao

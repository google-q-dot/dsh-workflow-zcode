# dsh-workflow-zcode

[English](#english) | [中文](#中文)

---

## English

A DeepSeek Harness (DSH) plugin that runs **ZCode `.dwf.ts` dynamic workflows**: a TypeScript orchestration script fans work out across named, persistent subagents, executes workspace commands inside the host's sandboxed subprocess service, and records every run in a local SQLite journal. The plugin also ships a ZCode-style sidebar panel for observing and controlling runs.

### What it actually does

- **Compiles and type-checks workflows.** A `.dwf.ts` file (body + optional front matter declaring arguments) is compiled against a virtual facade, type-checked with TypeScript, and lowered into host calls before execution.
- **Persistent named actors.** `agent(name, persona)` creates a named subagent whose session survives later asks, so context accumulates. `await actor.ask<T>(text)` returns schema-validated JSON when `T` is a local interface.
- **Sandboxed execution.** The workflow body runs in a separate child process with a `node:vm` scope. Workspace helpers (`world.run`, `files.*`, `git.*`) are read-oriented and go through the host's subprocess/sandbox services; the plugin does not spawn a shell on its own.
- **Durable journal.** Runs, actors, nodes, artifacts and events are stored in SQLite at `~/.dsh/zcode-workflow/runs.db` (configurable). A failed or cancelled run can be resumed: completed nodes replay from the journal without another model call, and recorded subagent sessions are reattached.
- **Real concurrency control.** `maxConcurrency` caps simultaneous subagent turns (default 13); `maxTotalAgents` caps the lifetime number of subagents (default 200). Both are per run and can be changed from the panel.
- **Pre-execution confirmation gate.** When `confirmExecution` is `'ask'` (default) and the Host exposes `userQuestions`, compiling/resuming a workflow previews phases, actors, commands and source before asking to: allow once, allow all workflows in the current session, decline, or submit revision feedback (persisted per session in SQLite and revocable from the sidebar panel). A second question selects the subagent model for this run: the current setting, follow-the-session, a route from the Host's model catalog, or a typed `provider/model`. An invalid route or a declined/revised answer leaves the journal untouched.
- **Optional subagent model.** `subagentModel` follows the calling session by default, or pins a `provider/model`.
- **Session lifecycle.** Each released actor session is archived by default once its handle is disposed, so a long-running workflow does not leave `sess_dwf-*` sessions in the list. `actor.close()` releases one role early; `reuse_subagents: true` may continue a *named* actor from a settled run in the same calling session. `zcodeWorkflow.archiveSettledSubagents({ sessionId, dryRun })` previews or archives leftover actor sessions of settled runs.
- **Bulk cleanup of finished runs (0.2.4).** `pruneRuns` reclaims old finished runs — journal rows and artifact snapshots — while never touching a run that is still live. It reports by default and deletes only when asked.

### What's new in 0.2.4

- **`pruneRuns` on the `zcodeWorkflow` service.** Bulk removal of old finished runs, with a `dryRun` default of `true`. See [the service contract](#prune-runs--reclaiming-old-finished-runs-024) below.
- **One artifact store, one set of path rules.** The publisher (which writes snapshots) and the pruner (which deletes them) now share `src/engine/storage.mjs`, so they cannot disagree about which directory a run owns. The publisher refuses a run id that would name a directory outside the snapshot root.
- **The service version is now `0.2.4`.** Consumers that pin the contract version should update.

### Tools

| Tool | Purpose |
| --- | --- |
| `run_zcode_workflow` | Run a workflow from an inline `script` or a saved `path`. Supports `args`, `name`, `max_total_agents`, `max_concurrency`, `subagent_model`, `reuse_subagents` and `dry_run`. |
| `list_zcode_workflows` | List `.dwf.ts` files visible from the session (project `.zcode/workflows` and the global ZCode workflow directory), with their declared arguments. |
| `resume_zcode_workflow` | Resume a failed or cancelled run, reusing completed nodes and recorded subagent sessions. |

### Service contract (for other plugins)

The plugin registers a Cordis service named **`zcodeWorkflow`** (`version` 0.2.4). It is an optional capability, not a dependency for the plugin itself: the sidebar, journal and tools work without any consumer. Other plugins (notably `dsh-mcp-bridge`) discover it with `ctx.get('zcodeWorkflow')` and never import this package.

| Method | Purpose |
| --- | --- |
| `listRuns({ sessionId?, cwd?, status?, limit? })` | Compact run rows (status, phase, node counts, spent tokens), scoped when a session or cwd is given. |
| `getRun({ runId, sessionId, includeScript?, includeTrace?, maxNodes?, maxEvents? })` | One run's phase, bounded nodes, actors (with subagent `sessionId`), artifact metadata, error. Script/trace are opt-in. |
| `progress({ sessionId, limit? })` | Compact active runs for `dsh_wait_session` / `dsh_get_session` summaries. |
| `cancelRun({ runId, sessionId })` | Abort exactly one live run; the parent session is untouched. |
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

The plugin registers a right-column **Workflow** tab and a sidebar entry. The panel shows the live run trace: phases and nodes, subagent roster, token usage, artifacts, and run lineage. It supports:

- session / working-directory / all scope filtering (session scope by default);
- `⚙ 配置` to change `maxConcurrency` and the subagent model — a live run is reconfigured in place (same run id; running turns finish normally, queued turns use the new window);
- `↻ 续跑` for failed or cancelled runs;
- `■ 停止运行` for a live run;
- opening a subagent's own transcript (when the host exposes session navigation).

### Requirements

- **Node.js >= 22** (`node:sqlite` is used for the journal).
- DeepSeek Harness **>= 0.2.1-rc.2 < 0.3.0**.
- The host must expose the DSH services the plugin uses: `subprocess`, `agents`, `sandbox`/`sandboxPolicy`, `sessions`, `workingDirectory`, `connection` (for the panel routes) and `slots` (client side).
- No other plugin is required. `zcodeWorkflow` is provided for consumers; `@local/dsh-mcp-bridge` may consume it when both are installed.

### Install

```sh
dsh plugin add dsh-workflow-zcode
```

Then restart DSH so the host bundle and the client module are loaded, and open **Workflow** in the right column.

### Configuration

All keys are optional; the defaults are shown.

```yaml
runToolName: run_zcode_workflow
listToolName: list_zcode_workflows
resumeToolName: resume_zcode_workflow
typeCheck: true
confirmExecution: 'ask'   # 'ask' | 'never'
maxTotalAgents: 200
maxConcurrency: 13
subagentModel: ''          # '' or 'session' follows the calling session
autoArchiveSubagents: true # archive each released actor session by default
reuseSubagents: false      # opt-in: reuse a named actor from a settled run
journalFile: ''            # '' -> ~/.dsh/zcode-workflow/runs.db
globalWorkflowDir: ''      # '' -> ~/.zcode/workflows
projectWorkflowDir: ''     # '' -> .zcode/workflows
snapshotDir: ''            # '' -> <the journal's directory>/artifacts
```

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

这是一个 DeepSeek Harness（DSH）插件，用来运行 **ZCode 的 `.dwf.ts` 动态工作流**：TypeScript 编排脚本把任务分发给具名、可续聊的多个子代理，通过宿主的沙箱子进程服务执行工作区命令，并把每次运行记录到本地 SQLite 运行日志。插件同时提供 ZCode 风格的右侧栏面板，用于观察和控制运行。

### 实际能力

- **编译与类型检查**：`.dwf.ts`（脚本正文 + 可选 front matter 声明参数）会针对虚拟 facade 编译、用 TypeScript 做类型检查，再降级为宿主调用后执行。
- **持久具名 Actor**：`agent(name, persona)` 创建具名子代理，会话会持续保留，后续 `ask` 能继承上下文；`await actor.ask<T>(text)` 在 `T` 为本地 interface 时返回经 JSON Schema 校验的对象。
- **沙箱执行**：工作流正文在独立子进程 + `node:vm` 作用域中运行；`world.run`、`files.*`、`git.*` 等只读/受限能力通过宿主的 subprocess 与 sandbox 服务执行，插件自身不另起 shell。
- **持久运行日志**：run、actor、node、artifact 与事件写入 SQLite（默认 `~/.dsh/zcode-workflow/runs.db`，可配置）。失败或取消的运行可以续跑：已完成的节点直接从日志回放、不再调用模型，记录过的子代理会话会被重新接上。
- **真实并发控制**：`maxConcurrency` 限制同时进行的子代理轮次（默认 13）；`maxTotalAgents` 限制整个 run 创建的代理总数（默认 200）。两者都是 per-run 设置，并可在面板中修改。
- **执行前确认门禁**：默认 `confirmExecution: 'ask'` 且宿主提供 `userQuestions` 服务时，编译/续跑前会先展示阶段、子代理、命令、参数与源码预览，供用户选择「允许这一次」「允许本 Session 自动执行」「拒绝执行」或「填写修改意见退回重写」（会话级自动执行持久化于 SQLite，并可在右侧栏面板一键关闭）。同一张卡片的第二个问题用于选择本次运行的子代理模型：当前设置、跟随会话、宿主机模型目录中的路由，或直接输入 `provider/model`。模型非法或选择拒绝/改写时，journal 不会被改动。
- **可选子代理模型**：默认跟随发起会话的模型，也可以固定为某个 `provider/model`。
- **会话生命周期**：actor 释放并完成 `handle.dispose()` 后默认自动归档其 `sess_dwf-*` 会话，长工作流不会把子代理会话留在列表里。`actor.close()` 可在阶段结束时提前释放某个角色；`reuse_subagents: true` 可按名字与 persona 复用同一调用会话下最近已结算 run 的具名 actor。`zcodeWorkflow.archiveSettledSubagents({ sessionId, dryRun })` 可预览或清理已结算 run 遗留的 actor 会话。
- **批量清理已结束的运行（0.2.4）**：`pruneRuns` 可回收旧的已结束运行（journal 行与产物快照），且绝不碰还在进行中的运行。默认只报告不删除，需要显式要求才真正执行。

### 0.2.4 更新内容

- **`zcodeWorkflow` 服务新增 `pruneRuns`。** 批量删除旧的已结束运行，`dryRun` 默认为 `true`。详见下方[服务契约](#pruneruns--回收旧的已结束运行-024)。
- **产物存储只有一套路径规则。** 写入快照的 publisher 与删除快照的 pruner 现在共用 `src/engine/storage.mjs`，不会对「某个 run 拥有哪个目录」产生分歧；publisher 会拒绝无法落在快照根目录内的 run id。
- **服务版本升到 `0.2.4`。** 固定了契约版本的消费方需要同步更新。

### 工具

| 工具 | 用途 |
| --- | --- |
| `run_zcode_workflow` | 用内联 `script` 或已保存的 `path` 运行工作流；支持 `args`、`name`、`max_total_agents`、`max_concurrency`、`subagent_model`、`reuse_subagents` 与 `dry_run`。 |
| `list_zcode_workflows` | 列出当前会话可见的 `.dwf.ts`（项目 `.zcode/workflows` 与全局 ZCode 工作流目录），并返回声明的参数。 |
| `resume_zcode_workflow` | 续跑失败或取消的运行，复用已完成节点与已记录的子代理会话。 |

### 服务契约（供其他插件使用）

插件注册 Cordis 服务 **`zcodeWorkflow`**（`version` 0.2.4）。它是可选能力，本插件不依赖任何消费者；右侧栏、journal 与工具在没有消费者时照常工作。其他插件（如 `dsh-mcp-bridge`）通过 `ctx.get('zcodeWorkflow')` 发现它，不 import 本包。方法包括 `listRuns`、`getRun`、`progress`、`cancelRun`、`resumeRun`、`configureRun`（只改配置，绝不启动/停止/重放运行；运行中的 run 就地热更新）、`deleteRun`、`pruneRuns`、`archiveSettledSubagents`、`getSessionPolicy`/`setSessionPolicy`。控制类方法必须带所属 `sessionId`；跨会话返回 `WORKFLOW_FORBIDDEN`，失败使用稳定的 `WORKFLOW_*` 错误码。插件卸载时服务自动注销。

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

插件会注册右侧栏的 **Workflow** 标签页与侧边栏入口。面板展示实时运行轨迹：阶段与节点、子代理花名册、token 用量、产物以及运行血缘，并支持：

- 「当前会话 / 当前目录 / 全部」作用域筛选（默认锁定当前会话）；
- `⚙ 配置` 修改 `maxConcurrency` 与子代理模型；运行中的 run 就地热更新（同一个 run id，正在跑的轮次正常结束，排队轮次使用新窗口）；
- `↻ 续跑` 失败/取消的运行；
- `■ 停止运行` 正在运行的 run；
- 在宿主提供会话导航能力时，打开某个子代理自己的对话记录。

### 环境要求

- **Node.js >= 22**（运行日志使用 `node:sqlite`）。
- DeepSeek Harness **>= 0.2.1-rc.2 < 0.3.0**。
- 宿主需要提供插件使用的服务：`subprocess`、`agents`、`sandbox`/`sandboxPolicy`、`sessions`、`workingDirectory`、`connection`（面板路由）与 `slots`（浏览器端）。

### 安装

```sh
dsh plugin add dsh-workflow-zcode
```

安装后重启 DSH，让宿主 bundle 与客户端模块加载；随后在右侧栏打开 **Workflow**。

### 配置

全部可选，括号内为默认值。

```yaml
runToolName: run_zcode_workflow
listToolName: list_zcode_workflows
resumeToolName: resume_zcode_workflow
typeCheck: true
confirmExecution: 'ask'   # 'ask' | 'never'
maxTotalAgents: 200
maxConcurrency: 13
subagentModel: ''          # '' 或 'session' 表示跟随调用会话
autoArchiveSubagents: true # 默认在 actor 释放后归档其子代理会话
reuseSubagents: false      # 可选：跨已结算 run 复用同名角色
journalFile: ''            # '' -> ~/.dsh/zcode-workflow/runs.db
globalWorkflowDir: ''      # '' -> ~/.zcode/workflows
projectWorkflowDir: ''     # '' -> .zcode/workflows
snapshotDir: ''            # '' -> <journal 所在目录>/artifacts
```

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

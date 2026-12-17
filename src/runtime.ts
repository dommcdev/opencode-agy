// Runs opencode model requests through `agy acp`, Antigravity CLI's official Agent Client Protocol server.
//
// agy stays the agent: its own system prompt, tools, slash commands and model behaviour, exactly as in the terminal
// or in the editors Google supports (Zed, JetBrains, t3code). opencode is the client: it shows agy's replies,
// thinking and tool calls, answers agy's permission prompts through opencode's own permission rules, and keeps the
// session history. opencode's system prompt is never sent; its own tools agy lacks are offered over MCP (bridge.ts).
//
// - One `agy acp` process serves active sessions of the plugin instance, and stops when idle.
// - agy uses the user's normal ~/.gemini setup (rules, skills, settings), like any editor's ACP integration.
//   opencode's MCP servers are handed to agy through ACP's standard `mcpServers` session parameter.
// - opencode's history stays the source of truth. agy only receives input it has not seen.

import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { tmpdir } from "node:os"
import { randomBytes } from "node:crypto"
import { AcpError, AcpProcess, type PermissionRequest, type SessionUpdate } from "./agy/acp.ts"
import * as Bridge from "./bridge.ts"
import * as Convert from "./convert.ts"
import * as Fingerprint from "./sync/fingerprint.ts"

export const PROVIDER_ID = "agy"
// The live agy session of an opencode session closes after this long without requests; the next one resumes it.
const IDLE_MS = 10 * 60_000

export type Kind = "primary" | "title" | "generate" | "compaction"

export interface Request {
  readonly kind: Kind | undefined
  readonly sessionID: string | undefined
  readonly agent: string | undefined
  readonly model: string
  readonly effort: string | undefined
  /** The tools opencode offers the model. Its own tools (not agy's equivalents) are offered to agy over MCP. */
  readonly tools?: ReadonlyArray<{ type: string; name: string }>
  readonly prompt: LanguageModelV3Prompt
  readonly emit: (part: LanguageModelV3StreamPart) => void
  readonly signal: AbortSignal
}

/** Asks opencode whether agy may do something. Resolves true to allow. */
export type Ask = (input: {
  readonly sessionID: string
  readonly agent: string | undefined
  readonly action: string
  readonly resources: string[]
  readonly save?: string[]
  readonly metadata?: Record<string, unknown>
}) => Promise<boolean>

interface SessionRecord {
  acpID: string
  // Fingerprints of the opencode history this ACP session has seen
  history: string[]
  // agy compacted this session for an opencode compaction, so opencode's rewritten history is not a change.
  compacted?: boolean
  // What agy's latest reply held. opencode only replays the `agy.session` tag to the model that wrote the reply, so
  // after a model switch the reply is recognised by its content instead.
  reply?: Reply
}

interface Reply {
  // Hash of the reply's text with whitespace removed
  text?: string
  // Tool calls shown in opencode (agy's own and bridged opencode tools); opencode keeps their ids on every model
  calls: string[]
}

/** Hash of an assistant reply's text, ignoring whitespace differences in how opencode stores its blocks. */
function replyText(text: string) {
  const compact = text.replace(/\s+/g, "")
  return compact ? Fingerprint.hash(compact) : undefined
}

/** An MCP server in ACP's `session/new` format. */
export type McpServer =
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }
  | { type: "http"; name: string; url: string; headers: Array<{ name: string; value: string }> }

// agy's question tool. Without a client form UI, agy prints the question in its reply, ends the turn, and takes the
// user's next message as the answer.
const QUESTION_TOOL = "ask_question"

// Just under agy's default 3-minute limit for an MCP tool call
const deferMs = () => Number(process.env.OPENCODE_AGY_DEFER_MS ?? 170_000)
const DEFERRED =
  "OpenCode is still running this tool (for example, the user hasn't answered yet). Its result will arrive as the " +
  "next message. End your turn now, without more tool calls or text."

/** agy called one of opencode's tools through the bridge; opencode runs it, and `resolve` answers agy. */
interface ToolCall {
  readonly id: string
  readonly name: string
  readonly input: unknown
  readonly resolve: (result: Bridge.CallResult) => void
  // agy was told the result comes later; it then reaches agy as a new prompt
  deferred?: boolean
}

type TurnEvent =
  | { type: "update"; update: SessionUpdate }
  | { type: "call"; call: ToolCall }
  | { type: "abort" }
  | { type: "end"; result?: any; error?: unknown }

interface Turn {
  readonly events: TurnEvent[]
  wake?: () => void
  ended: boolean
  readonly done: PromiseWithResolvers<void>
}

interface Live {
  acpID: string
  sessionID?: string
  agent?: string
  model?: string
  effort?: string
  mode?: string
  turn?: Turn
  title?: string
  used?: number
  // Tool calls already shown in opencode. A question answered in a later turn must not be shown again.
  readonly shown: Set<string>
  // opencode tool calls handed to opencode. agy's turn stays open until opencode sends their results.
  readonly calls: Map<string, ToolCall>
  unsubscribe: () => void
}

interface Entry {
  lock: Promise<void>
  record?: SessionRecord
  live?: Live
  idle?: ReturnType<typeof setTimeout>
  readonly titleWaiters: Array<(title: string) => void>
  // The opencode tools offered to agy, from opencode's latest request
  tools: Bridge.Tool[]
  // The bridge URL token of this session
  token?: string
}

export interface Storage {
  get(key: string): Promise<unknown>
  set(key: string, value: any): Promise<void>
}

export interface Options {
  readonly directory: string
  readonly storage: Storage
  readonly executable: () => string | undefined
  readonly ask: Ask
  /** Handles non-primary side requests (title/summary/compaction fallback) without using agy. */
  readonly sideRequest?: (input: { readonly kind: Kind | undefined; readonly prompt: string; readonly signal: AbortSignal }) => Promise<string | undefined>
  /** opencode's enabled MCP servers, passed to agy with each session. */
  readonly mcpServers?: () => McpServer[]
  /** Offer opencode's own tools to agy over MCP (default true). */
  readonly bridge?: boolean
  /** How long a session stays live without requests before closing (default 10 minutes). */
  readonly idleMs?: number
  readonly env?: NodeJS.ProcessEnv
  readonly log?: (message: string) => void
}

export class Runtime {
  private process?: AcpProcess
  private starting?: Promise<AcpProcess>
  // Active agy work (probes, primary turns, compactions) keeping the process alive
  private busy = 0
  private readonly entries = new Map<string, Entry>()
  // ACP session id → live session, for permission prompts
  private readonly byACP = new Map<string, Live>()
  // Whether the running agy accepts HTTP MCP servers (`--process-per-session`)
  private http = false
  private readonly bridge?: Bridge.Bridge

  constructor(private readonly options: Options) {
    if (options.bridge !== false) this.bridge = new Bridge.Bridge(options.log)
  }

  // ---------------------------------------------------------------- process

  async agy(): Promise<AcpProcess> {
    if (this.process && !this.process.ended) return this.process
    if (this.starting) return this.starting
    this.starting = (async () => {
      const executable = this.options.executable()
      if (!executable)
        throw new Error(
          "Antigravity CLI (agy) is not installed. Install it from https://antigravity.google/docs/install, then run `agy` once to sign in.",
        )
      const env = { ...(this.options.env ?? process.env) }
      // Credential variables would silently switch agy away from the user's Google sign-in.
      for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_APPLICATION_CREDENTIALS"])
        delete env[name]
      // agy only accepts HTTP MCP servers from the client when each session has its own worker process. The bridge
      // to opencode's tools is one.
      const http = Boolean(this.bridge) || (this.options.mcpServers?.() ?? []).some((server) => "type" in server)
      await this.bridge?.start()
      const agy = new AcpProcess({
        executable,
        args: http ? ["acp", "--process-per-session"] : ["acp"],
        cwd: this.options.directory,
        env,
        permission: (request) => this.permission(request),
      })
      try {
        await agy.start()
      } catch (error) {
        agy.kill()
        throw error
      }
      agy.exited.then(() => this.onExit(agy))
      this.http = Boolean(agy.initialize?.agentCapabilities?.mcpCapabilities?.http)
      this.process = agy
      return agy
    })().finally(() => {
      this.starting = undefined
    })
    return this.starting
  }

  /** The user's MCP servers, plus the bridge to opencode's own tools for an opencode session. */
  private mcpServers(entry?: Entry): McpServer[] {
    const servers = (this.options.mcpServers?.() ?? []).filter((server) => server.name !== Bridge.SERVER_NAME)
    if (entry && this.bridge && entry.tools.length > 0) {
      entry.token ??= randomBytes(12).toString("hex")
      servers.unshift(this.bridge.register(entry.token, { tools: () => entry.tools, call: (name, input) => this.callTool(entry, name, input) }))
    }
    if (this.http) return servers
    const skipped = servers.filter((server) => "type" in server).map((server) => server.name)
    if (skipped.length) this.options.log?.(`HTTP MCP servers need an agy restart to load: ${skipped.join(", ")}`)
    return servers.filter((server) => !("type" in server))
  }

  /** agy called one of opencode's tools. The live turn hands it to opencode and waits for the result. */
  private callTool(entry: Entry, name: string, input: unknown) {
    const turn = entry.live?.turn
    if (!turn || turn.ended)
      return Promise.resolve<Bridge.CallResult>({ content: [{ type: "text", text: "No turn is running." }], isError: true })
    return new Promise<Bridge.CallResult>((resolve) => {
      // agy gives an MCP call 3 minutes. A tool that takes longer, such as a question the user hasn't answered yet,
      // answers agy that the result comes later; opencode's result then reaches agy as the next prompt.
      const timer = setTimeout(() => {
        call.deferred = true
        resolve({ content: [{ type: "text", text: DEFERRED }] })
      }, deferMs())
      timer.unref?.()
      const call: ToolCall = {
        id: `agy_call_${randomBytes(8).toString("hex")}`,
        name,
        input,
        resolve: (result) => {
          clearTimeout(timer)
          resolve(result)
        },
      }
      this.push(turn, { type: "call", call })
    })
  }

  private onExit(agy: AcpProcess) {
    if (this.process !== agy) return
    this.process = undefined
    this.options.log?.("agy acp exited")
    for (const entry of this.entries.values()) {
      const live = entry.live
      if (!live) continue
      this.endTurn(live, { error: new Error("agy acp exited unexpectedly") })
      this.dispose(entry, live)
    }
  }

  private releaseIfIdle() {
    if (this.busy > 0 || this.starting) return
    for (const entry of this.entries.values()) if (entry.live) return
    const agy = this.process
    if (!agy) return
    this.process = undefined
    this.options.log?.("stopping idle agy acp")
    agy.kill()
  }

  // agy asks before edits and commands. opencode's permission rules decide, and prompt the user when they say "ask".
  private async permission(request: PermissionRequest): Promise<string | undefined> {
    const live = this.byACP.get(request.sessionId)
    const allow = request.options.find((option) => option.kind === "allow_once") ?? request.options.find((o) => o.kind === "allow_always")
    const reject = request.options.find((option) => option.kind === "reject_once") ?? request.options.find((o) => o.kind === "reject_always")
    // agy's questions arrive as permission prompts with one option per answer. opencode can't show those choices,
    // so they are cancelled and the model asks in its reply instead.
    if (request.toolCall?.toolCallId?.startsWith("interaction_")) return undefined
    if (!live?.sessionID) return reject?.optionId
    // opencode's own tools go through opencode's permission rules when opencode runs them.
    if (String((request.toolCall as any)?.name ?? "").startsWith(Bridge.AGY_PREFIX)) return allow?.optionId
    const ask = permissionFor(request.toolCall, this.options.directory)
    try {
      const allowed = await this.options.ask({ sessionID: live.sessionID, agent: live.agent, ...ask })
      this.options.log?.(`permission ${ask.action}(${ask.resources.join(", ")}) for ${live.agent ?? "?"}: ${allowed ? "allowed" : "rejected"}`)
      return allowed ? allow?.optionId : reject?.optionId
    } catch (error) {
      this.options.log?.(`permission check failed: ${error}`)
      return reject?.optionId
    }
  }

  // ---------------------------------------------------------------- catalog

  /** Lists the account's models and thinking levels. Only reads session options; no prompt is sent. */
  async probe() {
    this.busy++
    try {
      const agy = await this.agy()
      const created = await agy.request("session/new", { cwd: tmpdir(), mcpServers: [] })
      const sessionId = created.sessionId
      let size: number | undefined
      const unsubscribe = agy.subscribe(sessionId, (update) => {
        if (update.sessionUpdate === "usage_update" && typeof update.size === "number") size = update.size
      })
      try {
        const modelOption = (created.configOptions ?? []).find((option: any) => option.id === "model")
        const models: Array<{ id: string; name: string; efforts: string[]; context?: number }> = []
        for (const choice of flatten(modelOption?.options ?? [])) {
          const changed = await agy.request("session/set_config_option", { sessionId, configId: "model", value: choice.value })
          const thought = (changed?.configOptions ?? []).find((option: any) => option.id === "thought_level")
          models.push({
            id: choice.value,
            name: choice.name ?? choice.value,
            efforts: flatten(thought?.options ?? []).map((option) => option.value),
            context: size,
          })
        }
        return { version: agy.version, tier: created._meta?.antigravity?.tier?.name as string | undefined, models }
      } finally {
        unsubscribe()
        await agy.request("session/close", { sessionId }).catch(() => {})
      }
    } finally {
      this.busy--
      this.releaseIfIdle()
    }
  }

  // ---------------------------------------------------------------- requests

  async run(request: Request) {
    if (request.kind !== "primary" || !request.sessionID) return this.once(request)
    const entry = this.entry(request.sessionID)
    this.busy++
    try {
      await this.locked(entry, () => this.primary(entry, request))
    } finally {
      this.busy--
      this.releaseIfIdle()
    }
  }

  /**
   * Compacts the agy session behind an opencode session with agy's own `/compact`, so an opencode compaction doesn't
   * send the whole conversation to a separate request. Returns agy's summary, or undefined when there is no agy
   * session to compact.
   */
  async compact(input: { sessionID: string; agent?: string; model: string; effort?: string; signal?: AbortSignal }) {
    const entry = this.entry(input.sessionID)
    this.busy++
    try {
      return await this.locked(entry, async () => {
        entry.record ??= await this.loadRecord(input.sessionID)
        const record = entry.record
        if (!record) return undefined
        const live = await this.ensureLive(entry, { ...input, agent: input.agent, effort: input.effort })
        if (live.acpID !== record.acpID) return undefined
        if (live.turn && !live.turn.ended) await this.cancelTurn(live)
        let summary = ""
        this.startTurn(live, [{ type: "text", text: "/compact" }])
        await this.readTurn(live, {
          kind: "compaction",
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          effort: input.effort,
          prompt: [],
          signal: input.signal ?? new AbortController().signal,
          emit: (part) => {
            if (part.type === "text-delta") summary += part.delta
          },
        })
        entry.record = { ...record, compacted: true }
        await this.options.storage.set(`sessions/${input.sessionID}`, entry.record).catch(() => {})
        this.options.log?.(`agy ${live.acpID} compacted (${summary.length} chars of summary)`)
        return summary.trim() || "Antigravity compacted the earlier conversation into its own summary."
      })
    } finally {
      this.busy--
      this.releaseIfIdle()
    }
  }

  private async locked<T>(entry: Entry, task: () => Promise<T>): Promise<T> {
    const previous = entry.lock
    let release!: () => void
    entry.lock = new Promise<void>((resolve) => (release = resolve))
    await previous
    try {
      if (entry.idle) clearTimeout(entry.idle)
      return await task()
    } finally {
      this.armIdle(entry)
      release()
    }
  }

  /** The title agy generated for this session, if it does so within the timeout. */
  title(sessionID: string, timeoutMs: number) {
    const entry = this.entry(sessionID)
    if (entry.live?.title) return Promise.resolve(entry.live.title)
    return new Promise<string | undefined>((resolve) => {
      const timer = setTimeout(() => resolve(undefined), timeoutMs)
      entry.titleWaiters.push((title) => {
        clearTimeout(timer)
        resolve(title)
      })
    })
  }

  async close() {
    for (const entry of this.entries.values()) {
      if (entry.idle) clearTimeout(entry.idle)
      await this.closeLive(entry).catch(() => {})
    }
    this.process?.kill()
    this.bridge?.close()
  }

  private entry(sessionID: string) {
    let entry = this.entries.get(sessionID)
    if (!entry) {
      entry = { lock: Promise.resolve(), titleWaiters: [], tools: [] }
      this.entries.set(sessionID, entry)
    }
    return entry
  }

  private armIdle(entry: Entry) {
    if (entry.idle) clearTimeout(entry.idle)
    // A turn waiting on an opencode tool (such as a question the user hasn't answered) stays open.
    if (entry.live?.calls.size) return
    entry.idle = setTimeout(() => {
      entry.idle = undefined
      void this.closeLive(entry).finally(() => this.releaseIfIdle())
    }, this.options.idleMs ?? IDLE_MS)
    entry.idle.unref?.()
  }

  /** Answers agy's open opencode tool calls without a result, such as when the user moves on or the turn ends. */
  private dropCalls(live: Live, reason: string) {
    for (const call of live.calls.values()) call.resolve({ content: [{ type: "text", text: reason }], isError: true })
    live.calls.clear()
  }

  private dispose(entry: Entry, live: Live) {
    this.dropCalls(live, "The session was closed.")
    live.unsubscribe()
    this.byACP.delete(live.acpID)
    if (entry.live === live) entry.live = undefined
  }

  private async closeLive(entry: Entry) {
    const live = entry.live
    if (!live) return
    await this.cancelTurn(live)
    this.dispose(entry, live)
    await this.process?.request("session/close", { sessionId: live.acpID }).catch(() => {})
  }

  private async loadRecord(sessionID: string): Promise<SessionRecord | undefined> {
    const saved = (await this.options.storage.get(`sessions/${sessionID}`).catch(() => undefined)) as SessionRecord | undefined
    if (saved && typeof saved.acpID === "string" && Array.isArray(saved.history)) return saved
    return undefined
  }

  /**
   * Where the input agy has not seen starts, or undefined when opencode's history no longer extends what agy saw
   * (an edit, an undo, or a history another provider wrote).
   */
  private unseen(prompt: LanguageModelV3Prompt, groups: Fingerprint.Group[], record: SessionRecord | undefined) {
    if (!record || record.history.length === 0) return undefined
    // After a compaction agy ran itself, opencode's checkpoint replaces the history agy already holds. Everything
    // from the checkpoint on is new: the user input it kept, and turns another provider answered since.
    if (record.compacted) {
      const checkpoint = Convert.checkpointIndex(prompt)
      if (checkpoint >= 0) return checkpoint
      const last = groups.at(-1)
      return last && last.role === "user" ? last.start : prompt.length
    }
    let matched = 0
    while (matched < record.history.length && matched < groups.length && record.history[matched] === groups[matched]!.hash)
      matched++
    if (matched < record.history.length) return undefined
    // Replies this ACP session wrote are already in agy's history.
    while (matched < groups.length && groups[matched]!.role === "assistant" && this.ours(prompt, groups[matched]!, record))
      matched++
    // Everything after the last seen group is new, including messages without a fingerprint such as reminders.
    return matched > 0 ? groups[matched - 1]!.end : 0
  }

  // Assistant messages carry the ACP session that wrote them in their provider metadata when replayed to the same
  // model. On another model (an agy model switch) the metadata is dropped, so the recorded reply is matched instead.
  private ours(prompt: LanguageModelV3Prompt, group: Fingerprint.Group, record: SessionRecord) {
    const calls = new Set(record.reply?.calls ?? [])
    let text = ""
    for (const message of prompt.slice(group.start, group.end)) {
      if (message.role !== "assistant") continue
      for (const part of message.content as any[]) {
        if (part.providerOptions?.[PROVIDER_ID]?.session === record.acpID) return true
        if (part.type === "tool-call" && calls.has(part.toolCallId)) return true
        if (part.type === "text") text += part.text
      }
    }
    const hash = replyText(text)
    return hash !== undefined && hash === record.reply?.text
  }

  /** Reads a turn and records what agy's reply held, so it is recognised later even without its metadata. */
  private async readReply(entry: Entry, live: Live, request: Request) {
    let text = ""
    const calls: string[] = []
    const emit = request.emit
    try {
      await this.readTurn(live, {
        ...request,
        emit: (part) => {
          if (part.type === "text-delta") text += part.delta
          if (part.type === "tool-call") calls.push(part.toolCallId)
          emit(part)
        },
      })
    } finally {
      if (entry.record?.acpID === live.acpID) {
        entry.record = { ...entry.record, reply: { text: replyText(text), calls } }
        await this.options.storage.set(`sessions/${request.sessionID}`, entry.record).catch(() => {})
      }
    }
  }

  private async primary(entry: Entry, request: Request) {
    const sessionID = request.sessionID!
    entry.record ??= await this.loadRecord(sessionID)
    entry.tools = Bridge.offered(request.tools)
    const groups = Fingerprint.groups(request.prompt)
    if (await this.resumeCalls(entry, request, groups)) return
    let start = this.unseen(request.prompt, groups, entry.record)
    if (start === undefined) {
      // agy cannot rewind or fork a conversation, so a changed history starts a new session that receives the kept
      // conversation once.
      if (entry.record) this.options.log?.(`history changed for ${sessionID}; starting a new agy session`)
      await this.closeLive(entry)
      entry.record = undefined
    }
    const live = await this.ensureLive(entry, request)
    if (entry.record?.acpID !== live.acpID) start = 0
    if (live.turn && !live.turn.ended) await this.cancelTurn(live)

    // agy already holds its own summary, so opencode's checkpoint after a compaction is reduced to the user's messages.
    const compacted = entry.record?.compacted && entry.record.acpID === live.acpID
    let content = Convert.catchUp(compacted ? Convert.unwrapCheckpoint(request.prompt) : request.prompt, start ?? 0)
    if (content.length === 0) content = [{ type: "text", text: "Continue." }]
    this.options.log?.(
      `${sessionID} → agy ${live.acpID}: ${start ? "continue" : "fresh"}, sending ${content.length} block(s), ${JSON.stringify(content).length} chars`,
    )
    entry.record = { acpID: live.acpID, history: groups.map((group) => group.hash) }
    await this.options.storage.set(`sessions/${sessionID}`, entry.record).catch(() => {})
    this.startTurn(live, content)
    await this.readReply(entry, live, request)
  }

  /**
   * opencode ran the tools agy called and sends their results: answer agy, and keep reading the same agy turn. Returns
   * false when the request is something else (the user moved on), after answering agy's open calls.
   */
  private async resumeCalls(entry: Entry, request: Request, groups: Fingerprint.Group[]) {
    const live = entry.live
    if (!live || live.calls.size === 0) return false
    const results = new Map<string, any>()
    for (const message of request.prompt)
      if (message.role === "tool")
        for (const part of message.content) if (part.type === "tool-result") results.set(part.toolCallId, part.output)
    for (const [id, call] of live.calls) {
      const output = results.get(id)
      if (output) call.resolve(Bridge.toCallResult(output))
    }
    const answered = [...live.calls].every(([id, call]) => results.has(id) && !call.deferred)
    this.dropCalls(live, "The user interrupted this tool call.")
    const continuing = answered && groups.at(-1)?.role === "tool" && live.turn && !live.turn.ended
    if (!continuing) return false
    this.options.log?.(`${request.sessionID} → agy ${live.acpID}: tool results, continuing the turn`)
    live.agent = request.agent
    entry.record = { acpID: live.acpID, history: groups.map((group) => group.hash) }
    await this.options.storage.set(`sessions/${request.sessionID}`, entry.record).catch(() => {})
    await this.readReply(entry, live, request)
    return true
  }

  private async ensureLive(entry: Entry, request: Pick<Request, "sessionID" | "agent" | "model" | "effort">): Promise<Live> {
    const agy = await this.agy()
    let live = entry.live
    if (!live) {
      const created: Live = { acpID: "", shown: new Set(), calls: new Map(), unsubscribe: () => {} }
      const mcpServers = this.mcpServers(entry)
      const bridged = mcpServers.some((server) => server.name === Bridge.SERVER_NAME)
      const params = {
        cwd: this.options.directory,
        mcpServers,
        // agy advertises this prompt extension in `initialize` (`_meta.antigravity.systemPrompt.append`).
        ...(bridged ? { _meta: { antigravity: { systemPrompt: { append: bridgeNote(entry.tools) } } } } : {}),
      }
      const resumeID = entry.record?.acpID
      if (resumeID) {
        // Route updates before agy sends any for the resumed session.
        created.unsubscribe = agy.subscribe(resumeID, (update) => this.onUpdate(entry, created, update))
        const resumed = await agy.request("session/resume", { sessionId: resumeID, ...params }).then(
          () => true,
          (error) => {
            created.unsubscribe()
            if (error instanceof AcpError && error.isAuth) throw error
            this.options.log?.(`could not resume agy session ${resumeID}: ${error}`)
            return false
          },
        )
        if (resumed) created.acpID = resumeID
      }
      if (!created.acpID) {
        const result = await agy.request("session/new", params)
        created.acpID = result.sessionId
        created.unsubscribe = agy.subscribe(created.acpID, (update) => this.onUpdate(entry, created, update))
      }
      this.byACP.set(created.acpID, created)
      entry.live = created
      live = created
    }
    live.sessionID = request.sessionID
    live.agent = request.agent
    await this.configure(agy, live, request)
    return live
  }

  private async configure(agy: AcpProcess, live: Live, request: Pick<Request, "agent" | "model" | "effort">) {
    if (live.model !== request.model) {
      await agy.request("session/set_config_option", { sessionId: live.acpID, configId: "model", value: request.model })
      live.model = request.model
      live.effort = undefined
    }
    if (request.effort && live.effort !== request.effort) {
      await agy.request("session/set_config_option", { sessionId: live.acpID, configId: "thought_level", value: request.effort })
      live.effort = request.effort
    }
    // opencode's Plan agent maps to agy's plan mode. opencode's permission rules still apply either way.
    const mode = request.agent === "plan" ? "plan" : "default"
    if (live.mode !== mode && (live.mode !== undefined || mode !== "default")) {
      await agy.request("session/set_config_option", { sessionId: live.acpID, configId: "mode", value: mode }).catch(() => {})
    }
    live.mode = mode
  }

  private onUpdate(entry: Entry, live: Live, update: SessionUpdate) {
    if (update.sessionUpdate === "session_info_update" && typeof update.title === "string" && update.title) {
      live.title = update.title
      for (const waiter of entry.titleWaiters.splice(0)) waiter(update.title)
    }
    if (update.sessionUpdate === "usage_update" && typeof update.used === "number") live.used = update.used
    const turn = live.turn
    if (turn && !turn.ended) this.push(turn, { type: "update", update })
  }

  private push(turn: Turn, event: TurnEvent) {
    turn.events.push(event)
    const wake = turn.wake
    turn.wake = undefined
    wake?.()
  }

  private startTurn(live: Live, content: Convert.ContentBlock[]) {
    const turn: Turn = { events: [], ended: false, done: Promise.withResolvers<void>() }
    live.turn = turn
    this.process!.request("session/prompt", { sessionId: live.acpID, prompt: content }).then(
      (result) => this.endTurn(live, { result }, turn),
      (error) => this.endTurn(live, { error }, turn),
    )
  }

  private endTurn(live: Live, outcome: { result?: any; error?: unknown }, turn = live.turn) {
    if (!turn || turn.ended) return
    turn.ended = true
    this.push(turn, { type: "end", ...outcome })
    turn.done.resolve()
  }

  private async cancelTurn(live: Live) {
    const turn = live.turn
    if (!turn || turn.ended) return
    this.process?.notify("session/cancel", { sessionId: live.acpID })
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 15_000).unref?.())
    await Promise.race([turn.done.promise, timeout])
    if (!turn.ended) this.endTurn(live, { result: { stopReason: "cancelled" } }, turn)
  }

  /** Streams one agy turn as one opencode step. agy runs its own tools, so they arrive as provider-executed calls. */
  private async readTurn(live: Live, request: Request) {
    const turn = live.turn!
    const emit = request.emit
    const meta = { [PROVIDER_ID]: { session: live.acpID } }
    let block: { kind: "text" | "reasoning"; id: string } | undefined
    let counter = 0
    const tools = new Map<string, { name: string; done: boolean }>()
    const close = () => {
      if (!block) return
      emit({ type: `${block.kind}-end`, id: block.id, providerMetadata: meta } as LanguageModelV3StreamPart)
      block = undefined
    }
    const open = (kind: "text" | "reasoning") => {
      if (block?.kind === kind) return block.id
      close()
      block = { kind, id: `${live.acpID}:${Date.now()}:${counter++}` }
      emit({ type: `${kind}-start`, id: block.id, providerMetadata: meta } as LanguageModelV3StreamPart)
      return block.id
    }
    const toolCall = (update: SessionUpdate) => {
      const id = update.toolCallId as string
      if (!id || tools.has(id) || live.shown.has(id)) return
      const name = toolName(update)
      // Calls to opencode's own tools show up as opencode's tool calls instead.
      if (name.startsWith(Bridge.AGY_PREFIX)) {
        live.shown.add(id)
        return
      }
      tools.set(id, { name, done: false })
      live.shown.add(id)
      close()
      emit({
        type: "tool-call",
        toolCallId: id,
        toolName: name,
        input: JSON.stringify(toolInput(update)),
        providerExecuted: true,
        providerMetadata: meta,
      })
    }
    const toolResult = (update: SessionUpdate) => {
      const id = update.toolCallId as string
      const tool = tools.get(id)
      if (!tool || tool.done) return
      tool.done = true
      emit({
        type: "tool-result",
        toolCallId: id,
        toolName: tool.name,
        result: toolOutput(update) as any,
        isError: update.status === "failed",
        providerMetadata: meta,
      } as LanguageModelV3StreamPart)
    }
    // Every shown call needs a result, or opencode would treat it as still pending.
    // A question stays open in agy: the user's next message answers it.
    const settle = (status: string) => {
      for (const [id, tool] of tools) {
        if (tool.done) continue
        const asking = tool.name === QUESTION_TOOL && status === "unfinished"
        toolResult({
          sessionUpdate: "tool_call_update",
          toolCallId: id,
          status: asking ? "pending" : status === "unfinished" ? "cancelled" : status,
          title: tool.name,
          ...(asking ? { rawOutput: "Waiting for your answer. Reply with your choice." } : {}),
        })
      }
    }
    const usage = (final?: any) => {
      const output = final?.usage?.outputTokens ?? 0
      const reasoning = final?.usage?.thoughtTokens ?? 0
      // opencode decides when to compact from input + cache + output + reasoning of the last step. agy's turn usage
      // sums every model call in the turn (millions of cached tokens on a long turn), so it can't be reported as is.
      // agy's `used` is the session's real context, which already includes this turn's output.
      const input = live.used === undefined ? undefined : Math.max(0, live.used - output)
      return {
        inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: output, text: Math.max(0, output - reasoning), reasoning },
      }
    }

    const onAbort = () => this.push(turn, { type: "abort" })
    if (request.signal.aborted) onAbort()
    else request.signal.addEventListener("abort", onAbort, { once: true })
    emit({ type: "response-metadata", id: live.acpID, modelId: request.model })
    try {
      while (true) {
        const event = turn.events.shift()
        if (!event) {
          await new Promise<void>((resolve) => (turn.wake = resolve))
          continue
        }
        if (event.type === "update") {
          const update = event.update
          const text = update.content?.type === "text" ? (update.content.text as string) : ""
          switch (update.sessionUpdate) {
            case "agent_message_chunk":
              // agy reports its own retries as message text; they are not part of the reply.
              if (text && !RETRY_NOTICE.test(text)) emit({ type: "text-delta", id: open("text"), delta: text })
              break
            case "agent_thought_chunk":
              if (text) emit({ type: "reasoning-delta", id: open("reasoning"), delta: text })
              break
            case "tool_call":
            case "tool_call_update":
              toolCall(update)
              if (update.status === "completed" || update.status === "failed") toolResult(update)
              break
          }
          continue
        }
        close()
        if (event.type === "call") {
          // opencode runs the tool in its own loop and sends the result with its next request, which resumes this
          // agy turn (resumeCalls). The step ends here; agy's turn stays open.
          const call = event.call
          live.calls.set(call.id, call)
          emit({ type: "tool-call", toolCallId: call.id, toolName: call.name, input: JSON.stringify(call.input ?? {}), providerMetadata: meta })
          settle("running")
          emit({ type: "finish", finishReason: { unified: "tool-calls", raw: "tool_use" }, usage: usage(), providerMetadata: meta })
          return
        }
        if (event.type === "abort") {
          await this.cancelTurn(live)
          settle("cancelled")
          return
        }
        this.dropCalls(live, "The turn ended.")
        settle(event.error ? "failed" : "unfinished")
        if (event.error) throw toError(event.error)
        this.options.log?.(`agy ${live.acpID} turn usage: ${JSON.stringify(event.result?.usage ?? {})}`)
        const stop = event.result?.stopReason
        emit({
          type: "finish",
          finishReason: { unified: stop === "max_tokens" ? "length" : stop === "refusal" ? "content-filter" : "stop", raw: stop },
          usage: usage(event.result),
          providerMetadata: meta,
        })
        return
      }
    } finally {
      request.signal.removeEventListener("abort", onAbort)
    }
  }

  /**
   * Side requests (titles, summaries, compaction fallbacks) never spawn or call agy. They are routed to OpenCode's
   * default free model when available, falling back to static plain text.
   */
  private async once(request: Request) {
    let text: string | undefined
    if (this.options.sideRequest && !request.signal.aborted) {
      const prompt = Convert.plainText(request.prompt)
      if (prompt) {
        text = await this.options.sideRequest({ kind: request.kind, prompt, signal: request.signal }).catch((error) => {
          this.options.log?.(`side request (${request.kind ?? "unknown"}) failed, using fallback text: ${error}`)
          return undefined
        })
      }
    }
    if (request.signal.aborted) return
    const output = text?.trim() || fallbackText(request.kind)
    const id = `agy_side_${Date.now()}`
    const emit = request.emit
    emit({ type: "response-metadata", id, modelId: request.model })
    emit({ type: "text-start", id })
    emit({ type: "text-delta", id, delta: output })
    emit({ type: "text-end", id })
    emit({
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 0, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 0, text: 0, reasoning: 0 },
      },
    })
  }
}

function fallbackText(kind: Kind | undefined) {
  switch (kind) {
    case "title":
      return "Antigravity chat"
    case "compaction":
      return "Antigravity compacted the earlier conversation."
    default:
      return "Summary unavailable."
  }
}

const RETRY_NOTICE = /^\s*⚠ API error \(attempt \d+\)/

function flatten(options: any[]): Array<{ value: string; name?: string }> {
  // Select options may be grouped
  return options.flatMap((option) => (Array.isArray(option?.options) ? flatten(option.options) : [option]))
}

// Appended to agy's system prompt when opencode's tools are offered, so agy knows where they run.
function bridgeNote(tools: readonly Bridge.Tool[]) {
  const names = new Set(tools.map((tool) => tool.name))
  return [
    `Tools from the \`${Bridge.SERVER_NAME}\` MCP server run in OpenCode, the app the user is chatting with you in.`,
    ...(names.has("question") ? [`To ask the user a question, use its \`question\` tool rather than ask_question.`] : []),
  ].join(" ")
}

function toolName(update: SessionUpdate) {
  const name = typeof update.name === "string" && update.name ? update.name : typeof update.kind === "string" ? update.kind : "tool"
  return name.replace(/[^a-zA-Z0-9_-]/g, "_")
}

function toolInput(update: SessionUpdate) {
  const input = { ...((update.rawInput ?? update.args ?? {}) as Record<string, unknown>) }
  delete input.toolSummary
  if (typeof update.title === "string" && update.title) input.title ??= update.title
  return input
}

function toolOutput(update: SessionUpdate) {
  const parts: string[] = []
  for (const item of (update.content ?? []) as any[]) {
    if (item?.type === "content" && item.content?.type === "text") parts.push(item.content.text)
    if (item?.type === "diff") parts.push(`${item.path}\n${unifiedDiff(item.oldText ?? "", item.newText ?? "")}`)
  }
  const raw = update.rawOutput
  return {
    title: update.title ?? "",
    status: update.status ?? "",
    output: parts.length > 0 ? parts.join("\n") : raw === undefined ? "" : typeof raw === "string" ? raw : JSON.stringify(raw),
  }
}

// A compact line diff, so edits read well in opencode's tool output.
function unifiedDiff(before: string, after: string) {
  const a = before.split("\n")
  const b = after.split("\n")
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  return [...a.slice(start, endA).map((line) => `-${line}`), ...b.slice(start, endB).map((line) => `+${line}`)].join("\n")
}

/** opencode permission for an agy tool call. Actions match opencode's own tools, so its rules apply as usual. */
export function permissionFor(toolCall: PermissionRequest["toolCall"], directory: string) {
  const call = toolCall as any
  const input = (call.rawInput ?? call.args ?? {}) as Record<string, any>
  const name = String(call.name ?? "")
  const kind = String(call.kind ?? "")
  const paths = [
    ...((call.locations ?? []) as Array<{ path?: string }>).map((location) => location.path),
    input.Path,
    input.TargetFile,
    input.AbsolutePath,
    input.path,
    input.file_path,
  ].filter((path): path is string => typeof path === "string" && path.length > 0)
  const absolute = [...new Set(paths.map((path) => (path.startsWith("/") ? path : `${directory}/${path}`)))]
  const metadata = { agy: { tool: name, title: call.title } }
  if (kind === "execute" || name === "run_command") {
    const command = String(input.CommandLine ?? input.command ?? call.title ?? name)
    return { action: "shell", resources: [command], save: [command], metadata }
  }
  if (kind === "edit" || kind === "delete" || kind === "move" || /write|edit|replace|delete/.test(name))
    return { action: "edit", resources: absolute.length ? absolute : ["*"], save: ["*"], metadata }
  if (kind === "read" || name === "read_file") return { action: "read", resources: absolute.length ? absolute : ["*"], metadata }
  if (name === "search_web") return { action: "websearch", resources: [String(input.query ?? input.Query ?? "*")], metadata }
  if (kind === "fetch" || /url|fetch|browser/.test(name)) {
    const url = String(input.Url ?? input.url ?? input.URL ?? "*")
    return { action: "webfetch", resources: [url], metadata }
  }
  return { action: name || "agy", resources: [String(call.title ?? name ?? "*")], metadata }
}

export function toError(error: unknown) {
  if (error instanceof AcpError) {
    if (error.isAuth) return new Error("Antigravity CLI is not signed in. Run `agy` in a terminal and sign in, then try again.")
    const detail = typeof error.data === "string" ? error.data : error.data ? JSON.stringify(error.data) : ""
    return new Error(`Antigravity: ${error.message}${detail ? ` (${detail})` : ""}`)
  }
  return error instanceof Error ? error : new Error(String(error))
}

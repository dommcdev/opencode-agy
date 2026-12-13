// opencode-agy: use Google's Antigravity CLI (`agy`) as an opencode provider. opencode runs the user's own `agy`
// through its official Agent Client Protocol server (`agy acp`), the way Zed, JetBrains and t3code do. It never reads
// agy's credentials, never talks to Google itself, and never sends opencode's harness prompt to agy.

import type { Plugin } from "@opencode/plugin"
import { existsSync } from "node:fs"
import { delimiter, join } from "node:path"
import { AGENT_OPTION, AgyLanguageModel, KIND_HEADER } from "./model.ts"
import { PROVIDER_ID, Runtime, type McpServer } from "./runtime.ts"

const PACKAGE = "opencode-agy"
const METHOD_ID = "agy-login"
const CATALOG_KEY = "catalog"
const CATALOG_TTL_MS = 24 * 60 * 60_000
const SIDE_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_CONTEXT = 1_048_576

interface CatalogModel {
  id: string
  name: string
  efforts: string[]
  context?: number
}

interface SavedCatalog {
  models?: CatalogModel[]
  updatedAt?: number
}

export interface FreeModelCandidate {
  readonly id: string
  readonly providerID: string
  readonly type?: string
  readonly enabled?: boolean
  readonly status?: string
  readonly cost?: ReadonlyArray<{ readonly input: number; readonly output: number }>
}

function isOpenCodeFreeChat(model: FreeModelCandidate | null | undefined): model is FreeModelCandidate {
  if (!model || model.providerID !== "opencode") return false
  if (model.enabled === false || model.status === "deprecated") return false
  if (model.type && model.type !== "chat") return false
  const cost = model.cost ?? []
  return cost.length === 0 || cost.every((tier) => tier.input === 0 && tier.output === 0)
}

/** Picks OpenCode's default free chat model (never agy, never a paid provider), or undefined if none is enabled. */
export function pickFreeModel<T extends FreeModelCandidate>(defaultModel: T | null | undefined, models: ReadonlyArray<T>): T | undefined {
  if (isOpenCodeFreeChat(defaultModel)) return defaultModel
  const free = models.filter((model) => isOpenCodeFreeChat(model))
  return free.find((model) => model.status === "active") ?? free[0]
}

export function isCatalogFresh(updatedAt: number | undefined, now = Date.now()): boolean {
  return typeof updatedAt === "number" && now - updatedAt < CATALOG_TTL_MS
}

function findAgy(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.OPENCODE_AGY_PATH) return env.OPENCODE_AGY_PATH
  const bun = (globalThis as any).Bun
  if (bun?.which) return bun.which("agy") ?? undefined
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    const candidate = join(dir, process.platform === "win32" ? "agy.exe" : "agy")
    if (dir && existsSync(candidate)) return candidate
  }
  return undefined
}

function toModel(model: CatalogModel): any {
  return {
    id: model.id,
    modelID: model.id,
    providerID: PROVIDER_ID,
    name: model.name,
    ...(model.id.includes("flash") ? { family: "gemini-flash" } : {}),
    capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"], temperature: false },
    // Antigravity's thinking levels. Without a variant, agy uses the model's default level.
    variants: model.efforts.map((effort) => ({ id: effort, settings: { effort } })),
    time: { released: 0 },
    // Usage is covered by the user's Antigravity plan.
    cost: [],
    status: "active",
    enabled: true,
    // 0 means unknown to opencode; agy picks its own output budget.
    limit: { context: model.context ?? DEFAULT_CONTEXT, output: 0 },
  }
}

// opencode's MCP server config in ACP's format. agy starts these servers itself, as it does for Zed's.
export function toAcpServers(servers: ReadonlyArray<readonly [string, any]>): McpServer[] {
  const pairs = (record: Record<string, string> | undefined) =>
    Object.entries(record ?? {}).map(([name, value]) => ({ name, value: String(value) }))
  const result: McpServer[] = []
  for (const [name, config] of servers) {
    if (!config || config.disabled) continue
    if (config.type === "local" && Array.isArray(config.command) && config.command.length > 0) {
      const [command, ...args] = config.command as string[]
      result.push({ name, command: command!, args, env: pairs(config.environment) })
    }
    if (config.type === "remote" && typeof config.url === "string")
      result.push({ type: "http", name, url: config.url, headers: pairs(config.headers) })
  }
  return result
}

const plugin: Plugin.Plugin = {
  id: "opencode-agy",
  async setup(ctx) {
    const log = (message: string) => console.error(`[opencode-agy] ${message}`)
    // The latest resolved MCP config. The transform only reads it.
    let mcp: McpServer[] = []
    await ctx.mcp.transform((editor) => {
      mcp = toAcpServers(editor.list())
    })
    const sideRequest = async (input: { readonly kind: string | undefined; readonly prompt: string; readonly signal: AbortSignal }) => {
      const location = { directory: ctx.location.directory }
      const [defaultResult, listResult] = await Promise.all([
        ctx.model.default({ location }).catch(() => undefined),
        ctx.model.list({ location, types: ["chat"] }).catch(() => undefined),
      ])
      const free = pickFreeModel(defaultResult?.data, listResult?.data ?? [])
      if (!free) return undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let done = () => {}
      const abort = new Promise<undefined>((resolve) => {
        if (input.signal.aborted) return resolve(undefined)
        done = () => resolve(undefined)
        input.signal.addEventListener("abort", done, { once: true })
        timer = setTimeout(done, SIDE_REQUEST_TIMEOUT_MS)
        timer.unref?.()
      })
      try {
        const result = await Promise.race([
          ctx.experimental.generate.text({ prompt: input.prompt, model: { providerID: free.providerID, id: free.id } }),
          abort,
        ])
        return result?.text
      } finally {
        input.signal.removeEventListener("abort", done)
        if (timer) clearTimeout(timer)
      }
    }

    const runtime = new Runtime({
      mcpServers: () => mcp,
      directory: ctx.location.directory,
      storage: { get: (key) => ctx.storage.get(key), set: (key, value) => ctx.storage.set(key, value) },
      executable: () => findAgy(),
      sideRequest,
      // agy's permission prompts go through opencode's permission rules, which ask the user when needed.
      ask: (input) =>
        ctx.permission
          .assert({
            sessionID: input.sessionID as any,
            ...(input.agent ? { agent: input.agent as any } : {}),
            action: input.action,
            resources: input.resources,
            ...(input.save ? { save: input.save } : {}),
            ...(input.metadata ? { metadata: input.metadata } : {}),
          })
          .then(
            () => true,
            () => false,
          ),
      log: process.env.OPENCODE_AGY_DEBUG ? log : undefined,
    })

    const saved = (await ctx.storage.get(CATALOG_KEY).catch(() => undefined)) as SavedCatalog | undefined
    const catalog = { models: Array.isArray(saved?.models) ? saved.models : [] }

    await ctx.integration.transform((editor) => {
      editor.update(PROVIDER_ID, (integration) => {
        integration.name = "Antigravity CLI"
      })
      // Like Claude Agent's login method, this only records the choice. The sign-in belongs to `agy`.
      editor.method.update({
        integrationID: PROVIDER_ID,
        method: { id: METHOD_ID, type: "external", label: "Antigravity CLI login (sign in once by running `agy`)" },
      })
    })

    await ctx.provider.transform((editor) => {
      editor.add({
        info: { id: PROVIDER_ID, name: "Antigravity CLI", activation: "auto", package: `aisdk:${PACKAGE}` } as any,
        models: catalog.models.map(toModel),
      })
    })

    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        if (event.package !== PACKAGE) return
        event.sdk = { languageModel: (modelID: string) => new AgyLanguageModel(modelID, runtime) }
      },
      { providerID: PROVIDER_ID },
    )

    await ctx.session.hook(
      "model.request",
      (event) => {
        event.headers[KIND_HEADER] = event.kind
      },
      { providerID: PROVIDER_ID },
    )

    await ctx.session.hook(
      "context",
      (event) => {
        // agy chooses its own output budget.
        delete event.options.maxTokens
        event.options[AGENT_OPTION] = event.agent
      },
      { providerID: PROVIDER_ID },
    )

    // agy compacts its own context with `/compact`. Using it means a compaction doesn't send the whole conversation
    // to a separate request, and the agy session (and its prompt cache) carries on.
    await ctx.session.hook(
      "compaction",
      async (event) => {
        const summary = await runtime
          .compact({
            sessionID: event.sessionID,
            agent: event.agent,
            model: event.model.id,
            effort: typeof event.options.effort === "string" ? event.options.effort : undefined,
          })
          .catch((error) => {
            log(`agy compaction failed: ${error}`)
            return undefined
          })
        if (summary) event.result = { summary }
      },
      { providerID: PROVIDER_ID },
    )

    // agy retries failed model calls itself; replaying the turn here would also repeat quota errors.
    await ctx.session.hook(
      "retry",
      (event) => {
        event.decision = { retry: false }
      },
      { providerID: PROVIDER_ID },
    )

    // agy already titles every conversation, so reuse that instead of spending a model request on it.
    await ctx.session.hook(
      "title",
      async (event) => {
        const title = await runtime.title(event.sessionID, 20_000)
        if (title) event.result = title
      },
      { providerID: PROVIDER_ID },
    )

    const report = async (status: { status: "needs_auth"; message: string; url?: string } | undefined) => {
      const connection = await ctx.integration.connection.active(PROVIDER_ID).catch(() => undefined)
      if (!connection) return
      await ctx.integration.connection.status({ integrationID: PROVIDER_ID, connection, status }).catch(() => {})
    }

    // Refresh the model list from the account when missing or stale. This only opens a session to read its options;
    // it sends no prompt, and agy exits as soon as the probe finishes.
    void (async () => {
      if (!findAgy()) {
        await report({
          status: "needs_auth",
          message: "Antigravity CLI is not installed. Install it, then run `agy` once to sign in.",
          url: "https://antigravity.google/docs/install",
        })
        return
      }
      if (catalog.models.length > 0 && isCatalogFresh(saved?.updatedAt)) {
        await report(undefined)
        return
      }
      try {
        const probe = await runtime.probe()
        const models = probe.models.filter((model) => model.id)
        const changed = JSON.stringify(models) !== JSON.stringify(catalog.models)
        catalog.models = models
        await ctx.storage.set(CATALOG_KEY, { models, updatedAt: Date.now() } as any)
        if (changed) await ctx.provider.reload()
        await report(undefined)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        log(`could not list models: ${message}`)
        if (/auth|sign/i.test(message))
          await report({ status: "needs_auth", message: "Antigravity CLI is not signed in. Run `agy` in a terminal and sign in." })
      }
    })()

    return async () => {
      await runtime.close()
    }
  },
}

export default plugin

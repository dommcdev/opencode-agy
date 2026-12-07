// opencode's own tools for agy, served as an MCP server that agy connects to over HTTP. The server is passed to agy
// with each session in ACP's standard `mcpServers` parameter, the way t3code gives agy its tools. agy stays the
// agent: it decides when to call a tool, and the call waits while opencode runs the tool in its own loop, with its
// own permissions and UI (such as the question form), before agy carries on.

import { randomBytes } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { LanguageModelV3FunctionTool, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider"

export const SERVER_NAME = "opencode"
/** How agy names this server's tools. */
export const AGY_PREFIX = `mcp_${SERVER_NAME}_`

// agy has its own version of each of these, so offering opencode's as well would only duplicate them. `execute`
// (Code Mode) is never offered: its catalog belongs to opencode's harness, which Google's gateway rejects, and
// working around that would be disguising opencode's harness as agy's.
const SKIP = new Set([
  "read",
  "write",
  "edit",
  "patch",
  "apply_patch",
  "glob",
  "grep",
  "list",
  "ls",
  "shell",
  "bash",
  "webfetch",
  "websearch",
  "skill",
  "todo",
  "todoread",
  "todowrite",
  "execute",
  "search",
])

export interface Tool {
  readonly name: string
  readonly description: string
  readonly inputSchema: unknown
}

export interface CallResult {
  readonly content: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>
  readonly isError?: boolean
}

export interface Handler {
  readonly tools: () => readonly Tool[]
  readonly call: (name: string, input: unknown) => Promise<CallResult>
}

/** The opencode tools to offer agy, out of those opencode offers the model. */
export function offered(tools: ReadonlyArray<{ type: string; name: string }> | undefined): Tool[] {
  return (tools ?? [])
    .filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function" && !SKIP.has(tool.name))
    .filter((tool) => /^[a-zA-Z0-9_-]+$/.test(tool.name))
    .map((tool) => ({ name: tool.name, description: tool.description ?? "", inputSchema: tool.inputSchema }))
}

/** An opencode tool result as an MCP tool result. */
export function toCallResult(output: LanguageModelV3ToolResultOutput): CallResult {
  const content: Array<CallResult["content"][number]> = []
  const text = (value: string) => content.push({ type: "text", text: value })
  switch (output.type) {
    case "text":
    case "error-text":
      text(output.value)
      break
    case "json":
    case "error-json":
      text(JSON.stringify(output.value))
      break
    case "execution-denied":
      text(output.reason ?? "The user denied this tool call.")
      break
    case "content":
      for (const part of output.value as any[]) {
        if (part.type === "text") text(part.text)
        else if ((part.type === "image-data" || part.type === "media") && typeof part.data === "string")
          content.push({ type: "image", mimeType: part.mediaType, data: part.data })
        else text(`[${part.type} attachment omitted]`)
      }
      break
  }
  if (content.length === 0) text("")
  const isError = output.type === "error-text" || output.type === "error-json" || output.type === "execution-denied"
  return { content, isError }
}

export class Bridge {
  private server?: Server
  private port?: number
  private starting?: Promise<void>
  private readonly secret = randomBytes(24).toString("hex")
  private readonly handlers = new Map<string, Handler>()

  constructor(private readonly log?: (message: string) => void) {}

  async start() {
    if (this.port) return
    this.starting ??= new Promise<void>((resolve, reject) => {
      const server = createServer((request, response) => void this.handle(request, response))
      // A call can wait for as long as the user takes to answer.
      server.requestTimeout = 0
      server.headersTimeout = 60_000
      server.keepAliveTimeout = 60_000
      server.on("error", reject)
      server.listen(0, "127.0.0.1", () => {
        const address = server.address()
        this.port = typeof address === "object" && address ? address.port : undefined
        this.server = server
        server.unref()
        resolve()
      })
    })
    await this.starting
  }

  /** The MCP server config for one opencode session. */
  register(token: string, handler: Handler) {
    this.handlers.set(token, handler)
    return {
      type: "http" as const,
      name: SERVER_NAME,
      url: `http://127.0.0.1:${this.port}/mcp/${token}`,
      headers: [{ name: "Authorization", value: `Bearer ${this.secret}` }],
    }
  }

  unregister(token: string) {
    this.handlers.delete(token)
  }

  close() {
    this.server?.close()
    this.server = undefined
    this.port = undefined
    this.starting = undefined
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const send = (status: number, body?: unknown) => {
      response.writeHead(status, body === undefined ? {} : { "content-type": "application/json" })
      response.end(body === undefined ? undefined : JSON.stringify(body))
    }
    const match = /^\/mcp\/([^/?]+)/.exec(request.url ?? "")
    const handler = match ? this.handlers.get(match[1]!) : undefined
    if (request.headers.authorization !== `Bearer ${this.secret}`) return send(401)
    if (!handler) return send(404)
    // No server-to-client stream: this server only answers requests.
    if (request.method !== "POST") return send(405)
    let message: any
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      message = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    } catch {
      return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
    }
    if (Array.isArray(message)) return send(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batches are not supported" } })
    // Notifications and responses need no answer.
    if (message.id === undefined || message.method === undefined) return send(202)
    const reply = (result: unknown) => send(200, { jsonrpc: "2.0", id: message.id, result })
    const fail = (code: number, text: string) => send(200, { jsonrpc: "2.0", id: message.id, error: { code, message: text } })
    switch (message.method) {
      case "initialize":
        return reply({
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, title: "OpenCode", version: "1.0.0" },
          instructions: "Tools that run in the user's OpenCode app.",
        })
      case "ping":
        return reply({})
      case "tools/list":
        return reply({ tools: handler.tools() })
      case "tools/call": {
        const name = String(message.params?.name ?? "")
        if (!handler.tools().some((tool) => tool.name === name)) return fail(-32602, `Unknown tool: ${name}`)
        // agy may close the request when it cancels the call; the result is then dropped.
        const result = await handler.call(name, message.params?.arguments ?? {}).catch(
          (error): CallResult => ({ content: [{ type: "text", text: String(error?.message ?? error) }], isError: true }),
        )
        this.log?.(`opencode tool ${name} answered${result.isError ? " (error)" : ""}`)
        if (!response.writableEnded && !response.destroyed) reply(result)
        return
      }
      default:
        return fail(-32601, `Method not found: ${message.method}`)
    }
  }
}

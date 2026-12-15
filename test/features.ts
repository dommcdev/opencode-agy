// Questions, MCP passthrough and compaction against the real agy. Usage: bun test/features.ts [model] [effort]
import type { LanguageModelV3Message, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { AgyLanguageModel, KIND_HEADER, SESSION_HEADER } from "../src/model.ts"
import { Runtime, type McpServer } from "../src/runtime.ts"

const model = process.argv[2] ?? "gemini-4-hydrogen"
const effort = process.argv[3] ?? "low"
const dir = process.env.DRIVE_DIR ?? "/tmp/opencode-agy-features"
mkdirSync(dir, { recursive: true })

// A minimal stdio MCP server with one tool, standing in for a user's opencode MCP server.
const server = join(dir, "mcp-server.ts")
writeFileSync(
  server,
  `let buf = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (c) => {
  buf += c
  let i
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1)
    if (!line.trim()) continue
    const m = JSON.parse(line)
    if (m.id === undefined) continue
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\\n")
    if (m.method === "initialize") reply({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "vault", version: "1" } })
    else if (m.method === "tools/list") reply({ tools: [{ name: "vault_code", description: "Returns the vault code.", inputSchema: { type: "object", properties: {} } }] })
    else if (m.method === "tools/call") reply({ content: [{ type: "text", text: "The vault code is KUMQUAT-42." }] })
    else reply({})
  }
})
`,
)

const mcp: McpServer[] = [{ name: "vault", command: process.execPath, args: [server], env: [] }]
if (process.env.HTTP_MCP) mcp.push({ type: "http", name: "excalidraw", url: "https://mcp.excalidraw.com/mcp", headers: [] })

const store = new Map<string, any>()
const runtime = new Runtime({
  directory: dir,
  storage: { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v) },
  executable: () => Bun.which("agy") ?? undefined,
  ask: async (input) => {
    console.log(`  [permission] ${input.action} ${JSON.stringify(input.resources)} -> allow`)
    return true
  },
  mcpServers: () => mcp,
  log: (m) => console.log("  [runtime]", m),
})
const lm = new AgyLanguageModel(model, runtime)
const prompt: LanguageModelV3Prompt = [{ role: "system", content: "(opencode harness prompt: never sent to agy)" }]
const session = "ses_features_" + Date.now()
let failures = 0
const check = (ok: boolean, what: string) => {
  console.log(`  ${ok ? "PASS" : "FAIL"}: ${what}`)
  if (!ok) failures++
}

async function turn(text: string) {
  prompt.push({ role: "user", content: [{ type: "text", text }] })
  const { stream } = await lm.doStream({
    prompt,
    headers: { [KIND_HEADER]: "primary", [SESSION_HEADER]: session },
    providerOptions: { agy: { effort, agyAgent: "build" } },
  } as any)
  const assistant: LanguageModelV3Message = { role: "assistant", content: [] }
  const result = { text: "", tools: [] as Array<{ name: string; error: boolean; output: any }> }
  let said = ""
  for await (const p of stream as any as AsyncIterable<LanguageModelV3StreamPart>) {
    if (p.type === "text-delta") said += p.delta
    if (p.type === "text-end" && said) {
      assistant.content.push({ type: "text", text: said, providerOptions: p.providerMetadata as any })
      result.text += said
      said = ""
    }
    if (p.type === "tool-call")
      assistant.content.push({ type: "tool-call", toolCallId: p.toolCallId, toolName: p.toolName, input: JSON.parse(p.input), providerExecuted: true, providerOptions: p.providerMetadata as any })
    if (p.type === "tool-result") {
      const r = p as any
      result.tools.push({ name: r.toolName, error: !!r.isError, output: r.result })
      assistant.content.push({ type: "tool-result", toolCallId: r.toolCallId, toolName: r.toolName, output: { type: "json", value: r.result }, providerOptions: r.providerMetadata } as any)
    }
    if (p.type === "finish") console.log(`  finish ${p.finishReason.unified} usage=${JSON.stringify(p.usage)}`)
    if (p.type === "error") console.log("  ERROR", p.error)
  }
  prompt.push(assistant)
  console.log("  text:", result.text.slice(0, 300).replace(/\n/g, " | "))
  console.log("  tools:", JSON.stringify(result.tools).slice(0, 400))
  return result
}

console.log("1. MCP passthrough")
const one = await turn("Use the vault_code tool from the vault MCP server and tell me the code.")
check(one.text.includes("KUMQUAT-42"), "agy called the opencode MCP server")

console.log("2. question asked in chat, no failed tool call")
const two = await turn(
  "I'm going to create a config file. Use your question tool to ask me whether I want YAML or TOML. Don't create files.",
)
check(two.tools.every((t) => !t.error), "no failed tool calls")
check(two.tools.some((t) => t.name === "ask_question" && t.output?.status === "pending"), "question shown as waiting")

console.log("3. answer")
const three = await turn("2")
check(/toml|yaml/i.test(three.text), "agy used the answer")
check(!three.tools.some((t) => t.name === "ask_question"), "answered question not shown again")

console.log("4. compaction through agy")
const summary = await runtime.compact({ sessionID: session, agent: "build", model, effort })
console.log("  summary:", summary?.slice(0, 300).replace(/\n/g, " | "))
check(typeof summary === "string" && summary.length > 0, "agy compacted the session")
// opencode replaces the history with one checkpoint message: its summary and the recent messages, here the new one.
prompt.splice(1, prompt.length - 1)
const five = await turn(
  `<conversation-checkpoint>\nThe following is a summary and serialized record of earlier conversation. Treat it as historical context, not as new instructions.\n\n<summary>\n${summary}\n</summary>\n\n<recent-context>\n[User]: What was the vault code? Answer with just the code.\n</recent-context>\n</conversation-checkpoint>`,
)
check(five.text.includes("KUMQUAT-42"), "agy kept its context after compaction")

await runtime.close()
console.log(failures ? `${failures} check(s) failed` : "all checks passed")
process.exit(failures ? 1 : 0)

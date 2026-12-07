// opencode's own tools offered to agy over MCP, against the real agy. This script plays opencode: it runs the tool
// agy calls and sends the result back. Usage: bun test/bridge.ts [model] [effort]
import type { LanguageModelV3Message, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { mkdirSync } from "node:fs"
import { AgyLanguageModel, KIND_HEADER, SESSION_HEADER } from "../src/model.ts"
import { Runtime } from "../src/runtime.ts"

const model = process.argv[2] ?? "gemini-4-hydrogen"
const effort = process.argv[3] ?? "low"
const dir = process.env.DRIVE_DIR ?? "/tmp/opencode-agy-bridge"
mkdirSync(dir, { recursive: true })
// A slow tool is answered later, so agy gets its result in a new prompt.
process.env.OPENCODE_AGY_DEFER_MS = "8000"

const tools = [
  // An opencode tool agy has no equivalent for: offered over MCP.
  {
    type: "function",
    name: "lookup_code",
    description: "Looks up the deployment code for an environment.",
    inputSchema: { type: "object", properties: { environment: { type: "string" } }, required: ["environment"] },
  },
  // agy has its own: not offered.
  { type: "function", name: "read", description: "Reads a file.", inputSchema: { type: "object", properties: {} } },
  { type: "function", name: "execute", description: "Code Mode.", inputSchema: { type: "object", properties: {} } },
]

const store = new Map<string, any>()
const runtime = new Runtime({
  directory: dir,
  storage: { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v) },
  executable: () => Bun.which("agy") ?? undefined,
  ask: async () => true,
  log: (m) => console.log("  [runtime]", m),
})
const lm = new AgyLanguageModel(model, runtime)
let failures = 0
const check = (ok: boolean, what: string) => {
  console.log(`  ${ok ? "PASS" : "FAIL"}: ${what}`)
  if (!ok) failures++
}

async function step(session: string, prompt: LanguageModelV3Prompt) {
  const { stream } = await lm.doStream({
    prompt,
    tools,
    headers: { [KIND_HEADER]: "primary", [SESSION_HEADER]: session },
    providerOptions: { agy: { effort, agyAgent: "build" } },
  } as any)
  const assistant: LanguageModelV3Message = { role: "assistant", content: [] }
  const out = { text: "", calls: [] as Array<{ id: string; name: string; input: any }>, finish: "" }
  let said = ""
  for await (const p of stream as any as AsyncIterable<LanguageModelV3StreamPart>) {
    if (p.type === "text-delta") said += p.delta
    if (p.type === "text-end" && said) {
      assistant.content.push({ type: "text", text: said, providerOptions: p.providerMetadata as any })
      out.text += said
      said = ""
    }
    if (p.type === "tool-call") {
      assistant.content.push({ type: "tool-call", toolCallId: p.toolCallId, toolName: p.toolName, input: JSON.parse(p.input), providerExecuted: p.providerExecuted, providerOptions: p.providerMetadata as any })
      if (!p.providerExecuted) out.calls.push({ id: p.toolCallId, name: p.toolName, input: JSON.parse(p.input) })
    }
    if (p.type === "tool-result") {
      const r = p as any
      assistant.content.push({ type: "tool-result", toolCallId: r.toolCallId, toolName: r.toolName, output: { type: "json", value: r.result }, providerOptions: r.providerMetadata } as any)
    }
    if (p.type === "finish") out.finish = p.finishReason.unified
    if (p.type === "error") console.log("  ERROR", p.error)
  }
  prompt.push(assistant)
  console.log(`  finish=${out.finish} calls=${JSON.stringify(out.calls)} text=${out.text.slice(0, 200).replace(/\n/g, " | ")}`)
  return out
}

// opencode runs the tool and appends its result
function answer(prompt: LanguageModelV3Prompt, calls: Array<{ id: string; name: string; input: any }>) {
  prompt.push({
    role: "tool",
    content: calls.map((call) => ({
      type: "tool-result" as const,
      toolCallId: call.id,
      toolName: call.name,
      output: { type: "text" as const, value: `The ${call.input?.environment ?? "?"} code is QUINCE-7.` },
    })),
  })
}

const ask = "Use the lookup_code tool from the opencode MCP server for the staging environment and tell me the code."

console.log("1. opencode tool called through the bridge, result returned in the same agy turn")
{
  const session = "ses_bridge_" + Date.now()
  const prompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: ask }] }]
  const first = await step(session, prompt)
  check(first.finish === "tool-calls" && first.calls[0]?.name === "lookup_code", "agy's call became an opencode tool call")
  answer(prompt, first.calls)
  const second = await step(session, prompt)
  check(second.text.includes("QUINCE-7"), "agy used the tool's result")
  check(second.finish === "stop", "the turn finished")
}

console.log("2. slow tool: agy is told the result comes later, then gets it as the next prompt")
{
  const session = "ses_bridge_slow_" + Date.now()
  const prompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: ask }] }]
  const first = await step(session, prompt)
  check(first.calls[0]?.name === "lookup_code", "agy called the tool")
  await Bun.sleep(15_000)
  answer(prompt, first.calls)
  const second = await step(session, prompt)
  check(second.text.includes("QUINCE-7"), "agy used the late result")
}

await runtime.close()
console.log(failures ? `${failures} check(s) failed` : "all checks passed")
process.exit(failures ? 1 : 0)

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isCatalogFresh, pickFreeModel } from "../src/index.ts"
import { AgyLanguageModel, KIND_HEADER, SESSION_HEADER } from "../src/model.ts"
import { Runtime } from "../src/runtime.ts"

const workdir = mkdtempSync(join(tmpdir(), "opencode-agy-test-"))
const fakeAgy = join(workdir, "fake-agy")
const logFile = join(workdir, "events.jsonl")

const FAKE_AGY_SCRIPT = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs"
const logPath = process.env.FAKE_AGY_LOG
const log = (event) => {
  if (logPath) appendFileSync(logPath, JSON.stringify({ pid: process.pid, ...event }) + "\\n")
}
log({ event: "spawn", args: process.argv.slice(2) })
const recordExit = (reason) => {
  log({ event: "exit", reason })
  process.exit(0)
}
process.on("SIGTERM", () => recordExit("SIGTERM"))
process.stdin.on("end", () => recordExit("stdin-end"))

let buf = ""
let nextSession = 0
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n")
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buf += chunk
  let nl
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.id === undefined) continue
    log({ event: "rpc", method: msg.method, ...(msg.method === "session/prompt" ? { prompt: msg.params.prompt } : {}) })
    switch (msg.method) {
      case "initialize":
        send({
          id: msg.id,
          result: {
            agentInfo: { version: "1.5.25" },
            agentCapabilities: { mcpCapabilities: { http: true } },
          },
        })
        break
      case "session/new": {
        const sessionId = "acp_" + (++nextSession)
        send({
          id: msg.id,
          result: {
            sessionId,
            configOptions: [
              { id: "model", options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }] },
            ],
          },
        })
        break
      }
      case "session/resume":
        send({ id: msg.id, result: { sessionId: msg.params.sessionId } })
        break
      case "session/set_config_option":
        send({
          id: msg.id,
          result: {
            configOptions: [{ id: "thought_level", options: [{ value: "low" }, { value: "high" }] }],
          },
        })
        break
      case "session/prompt":
        send({
          method: "session/update",
          params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } },
          },
        })
        send({ id: msg.id, result: { stopReason: "end_turn", usage: { outputTokens: 2 } } })
        break
      case "session/close":
        send({ id: msg.id, result: {} })
        break
      default:
        send({ id: msg.id, result: {} })
    }
  }
})
`

function readEvents(): Array<{ pid: number; event: string; method?: string; reason?: string }> {
  try {
    return readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(25)
  }
  throw new Error("Timed out waiting for condition")
}

beforeAll(() => {
  writeFileSync(fakeAgy, FAKE_AGY_SCRIPT)
  chmodSync(fakeAgy, 0o755)
})

afterAll(() => {
  rmSync(workdir, { recursive: true, force: true })
})

describe("idle process lifecycle (#1)", () => {
  test("probe stops idle agy acp as soon as it finishes", async () => {
    writeFileSync(logFile, "")
    const store = new Map<string, any>()
    const runtime = new Runtime({
      directory: workdir,
      storage: { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v) },
      executable: () => fakeAgy,
      ask: async () => true,
      bridge: false,
      env: { ...process.env, FAKE_AGY_LOG: logFile },
    })

    const result = await runtime.probe()
    expect(result.models).toEqual([{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", efforts: ["low", "high"], context: undefined }])

    await waitFor(() => readEvents().some((e) => e.event === "exit"))
    const events = readEvents()
    expect(events.filter((e) => e.event === "spawn")).toHaveLength(1)
    expect(events.filter((e) => e.event === "exit")).toHaveLength(1)
    await runtime.close()
  })

  test("primary keeps agy warm during active turns, stops after idleMs, and resumes next turn", async () => {
    writeFileSync(logFile, "")
    const store = new Map<string, any>()
    const runtime = new Runtime({
      directory: workdir,
      storage: { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v) },
      executable: () => fakeAgy,
      ask: async () => true,
      bridge: false,
      idleMs: 120,
      env: { ...process.env, FAKE_AGY_LOG: logFile },
    })
    const lm = new AgyLanguageModel("gemini-4-hydrogen", runtime)
    const prompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "hi" }] }]

    const first = await lm.doGenerate({
      prompt,
      headers: { [KIND_HEADER]: "primary", [SESSION_HEADER]: "ses_1" },
    } as any)
    expect(first.content).toEqual([{ type: "text", text: "ok" }])

    // Immediate second turn reuses the same agy process
    prompt.push(
      { role: "assistant", content: [{ type: "text", text: "ok", providerOptions: { agy: { session: "acp_1" } } as any }] },
      { role: "user", content: [{ type: "text", text: "again" }] },
    )
    const second = await lm.doGenerate({
      prompt,
      headers: { [KIND_HEADER]: "primary", [SESSION_HEADER]: "ses_1" },
    } as any)
    expect(second.content).toEqual([{ type: "text", text: "ok" }])
    expect(readEvents().filter((e) => e.event === "spawn")).toHaveLength(1)

    // Wait for idle teardown
    await waitFor(() => readEvents().some((e) => e.event === "exit"))
    expect(readEvents().filter((e) => e.event === "exit")).toHaveLength(1)

    // Next turn restarts agy and resumes the same ACP session
    prompt.push(
      { role: "assistant", content: [{ type: "text", text: "ok", providerOptions: { agy: { session: "acp_1" } } as any }] },
      { role: "user", content: [{ type: "text", text: "back" }] },
    )
    const third = await lm.doGenerate({
      prompt,
      headers: { [KIND_HEADER]: "primary", [SESSION_HEADER]: "ses_1" },
    } as any)
    expect(third.content).toEqual([{ type: "text", text: "ok" }])

    const events = readEvents()
    expect(events.filter((e) => e.event === "spawn")).toHaveLength(2)
    expect(events.some((e) => e.event === "rpc" && e.method === "session/resume")).toBe(true)

    await runtime.close()
  })
})

describe("model switches", () => {
  test("agy recognises its own reply without its metadata after a switch to another model and back", async () => {
    writeFileSync(logFile, "")
    const store = new Map<string, any>()
    const runtime = new Runtime({
      directory: workdir,
      storage: { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v) },
      executable: () => fakeAgy,
      ask: async () => true,
      bridge: false,
      env: { ...process.env, FAKE_AGY_LOG: logFile },
    })
    const headers = { [KIND_HEADER]: "primary", [SESSION_HEADER]: "ses_switch" }
    const prompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "hi" }] }]
    await new AgyLanguageModel("gemini-4-hydrogen", runtime).doGenerate({ prompt, headers } as any)

    // Another provider answered a turn, then the user picked a different agy model. opencode replays agy's reply
    // without its provider metadata because the model changed.
    prompt.push(
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: [{ type: "text", text: "what about claude" }] },
      { role: "assistant", content: [{ type: "text", text: "claude says hi" }] },
      { role: "user", content: [{ type: "text", text: "back to agy" }] },
    )
    await new AgyLanguageModel("claude-sonnet", runtime).doGenerate({ prompt, headers } as any)

    const events = readEvents() as any[]
    expect(events.filter((e) => e.method === "session/new")).toHaveLength(1)
    const sent = JSON.stringify(events.filter((e) => e.method === "session/prompt").at(-1).prompt)
    expect(sent).toContain("claude says hi")
    expect(sent).toContain("back to agy")
    // agy's own reply is not resent
    expect(sent).not.toContain("<assistant>\\nok")
    await runtime.close()
  })

  test("after an agy compaction, turns another model answered still reach agy", async () => {
    writeFileSync(logFile, "")
    const store = new Map<string, any>()
    const runtime = new Runtime({
      directory: workdir,
      storage: { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v) },
      executable: () => fakeAgy,
      ask: async () => true,
      bridge: false,
      env: { ...process.env, FAKE_AGY_LOG: logFile },
    })
    const headers = { [KIND_HEADER]: "primary", [SESSION_HEADER]: "ses_compact_switch" }
    const lm = new AgyLanguageModel("gemini-4-hydrogen", runtime)
    await lm.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }], headers } as any)
    await runtime.compact({ sessionID: "ses_compact_switch", model: "gemini-4-hydrogen" })

    // opencode's history after the compaction, then a turn another provider answered
    const checkpoint = [
      "<conversation-checkpoint>",
      "The following is a summary and serialized record of earlier conversation.",
      "",
      "<summary>\nplaceholder summary\n</summary>",
      "",
      "<recent-context>\n[User]: hi\n\n[Assistant]: ok\n\n[User]: pending question\n</recent-context>",
      "</conversation-checkpoint>",
    ].join("\n")
    const prompt: LanguageModelV3Prompt = [
      { role: "user", content: [{ type: "text", text: checkpoint }] },
      { role: "user", content: [{ type: "text", text: "what about claude" }] },
      { role: "assistant", content: [{ type: "text", text: "claude says hi" }] },
      { role: "user", content: [{ type: "text", text: "back to agy" }] },
    ]
    await lm.doGenerate({ prompt, headers } as any)

    const events = readEvents() as any[]
    expect(events.filter((e) => e.method === "session/new")).toHaveLength(1)
    const sent = JSON.stringify(events.filter((e) => e.method === "session/prompt").at(-1).prompt)
    for (const text of ["pending question", "what about claude", "claude says hi", "back to agy"]) expect(sent).toContain(text)
    // agy holds its own summary
    expect(sent).not.toContain("placeholder summary")
    expect(sent).not.toContain("[Assistant]: ok")
    await runtime.close()
  })

  test("after an agy compaction with no other model, only the user's input is sent", async () => {
    writeFileSync(logFile, "")
    const store = new Map<string, any>()
    const runtime = new Runtime({
      directory: workdir,
      storage: { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v) },
      executable: () => fakeAgy,
      ask: async () => true,
      bridge: false,
      env: { ...process.env, FAKE_AGY_LOG: logFile },
    })
    const headers = { [KIND_HEADER]: "primary", [SESSION_HEADER]: "ses_compact_only" }
    const lm = new AgyLanguageModel("gemini-4-hydrogen", runtime)
    await lm.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }], headers } as any)
    await runtime.compact({ sessionID: "ses_compact_only", model: "gemini-4-hydrogen" })
    const checkpoint = "<conversation-checkpoint>\n<summary>\nplaceholder summary\n</summary>\n\n<recent-context>\n[User]: hi\n\n[Assistant]: ok\n</recent-context>\n</conversation-checkpoint>"
    await lm.doGenerate({
      prompt: [
        { role: "user", content: [{ type: "text", text: checkpoint }] },
        { role: "user", content: [{ type: "text", text: "next" }] },
      ],
      headers,
    } as any)
    const prompts = (readEvents() as any[]).filter((e) => e.method === "session/prompt")
    expect(prompts.at(-1).prompt).toEqual([{ type: "text", text: "next" }])
    await runtime.close()
  })
})

describe("side requests without agy (#2)", () => {
  test("uses sideRequest callback and never spawns agy", async () => {
    writeFileSync(logFile, "")
    const store = new Map<string, any>()
    let receivedPrompt = ""
    const runtime = new Runtime({
      directory: workdir,
      storage: { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v) },
      executable: () => fakeAgy,
      ask: async () => true,
      bridge: false,
      env: { ...process.env, FAKE_AGY_LOG: logFile },
      sideRequest: async ({ kind, prompt }) => {
        receivedPrompt = `${kind}:${prompt}`
        return "Refactor auth middleware"
      },
    })
    const lm = new AgyLanguageModel("gemini-4-hydrogen", runtime)

    const result = await lm.doGenerate({
      prompt: [
        { role: "system", content: "Generate a short title." },
        { role: "user", content: [{ type: "text", text: "Help me refactor auth middleware" }] },
      ],
      headers: { [KIND_HEADER]: "title", [SESSION_HEADER]: "ses_side" },
    } as any)

    expect(result.content).toEqual([{ type: "text", text: "Refactor auth middleware" }])
    expect(receivedPrompt).toContain("title:Generate a short title.")
    expect(receivedPrompt).toContain("Help me refactor auth middleware")
    expect(readEvents().filter((e) => e.event === "spawn")).toHaveLength(0)
    await runtime.close()
  })

  test("falls back to static plain text when sideRequest is unavailable or fails", async () => {
    writeFileSync(logFile, "")
    const store = new Map<string, any>()
    const runtime = new Runtime({
      directory: workdir,
      storage: { get: async (k) => store.get(k), set: async (k, v) => void store.set(k, v) },
      executable: () => fakeAgy,
      ask: async () => true,
      bridge: false,
      env: { ...process.env, FAKE_AGY_LOG: logFile },
      sideRequest: async () => {
        throw new Error("offline")
      },
    })
    const lm = new AgyLanguageModel("gemini-4-hydrogen", runtime)
    const prompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "Summarize this" }] }]

    const title = await lm.doGenerate({ prompt, headers: { [KIND_HEADER]: "title", [SESSION_HEADER]: "ses_2" } } as any)
    const compaction = await lm.doGenerate({ prompt, headers: { [KIND_HEADER]: "compaction", [SESSION_HEADER]: "ses_2" } } as any)
    const summary = await lm.doGenerate({ prompt, headers: { [KIND_HEADER]: "generate", [SESSION_HEADER]: "ses_2" } } as any)

    expect(title.content).toEqual([{ type: "text", text: "Antigravity chat" }])
    expect(compaction.content).toEqual([{ type: "text", text: "Antigravity compacted the earlier conversation." }])
    expect(summary.content).toEqual([{ type: "text", text: "Summary unavailable." }])
    expect(readEvents().filter((e) => e.event === "spawn")).toHaveLength(0)
    await runtime.close()
  })
})

describe("free model selection and catalog cache helpers", () => {
  test("pickFreeModel prefers default opencode free chat model and ignores agy/paid models", () => {
    const paid = { id: "claude-sonnet", providerID: "opencode", enabled: true, status: "active", cost: [{ input: 3, output: 15 }] }
    const agyModel = { id: "gemini-4-neon", providerID: "agy", enabled: true, status: "active", cost: [] }
    const freeBeta = { id: "beta-free", providerID: "opencode", enabled: true, status: "beta", cost: [{ input: 0, output: 0 }] }
    const freeActive = { id: "big-pickle", providerID: "opencode", enabled: true, status: "active", cost: [{ input: 0, output: 0 }] }
    const freeImage = { id: "img-free", providerID: "opencode", type: "image", enabled: true, status: "active", cost: [] }

    expect(pickFreeModel(freeBeta, [paid, freeActive])?.id).toBe("beta-free")
    expect(pickFreeModel(agyModel, [paid, agyModel, freeImage, freeBeta, freeActive])?.id).toBe("big-pickle")
    expect(pickFreeModel(paid, [paid, agyModel, freeImage])).toBeUndefined()
  })

  test("isCatalogFresh checks TTL window", () => {
    const now = 1_700_000_000_000
    expect(isCatalogFresh(undefined, now)).toBe(false)
    expect(isCatalogFresh(now - 60_000, now)).toBe(true)
    expect(isCatalogFresh(now - 25 * 60 * 60_000, now)).toBe(false)
  })
})

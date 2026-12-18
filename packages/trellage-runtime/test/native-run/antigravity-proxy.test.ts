import { afterEach, describe, expect, test } from "bun:test"
import { startAntigravityProxy, translateRequest } from "../../src/native-run/antigravity-proxy.ts"

const servers: ReturnType<typeof Bun.serve>[] = []

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
})

const gemini = {
  contents: [{ role: "user", parts: [{ text: "Hello" }] }],
  generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } },
}

// Base64 encoding of the documented Gemini skip_thought_signature_validator sentinel.
const EXPECTED_SKIP_THOUGHT_SIGNATURE = "c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I="

describe("Antigravity proxy", () => {
  test("translates effort, tools, and matching tool results while rejecting mismatched response IDs", () => {
    const request = translateRequest(
      {
        ...gemini,
        contents: [
          ...gemini.contents,
          { role: "model", parts: [{ functionCall: { name: "read", args: { path: "a" } } }] },
          {
            role: "user",
            parts: [{ functionResponse: { name: "read", response: { result: "ok" } } }],
          },
        ],
        tools: [
          {
            functionDeclarations: [
              {
                name: "read",
                parameters: { type: "OBJECT", properties: { path: { type: "STRING" } } },
              },
            ],
          },
        ],
      },
      "gemini-4-neon",
      true,
    )

    expect(request.reasoning_effort).toBe("high")
    expect(request.messages).toEqual([
      { role: "user", content: "Hello" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: '{"result":"ok"}' },
    ])
    expect("tools" in request && request.tools).toEqual([
      {
        type: "function",
        function: {
          name: "read",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ])
    expect(() =>
      translateRequest(
        {
          contents: [
            { role: "model", parts: [{ functionCall: { id: "call_expected", name: "read", args: {} } }] },
            { role: "user", parts: [{ functionResponse: { id: "call_wrong", name: "read", response: {} } }] },
          ],
        },
        "model",
        true,
      ),
    ).toThrow("function response has no matching call")
    expect(() => translateRequest({ contents: [{ role: "user", parts: [{ fileData: {} }] }] }, "model", true)).toThrow(
      "unsupported content part",
    )
    expect(translateRequest({ contents: gemini.contents }, "model", true, "low").reasoning_effort).toBe("low")
    expect(() => translateRequest({ ...gemini, generationConfig: { topK: 5 } }, "model", true)).toThrow(
      "unsupported generation option",
    )
  })

  test("streams tool calls and errors without exposing an unauthenticated route", async () => {
    let received: unknown
    const receivedAuth: Array<string | null> = []

    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        receivedAuth.push(request.headers.get("authorization"))
        received = await request.json()

        return new Response(
          [
            'data: {"choices":[{"index":0,"delta":{"content":"Hello "},"finish_reason":null}]}',
            'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"read","arguments":"{\\"path\\":"}}]},"finish_reason":null}]}',
            'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a\\"}"}}]},"finish_reason":"tool_calls"}]}',
            "data: [DONE]",
            "",
          ].join("\n\n"),
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })

    servers.push(upstream)
    const proxy = startAntigravityProxy(`http://127.0.0.1:${upstream.port}/v1`)
    servers.push(proxy.server)
    const url = `${proxy.baseUrl}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`
    expect((await fetch(url, { method: "POST", body: JSON.stringify(gemini) })).status).toBe(404)

    const response = await fetch(url, {
      method: "POST",
      headers: { "x-goog-api-key": proxy.token },
      body: JSON.stringify(gemini),
    })

    expect(response.status).toBe(200)
    expect(receivedAuth).toEqual(["Bearer local-copilot-proxy"])
    expect(received).toMatchObject({
      model: "gemini-4-neon",
      reasoning_effort: "high",
      stream: true,
    })
    const output = await response.text()
    expect(output).toContain('"text":"Hello "')
    expect(output).toContain('"functionCall":{"id":"call_a","name":"read","args":{"path":"a"}}')
    expect(output).toContain(`"thoughtSignature":"${EXPECTED_SKIP_THOUGHT_SIGNATURE}"`)
    expect(output).toContain('"finishReason":"STOP"')
  })

  test("propagates upstream errors", async () => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ error: { message: "no" } }, { status: 429 }),
    })

    servers.push(upstream)
    const proxy = startAntigravityProxy(`http://127.0.0.1:${upstream.port}/v1`)
    servers.push(proxy.server)

    const response = await fetch(`${proxy.baseUrl}/v1beta/models/gemini-4-neon:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": proxy.token },
      body: JSON.stringify(gemini),
    })

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ error: { message: "no" } })
  })
})

import { describe, expect, test } from "bun:test"
import { createAntigravityProxyHandler, translateRequest } from "../../src/native-run/antigravity-proxy.ts"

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
    let receivedUrl = ""
    let receivedBody = ""
    const receivedAuth: Array<string | null> = []
    const token = "a".repeat(64)

    const handler = createAntigravityProxyHandler({
      token,
      upstreamBase: "http://127.0.0.1:8080/v1",
      upstreamFetch: async (input, init) => {
        receivedUrl = input
        const request = new Request(input, init)
        receivedAuth.push(request.headers.get("authorization"))
        receivedBody = await request.text()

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

    const url = `http://127.0.0.1:9999/${token}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`

    const unauthenticated = await handler(new Request(url, { method: "POST", body: JSON.stringify(gemini) }))
    expect(unauthenticated.status).toBe(404)

    const response = await handler(
      new Request(url, {
        method: "POST",
        headers: { "x-goog-api-key": token },
        body: JSON.stringify(gemini),
      }),
    )

    expect(response.status).toBe(200)
    expect(receivedUrl).toBe("http://127.0.0.1:8080/v1/chat/completions")
    expect(receivedAuth).toEqual(["Bearer local-copilot-proxy"])
    expect(JSON.parse(receivedBody)).toMatchObject({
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
    const token = "b".repeat(64)

    const handler = createAntigravityProxyHandler({
      token,
      upstreamBase: "http://127.0.0.1:8080/v1",
      upstreamFetch: async () => Response.json({ error: { message: "no" } }, { status: 429 }),
    })

    const response = await handler(
      new Request(`http://127.0.0.1:9999/${token}/v1beta/models/gemini-4-neon:generateContent`, {
        method: "POST",
        headers: { "x-goog-api-key": token },
        body: JSON.stringify(gemini),
      }),
    )

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ error: { message: "no" } })
  })
})

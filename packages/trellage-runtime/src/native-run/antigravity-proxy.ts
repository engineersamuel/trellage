import { randomBytes } from "node:crypto"
import { Predicate } from "effect"

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

type ObjectValue = { [key: string]: Json }

function object(value: Json | undefined, label: string): ObjectValue {
  if (!Predicate.isRecord(value)) throw new Error(`${label} must be an object`)

  return value
}

function array(value: Json | undefined, label: string): Json[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`)

  return value
}

function text(value: Json | undefined, label: string): string {
  if (!Predicate.isString(value) || !value) throw new Error(`${label} must be a nonempty string`)

  return value
}

function schema(value: Json): Json {
  if (Array.isArray(value)) return value.map(schema)

  if (!Predicate.isRecord(value)) return value

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === "type" && Predicate.isString(item) ? item.toLowerCase() : schema(item),
    ]),
  )
}

function supportedKeys(value: ObjectValue, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`unsupported ${label}: ${key}`)
  }
}

type ContentState = {
  segments: Json[]
  calls: Json[]
  responses: Json[]
  pending: Map<string, string[]>
  nextCall: number
}

type ToolFunction = { name: string; description?: Json; parameters?: Json }

function appendPart(part: ObjectValue, state: ContentState): void {
  if (Predicate.isString(part.text)) {
    if (part.thought !== true) state.segments.push({ type: "text", text: part.text })
  } else if (part.inlineData || part.inline_data) {
    const image = object(part.inlineData ?? part.inline_data, "inline data")
    const mime = text(image.mimeType ?? image.mime_type, "inline data MIME type")

    if (!mime.startsWith("image/")) throw new Error(`unsupported inline data MIME type: ${mime}`)
    state.segments.push({
      type: "image_url",
      image_url: { url: `data:${mime};base64,${text(image.data, "inline data")}` },
    })
  } else if (part.functionCall || part.function_call) {
    const call = object(part.functionCall ?? part.function_call, "function call")
    const name = text(call.name, "function name")
    const id = Predicate.isString(call.id) && call.id ? call.id : `call_${++state.nextCall}`
    const queue = state.pending.get(name) ?? []
    queue.push(id)
    state.pending.set(name, queue)
    state.calls.push({ id, type: "function", function: { name, arguments: JSON.stringify(call.args ?? {}) } })
  } else if (part.functionResponse || part.function_response) {
    const result = object(part.functionResponse ?? part.function_response, "function response")
    const name = text(result.name, "function response name")
    const queue = state.pending.get(name)
    const explicitId = Predicate.isString(result.id) && result.id ? result.id : undefined
    const id = explicitId ?? queue?.[0]
    const index = id && queue ? queue.indexOf(id) : -1

    if (!id || index < 0) throw new Error(`function response has no matching call: ${name}`)
    queue!.splice(index, 1)
    state.responses.push({ role: "tool", tool_call_id: id, content: JSON.stringify(result.response ?? {}) })
  } else {
    throw new Error(`unsupported content part: ${Object.keys(part).join(", ")}`)
  }
}

function appendSystem(body: ObjectValue, messages: Json[]): void {
  const system = body.systemInstruction ?? body.system_instruction

  if (!system) return
  const parts = array(object(system, "system instruction").parts, "system instruction parts")
  messages.push({
    role: "system",
    content: parts.map((part) => text(object(part, "system part").text, "system text")).join("\n"),
  })
}

function messagesFor(body: ObjectValue): Json[] {
  const messages: Json[] = []
  appendSystem(body, messages)

  const state: ContentState = { segments: [], calls: [], responses: [], pending: new Map(), nextCall: 0 }

  for (const entry of array(body.contents, "contents")) {
    const content = object(entry, "content")
    const role = text(content.role, "content role")

    if (role !== "model" && role !== "user") throw new Error(`unsupported content role: ${role}`)
    state.segments = []
    state.calls = []
    state.responses = []

    for (const item of array(content.parts, "content parts")) {
      appendPart(object(item, "content part"), state)
    }

    if (state.responses.length) {
      if (state.segments.length || state.calls.length)
        throw new Error("mixed function responses and other content are unsupported")
      messages.push(...state.responses)
      continue
    }

    const segments = state.segments

    const message = {
      role: role === "model" ? "assistant" : "user",
      content:
        segments.length === 1 && object(segments[0], "segment").type === "text"
          ? (object(segments[0], "segment").text ?? null)
          : segments.length
            ? segments
            : null,
    }

    if (state.calls.length) {
      if (role !== "model") throw new Error("function calls require model role")
      messages.push({ ...message, tool_calls: state.calls })
    } else {
      messages.push(message)
    }
  }

  return messages
}

function toolsFor(body: ObjectValue): Json[] {
  if (!body.tools) return []

  return array(body.tools, "tools").flatMap((group) => {
    const declarations =
      object(group, "tool group").functionDeclarations ?? object(group, "tool group").function_declarations

    return array(declarations, "function declarations").map((item) => {
      const declaration = object(item, "function declaration")
      const parameters = declaration.parametersJsonSchema ?? declaration.parameters
      const fn: ToolFunction = { name: text(declaration.name, "function name") }

      if (declaration.description !== undefined) fn.description = declaration.description

      if (parameters !== undefined) fn.parameters = schema(parameters)

      return { type: "function", function: fn }
    })
  })
}

export function translateRequest(body: ObjectValue, model: string, stream: boolean, defaultEffort = "high") {
  supportedKeys(
    body,
    ["contents", "systemInstruction", "system_instruction", "generationConfig", "generation_config", "tools"],
    "request field",
  )
  const result = { model, messages: messagesFor(body), stream }
  const config = object(body.generationConfig ?? body.generation_config ?? {}, "generation config")
  supportedKeys(
    config,
    ["maxOutputTokens", "temperature", "topP", "stopSequences", "thinkingConfig", "thinking_config"],
    "generation option",
  )

  const generationOptions = Object.fromEntries(
    [
      ["maxOutputTokens", "max_tokens"],
      ["temperature", "temperature"],
      ["topP", "top_p"],
      ["stopSequences", "stop"],
    ].flatMap(([from, to]) => (from && to && config[from] !== undefined ? [[to, config[from]]] : [])),
  )

  const thinking = config.thinkingConfig ?? config.thinking_config
  let effort = defaultEffort

  if (thinking) {
    const options = object(thinking, "thinking config")
    supportedKeys(
      options,
      ["thinkingLevel", "thinking_level", "includeThoughts", "include_thoughts"],
      "thinking option",
    )
    const level = options.thinkingLevel ?? options.thinking_level

    if (level !== undefined) effort = text(level, "thinking level").toLowerCase()
  }

  if (!["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(effort)) {
    throw new Error(`unsupported thinking level: ${effort}`)
  }

  const tools = toolsFor(body)
  const output = { ...result, ...generationOptions, reasoning_effort: effort }

  return tools.length ? { ...output, tools } : output
}

function candidate(parts: Json[], finish?: string) {
  let finishReason: string | undefined

  if (finish) {
    const reasons = new Map([
      ["stop", "STOP"],
      ["tool_calls", "STOP"],
      ["length", "MAX_TOKENS"],
      ["content_filter", "SAFETY"],
    ])

    const reason = reasons.get(finish)

    if (!reason) throw new Error(`unsupported upstream finish reason: ${finish}`)
    finishReason = reason
  }

  const value = { content: { role: "model", parts }, index: 0 }

  return { candidates: [finishReason ? { ...value, finishReason } : value] }
}

function parseJson(value: string): Json {
  const result: Json = JSON.parse(value)

  return result
}

const SKIP_THOUGHT_SIGNATURE = Buffer.from("skip_thought_signature_validator").toString("base64")

function toolPart(item: Json): Json {
  const call = object(item, "tool call")
  const fn = object(call.function, "tool function")

  return {
    functionCall: {
      id: text(call.id, "tool call id"),
      name: text(fn.name, "tool name"),
      args: parseJson(text(fn.arguments, "tool arguments")),
    },
    thoughtSignature: SKIP_THOUGHT_SIGNATURE,
  }
}

function responseParts(message: ObjectValue): Json[] {
  const parts: Json[] = []

  if (Predicate.isString(message.reasoning_content) && message.reasoning_content)
    parts.push({ text: message.reasoning_content, thought: true })

  if (Predicate.isString(message.content) && message.content) parts.push({ text: message.content })

  if (message.tool_calls) {
    parts.push(...array(message.tool_calls, "tool calls").map(toolPart))
  }

  return parts
}

type PartialCall = { id: string; name: string; arguments: string }

function appendToolDeltas(deltas: Json, calls: Map<number, PartialCall>): void {
  array(deltas, "tool call deltas").forEach((item) => {
    const call = object(item, "tool call delta")

    if (!Predicate.isNumber(call.index)) throw new Error("tool call delta has no index")
    const current = calls.get(call.index) ?? { id: "", name: "", arguments: "" }

    if (Predicate.isString(call.id)) current.id += call.id

    if (call.function) {
      const fn = object(call.function, "tool function delta")

      if (Predicate.isString(fn.name)) current.name += fn.name

      if (Predicate.isString(fn.arguments)) current.arguments += fn.arguments
    }

    calls.set(call.index, current)
  })
}

function streamResponse(upstream: Response): Response {
  if (!upstream.body) throw new Error("upstream returned no stream")
  const reader = upstream.body.getReader()
  const encoder = new TextEncoder()

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const decoder = new TextDecoder()
      let buffer = ""
      let finished = false
      const calls = new Map<number, PartialCall>()
      const send = (value: ObjectValue) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`))

      const consume = (event: string) => {
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n")

        if (!data || data === "[DONE]") return
        const chunk = object(parseJson(data), "stream chunk")

        for (const choiceValue of array(chunk.choices, "stream choices")) {
          const choice = object(choiceValue, "stream choice")
          const delta = object(choice.delta ?? {}, "stream delta")

          const parts = responseParts({
            content: delta.content ?? null,
            reasoning_content: delta.reasoning_content ?? null,
          })

          if (parts.length) send(candidate(parts))

          if (delta.tool_calls) appendToolDeltas(delta.tool_calls, calls)

          if (Predicate.isString(choice.finish_reason)) {
            const toolParts = responseParts({
              tool_calls: [...calls.values()].map((call) => ({
                id: call.id,
                function: { name: call.name, arguments: call.arguments },
              })),
            })

            send(candidate(toolParts, choice.finish_reason))
            finished = true
          }
        }
      }

      try {
        while (true) {
          const { value, done } = await reader.read()
          buffer += decoder.decode(value, { stream: !done })
          let boundary: RegExpExecArray | null

          while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
            consume(buffer.slice(0, boundary.index))
            buffer = buffer.slice(boundary.index + boundary[0].length)
          }

          if (done) break
        }

        if (buffer.trim()) consume(buffer)

        if (!finished) throw new Error("upstream stream ended without a finish reason")
        controller.close()
      } catch (error) {
        controller.error(error)
      } finally {
        reader.releaseLock()
      }
    },
    cancel() {
      return reader.cancel()
    },
  })

  return new Response(stream, { headers: { "content-type": "text/event-stream" } })
}

export interface AntigravityProxyHandlerOptions {
  readonly token: string
  readonly upstreamBase?: string
  readonly defaultEffort?: string
  readonly upstreamFetch?: (input: string, init?: RequestInit) => Promise<Response>
}

export function createAntigravityProxyHandler(
  options: AntigravityProxyHandlerOptions,
): (request: Request) => Promise<Response> {
  const token = options.token
  const upstreamBase = options.upstreamBase ?? "http://127.0.0.1:8080/v1"
  const defaultEffort = options.defaultEffort ?? "high"
  const upstreamFetch = options.upstreamFetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  const routePattern = new RegExp(`^/${token}/v1beta/models/([^/:]+):(streamGenerateContent|generateContent)$`)

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    const route = routePattern.exec(url.pathname)

    if (!route?.[1] || !route[2] || request.method !== "POST" || request.headers.get("x-goog-api-key") !== token) {
      return new Response("Not found", { status: 404 })
    }

    let payload: ObjectValue

    try {
      const requestBody: Json = await request.json()
      payload = translateRequest(
        object(requestBody, "request"),
        decodeURIComponent(route[1]),
        route[2] === "streamGenerateContent",
        defaultEffort,
      )
    } catch (error) {
      return Response.json({ error: { message: String(error) } }, { status: 400 })
    }

    try {
      const upstream = await upstreamFetch(`${upstreamBase}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer local-copilot-proxy",
        },
        body: JSON.stringify(payload),
        signal: request.signal,
      })

      if (!upstream.ok) {
        return new Response(await upstream.text(), {
          status: upstream.status,
          headers: { "content-type": "application/json" },
        })
      }

      if (payload.stream) return streamResponse(upstream)

      const upstreamBody: Json = await upstream.json()
      const body = object(upstreamBody, "upstream response")
      const choice = object(array(body.choices, "upstream choices")[0], "upstream choice")

      return Response.json(
        candidate(
          responseParts(object(choice.message, "upstream message")),
          text(choice.finish_reason, "finish reason"),
        ),
      )
    } catch (error) {
      return Response.json({ error: { message: `Local proxy request failed: ${String(error)}` } }, { status: 502 })
    }
  }
}

export function startAntigravityProxy(upstreamBase = "http://127.0.0.1:8080/v1", defaultEffort = "high") {
  const token = randomBytes(32).toString("hex")

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createAntigravityProxyHandler({ token, upstreamBase, defaultEffort }),
  })

  return { server, token, baseUrl: `http://127.0.0.1:${server.port}/${token}` }
}

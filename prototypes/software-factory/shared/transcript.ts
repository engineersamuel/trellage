import "./transcript.css"
import { markdown } from "./decisions"
import { approvalMarkdown, planMarkdown } from "./timeline"
import { appendCompact, onFeed, RESYNC, type FeedEvent } from "./feed"
import { toolDiffs, type FileDiff } from "./diff"
import { groupTools, type Group } from "./toolgroups"
import { imagePaths, reconcile, ToolCard, ToolGroup, toolIcon, type CardInput } from "./toolcard"
import { Schema } from "effect"
import { json, runOr } from "./http"
import { StoredEvent } from "./schemas"
import { el } from "./dom"
// Readable transcript of one agent, shared by both UIs. Plain DOM, like the decision center.
// A host renders an empty <div data-transcript="<worker id>">; this module fills it from the
// worker's event backlog and the live feed: chat bubbles, one card per tool call, worker and
// decision links. Clicking a worker link raises window event "sf:select-worker".

/** `seq`: the event that started the item, so a view can scroll to it. */
export type Item = (
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | {
      kind: "tool"
      id: string
      name: string
      args: ToolArgs
      done: boolean
      ok: boolean
      result: string
      detail?: string
      startedAt?: number
      endedAt?: number
    }
  | { kind: "error"; text: string }
  | { kind: "thinking"; text: string }
) & { seq?: number }

type ToolArgs = {
  id?: string
  name?: string
  title?: string
  step?: string
  model?: string
  status?: string
  wait?: boolean
  prompt?: string
  request?: string
  command?: string
  path?: string
  pattern?: string
  query?: string
  url?: string
  confidence?: number
  criteria?: unknown[]
  [key: string]: unknown
}

/** Wrappers the factory adds to prompts; hidden in the transcript. */
const strip = (s: string) =>
  s.replace(/<(ui-format|ui-context|user-instructions|disabled-tools)>[\s\S]*?<\/\1>/g, "").trim()

/** Event time in ms; undefined when the timestamp does not parse. */
const time = (ev: FeedEvent): number | undefined => {
  const t = Date.parse(ev.timestamp)
  return Number.isNaN(t) ? undefined : t
}

/**
 * Arguments of a tool call that is still streaming. Custom tools (apply_patch) stream raw text: it is the input.
 * Function tools stream JSON: string values are recovered from the unfinished text so a file body or patch shows.
 */
export const partialArgs = (input: string): Record<string, unknown> => {
  const t = input.trimStart()
  if (!t.startsWith("{")) return { input }
  try {
    return JSON.parse(t)
  } catch {}
  const out: Record<string, unknown> = {}
  for (const m of t.matchAll(/"([A-Za-z_][\w]*)"\s*:\s*"((?:[^"\\]|\\.)*)("?)/g)) {
    try {
      out[m[1]!] = JSON.parse(`"${m[2]!.replace(/\\$/, "")}"`)
    } catch {
      out[m[1]!] = m[2]
    }
  }
  return out
}

/** Fold raw Copilot SDK events into transcript items. Sub-agent and nested tool events are skipped. */
export const toTranscript = (events: readonly FeedEvent[]): Item[] => {
  const out: Item[] = []
  const tools = new Map<string, Extract<Item, { kind: "tool" }>>()
  const streams = new Map<string, Extract<Item, { kind: "assistant" }>>()
  /** Raw streamed input of tool calls the model is still writing. */
  const raw = new Map<string, string>()
  for (const ev of events) {
    const d = ev.data ?? {}
    if (ev.agentId || (d.parentToolCallId !== undefined && d.parentToolCallId !== null)) continue
    const before = out.length
    switch (ev.type) {
      case "user.message": {
        const text = strip(String(d.content ?? ""))
        if (text) out.push({ kind: "user", text })
        break
      }
      case "assistant.message_delta": {
        let m = streams.get(d.messageId)
        if (!m) {
          m = { kind: "assistant", text: "" }
          streams.set(d.messageId, m)
          out.push(m)
        }
        m.text += d.deltaContent ?? ""
        break
      }
      case "assistant.message": {
        const m = streams.get(d.messageId)
        if (m) m.text = d.content || m.text
        else if (d.content) out.push({ kind: "assistant", text: d.content })
        break
      }
      case "assistant.tool_call_delta": {
        // The model is still writing the call: show its input as it streams (an apply_patch diff grows line by line).
        let t = tools.get(d.toolCallId)
        if (!t) {
          t = {
            kind: "tool" as const,
            id: d.toolCallId,
            name: d.toolName ?? "tool",
            args: {},
            done: false,
            ok: true,
            result: "",
            startedAt: time(ev),
          }
          tools.set(t.id, t)
          raw.set(t.id, "")
          out.push(t)
        }
        if (!raw.has(t.id)) break
        const input = raw.get(t.id)! + String(d.inputDelta ?? "")
        raw.set(t.id, input)
        if (d.toolName) t.name = d.toolName
        t.args = partialArgs(input)
        break
      }
      case "tool.execution_start": {
        const streamed = tools.get(d.toolCallId)
        if (streamed && raw.has(streamed.id)) {
          raw.delete(streamed.id)
          Object.assign(streamed, { name: d.toolName, args: d.arguments ?? streamed.args, startedAt: time(ev) })
          break
        }
        const t = {
          kind: "tool" as const,
          id: d.toolCallId,
          name: d.toolName,
          args: d.arguments ?? {},
          done: false,
          ok: true,
          result: "",
          startedAt: time(ev),
        }
        tools.set(t.id, t)
        out.push(t)
        break
      }
      case "assistant.reasoning":
        if (d.content) out.push({ kind: "thinking", text: String(d.content) })
        break
      case "tool.execution_partial_result": {
        const t = tools.get(d.toolCallId)
        if (t && !t.done && typeof d.partialOutput === "string") t.result = d.partialOutput
        break
      }
      case "tool.execution_complete": {
        const t = tools.get(d.toolCallId)
        if (!t) break
        const c = d.result?.content ?? d.error?.message ?? ""
        Object.assign(t, {
          done: true,
          ok: d.success !== false,
          result: typeof c === "string" ? c : JSON.stringify(c),
          endedAt: time(ev),
        })
        // Edits carry their unified diff here (Copilot SDK; Claude via claude.ts).
        if (typeof d.result?.detailedContent === "string") t.detail = d.result.detailedContent
        break
      }
      case "session.error":
        out.push({ kind: "error", text: String(d.message ?? "session error") })
        break
    }
    for (const it of out.slice(before)) it.seq = ev.seq
  }
  return out.filter((i) => i.kind !== "assistant" || i.text.trim())
}

/**
 * What the agent is doing right now, from its latest events; null when it is not working.
 * Covers the gaps between visible items: thinking, writing a tool call, waiting for a permission.
 */
export const activity = (events: readonly FeedEvent[]): { label: string; detail: string } | null => {
  let working = false
  let now: { label: string; detail: string } = { label: "Thinking", detail: "" }
  const running = new Map<string, string>()
  let reasoning = ""
  for (const ev of events) {
    const d = ev.data ?? {}
    if (ev.agentId) continue
    switch (ev.type) {
      case "user.message":
      case "assistant.turn_start":
        working = true
        now = { label: "Thinking", detail: "" }
        break
      case "session.idle":
      case "session.error":
        working = false
        break
      case "assistant.reasoning_delta":
        reasoning = now.label === "Thinking" ? reasoning + (d.deltaContent ?? "") : (d.deltaContent ?? "")
        now = { label: "Thinking", detail: reasoning }
        break
      case "assistant.tool_call_delta":
        reasoning = ""
        now = { label: `Preparing ${d.toolName ?? "tool"} call`, detail: "" }
        break
      case "assistant.message_delta":
        reasoning = ""
        now = { label: "Writing a reply", detail: "" }
        break
      case "permission.requested":
        now = {
          label: `Waiting for permission (${d.permissionRequest?.kind ?? "tool"})`,
          detail: String(d.permissionRequest?.fullCommandText ?? ""),
        }
        break
      case "tool.execution_start":
        if (d.parentToolCallId) break
        running.set(d.toolCallId, d.toolName)
        now = { label: `Running ${d.toolName}`, detail: "" }
        break
      case "tool.execution_partial_result":
        if (running.has(d.toolCallId))
          now = { label: `Running ${running.get(d.toolCallId)}`, detail: String(d.partialOutput ?? "") }
        break
      case "tool.execution_complete":
        running.delete(d.toolCallId)
        reasoning = ""
        now = running.size
          ? { label: `Running ${[...running.values()].join(", ")}`, detail: "" }
          : { label: "Thinking", detail: "" }
        break
      case "subagent.started":
        now = { label: `Sub-agent ${d.agentDisplayName ?? d.agentName ?? ""} working`, detail: "" }
        break
    }
  }
  if (!working) return null
  const tail = now.detail.trim().split("\n").filter(Boolean).at(-1) ?? ""
  return { label: now.label, detail: tail.slice(-200) }
}

const parse = (s: string): ToolArgs | null => {
  try {
    const value: unknown = JSON.parse(s)
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as ToolArgs) : null
  } catch {
    return null
  }
}

/** One-line summary of a tool call. `link` marks a worker or decision the line points to. */
export const toolLine = (
  t: Extract<Item, { kind: "tool" }>,
): { icon: string; text: string; link?: { worker?: string; decision?: string; label: string } } => {
  const a = t.args ?? {}
  const r = t.done && t.ok ? parse(t.result) : null
  switch (t.name) {
    case "spawn_worker":
      return {
        icon: "▶",
        text: `Started worker${r?.model ? ` · ${r.model}` : ""}${a.step ? ` · step ${a.step}` : ""}`,
        link: { worker: r?.id, label: a.name ?? "worker" },
      }
    case "read_worker":
      return {
        icon: "◀",
        text: r ? `Read worker · ${r.status}` : a.wait ? "Waiting for worker…" : "Read worker",
        link: { worker: a.id, label: a.id ?? t.id },
      }
    case "message_worker":
      return {
        icon: "✉",
        text: `Message to worker: ${String(a.prompt ?? "").slice(0, 120)}`,
        link: { worker: a.id, label: a.id ?? t.id },
      }
    case "stop_worker":
      return { icon: "■", text: "Stopped worker", link: { worker: a.id, label: a.id ?? t.id } }
    case "request_approval":
    case "ask_user":
      return {
        icon: t.name === "ask_user" ? "?" : "✓",
        text: t.name === "ask_user" ? "Question for you" : "Approval requested",
        link: { decision: r?.id, label: a.title ?? "decision" },
      }
    case "sdlc_plan":
      return {
        icon: "📝",
        text: `Plan · ${Array.isArray(a.criteria) ? a.criteria.length : 0} acceptance criteria · ${String(
          a.request ?? "",
        )
          .split("\n")[0]!
          .slice(0, 100)}`,
      }
    case "next_step":
      return {
        icon: "◆",
        text: r?.step
          ? `Jev: next step ${r.step} (${Math.round((r.confidence ?? 0) * 100)}%)`
          : "Asking Jev for the next step",
      }
    default: {
      const first =
        a.command ??
        a.path ??
        a.pattern ??
        a.query ??
        a.url ??
        Object.values(a).find((v) => typeof v === "string") ??
        ""
      return { icon: "⚙", text: String(first).split("\n")[0]!.slice(0, 140) }
    }
  }
}

const seqOf = (e: HTMLElement, seq: number | undefined): HTMLElement => {
  if (seq !== undefined) e.dataset.seq = String(seq)
  return e
}

const renderItem = (i: Item): HTMLElement => {
  const e = renderItemBody(i)
  if (i.seq !== undefined) e.dataset.seq = String(i.seq)
  return e
}

const renderItemBody = (i: Item): HTMLElement => {
  if (i.kind === "user" || i.kind === "assistant") {
    const b = el("div", `sft-msg sft-${i.kind}`)
    b.innerHTML = markdown(i.text)
    return b
  }
  if (i.kind === "error") return el("div", "sft-error", `Error: ${i.text}`)
  if (i.kind === "thinking") {
    const t = el("details", "sft-thinking")
    t.append(el("summary", "", `💭 ${i.text.split("\n")[0]!.slice(0, 160)}`), el("div", "sft-thought", i.text))
    return t
  }
  // Tool calls are ToolCards (see toolViews); this branch is never reached.
  return el("div")
}

/** A worker or decision link inside a tool card. */
const linkEl = (link: NonNullable<ReturnType<typeof toolLine>["link"]>): HTMLElement => {
  const a = el("a", "ui-tcc__link", `Open ${link.worker ? "worker" : "decision"}: ${link.label}`)
  if (link.decision) a.href = `#decision=${link.decision}`
  else if (link.worker) {
    a.href = "#"
    const id = link.worker
    a.onclick = (e) => (e.preventDefault(), window.dispatchEvent(new CustomEvent("sf:select-worker", { detail: id })))
  }
  return a
}

type Tool = Extract<Item, { kind: "tool" }>

/** The plan or decision of a tool call as readable markdown, with a link to it in the Timeline (only where a Timeline exists). */
const docEl = (t: Tool): HTMLElement | undefined => {
  const plan = t.name === "sdlc_plan"
  if (!plan && t.name !== "request_approval" && t.name !== "ask_user") return undefined
  const box = el("div", "ui-tcc__section")
  const head = el("div", "ui-tcc__section-head")
  head.append(el("span", "ui-tcc__label", plan ? "Plan" : "Request"))
  if (document.querySelector(".sfp-p3")) {
    const a = el("a", "ui-tcc__link", "Open in timeline")
    a.href = "#"
    a.onclick = (e) => (e.preventDefault(), window.dispatchEvent(new CustomEvent("sf:open-timeline", { detail: t.id })))
    head.append(a)
  }
  const body = el("div", "sfd-summary")
  body.innerHTML = markdown(
    plan ? planMarkdown(t.args, t.done && t.ok ? parse(t.result) : null) : approvalMarkdown(t.args),
  )
  box.append(head, body)
  return box
}

/** A tool item as card input. `stoppedAt`: the agent stopped, so a call that never finished stops its timer there. */
const toCard = (t: Tool, stoppedAt: number | undefined): CardInput => {
  const line = toolLine(t)
  const status = !t.done ? "running" : t.ok ? "success" : "error"
  return {
    id: t.id,
    name: t.name,
    summary: line.text,
    icon: toolIcon(t.name),
    status,
    args: t.args,
    result:
      status === "success"
        ? t.result.length > 6000
          ? `${t.result.slice(0, 6000)}\n… (${t.result.length} chars)`
          : t.result
        : undefined,
    error: status === "error" ? t.result : undefined,
    startedAt: t.startedAt,
    endedAt: t.endedAt ?? (t.done ? t.startedAt : stoppedAt),
    link: line.link?.worker || line.link?.decision ? linkEl(line.link) : undefined,
    doc: docEl(t),
    // Images appear once the call finished, so a file still being written is not fetched.
    images: status === "success" ? imagePaths(t.args, t.result) : [],
  }
}

/** Tool cards and groups that stay in the page between renders, so they keep their open state and animations. */
const toolViews = (open: Set<string>) => {
  const touched = new Set<string>()
  const opts = {
    isOpen: (id: string) => open.has(id),
    setOpen: (id: string, on: boolean) => void (on ? open.add(id) : open.delete(id)),
    touched,
  }
  const cards = new Map<string, { card: ToolCard; key: string; diffs: readonly FileDiff[] }>()
  const groups = new Map<string, ToolGroup>()
  const icons = new Map<string, SVGSVGElement>()
  let seen = new Set<string>()
  const card = (t: Tool, stoppedAt: number | undefined): ToolCard => {
    seen.add(t.id)
    const input = toCard(t, stoppedAt)
    // One icon element per tool name, so an unchanged card is not repainted.
    input.icon = icons.get(t.name) ?? (icons.set(t.name, input.icon), input.icon)
    const key = JSON.stringify([input.status, input.summary, input.result, input.error, input.endedAt, t.args])
    const got = cards.get(t.id)
    // Diffs are parsed only when the call changed, not on every frame.
    const diffs = () => toolDiffs(t.name, t.args, t.detail ?? (t.done ? t.result : undefined))
    if (!got) {
      const d = diffs()
      const c = new ToolCard({ ...input, diffs: d }, opts)
      cards.set(t.id, { card: c, key, diffs: d })
      return c
    }
    if (got.key !== key) {
      got.key = key
      got.diffs = diffs()
      got.card.update({ ...input, diffs: got.diffs })
    }
    return got.card
  }
  const group = (g: Group<Item>, stoppedAt: number | undefined): ToolGroup => {
    seen.add(g.id)
    const tools = g.items as Tool[]
    const views = tools.map((t) => card(t, stoppedAt))
    let v = groups.get(g.id)
    if (!v) groups.set(g.id, (v = new ToolGroup({ id: g.id, label: g.label, cards: [] }, opts)))
    v.update({ id: g.id, label: g.label, cards: views.map((c) => c.card) }, views)
    reconcile(
      v.list,
      views.map((c) => c.el),
    )
    return v
  }
  /** Drop views whose items are gone (trimmed from the log). */
  const sweep = () => {
    for (const id of cards.keys()) if (!seen.has(id)) cards.delete(id)
    for (const id of groups.keys()) if (!seen.has(id)) groups.delete(id)
    seen = new Set()
  }
  const tick = () => {
    const now = Date.now()
    let live = false
    for (const { card: c } of cards.values())
      if (c.card.status === "running" && c.card.endedAt === undefined) {
        c.tick(now)
        live = true
      }
    for (const g of groups.values()) g.tick(now)
    return live
  }
  return { card, group, sweep, tick }
}

/** Scroll to the item started by event `seq` (or the last one before it), open its group, and mark it. */
const reveal = (host: HTMLElement, seq: number): void => {
  let best: HTMLElement | null = null
  for (const e of host.querySelectorAll<HTMLElement>("[data-seq]")) if (Number(e.dataset.seq) <= seq) best = e
  if (!best) return
  for (let p = best.parentElement; p && p !== host; p = p.parentElement) {
    if (p instanceof HTMLDetailsElement) p.open = true
    if (p.matches(".ui-tcc-group:not([data-open])"))
      p.querySelector<HTMLElement>(":scope > .ui-tcc-group__head")?.click()
  }
  best.classList.add("sft-focus")
  best.scrollIntoView({ block: "center" })
}

export type MountOptions = {
  /** The agent has stopped: its last activity line ("Waiting for…") is stale, so it is not shown. */
  stopped?: boolean
  /** After loading, scroll to the item of this event seq. */
  focus?: number
}

/** Fill `host` with the live transcript of one worker. Returns a cleanup function. */
export const mount = (host: HTMLElement, id: string, opts: MountOptions = {}): (() => void) => {
  host.classList.add("ui-tcc-dark")
  let focus = opts.focus
  let events: FeedEvent[] = []
  let loaded = false
  let backlogMax = -1
  const pending: FeedEvent[] = []
  const open = new Set<string>()
  const tools = toolViews(open)
  let frame = 0
  let timer = 0
  const ticking = () => {
    const live = tools.tick()
    if (!live && timer) {
      clearInterval(timer)
      timer = 0
    }
    return live
  }
  // The activity line and message bubbles stay in the page between renders: a new element would restart the
  // spinner animation and rebuild every bubble's markdown on each streamed event.
  const spin = el("span", "sft-spin")
  const label = el("b")
  const detail = el("span", "sft-detail")
  const act = el("div", "sft-activity")
  act.append(spin, label)
  let shown = new Map<string, HTMLElement>()
  const render = () => {
    frame = 0
    const scroller = host.closest<HTMLElement>("[data-transcript-scroll]") ?? host
    const atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60
    const now = opts.stopped ? null : activity(events)
    const live: HTMLElement[] = []
    if (now) {
      const text = `${now.label}…`
      if (label.textContent !== text) label.textContent = text
      if (detail.textContent !== now.detail) detail.textContent = now.detail
      if (now.detail && !detail.isConnected) act.append(detail)
      else if (!now.detail && detail.isConnected) detail.remove()
      live.push(act)
    }
    const stoppedAt = opts.stopped ? Date.parse(events.at(-1)?.timestamp ?? "") || undefined : undefined
    const next = new Map<string, HTMLElement>()
    const nodes = groupTools(toTranscript(events)).map((i): HTMLElement => {
      if (i.kind === "group") return seqOf(tools.group(i, stoppedAt).el, i.items[0]?.seq)
      if (i.kind === "tool") return seqOf(tools.card(i, stoppedAt).el, i.seq)
      const base = `${i.kind}:${i.seq ?? ""}:${i.text}`
      let key = base
      for (let n = 1; next.has(key); n++) key = `${base}#${n}`
      const e = shown.get(key) ?? renderItem(i)
      next.set(key, e)
      return e
    })
    shown = next
    tools.sweep()
    reconcile(host, [...nodes, ...live])
    // A 100ms timer keeps the live durations moving while any call runs.
    if (ticking() && !timer) timer = window.setInterval(ticking, 100)
    if (focus !== undefined && ready) {
      reveal(host, focus)
      focus = undefined
    } else if (atEnd) scroller.scrollTop = scroller.scrollHeight
  }
  const schedule = () => (frame ||= requestAnimationFrame(render))
  /** Events kept; raised when older events are loaded to reach a focus seq. */
  let cap = 4000
  /** All events needed for the focus are loaded; only then does render scroll to it. */
  let ready = false
  /** Focus older than the loaded window: fetch the stored events from it up to the window, then show them. */
  const loadOlder = (first: number) =>
    runOr(
      json(`/api/workers/${encodeURIComponent(id)}/events?from=${focus}&before=${first}`, Schema.Array(StoredEvent)),
      [],
    ).then((older) => {
      const keep: FeedEvent[] = []
      for (const event of older) appendCompact(keep, event, Infinity)
      events = [...keep, ...events]
      cap = Math.max(cap, events.length + 4000)
    })
  const load = () => {
    loaded = ready = false
    pending.length = 0
    // A failed or malformed backlog keeps the transcript empty; the next feed gap reloads it.
    void runOr(json(`/api/workers/${encodeURIComponent(id)}/events`, Schema.Array(StoredEvent)), null).then((log) => {
      if (!log) return
      backlogMax = log.at(-1)?.seq ?? -1
      events = []
      for (const event of [...log, ...pending.filter((e) => e.seq > backlogMax)]) appendCompact(events, event, cap)
      loaded = true
      const first = log[0]?.seq
      if (focus === undefined || first === undefined || focus >= first) return void ((ready = true), schedule())
      // Live events keep appending while the older part loads; it is put in front of them.
      void loadOlder(first).then(() => ((ready = true), schedule()))
    })
  }
  const off = onFeed((ev) => {
    if (ev.type === RESYNC) return load()
    if (ev.workerId !== id) return
    if (!loaded) return void pending.push(ev)
    // A restarted coordinator numbers events from a lower start; take them anyway.
    if (ev.seq > backlogMax || ev.seq < backlogMax - 1e9) {
      appendCompact(events, ev, cap)
      schedule()
    }
  })
  load()
  return () => {
    off()
    cancelAnimationFrame(frame)
    clearInterval(timer)
  }
}

/** Watch the page for [data-transcript] hosts and keep each one mounted. Call once per page. */
export const startTranscripts = (): void => {
  const live = new Map<HTMLElement, { id: string; stop: () => void }>()
  const sync = () => {
    for (const [host, m] of live)
      if (!host.isConnected || host.dataset.transcript !== m.id) {
        m.stop()
        live.delete(host)
      }
    for (const host of document.querySelectorAll<HTMLElement>("[data-transcript]"))
      if (!live.has(host) && host.dataset.transcript)
        live.set(host, { id: host.dataset.transcript, stop: mount(host, host.dataset.transcript) })
  }
  new MutationObserver(sync).observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-transcript"],
  })
  sync()
}

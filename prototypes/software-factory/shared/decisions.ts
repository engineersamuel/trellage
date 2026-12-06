import "./decisions.css"
import {
  ATTENTION_KINDS,
  answer,
  fetchOne,
  runApprovals,
  subscribeApprovals,
  type Approvals,
  type AttentionKind,
  type Decision,
} from "./approvals"
// Decision center shared by both UIs. Plain DOM, mounted once per page, like the extension host.
// It makes pending decisions (approvals and questions) impossible to miss and quick to answer:
//   - a pill and the tab title show the count at all times (calm in quiet/digest mode)
//   - a toast and a desktop notification announce each new decision (suppressed in quiet mode)
//   - the deep link <page>#decision=<id> opens the decision card directly
//   - decisions are bucketed into accountability, ops, and taste queues so the human can batch by kind
// Opening a decision also asks the host UI to open its conversation (window event "sf:open-thread").

const HASH = /^#decision=([\w-]+)$/
// Read-only views of the shared Effect store (shared/approvals.ts); only the store writes them.
let pending: ReadonlyArray<Decision> = []
let recent: ReadonlyArray<Decision> = []
const INBOX = /^#decisions$/
/** Minutes after which a waiting decision is shown as urgent (red). */
const URGENT_MIN = 10
const QUIET_KEY = "sf:decisions:quiet"
const announced = new Set<string>()
let inboxFilter: "all" | AttentionKind = "all"
let root: HTMLElement

const KIND_ORDER: readonly AttentionKind[] = ["accountability", "ops", "taste"]
const KIND_META: Record<AttentionKind, { icon: string; label: string; hint: string }> = {
  accountability: { icon: "⚑", label: "Accountability", hint: "Ships, merges, budgets, config changes" },
  ops: { icon: "⚙", label: "Ops", hint: "Host setup, auth, credentials, tooling" },
  taste: { icon: "✦", label: "Taste", hint: "Design, plans, findings, preferences" },
}

export const attentionKindOf = (d: Pick<Decision, "attentionKind" | "topic" | "humanOnly">): AttentionKind => {
  if (d.attentionKind && (ATTENTION_KINDS as readonly string[]).includes(d.attentionKind)) return d.attentionKind
  if (d.topic === "ship" || d.topic === "budget" || d.topic === "goal" || d.humanOnly) return "accountability"
  return "taste"
}

export const isQuietMode = (storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): boolean => {
  try {
    return storage?.getItem(QUIET_KEY) === "1"
  } catch {
    return false
  }
}

export const setQuietMode = (
  on: boolean,
  storage: Pick<Storage, "setItem" | "removeItem"> | undefined = globalThis.localStorage,
): void => {
  try {
    if (on) storage?.setItem(QUIET_KEY, "1")
    else storage?.removeItem(QUIET_KEY)
  } catch {}
}

/** Prefer the next pending decision in the same attention queue to avoid context switching. */
export const nextDecisionFor = (list: ReadonlyArray<Decision>, current: Decision): Decision | undefined => {
  const rest = list.filter((p) => p.id !== current.id)
  if (!rest.length) return undefined
  const curKind = attentionKindOf(current)
  const idx = list.findIndex((p) => p.id === current.id)
  const after = idx >= 0 ? list.slice(idx + 1) : rest
  return (
    after.find((p) => attentionKindOf(p) === curKind) ??
    rest.find((p) => attentionKindOf(p) === curKind) ??
    after[0] ??
    rest[0]
  )
}

const badgeHtml = (kind: AttentionKind): string =>
  `<span class="sfd-badge sfd-badge-${kind}"><span aria-hidden="true">${KIND_META[kind].icon}</span> ${KIND_META[kind].label}</span>`

/** Escape, then format a small safe markdown subset: headings, bullets, bold, italics, code, code fences, tables, links,
 * and a line-alone image of an absolute local .png/.jpg path (served by /api/files/image). */
export const markdown = (src: string): string => {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
  const inline = (s: string) =>
    esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>")
      .replace(
        /(<code>.*?<\/code>)|\[([^\]]+)\]\((https?:[^)\s]+)\)|https?:\/\/[^\s<]*[^\s<.,;:!?)]/g,
        (m, code, text, href) =>
          code ? code : `<a href="${href ?? m}" target="_blank" rel="noreferrer">${text ?? m}</a>`,
      )
  const out: string[] = []
  let list: "ul" | "ol" | null = null
  const close = () => list && (out.push(`</${list}>`), (list = null))
  const lines = src.split("\n")
  const cells = (l: string) =>
    l
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((c) => c.trim())
  const isRule = (l: string | undefined) =>
    !!l && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l) && l.includes("-")
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fence = line.match(/^\s*(```+|~~~+)/)
    if (fence) {
      close()
      const body: string[] = []
      while (++i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) body.push(lines[i]!)
      out.push(`<pre><code>${esc(body.join("\n"))}</code></pre>`)
      continue
    }
    if (line.includes("|") && isRule(lines[i + 1])) {
      close()
      const row = (l: string, tag: string) =>
        `<tr>${cells(l)
          .map((c) => `<${tag}>${inline(c)}</${tag}>`)
          .join("")}</tr>`
      const rows: string[] = []
      for (i += 2; i < lines.length && lines[i]!.includes("|") && lines[i]!.trim(); i++) rows.push(row(lines[i]!, "td"))
      i--
      out.push(`<table><thead>${row(line, "th")}</thead><tbody>${rows.join("")}</tbody></table>`)
      continue
    }
    const b = line.match(/^\s*[-*]\s+(.*)/),
      n = line.match(/^\s*\d+[.)]\s+(.*)/),
      h = line.match(/^#{1,4}\s+(.*)/)
    if (b || n) {
      const want = b ? "ul" : "ol"
      if (list !== want) {
        close()
        out.push(`<${want}>`)
        list = want
      }
      out.push(`<li>${inline((b ?? n)![1]!)}</li>`)
    } else {
      close()
      const img = line.match(/^\s*!\[([^\]]*)\]\((\/[^)\s]+\.(?:png|jpe?g))\)\s*$/i)
      if (h) out.push(`<h4>${inline(h[1]!)}</h4>`)
      else if (img)
        out.push(
          `<img class="sfd-shot" alt="${esc(img[1]!)}" src="/api/files/image?path=${encodeURIComponent(img[2]!)}">`,
        )
      else if (line.trim()) out.push(`<p>${inline(line)}</p>`)
    }
  }
  close()
  return out.join("")
}

/** Shadow mode: Jev's predicted answer, shown next to the human's choice. */
const shadowLine = (d: Decision): string => {
  if (d.shadow === undefined) return d.status === "pending" ? "Jev is predicting your answer…" : ""
  if (!d.shadow?.pick) return d.shadow === null ? "Jev prediction unavailable." : ""
  const s = d.shadow
  const verdict =
    d.status === "pending" ? "" : d.answer === s.pick ? " · matched your answer ✓" : " · you chose differently ✗"
  const coverage = s.covered === undefined ? "unknown" : `${Math.round(s.covered * 100)}%`
  return `Shadow mode · Jev would pick “${s.pick}” (${Math.round(s.confidence * 100)}% sure; instructions cover this: ${coverage})${verdict}`
}

const ago = (t: number) => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", html = ""): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (html) e.innerHTML = html
  return e
}

const link = (d: Decision) => `${location.origin}${location.pathname}#decision=${d.id}`
const openDecision = (id: string) => (location.hash = `decision=${id}`)
const closeDecision = () => {
  // replaceState does not fire hashchange, so re-render here.
  history.replaceState(null, "", location.pathname + location.search)
  void renderCard()
}

const icon = (d: Decision) => (d.kind === "question" ? "?" : "✓")
const label = (d: Decision) => (d.kind === "question" ? "Question for you" : "Approval needed")

// ---------- pill + title ----------

/** Keep "(N) Decision needed" in the tab title, also after the host UI rewrites the title. */
const applyTitle = () => {
  const bare = document.title.replace(/^\(\d+\) Decision needed · /, "")
  const want = pending.length ? `(${pending.length}) Decision needed · ${bare}` : bare
  if (document.title !== want) document.title = want
}

/** Tab icon: a red badge with the waiting count, or the page's own icon when none waits. */
let baseIcon: string | null = null
const applyFavicon = () => {
  let favicon = document.querySelector<HTMLLinkElement>("link[rel~='icon']")
  if (!favicon) {
    favicon = el("link")
    favicon.rel = "icon"
    document.head.append(favicon)
  }
  baseIcon ??= favicon.href || ""
  if (!pending.length) return void (favicon.href = baseIcon)
  const c = el("canvas")
  c.width = c.height = 64
  const g = c.getContext("2d")!
  g.fillStyle = Date.now() - Math.min(...pending.map((d) => d.createdAt)) > URGENT_MIN * 60_000 ? "#ef4444" : "#f59e0b"
  g.beginPath()
  g.arc(32, 32, 30, 0, Math.PI * 2)
  g.fill()
  g.fillStyle = "#000"
  g.font = "bold 40px system-ui"
  g.textAlign = "center"
  g.textBaseline = "middle"
  g.fillText(pending.length > 9 ? "9+" : String(pending.length), 32, 35)
  favicon.href = c.toDataURL()
}

const renderPill = () => {
  const pill = root.querySelector<HTMLElement>(".sfd-pill")!
  const quiet = isQuietMode()
  applyTitle()
  applyFavicon()
  pill.hidden = pending.length === 0
  if (!pending.length) return
  const first = pending[0]!
  pill.innerHTML = ""
  const oldest = Math.min(...pending.map((d) => d.createdAt))
  pill.classList.toggle("sfd-urgent", !quiet && Date.now() - oldest > URGENT_MIN * 60_000)
  pill.classList.toggle("sfd-quiet", quiet)
  const main = el(
    "button",
    "sfd-pill-main",
    `<span class="sfd-dot" aria-hidden="true"></span><b class="sfd-num">${pending.length}</b> decision${pending.length > 1 ? "s" : ""} waiting · <span class="sfd-num">${ago(oldest)}</span>${quiet ? ` <span class="sfd-pill-quiet">Quiet</span>` : ""} <span class="sfd-pill-go">Review →</span>`,
  )
  main.type = "button"
  main.title = "Open the oldest decision (Alt+D)"
  main.onclick = () => openDecision(first.id)
  const quietBtn = el("button", "sfd-pill-bell", quiet ? "◐" : "◑")
  quietBtn.type = "button"
  quietBtn.setAttribute("aria-pressed", String(quiet))
  quietBtn.setAttribute("aria-label", quiet ? "Turn off quiet digest mode" : "Enable quiet digest mode")
  quietBtn.title = quiet ? "Quiet digest mode on — click for live alerts" : "Switch to quiet digest mode"
  quietBtn.onclick = () => {
    setQuietMode(!quiet)
    renderPill()
    if (INBOX.test(location.hash)) void renderCard()
  }
  const all = el("button", "sfd-pill-bell", "☰")
  all.type = "button"
  all.setAttribute("aria-label", "Open decision inbox")
  all.title = "All decisions"
  all.onclick = () => (location.hash = "decisions")
  pill.append(main, quietBtn, all)
  if (!quiet && "Notification" in window && Notification.permission === "default") {
    const bell = el("button", "sfd-pill-bell", "🔔")
    bell.type = "button"
    bell.setAttribute("aria-label", "Enable desktop alerts for new decisions")
    bell.title = "Enable desktop alerts for new decisions"
    bell.onclick = () => Notification.requestPermission().then(renderPill)
    pill.append(bell)
  }
}

// ---------- toast + desktop notification ----------

/** Two short soft tones, made in the browser (no audio file). Silent until the page had a user gesture. */
const chime = () => {
  try {
    const ac = new AudioContext()
    ;[880, 1320].forEach((f, i) => {
      const o = ac.createOscillator(),
        g = ac.createGain()
      o.frequency.value = f
      g.gain.setValueAtTime(0.0001, ac.currentTime + i * 0.12)
      g.gain.exponentialRampToValueAtTime(0.08, ac.currentTime + i * 0.12 + 0.02)
      g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + i * 0.12 + 0.25)
      o.connect(g).connect(ac.destination)
      o.start(ac.currentTime + i * 0.12)
      o.stop(ac.currentTime + i * 0.12 + 0.3)
    })
  } catch {}
}

const announce = (d: Decision) => {
  if (isQuietMode()) return
  chime()
  const attn = attentionKindOf(d)
  const toast = el("div", `sfd-toast sfd-${d.kind}`)
  toast.setAttribute("role", "status")
  toast.innerHTML = `<span class="sfd-icon" aria-hidden="true">${icon(d)}</span><div><div class="sfd-toast-kind">${label(d)} ${badgeHtml(attn)}</div><div class="sfd-toast-title"></div></div>`
  toast.querySelector(".sfd-toast-title")!.textContent = d.title
  const go = el("button", "sfd-btn sfd-primary", "Review now")
  go.type = "button"
  go.onclick = () => (openDecision(d.id), toast.remove())
  const x = el("button", "sfd-x", "✕")
  x.type = "button"
  x.setAttribute("aria-label", "Dismiss notification")
  x.onclick = () => toast.remove()
  toast.append(go, x)
  root.querySelector(".sfd-toasts")!.append(toast)
  setTimeout(() => toast.classList.add("sfd-in"), 10)
  setTimeout(() => toast.remove(), 30_000)
  if ("Notification" in window && Notification.permission === "granted" && document.visibilityState !== "visible") {
    const n = new Notification(`${KIND_META[attn].label} · ${label(d)}: ${d.title}`, {
      body: d.summary.replace(/[*`#]/g, "").slice(0, 160),
      tag: d.id,
    })
    n.onclick = () => (window.focus(), openDecision(d.id), n.close())
  }
}

// ---------- decision card ----------

let renderSeq = 0
const renderCard = async () => {
  const seq = ++renderSeq
  const host = root.querySelector<HTMLElement>(".sfd-modal")!
  if (INBOX.test(location.hash)) return renderInbox(host)
  const m = location.hash.match(HASH)
  if (!m) return void (host.hidden = true)
  const res = await runApprovals(fetchOne(m[1]!)).then(
    (d) => ({ ok: true as const, d }),
    () => ({ ok: false as const }),
  )
  // A newer render started while this one waited (hash changed or answered): let it win.
  if (seq !== renderSeq) return
  // Play the open animation only when the modal was closed; a re-render or the next decision must not flash.
  host.classList.toggle("sfd-enter", host.hidden)
  host.hidden = false
  host.innerHTML = ""
  const backdrop = el("div", "sfd-backdrop")
  backdrop.onclick = closeDecision
  const card = el("div", "sfd-card")
  host.append(backdrop, card)
  if (!res.ok) {
    card.innerHTML = `<h2>Decision not found</h2><p class="sfd-muted">It may have been removed. </p>`
    return
  }
  const d = res.d
  const attn = attentionKindOf(d)
  if (d.threadId) window.dispatchEvent(new CustomEvent("sf:open-thread", { detail: d.threadId }))
  const done = d.status !== "pending"
  card.classList.add(`sfd-${d.kind}`)
  card.innerHTML = `
    <div class="sfd-head">
      <span class="sfd-icon sfd-big" aria-hidden="true">${icon(d)}</span>
      <div class="sfd-headtext">
        <div class="sfd-kind-row"><span class="sfd-kind">${done ? "Answered" : label(d)}</span> ${badgeHtml(attn)}</div>
        <h2 class="sfd-title"></h2>
        <div class="sfd-meta"></div>
      </div>
      <button type="button" class="sfd-x" aria-label="Skip to next decision or close" title="Next or close (Esc)">✕</button>
    </div>
    <div class="sfd-summary">${markdown(d.summary)}</div>
    <div class="sfd-shadow"></div>
    <div class="sfd-answer"></div>`
  card.querySelector(".sfd-title")!.textContent = d.title
  card.querySelector(".sfd-meta")!.textContent = [
    d.context ?? "coordinator",
    ago(d.createdAt),
    d.threadTitle ? `conversation “${d.threadTitle}”` : "",
  ]
    .filter(Boolean)
    .join(" · ")
  // ✕ skips to the next waiting decision in the same queue first; after the last one it closes.
  const skipTo = nextDecisionFor(pending, d)
  card.querySelector<HTMLButtonElement>(".sfd-x")!.onclick = () =>
    skipTo && !done ? openDecision(skipTo.id) : closeDecision()
  card.querySelector(".sfd-shadow")!.textContent = shadowLine(d)
  const answerBox = card.querySelector<HTMLElement>(".sfd-answer")!
  if (done) {
    answerBox.innerHTML = `<div class="sfd-done" role="status">✓ Answered: <b></b><div class="sfd-muted"></div></div>`
    answerBox.querySelector("b")!.textContent = d.answer ?? ""
    answerBox.querySelector(".sfd-done .sfd-muted")!.textContent = d.note ? `Note: ${d.note}` : ""
    return
  }
  const opts = el("div", "sfd-options")
  const text = el("textarea", "sfd-text") as HTMLTextAreaElement
  text.setAttribute("aria-label", d.allowText ? "Your answer" : "Optional note for the coordinator")
  text.placeholder = d.allowText ? "Or type your own answer…" : "Optional note for the coordinator"
  const err = el("div", "sfd-error")
  err.setAttribute("role", "alert")
  const send = async (choice: string, note: string | null) => {
    card.classList.add("sfd-sending")
    // The store drops the decision from pending at once (the pill updates); the feed event confirms it.
    const failed = await runApprovals(answer(d.id, choice, note)).then(
      () => null,
      (e: { reason?: string }) => e.reason ?? String(e),
    )
    if (failed) return void (card.classList.remove("sfd-sending"), (err.textContent = failed))
    // Open the next decision in the same attention queue first; this card stays dimmed until replaced.
    const next = nextDecisionFor(pending, d)
    if (next) return openDecision(next.id)
    card.classList.remove("sfd-sending")
    answerBox.innerHTML = `<div class="sfd-done" role="status">✓ Sent. The coordinator continues.</div>`
    setTimeout(closeDecision, 900)
  }
  d.options.forEach((o, i) => {
    const b = el("button", `sfd-option${i === 0 ? " sfd-recommended" : ""}`)
    const jev = d.shadow?.pick === o
    b.innerHTML = `<kbd>${i + 1}</kbd><span class="sfd-opt-label"></span>${i === 0 ? "<em>Recommended</em>" : ""}${jev ? `<span class="sfd-jev">Jev ${Math.round(d.shadow!.confidence * 100)}%</span>` : ""}<small></small>`
    b.querySelector(".sfd-opt-label")!.textContent = o
    b.querySelector("small")!.textContent = d.optionDetails?.[i] ? `→ ${d.optionDetails[i]}` : ""
    b.onclick = () => send(o, d.allowText ? null : text.value.trim() || null)
    opts.append(b)
  })
  answerBox.append(opts, text)
  if (d.allowText) {
    const submit = el("button", "sfd-btn sfd-primary", "Send answer")
    submit.onclick = () => text.value.trim() && send(text.value.trim(), null)
    answerBox.append(submit)
  }
  answerBox.append(err)
  const more = pending.filter((p) => p.id !== d.id).length
  if (more) answerBox.append(el("div", "sfd-muted", `${more} more decision${more > 1 ? "s" : ""} after this one.`))
  const copy = el("button", "sfd-link", "Copy link to this decision")
  copy.onclick = () => navigator.clipboard?.writeText(link(d)).then(() => (copy.textContent = "Link copied"))
  answerBox.append(copy)
  card.onkeydown = (e) => {
    if (e.target === text) return
    const i = Number(e.key) - 1
    if (d.options[i]) send(d.options[i]!, text.value.trim() || null)
  }
  card.tabIndex = -1
  card.focus()
}

// ---------- inbox ----------

const row = (d: Decision) => {
  const attn = attentionKindOf(d)
  const r = el("button", `sfd-row sfd-${d.kind}${d.status === "pending" ? " sfd-row-pending" : ""}`)
  r.type = "button"
  r.innerHTML = `<span class="sfd-icon" aria-hidden="true">${icon(d)}</span><span class="sfd-row-main"><b></b><span class="sfd-row-sub">${badgeHtml(attn)} <span class="sfd-muted"></span></span></span><span class="sfd-row-state"></span>`
  r.querySelector("b")!.textContent = d.title
  r.querySelector(".sfd-row-sub .sfd-muted")!.textContent = `${d.context ?? "coordinator"} · ${ago(d.createdAt)}`
  const jev =
    d.status !== "pending" && d.shadow?.pick
      ? d.shadow.pick === d.answer
        ? " · Jev ✓"
        : ` · Jev ✗ (${d.shadow.pick})`
      : ""
  r.querySelector(".sfd-row-state")!.textContent = d.status === "pending" ? "Waiting" : `✓ ${d.answer}${jev}`
  r.onclick = () => openDecision(d.id)
  return r
}

const renderInbox = (host: HTMLElement) => {
  const quiet = isQuietMode()
  host.hidden = false
  host.innerHTML = ""
  const backdrop = el("div", "sfd-backdrop")
  backdrop.onclick = closeDecision
  const card = el("div", "sfd-card sfd-inbox")
  card.innerHTML = `<div class="sfd-head"><span class="sfd-icon sfd-big" aria-hidden="true">☰</span><div class="sfd-headtext"><div class="sfd-kind">Decision inbox</div><h2 class="sfd-title"></h2><div class="sfd-meta">Grouped by attention queue so you can clear similar decisions together.</div></div><button type="button" class="sfd-x" aria-label="Close inbox" title="Close (Esc)">✕</button></div>`
  card.querySelector(".sfd-title")!.textContent = pending.length
    ? `${pending.length} waiting for you`
    : "Nothing waiting. You are all caught up."
  card.querySelector<HTMLButtonElement>(".sfd-x")!.onclick = closeDecision

  const toolbar = el("div", "sfd-toolbar")
  const filters = el("div", "sfd-filters")
  const counts: Record<"all" | AttentionKind, number> = {
    all: pending.length,
    accountability: pending.filter((d) => attentionKindOf(d) === "accountability").length,
    ops: pending.filter((d) => attentionKindOf(d) === "ops").length,
    taste: pending.filter((d) => attentionKindOf(d) === "taste").length,
  }
  const makeFilter = (key: "all" | AttentionKind, text: string) => {
    const b = el(
      "button",
      `sfd-chip${inboxFilter === key ? " sfd-chip-active" : ""}`,
      `${text} <span class="sfd-num">${counts[key]}</span>`,
    )
    b.type = "button"
    b.setAttribute("aria-pressed", String(inboxFilter === key))
    b.onclick = () => {
      inboxFilter = key
      renderInbox(host)
    }
    return b
  }
  filters.append(
    makeFilter("all", "All"),
    ...KIND_ORDER.map((k) => makeFilter(k, `${KIND_META[k].icon} ${KIND_META[k].label}`)),
  )
  const quietToggle = el("button", `sfd-chip sfd-quiet-toggle${quiet ? " sfd-chip-active" : ""}`, "Quiet digest mode")
  quietToggle.type = "button"
  quietToggle.setAttribute("aria-pressed", String(quiet))
  quietToggle.title = "Pause toasts, chimes, and pulsing alerts while you batch decisions here"
  quietToggle.onclick = () => {
    setQuietMode(!quiet)
    renderPill()
    renderInbox(host)
  }
  toolbar.append(filters, quietToggle)
  card.append(toolbar)

  const list = el("div", "sfd-rows")
  const visiblePending = [...pending]
    .reverse()
    .filter((d) => inboxFilter === "all" || attentionKindOf(d) === inboxFilter)

  if (inboxFilter === "all") {
    for (const k of KIND_ORDER) {
      const items = visiblePending.filter((d) => attentionKindOf(d) === k)
      if (!items.length) continue
      const group = el("div", "sfd-group")
      const head = el(
        "div",
        "sfd-group-head",
        `${badgeHtml(k)} <span class="sfd-muted">${KIND_META[k].hint} · <span class="sfd-num">${items.length}</span></span>`,
      )
      group.append(head)
      for (const d of items) group.append(row(d))
      list.append(group)
    }
  } else {
    for (const d of visiblePending) list.append(row(d))
  }

  if (!visiblePending.length && pending.length > 0 && inboxFilter !== "all") {
    const empty = el("div", "sfd-empty")
    empty.innerHTML = `<p class="sfd-muted">No pending ${KIND_META[inboxFilter].label.toLowerCase()} decisions.</p>`
    const showAll = el("button", "sfd-btn", "Show all waiting decisions")
    showAll.type = "button"
    showAll.onclick = () => {
      inboxFilter = "all"
      renderInbox(host)
    }
    empty.append(showAll)
    list.append(empty)
  }

  const done = recent
    .filter((d) => d.status !== "pending" && (inboxFilter === "all" || attentionKindOf(d) === inboxFilter))
    .slice(-15)
    .reverse()
  if (done.length) {
    const group = el("div", "sfd-group")
    group.append(el("div", "sfd-kind sfd-rows-head", "Recently answered"))
    for (const d of done) group.append(row(d))
    list.append(group)
  }
  card.append(list)
  host.append(backdrop, card)
}

// ---------- data ----------

let loaded = false
/** Called by the store with every new approvals list. */
const onApprovals = (a: Approvals) => {
  const first = !loaded
  loaded = a.loaded
  const changed = a.all !== recent
  recent = a.all
  pending = a.pending
  for (const d of pending) {
    if (announced.has(d.id)) continue
    announced.add(d.id)
    // On first load only alert for decisions younger than a minute; the pill covers the rest.
    if (Date.now() - d.createdAt < 60_000) announce(d)
  }
  renderPill()
  // A new list (answered elsewhere, Jev's prediction, a feed gap): re-render what is open.
  if (changed && !first && (HASH.test(location.hash) || INBOX.test(location.hash))) void renderCard()
}

/** Mount once per page. */
export const startDecisionCenter = (): void => {
  if (document.querySelector(".sfd-root")) return
  root = el("div", "sfd-root")
  root.innerHTML = `<div class="sfd-pill" hidden></div><div class="sfd-toasts"></div><div class="sfd-modal" hidden></div>`
  document.body.append(root)
  new MutationObserver(applyTitle).observe(document.head, { subtree: true, childList: true, characterData: true })
  window.addEventListener("hashchange", () => void renderCard())
  window.addEventListener("keydown", (e) => {
    // Esc does what ✕ does: skip to the next waiting decision, or close.
    if (e.key === "Escape" && (HASH.test(location.hash) || INBOX.test(location.hash))) {
      const x = root.querySelector<HTMLButtonElement>(".sfd-modal .sfd-x")
      if (x) x.click()
      else closeDecision()
    }
    // Alt+D: jump to the oldest waiting decision, or the inbox when none waits.
    if (e.altKey && e.code === "KeyD") {
      e.preventDefault()
      if (pending[0]) openDecision(pending[0].id)
      else location.hash = "decisions"
    }
  })
  setInterval(renderPill, 30_000)
  subscribeApprovals(onApprovals)
  void renderCard()
}

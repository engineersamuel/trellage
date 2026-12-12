import { appendFileSync, readFileSync } from "node:fs"

const originalFetch = globalThis.fetch

// The plugin runs in a child Node worker. Mock its HTTP boundary without opening a socket.
globalThis.fetch = async (input, init) => {
  const url = input?.url ?? String(input)

  if (new URL(url).origin !== "http://anti-slop.test") return originalFetch(input, init)

  appendFileSync(process.env.ANTI_SLOP_TEST_REQUESTS, "request\n")

  const control = JSON.parse(readFileSync(process.env.ANTI_SLOP_TEST_CONTROL, "utf8"))

  if (control.reject) return Response.json({ error: "fixture denied" }, { status: 401 })

  const body = JSON.parse(String(init?.body))

  const answers = Object.fromEntries(
    Object.entries(body.questions).map(([id, question]) => {
      if (question.type === "noul")
        return [
          id,
          {
            type: "noul",
            noul: control.onlySwitches && !question.instructions.includes("Does this file switch on") ? 0 : 1,
          },
        ]

      const options = Object.keys(question.criteria ?? {})

      const choice = options.includes(control.location) ? control.location : options[0]

      if (!choice) throw new Error("fixture expected choice options")

      return [
        id,
        {
          type: "choice",
          choice,
          probabilities: Object.fromEntries(options.map((option) => [option, option === choice ? 1 : 0])),
          confidence: 1,
        },
      ]
    }),
  )

  return Response.json({ model: "fixture-jev", answers })
}

import { createJevPlugin } from "oxlint-plugin-jev"
import { maxJevSnippetChars } from "./limits.ts"
import { changedLines, overlaps } from "./anti-slop/modes/changed.ts"
import { effectJevOptions, effectSourceJevRules, effectTestJevRules } from "./anti-slop/jev/effect-rules.ts"
import { martinFowlerJevRules } from "./anti-slop/martinfowler/jev-rules.ts"

const questions = [...effectSourceJevRules, ...effectTestJevRules, ...martinFowlerJevRules]

const locatedRules = new Set(questions.flatMap((rule) => (rule.target === "file" && rule.location ? [rule.id] : [])))

const plugin = createJevPlugin({
  ...effectJevOptions,
  maxSnippetChars: maxJevSnippetChars,
  maxMatchesPerFile: 1_000,
  longContext: true,
  name: "anti-slop-jev",
  ci: "fail",
  rules: questions,
})

export default {
  ...plugin,
  rules: Object.fromEntries(
    Object.entries(plugin.rules).map(([id, rule]) => [
      id,
      locatedRules.has(id)
        ? {
            ...rule,
            createOnce(context) {
              return rule.createOnce(
                Object.create(context, {
                  report: {
                    value(diagnostic) {
                      const line = diagnostic.loc?.start?.line ?? diagnostic.loc?.line
                      const options = context.options[0]

                      if (
                        diagnostic.messageId !== "unlocated" &&
                        line !== undefined &&
                        process.env.JEV_MODE !== "all" &&
                        options?.mode === "changed" &&
                        !overlaps(
                          changedLines(context.filename, options.base, (message) => {
                            throw new Error(message)
                          }),
                          line,
                          line,
                        )
                      )
                        return

                      context.report(diagnostic)
                    },
                  },
                }),
              )
            },
          }
        : rule,
    ]),
  ),
}

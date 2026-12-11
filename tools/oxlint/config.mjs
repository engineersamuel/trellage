import { fileURLToPath } from "node:url"
import core from "./anti-slop/index.ts"
import effect from "./anti-slop/effect/index.ts"
import fowler from "./anti-slop/martinfowler/index.ts"
import { effectSourceJevRules, effectTestJevRules } from "./anti-slop/jev/effect-rules.ts"
import { martinFowlerJevRules } from "./anti-slop/martinfowler/jev-rules.ts"

const plugin = (name, entry) => ({ name, specifier: fileURLToPath(new URL(entry, import.meta.url)) })

const rules = (name, entries, severity = "error") =>
  Object.fromEntries(entries.map((id) => [`${name}/${id}`, [severity, { mode: "changed" }]]))

const hasEffect = process.env.ANTI_SLOP_EFFECT === "1"

const paid = process.env.ANTI_SLOP_JEV === "1"

const jsPlugins = [
  plugin("anti-slop", "./anti-slop/index.ts"),
  plugin("anti-slop-martinfowler", "./anti-slop/martinfowler/index.ts"),
]

const enabled = {
  ...rules("anti-slop", Object.keys(core.rules)),
  ...rules("anti-slop-martinfowler", Object.keys(fowler.rules)),
}

if (hasEffect) {
  jsPlugins.push(plugin("anti-slop-effect", "./anti-slop/effect/index.ts"))
  Object.assign(enabled, rules("anti-slop-effect", Object.keys(effect.rules)))
}

if (paid) {
  jsPlugins.push(plugin("anti-slop-jev", "./jev.mjs"))
  Object.assign(
    enabled,
    rules(
      "anti-slop-jev",
      martinFowlerJevRules.map((rule) => rule.id),
      "warn",
    ),
  )

  if (hasEffect)
    Object.assign(
      enabled,
      rules(
        "anti-slop-jev",
        effectSourceJevRules.map((rule) => rule.id),
      ),
    )
}

export default {
  categories: { correctness: "off" },
  jsPlugins,
  rules: enabled,
  overrides: paid
    ? [
        {
          files: ["**/*.test.*", "**/*.spec.*", "**/test/**", "**/tests/**"],
          rules: {
            ...Object.fromEntries(effectSourceJevRules.map((rule) => [`anti-slop-jev/${rule.id}`, "off"])),
            ...Object.fromEntries(martinFowlerJevRules.map((rule) => [`anti-slop-jev/${rule.id}`, "off"])),
            ...rules(
              "anti-slop-jev",
              effectTestJevRules.map((rule) => rule.id),
            ),
          },
        },
      ]
    : [],
}

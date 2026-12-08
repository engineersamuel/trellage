import { describe, expect, test } from "bun:test"
import { nativeHarnessPresets, nativePresetProfile, nativePresetProfiles } from "../../src/native-run/presets.ts"
import { adapters } from "../../src/native-run/adapters.ts"

describe("native harness presets", () => {
  test("every public preset has a canonical built-in profile", () => {
    expect(Object.keys(nativeHarnessPresets).sort()).toEqual(["claude", "codex", "copilot", "pi"])
    expect(nativePresetProfile("pi", "default")).toBe("preset-pi-default")
    expect(nativePresetProfile("copilot", "hve")).toBe("preset-copilot-hve")
  })
  test("unknown presets never acquire an alias translation", () => {
    expect(nativePresetProfile("pi", "ask")).toBeUndefined()
    expect(nativePresetProfile("unknown", "default")).toBeUndefined()
    expect(nativePresetProfiles("pi")).toEqual(["default"])
    expect(nativePresetProfiles("claude")).toContain("research")
  })
  test("every canonical harness launches through an adapter", () => {
    expect(Object.keys(adapters).sort()).toEqual(["claude", "codex", "copilot", "grok", "pi"])
  })
})

import { changedSources, runAntiSlop, sourceSnapshot } from "../../../../scripts/anti-slop.ts"

/** Covers all worker kinds and harnesses, including changes returned from remote workers. */
export const workerLint = (workdir: string, warn: (diagnostics: string) => void): (() => Promise<void>) => {
  const before = sourceSnapshot(workdir, true)

  return async () => {
    const files = changedSources(before, sourceSnapshot(workdir))

    if (!files.length) return

    const diagnostics = await runAntiSlop(workdir, { base: before.base, files, jev: true })

    if (diagnostics.includes("warning anti-slop-jev(")) warn(diagnostics)
  }
}

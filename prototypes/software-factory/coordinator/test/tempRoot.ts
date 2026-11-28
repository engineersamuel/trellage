// Temp folders for tests. Windows cannot delete a file that is still open, and stores (Threads, Approvals, the cos.db
// stores, ...) keep their SQLite connection for life, also when production code a test drives opened them. So on
// Windows every connection is recorded at its first statement, and removeTempRoot closes the ones under the folder
// before deleting it. Elsewhere it only deletes. Imported first by test/setup.ts, before any store opens.
import { Database } from "bun:sqlite"
import { rmSync } from "node:fs"
import path from "node:path"

const windows = process.platform === "win32"
const open = new Set<Database>()

if (windows) {
  for (const method of ["run", "query", "prepare", "exec", "transaction"] as const) {
    const original = Database.prototype[method] as (...args: unknown[]) => unknown
    Object.defineProperty(Database.prototype, method, {
      configurable: true,
      writable: true,
      value(this: Database, ...args: unknown[]) {
        open.add(this)
        return original.apply(this, args)
      },
    })
  }
}

/** Delete a test's temp folder, closing first (on Windows) the SQLite connections whose files are inside it. */
export const removeTempRoot = (root: string): void => {
  if (windows) {
    const inside = path.resolve(root).toLowerCase() + path.sep
    for (const db of open) {
      if (!path.resolve(db.filename).toLowerCase().startsWith(inside)) continue
      // close() waits for the store's live prepared statements and keeps the file open; close(true) releases it.
      db.close(true)
      open.delete(db)
    }
  }
  rmSync(root, { recursive: true, force: true })
}

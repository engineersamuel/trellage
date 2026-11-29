import { readXArticle } from "@trellage/runtime/x-article"

const [input, app, ...extra] = process.argv.slice(2)
if (!input || extra.length) {
  console.error("Usage: bun scripts/read-x-article.ts POST_ID_OR_STATUS_URL [APP]")
  process.exitCode = 1
} else {
  try {
    console.log(await readXArticle(input, app))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

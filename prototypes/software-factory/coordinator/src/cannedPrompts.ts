// Canned prompts for the + Draft form: prompts/canned/<id>.md (shipped or the user's), front matter `title`.
import { Option, Schema } from "effect"
import { catalogNames, promptFile } from "./prompt.ts"

const decodeTitle = Schema.decodeUnknownOption(Schema.Struct({ title: Schema.String }))

/** Every canned prompt in catalog order; a file with no `title` shows its id. */
export const cannedPrompts = () =>
  catalogNames("canned").map((id) => {
    const f = promptFile(`canned/${id}`)

    return {
      id,
      title: decodeTitle(f.meta).pipe(Option.match({ onNone: () => id, onSome: (m) => m.title })),
      prompt: f.body,
    }
  })

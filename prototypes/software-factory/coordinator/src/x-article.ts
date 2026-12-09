import { defineTool, type Tool } from "@github/copilot-sdk"
import { readXArticle } from "@trellage/runtime/x-article"

export const xArticleTool = (): Tool<Record<string, unknown>> =>
  defineTool<Record<string, unknown>>("read_x_article", {
    description:
      "Read the full text of an X post or Article (Article plain_text, else the post text) using the " +
      "authenticated host xurl (xurl.cmd on Windows). Call it for every cited x.com/twitter.com status URL. " +
      "Read-only; accepts the containing post's ID or status URL, not an /i/article/ ID. " +
      "Uses OAuth2 with XURL_APP or engineersamwell by default. Fails when xurl is not authenticated; " +
      "then stop and give the user the returned steps.",
    parameters: {
      type: "object",
      properties: {
        post: {
          type: "string",
          description: "Containing post ID or https://x.com/.../status/... URL.",
        },
        app: { type: "string", description: "Optional registered xurl app override." },
      },
      required: ["post"],
    },
    handler: async (args) => {
      if (typeof args.post !== "string") throw new Error("post must be a post ID or status URL")
      if (args.app !== undefined && typeof args.app !== "string") throw new Error("app must be a string")
      return readXArticle(args.post, args.app)
    },
  })

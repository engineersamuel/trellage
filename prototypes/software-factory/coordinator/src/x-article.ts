import { defineTool, type Tool } from "@github/copilot-sdk"
import { readXArticle } from "@trellage/runtime/x-article"

export const xArticleTool = (): Tool<Record<string, unknown>> =>
  defineTool<Record<string, unknown>>("read_x_article", {
    description:
      "Read an X Article's full plain_text using the authenticated host xurl (xurl.cmd on Windows). " +
      "Read-only; accepts the containing post's ID or status URL, not an /i/article/ ID. " +
      "Uses OAuth2 with XURL_APP or engineersamwell by default; no login or token copying is needed.",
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

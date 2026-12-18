import { expect, test, vi } from "vitest"
import { draftForm } from "../../shared/protos/drafts"

const cannedPrompts = [{ id: "audit", title: "Audit deps", prompt: "Audit the dependencies" }]

const created = { id: "dddddddd-new" }

/** The factory API as the browser sees it: canned prompts, and POST /api/drafts. */
const factoryApi = (posts: string[]) => async (url: string, init?: RequestInit) => {
  if (init?.body) posts.push(`${url} ${String(init.body)}`)

  return Response.json(url === "/api/canned-prompts" ? cannedPrompts : created)
}

test("+ Draft fills the prompt from a canned prompt", async () => {
  const posts: string[] = []

  vi.stubGlobal("fetch", factoryApi(posts))

  const onCreated = vi.fn<(threadId: string) => void>()

  const box = draftForm(() => [{ id: "trellage", name: "trellage", path: "/repo" }], onCreated)

  document.body.append(box)
  box.querySelector<HTMLElement>("[data-testid=new-draft]")!.click()

  const form = box.querySelector<HTMLFormElement>(".p3-draft-form")!

  const canned = form.querySelector<HTMLSelectElement>("select[aria-label='Canned prompt']")!

  await vi.waitFor(() => expect(canned.hidden).toBe(false))
  canned.value = "audit"
  canned.dispatchEvent(new Event("change"))
  expect(form.querySelector("textarea")!.value).toBe("Audit the dependencies")
  form.requestSubmit()
  await vi.waitFor(() => expect(onCreated).toHaveBeenCalledWith("dddddddd-new"))
  expect(posts).toEqual(['/api/drafts {"folderId":"trellage","prompt":"Audit the dependencies"}'])
  box.remove()
  vi.unstubAllGlobals()
})

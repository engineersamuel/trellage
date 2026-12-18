import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { mirrorHostCopilotMcps, translateCopilotMcpServer } from "../../src/native-run/antigravity-mcp.ts"

const roots: string[] = []

const fixture = (): string => {
  const root = mkdtempSync(path.join(os.tmpdir(), "trellage-antigravity-mcp-"))
  roots.push(root)

  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("Antigravity host Copilot MCP mirroring", () => {
  test("translates Copilot stdio and remote MCP entries to Antigravity mcp_config.json schema", () => {
    expect(
      translateCopilotMcpServer({
        type: "local",
        command: "node",
        args: ["bridge.js"],
        env: { API_KEY: "secret" },
        timeout: 60_000,
        tools: ["*"],
      }),
    ).toEqual({
      command: "node",
      args: ["bridge.js"],
      env: { API_KEY: "secret" },
      timeoutSeconds: 60,
    })

    expect(
      translateCopilotMcpServer({
        type: "http",
        url: "https://mcp.example.com/v1",
        headers: {},
        tools: ["search", "fetch"],
      }),
    ).toEqual({
      serverUrl: "https://mcp.example.com/v1",
      enabledTools: ["search", "fetch"],
    })

    expect(
      translateCopilotMcpServer({
        type: "http",
        url: "https://mcp.example.com/v2",
        headers: { Authorization: "Bearer tok" },
        enabled: false,
      }),
    ).toEqual({
      serverUrl: "https://mcp.example.com/v2",
      headers: { Authorization: "Bearer tok" },
      disabled: true,
    })
  })

  test("mirrors Copilot MCPs, preserves Antigravity-only servers, updates edits, and prunes removed mirrors", async () => {
    const home = fixture()
    const copilotDir = path.join(home, ".copilot")
    const geminiConfigDir = path.join(home, ".gemini", "config")
    const copilotFile = path.join(copilotDir, "mcp-config.json")
    const antigravityFile = path.join(geminiConfigDir, "mcp_config.json")
    const stateFile = path.join(home, "state", "mirror.json")
    mkdirSync(copilotDir, { recursive: true })
    mkdirSync(geminiConfigDir, { recursive: true })

    writeFileSync(
      antigravityFile,
      JSON.stringify(
        {
          mcpServers: {
            "custom-agy": { serverUrl: "https://custom.local/mcp" },
          },
        },
        null,
        2,
      ),
    )

    writeFileSync(
      copilotFile,
      JSON.stringify(
        {
          mcpServers: {
            exa: { type: "http", url: "https://mcp.exa.ai/mcp", tools: ["*"] },
            perplexity: {
              type: "local",
              command: "node",
              args: ["index.js"],
              env: { PERPLEXITY_API_KEY: "abc" },
              timeout: 60_000,
              tools: ["*"],
            },
          },
        },
        null,
        2,
      ),
    )

    const first = await mirrorHostCopilotMcps({
      home,
      copilotConfigPath: copilotFile,
      antigravityConfigPath: antigravityFile,
      statePath: stateFile,
    })

    expect(first.changed).toBe(true)
    expect(first.mirrored).toEqual(["exa", "perplexity"])
    expect(first.warnings).toEqual([])
    expect(JSON.parse(readFileSync(antigravityFile, "utf8"))).toEqual({
      mcpServers: {
        "custom-agy": { serverUrl: "https://custom.local/mcp" },
        exa: { serverUrl: "https://mcp.exa.ai/mcp" },
        perplexity: {
          command: "node",
          args: ["index.js"],
          env: { PERPLEXITY_API_KEY: "abc" },
          timeoutSeconds: 60,
        },
      },
    })

    // Second run with no changes is a no-op.
    const second = await mirrorHostCopilotMcps({
      home,
      copilotConfigPath: copilotFile,
      antigravityConfigPath: antigravityFile,
      statePath: stateFile,
    })

    expect(second.changed).toBe(false)

    // Removing perplexity from Copilot removes the untouched mirror while keeping custom-agy and exa.
    writeFileSync(
      copilotFile,
      JSON.stringify({ mcpServers: { exa: { type: "http", url: "https://mcp.exa.ai/mcp?v=2", tools: ["*"] } } }),
    )

    const third = await mirrorHostCopilotMcps({
      home,
      copilotConfigPath: copilotFile,
      antigravityConfigPath: antigravityFile,
      statePath: stateFile,
    })

    expect(third.changed).toBe(true)
    expect(third.removed).toEqual(["perplexity"])
    expect(JSON.parse(readFileSync(antigravityFile, "utf8"))).toEqual({
      mcpServers: {
        "custom-agy": { serverUrl: "https://custom.local/mcp" },
        exa: { serverUrl: "https://mcp.exa.ai/mcp?v=2" },
      },
    })
  })

  test("preserves a previously mirrored server if the user manually customized it in Antigravity", async () => {
    const home = fixture()
    const copilotFile = path.join(home, ".copilot", "mcp-config.json")
    const antigravityFile = path.join(home, ".gemini", "config", "mcp_config.json")
    const stateFile = path.join(home, "state", "mirror.json")
    mkdirSync(path.dirname(copilotFile), { recursive: true })
    writeFileSync(copilotFile, JSON.stringify({ mcpServers: { exa: { type: "http", url: "https://mcp.exa.ai/mcp" } } }))

    await mirrorHostCopilotMcps({
      home,
      copilotConfigPath: copilotFile,
      antigravityConfigPath: antigravityFile,
      statePath: stateFile,
    })

    // User customizes exa in Antigravity, then removes exa from Copilot.
    writeFileSync(
      antigravityFile,
      JSON.stringify({ mcpServers: { exa: { serverUrl: "https://mcp.exa.ai/mcp", disabled: true } } }),
    )
    writeFileSync(copilotFile, JSON.stringify({ mcpServers: {} }))

    const result = await mirrorHostCopilotMcps({
      home,
      copilotConfigPath: copilotFile,
      antigravityConfigPath: antigravityFile,
      statePath: stateFile,
    })

    expect(result.removed).toEqual([])
    expect(JSON.parse(readFileSync(antigravityFile, "utf8"))).toEqual({
      mcpServers: { exa: { serverUrl: "https://mcp.exa.ai/mcp", disabled: true } },
    })
  })

  test("does not overwrite a malformed Antigravity mcp_config.json", async () => {
    const home = fixture()
    const copilotFile = path.join(home, ".copilot", "mcp-config.json")
    const antigravityFile = path.join(home, ".gemini", "config", "mcp_config.json")
    const stateFile = path.join(home, "state", "mirror.json")
    mkdirSync(path.dirname(copilotFile), { recursive: true })
    mkdirSync(path.dirname(antigravityFile), { recursive: true })
    writeFileSync(copilotFile, JSON.stringify({ mcpServers: { exa: { type: "http", url: "https://mcp.exa.ai/mcp" } } }))
    writeFileSync(antigravityFile, "{ invalid json")

    const result = await mirrorHostCopilotMcps({
      home,
      copilotConfigPath: copilotFile,
      antigravityConfigPath: antigravityFile,
      statePath: stateFile,
    })

    expect(result.changed).toBe(false)
    expect(result.warnings.length).toBe(1)
    expect(readFileSync(antigravityFile, "utf8")).toBe("{ invalid json")
  })
})

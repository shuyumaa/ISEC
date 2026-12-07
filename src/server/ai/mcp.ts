import { createMCPClient } from "@ai-sdk/mcp";
import type { Tool } from "ai";
import { createGuardedFetch } from "guarded-fetch";
import { actor } from "../actor";
import { findDocs, readDoc, transaction } from "../db";
import { FormError, text } from "../forms";
import { open, seal } from "../secret";

/*
 * Remote MCP servers (Model Context Protocol) the admin connects in AI
 * settings: their tools join the assistant's for each chat turn. Every MCP
 * tool waits for the admin's approval, like site changes. Connections go
 * through a guarded fetch that refuses private/internal addresses at connect
 * time (no SSRF), with redirects off. Tokens are stored encrypted.
 */
export interface McpServer {
  type: "mcp";
  name: string;
  url: string;
  tokenSealed?: string;
  tokenHint?: string;
  enabled: boolean;
  updatedAt: string;
}

const NAME = /^[a-z0-9][a-z0-9-]{1,23}$/;
export const listMcpServers = () => findDocs<McpServer>("ai", "type", "mcp").sort((a, b) => a.name.localeCompare(b.name));

export function saveMcpServer(form: FormData) {
  const name = text(form, "mcpName", { required: true, max: 24, label: "Name" }).toLowerCase().replace(/\s+/g, "-");
  if (!NAME.test(name)) throw new FormError("Name: lowercase letters, digits and dashes (2–24).", "mcpName");
  const raw = text(form, "mcpUrl", { required: true, max: 400, label: "URL" });
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FormError("URL must be a full https:// address.", "mcpUrl");
  }
  if (url.protocol !== "https:" && process.env.ISEC_FETCH_ALLOW_PRIVATE !== "1") throw new FormError("URL must use https://.", "mcpUrl");
  if (url.username || url.password) throw new FormError("Put the token in the token field, not in the URL.", "mcpUrl");
  const before = readDoc<McpServer>("ai", `mcp-${name}`);
  const token = String(form.get("mcpToken") ?? "").trim();
  if (token && (token.length < 8 || /\s/.test(token))) throw new FormError("That doesn't look like a token.", "mcpToken");
  const doc: McpServer = {
    type: "mcp",
    name,
    url: url.toString(),
    tokenSealed: token ? seal(token) : form.get("mcpRemoveToken") ? undefined : before?.tokenSealed,
    tokenHint: token ? token.slice(-4) : form.get("mcpRemoveToken") ? undefined : before?.tokenHint,
    enabled: true,
    updatedAt: new Date().toISOString(),
  };
  transaction((tx) => tx.put("ai", `mcp-${name}`, doc), actor(), before ? "edit MCP server" : "add MCP server");
}

export function setMcpEnabled(name: string, enabled: boolean) {
  const d = readDoc<McpServer>("ai", `mcp-${name}`);
  if (!d) throw new FormError("That server no longer exists.");
  transaction((tx) => tx.put("ai", `mcp-${name}`, { ...d, enabled }), actor(), enabled ? "enable MCP server" : "disable MCP server");
}

export function deleteMcpServer(name: string) {
  if (!readDoc("ai", `mcp-${name}`)) throw new FormError("That server no longer exists.");
  transaction((tx) => tx.remove("ai", `mcp-${name}`), actor(), "remove MCP server");
}

let guarded: ReturnType<typeof createGuardedFetch> | undefined;
const safeFetch = (): typeof fetch => (process.env.ISEC_FETCH_ALLOW_PRIVATE === "1" ? fetch : (guarded ??= createGuardedFetch()));

const withTimeout = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} timed out`)), ms))]);

export interface McpSession {
  tools: Record<string, Tool>;
  /** One line per server for the agent's instructions. */
  summary: string[];
  close: () => Promise<void>;
}

/** Connect every enabled server (in parallel, 8 s each); a failing server is skipped and reported. */
export async function connectMcp(): Promise<McpSession> {
  const servers = listMcpServers().filter((s) => s.enabled);
  const clients: { close: () => Promise<void> }[] = [];
  const tools: Record<string, Tool> = {};
  const summary: string[] = [];
  await Promise.all(
    servers.map(async (s) => {
      try {
        const token = s.tokenSealed ? open(s.tokenSealed) : undefined;
        const client = await withTimeout(
          createMCPClient({ transport: { type: "http", url: s.url, headers: token ? { Authorization: `Bearer ${token}` } : undefined, fetch: safeFetch(), redirect: "error" } }),
          8000,
          `MCP ${s.name}`,
        );
        clients.push(client);
        const list = (await withTimeout(client.tools(), 8000, `MCP ${s.name} tools`)) as Record<string, Tool>;
        const names: string[] = [];
        for (const [n, t] of Object.entries(list).slice(0, 40)) {
          const key = `mcp_${s.name.replace(/-/g, "_")}_${n.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
          tools[key] = t;
          names.push(key);
        }
        summary.push(`- ${s.name}: ${names.length ? names.join(", ") : "no tools"}`);
      } catch (e) {
        summary.push(`- ${s.name}: unavailable (${e instanceof Error ? e.message.slice(0, 80) : "error"})`);
      }
    }),
  );
  return { tools, summary, close: async () => void (await Promise.allSettled(clients.map((c) => c.close()))) };
}

/** Connect one server and say what it offers (AI settings → Test). */
export async function testMcp(name: string): Promise<string> {
  const s = readDoc<McpServer>("ai", `mcp-${name}`);
  if (!s) throw new FormError("That server no longer exists.");
  return connectOnly(s);
}

async function connectOnly(s: McpServer): Promise<string> {
  const token = s.tokenSealed ? open(s.tokenSealed) : undefined;
  let client: Awaited<ReturnType<typeof createMCPClient>> | undefined;
  try {
    client = await withTimeout(createMCPClient({ transport: { type: "http", url: s.url, headers: token ? { Authorization: `Bearer ${token}` } : undefined, fetch: safeFetch(), redirect: "error" } }), 8000, "Connecting");
    const tools = Object.keys((await withTimeout(client.tools(), 8000, "Listing tools")) as object);
    return `${s.name}: ${tools.length} ${tools.length === 1 ? "tool" : "tools"}${tools.length ? ` (${tools.slice(0, 8).join(", ")}${tools.length > 8 ? ", …" : ""})` : ""}`;
  } catch (e) {
    throw new FormError(`${s.name} didn't connect: ${e instanceof Error ? e.message.slice(0, 160) : "error"}`);
  } finally {
    await client?.close().catch(() => {});
  }
}

export const noMcp: McpSession = { tools: {}, summary: [], close: async () => {} };

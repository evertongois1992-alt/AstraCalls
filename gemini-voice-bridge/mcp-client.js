import crypto from "node:crypto";
import fs from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const GATEWAY = (process.env.MCP_GATEWAY_URL || "").replace(/\/$/, "");
const REDIRECT_URI = process.env.MCP_REDIRECT_URI || "";
const CONNECT_CODE = process.env.MCP_CONNECT_CODE || "";
const TOKEN_FILE = process.env.MCP_TOKEN_FILE || "/data/mcp-auth.json";
const KEY_HEX = process.env.MCP_ENCRYPTION_KEY || "";
const FLOWS = new Map();
let cachedUnits = null;

function encryptionKey() {
  if (!/^[0-9a-f]{64}$/i.test(KEY_HEX)) throw new Error("MCP_ENCRYPTION_KEY must be 32-byte hex.");
  return Buffer.from(KEY_HEX, "hex");
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function seal(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return JSON.stringify({ iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: encrypted.toString("base64") });
}
function unseal(raw) {
  const box = JSON.parse(raw);
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(box.iv, "base64"));
  decipher.setAuthTag(Buffer.from(box.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]).toString("utf8");
  return JSON.parse(plain);
}
async function readState() {
  try { return unseal(await fs.readFile(TOKEN_FILE, "utf8")); }
  catch (e) { if (e.code === "ENOENT") return null; throw e; }
}
async function writeState(state) {
  await fs.mkdir("/data", { recursive: true });
  const tmp = TOKEN_FILE + ".tmp";
  await fs.writeFile(tmp, seal(state), { mode: 0o600 });
  await fs.rename(tmp, TOKEN_FILE);
}
async function postJson(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("MCP OAuth HTTP " + r.status + ": " + (data.error_description || data.error || data.message || "request failed"));
  return data;
}
export function connectCodeMatches(code) {
  return !!CONNECT_CODE && safeEqual(code, CONNECT_CODE);
}
export async function beginMcpOAuth() {
  if (!GATEWAY || !REDIRECT_URI) throw new Error("MCP_GATEWAY_URL/MCP_REDIRECT_URI not configured.");
  const registered = await postJson(GATEWAY + "/register", {
    client_name: "AstraCalls Gemini Voice",
    redirect_uris: [REDIRECT_URI],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none"
  });
  const clientId = registered.client_id || registered.clientId;
  if (!clientId) throw new Error("MCP gateway did not return a client_id.");
  const state = crypto.randomBytes(24).toString("hex");
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  FLOWS.set(state, { clientId, verifier, createdAt: Date.now() });
  const u = new URL(GATEWAY + "/authorize");
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", REDIRECT_URI);
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}
export async function completeMcpOAuth(code, state) {
  const flow = FLOWS.get(state);
  FLOWS.delete(state);
  if (!flow || Date.now() - flow.createdAt > 10 * 60 * 1000) throw new Error("OAuth state invalid or expired. Start again at /connect.");
  const token = await postJson(GATEWAY + "/token", {
    grant_type: "authorization_code",
    code,
    code_verifier: flow.verifier,
    redirect_uri: REDIRECT_URI,
    client_id: flow.clientId
  });
  if (!token.access_token || !token.refresh_token) throw new Error("MCP gateway returned an incomplete token response.");
  const saved = {
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    expires_at: Date.now() + Number(token.expires_in || 3600) * 1000,
    connected_at: new Date().toISOString()
  };
  await writeState(saved);
  cachedUnits = null;
  return await verifyMcpConnection();
}
let refreshPromise = null;
async function accessToken() {
  const state = await readState();
  if (!state?.refresh_token) return null;
  if (state.access_token && state.expires_at > Date.now() + 90_000) return state.access_token;
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const fresh = await postJson(GATEWAY + "/token", { grant_type: "refresh_token", refresh_token: state.refresh_token });
    if (!fresh.access_token) throw new Error("MCP refresh did not return access_token.");
    const next = {
      ...state,
      access_token: fresh.access_token,
      refresh_token: fresh.refresh_token || state.refresh_token,
      expires_at: Date.now() + Number(fresh.expires_in || 3600) * 1000
    };
    await writeState(next);
    return next.access_token;
  })();
  try { return await refreshPromise; } finally { refreshPromise = null; }
}
export async function mcpConnected() {
  try { return !!(await readState())?.refresh_token; } catch { return false; }
}
export async function callMcpTool(name, args = {}) {
  const token = await accessToken();
  if (!token) throw new Error("MCP não conectado. Autorize em /connect.");
  const client = new Client({ name: "astracalls-gemini-voice", version: "1.0.0" }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(GATEWAY + "/mcp"), {
    requestInit: { headers: { authorization: "Bearer " + token } }
  });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content || []).filter(x => x.type === "text").map(x => x.text).join("\n");
    if (result.isError) throw new Error(text || "MCP tool returned an error.");
    if (!text) return result.structuredContent ?? result;
    try { return JSON.parse(text); } catch { return text; }
  } finally {
    await client.close().catch(() => {});
  }
}
export async function getMcpUnits() {
  if (cachedUnits) return cachedUnits;
  const result = await callMcpTool("minhas_unidades", {});
  const value = typeof result === "string" ? JSON.parse(result) : result;
  const units = value.unidades || value.result?.unidades || [];
  cachedUnits = { nome: value.nome || "", cargo: value.cargo || "", unidades: units };
  return cachedUnits;
}
export async function verifyMcpConnection() {
  const units = await getMcpUnits();
  if (!units.unidades?.length) throw new Error("MCP conectado, mas nenhuma unidade foi retornada para este usuário.");
  const tools = await callMcpTool("contexto_negocio", { tema: "cobranca" }).catch(() => null);
  return { connected: true, nome: units.nome, cargo: units.cargo, unidades: units.unidades.length, contextoCobrancaDisponivel: !!tools };
}

import crypto from "node:crypto";
import { readFile, writeFile, rename, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";

export const OPENAI_MODEL = "gpt-live-1.1";
export const OPENAI_BACKEND_MODEL = "gpt-6.3-astra";
export const OPENAI_VOICE = "bossa";
export const OPENAI_KEY_FILE = process.env.OPENAI_KEY_FILE || "/data/openai-voice-key.json";

function encryptionKey(secret = process.env.MCP_ENCRYPTION_KEY || "") {
  if (!/^[0-9a-f]{64}$/i.test(secret)) throw new Error("Armazenamento protegido não configurado.");
  return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(secret, "hex"), Buffer.alloc(0), "astracalls/openai-voice/v1", 32));
}
export function normalizeKey(value) {
  if (typeof value !== "string") throw new Error("Informe uma chave da OpenAI válida.");
  const key = value.trim();
  if (!/^sk-[A-Za-z0-9_-]{16,512}$/.test(key)) throw new Error("Informe uma chave da OpenAI válida.");
  return key;
}
export function sealKey(value, secret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(secret), iv);
  const data = Buffer.concat([cipher.update(normalizeKey(value), "utf8"), cipher.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") });
}
export function unsealKey(box, secret) {
  const b = JSON.parse(box);
  if (b.v !== 1) throw new Error("Formato de chave inválido.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(secret), Buffer.from(b.iv, "base64"));
  decipher.setAuthTag(Buffer.from(b.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(b.data, "base64")), decipher.final()]).toString("utf8");
  return normalizeKey(plain);
}
export async function getOpenAIKey(path = OPENAI_KEY_FILE, secret) {
  try { return unsealKey(await readFile(path, "utf8"), secret); }
  catch (e) { if (e.code === "ENOENT") return null; throw new Error("Não foi possível ler a chave protegida."); }
}
export async function saveOpenAIKey(key, path = OPENAI_KEY_FILE, secret) {
  const data = sealKey(key, secret);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + crypto.randomUUID() + ".tmp";
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
    await rename(tmp, path);
  } finally { await unlink(tmp).catch(() => {}); }
}
export async function removeOpenAIKey(path = OPENAI_KEY_FILE) {
  try { await unlink(path); } catch (e) { if (e.code !== "ENOENT") throw e; }
}
export function selectTestProvider(value, configured) {
  if (value === undefined || value === "gemini") return "gemini";
  if (value !== "openai") throw new Error("Provedor de teste inválido.");
  if (!configured) throw new Error("Configure a chave OpenAI antes de iniciar o teste.");
  return value;
}
export function openAIStorageReady(secret = process.env.MCP_ENCRYPTION_KEY || "") {
  return /^[0-9a-f]{64}$/i.test(secret);
}

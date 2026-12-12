import http from "node:http";
import { GoogleGenAI } from "@google/genai";
import WebSocket from "ws";

const {
  GEMINI_API_KEY,
  ASTRACALLS_BASE_URL,
  ASTRACALLS_API_KEY,
  ASTRACALLS_SESSION_ID = "",
  GEMINI_MODEL = "gemini-4-live",
  GEMINI_VOICE = "Kore",
  PORT = "8080",
  AUTO_ANSWER = "true",
  SYSTEM_INSTRUCTION = "Você é uma atendente virtual de cobrança do Grupo Top. Fale em português brasileiro, com naturalidade, educação e objetividade. Identifique-se como assistente virtual. Nunca invente dados de dívida, pagamentos ou acordos. Neste piloto, não consulte nem altere dados reais, não prometa descontos, não faça ameaças de protesto e não solicite dados sensíveis. Se o cliente contestar a cobrança, disser que pagou ou pedir uma pessoa, informe que vai encaminhar a um atendente humano."
} = process.env;

if (!GEMINI_API_KEY || !ASTRACALLS_BASE_URL || !ASTRACALLS_API_KEY) {
  throw new Error("Configure GEMINI_API_KEY, ASTRACALLS_BASE_URL e ASTRACALLS_API_KEY.");
}

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
const active = new Map();
let sessionId = ASTRACALLS_SESSION_ID;

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const authHeaders = { "X-API-Key": ASTRACALLS_API_KEY };
async function api(path, options = {}) {
  const res = await fetch(new URL(path, ASTRACALLS_BASE_URL), {
    ...options, headers: { ...authHeaders, "content-type": "application/json", ...(options.headers || {}) }
  });
  if (!res.ok) throw new Error(`AstraCalls ${options.method || "GET"} ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.status === 204 ? null : res.json();
}
async function resolveSession() {
  if (sessionId) return sessionId;
  const data = await api("/api/sessions");
  const sessions = data.sessions || [];
  const ready = sessions.find(s => s.connected || s.status === "connected" || s.status === "ready") || sessions[0];
  if (!ready?.id) throw new Error("Nenhuma sessão AstraCalls encontrada. Informe ASTRACALLS_SESSION_ID.");
  sessionId = ready.id;
  console.log("Sessão AstraCalls selecionada:", sessionId);
  return sessionId;
}
function resample24to16(input) {
  const src = new Int16Array(input.buffer, input.byteOffset, Math.floor(input.byteLength / 2));
  const outLength = Math.floor(src.length * 2 / 3);
  const out = Buffer.alloc(outLength * 2);
  for (let i = 0; i < outLength; i++) {
    const pos = i * 1.5, lo = Math.floor(pos), hi = Math.min(lo + 1, src.length - 1), frac = pos - lo;
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(src[lo] * (1 - frac) + src[hi] * frac))), i * 2);
  }
  return out;
}
async function runCall(callId) {
  if (active.has(callId)) return;
  const sid = await resolveSession();
  const gemini = await ai.live.connect({
    model: GEMINI_MODEL,
    config: {
      responseModalities: ["AUDIO"],
      systemInstruction: SYSTEM_INSTRUCTION,
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: GEMINI_VOICE } } },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      realtimeInputConfig: { automaticActivityDetection: { disabled: false } }
    },
    callbacks: {
      onmessage: (message) => {
        if (message.serverContent?.interrupted) {
          if (astra.readyState === WebSocket.OPEN) astra.send(JSON.stringify({ type: "clear" }));
        }
        const parts = message.serverContent?.modelTurn?.parts || [];
        for (const part of parts) {
          const data = part.inlineData?.data;
          if (data && astra.readyState === WebSocket.OPEN) {
            const pcm24 = Buffer.from(data, "base64");
            astra.send(resample24to16(pcm24), { binary: true });
          }
        }
        if (message.serverContent?.outputTranscription?.text) console.log("Gemini:", message.serverContent.outputTranscription.text);
        if (message.serverContent?.inputTranscription?.text) console.log("Cliente:", message.serverContent.inputTranscription.text);
      },
      onerror: (err) => console.error("Gemini Live:", err.message || err),
      onclose: (event) => console.log("Gemini Live encerrado:", event?.reason || event?.code)
    }
  });

  const astraUrl = new URL(`/api/sessions/${encodeURIComponent(sid)}/calls/${encodeURIComponent(callId)}/ws`, ASTRACALLS_BASE_URL);
  astraUrl.protocol = astraUrl.protocol === "https:" ? "wss:" : "ws:";
  astraUrl.searchParams.set("apiKey", ASTRACALLS_API_KEY);
  astraUrl.searchParams.set("events", "1");
  const astra = new WebSocket(astraUrl, "pcm16");
  const state = { astra, gemini, closed: false };
  active.set(callId, state);
  astra.on("open", () => {
    console.log("Áudio conectado para chamada", callId);
    gemini.sendRealtimeInput({ text: "Atenda o cliente agora. Cumprimente-o brevemente e pergunte como pode ajudar." });
  });
  astra.on("message", (data, isBinary) => {
    if (isBinary) {
      gemini.sendRealtimeInput({ audio: { data: Buffer.from(data).toString("base64"), mimeType: "audio/pcm;rate=16000" } });
    } else {
      try {
        const event = JSON.parse(data.toString());
        if (event.type === "call-ended") closeCall(callId);
      } catch {}
    }
  });
  astra.on("close", () => closeCall(callId));
  astra.on("error", (err) => { console.error("AstraCalls WS:", err.message); closeCall(callId); });
  console.log("Gemini Live conectado para chamada", callId);
}
function closeCall(id) {
  const s = active.get(id);
  if (!s || s.closed) return;
  s.closed = true; active.delete(id);
  try { s.astra.close(); } catch {}
  try { s.gemini.close(); } catch {}
  console.log("Sessão de voz finalizada:", id);
}
async function answerIncoming(event) {
  if (event.source && event.source !== "whatsapp") return;
  if (active.has(event.id)) return;
  const sid = await resolveSession();
  console.log("Chamada recebida:", event.id, event.phone || event.peer || "número não informado");
  await api(`/api/sessions/${encodeURIComponent(sid)}/calls/${encodeURIComponent(event.id)}/accept`, { method: "POST", body: "{}" });
  await runCall(event.id);
}
async function startSSE() {
  const sid = await resolveSession();
  const url = new URL("/api/events", ASTRACALLS_BASE_URL);
  url.searchParams.set("apiKey", ASTRACALLS_API_KEY);
  url.searchParams.set("clientId", "gemini-live-bridge");
  const response = await fetch(url, { headers: { accept: "text/event-stream" } });
  if (!response.ok || !response.body) throw new Error("Falha ao conectar SSE AstraCalls: HTTP " + response.status);
  console.log("Escutando chamadas recebidas na sessão", sid);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error("SSE AstraCalls encerrado.");
    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split("\n\n"); buffer = chunks.pop() || "";
    for (const chunk of chunks) {
      const line = chunk.split("\n").find(x => x.startsWith("data:"));
      if (!line) continue;
      try {
        const event = JSON.parse(line.slice(5).trim());
        if (event.type === "incoming" && AUTO_ANSWER === "true") {
          answerIncoming(event).catch(err => console.error("Falha ao atender chamada:", err.message));
        }
      } catch {}
    }
  }
}
const server = http.createServer((req, res) => {
  if (req.url === "/health") return json(res, 200, { ok: true, service: "astracalls-gemini-live-bridge", model: GEMINI_MODEL, activeCalls: active.size });
  if (req.url === "/status") return json(res, 200, { ok: true, sessionConfigured: !!sessionId, activeCalls: active.size, model: GEMINI_MODEL });
  return json(res, 404, { error: "not_found" });
});
server.listen(Number(PORT), "0.0.0.0", () => console.log("Gemini voice bridge ouvindo na porta", PORT));
let retry = 0;
async function loop() {
  while (true) {
    try { await startSSE(); retry = 0; }
    catch (err) { console.error("SSE:", err.message); await new Promise(r => setTimeout(r, Math.min(30000, 1000 * 2 ** retry++))); }
  }
}
loop().catch(err => { console.error(err); process.exit(1); });

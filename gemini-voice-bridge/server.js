import http from "node:http";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { GoogleGenAI } from "@google/genai";
import WebSocket from "ws";
import { PcmPlayout, FRAME_MS } from "./pcm-playout.js";
import { beginMcpOAuth, completeMcpOAuth, connectCodeMatches, mcpConnected } from "./mcp-client.js";
import { getVoiceFunctionDeclarations, executeVoiceFunction } from "./voice-tools.js";

const {
  GEMINI_API_KEY,
  ASTRACALLS_BASE_URL,
  ASTRACALLS_API_KEY,
  ASTRACALLS_SESSION_ID = "",
  GEMINI_MODEL = "gemini-4-live",
  GEMINI_VOICE = "Kore",
  PORT = "8080",
  AUTO_ANSWER = "true",
  VOICE_ADMIN_CODE = "",
  SYSTEM_INSTRUCTION = "Você é a assistente virtual de atendimento e cobrança do Grupo Top. Fale em português brasileiro, com naturalidade, educação e objetividade. Seja transparente sobre ser uma IA."
} = process.env;

if (!GEMINI_API_KEY || !ASTRACALLS_BASE_URL || !ASTRACALLS_API_KEY) {
  throw new Error("Configure GEMINI_API_KEY, ASTRACALLS_BASE_URL e ASTRACALLS_API_KEY.");
}
const COLLECTION_CONTEXT = await readFile(new URL("./cobranca-context.md", import.meta.url), "utf8");
const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
const active = new Map();
const pendingOutbound = new Map();
let pendingCall = false;
let sessionId = ASTRACALLS_SESSION_ID;

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
const html = (res, status, body) => {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
};
function safeMatch(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length > 0 && aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function digits(v) { return String(v || "").replace(/\D/g, ""); }
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", chunk => { data += chunk; if (data.length > 20000) reject(new Error("body too large")); });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}
const authHeaders = { "X-API-Key": ASTRACALLS_API_KEY };
async function api(path, options = {}) {
  const res = await fetch(new URL(path, ASTRACALLS_BASE_URL), {
    ...options,
    headers: { ...authHeaders, "content-type": "application/json", ...(options.headers || {}) }
  });
  if (!res.ok) throw new Error("AstraCalls " + (options.method || "GET") + " " + path + ": HTTP " + res.status + " " + (await res.text()).slice(0, 300));
  return res.status === 204 ? null : res.json();
}
async function resolveSession() {
  if (sessionId) return sessionId;
  const data = await api("/api/sessions");
  const sessions = data.sessions || [];
  const ready = sessions.find(s => s.connected || s.status === "connected" || s.status === "ready") || sessions[0];
  if (!ready || !ready.id) throw new Error("Nenhuma sessão AstraCalls encontrada. Informe ASTRACALLS_SESSION_ID.");
  sessionId = ready.id;
  console.log("Sessão AstraCalls selecionada.");
  return sessionId;
}
async function sendWhatsAppText(phone, text) {
  const sid = await resolveSession();
  return api("/api/sessions/" + encodeURIComponent(sid) + "/messages/text", {
    method: "POST",
    body: JSON.stringify({ to: digits(phone), text })
  });
}
function buildSystemInstruction(meta, connected) {
  const direction = meta.direction === "outbound"
    ? "DIREÇÃO: ligação de SAÍDA. Você está ligando do Grupo Top para a pessoa. Diga que está ligando; nunca diga que a pessoa ligou."
    : "DIREÇÃO: ligação de ENTRADA. A pessoa ligou para o Grupo Top. Diga que ela ligou; nunca diga que você iniciou a chamada.";
  const dataAccess = connected
    ? "MCP DO BAGTOP: conectado. Use as ferramentas para consultar os dados reais. Não responda valores de memória."
    : "MCP DO BAGTOP: ainda não autorizado. Não revele nem estime dados financeiros; diga que não consegue consultar agora e ofereça atendimento humano.";
  return [SYSTEM_INSTRUCTION, COLLECTION_CONTEXT, direction, dataAccess,
    "FLUXO OBRIGATÓRIO: no início chame find_customer_for_this_call. Depois confirme nome completo e os três últimos dígitos do CPF usando verify_customer_identity. Só então chame get_customer_account e fale sobre valores. Não pule a verificação."].join("\n\n");
}
async function dispatchToolCall(callId, gemini, callState, fc) {
  try {
    const args = typeof fc.args === "string" ? JSON.parse(fc.args) : (fc.args || {});
    const result = await executeVoiceFunction(fc.name, args, callState, { sendWhatsAppText });
    console.log("Ferramenta de voz:", fc.name, "ok:", !!result.ok);
    gemini.sendToolResponse({ functionResponses: [{ id: fc.id, name: fc.name, response: result }] });
  } catch (err) {
    console.error("Falha na ferramenta de voz:", fc.name, String(err.message || err).slice(0, 250));
    gemini.sendToolResponse({ functionResponses: [{
      id: fc.id, name: fc.name,
      response: { ok: false, message: "Não consegui consultar o sistema agora. Não invente dados; ofereça encaminhamento humano ou peça para tentar novamente." }
    }] });
  }
}
async function runCall(callId, meta = {}) {
  if (active.has(callId)) return;
  const sid = await resolveSession();
  const playout = new PcmPlayout();
  const callState = {
    meta: { direction: meta.direction || "inbound", phone: meta.phone || "" },
    candidates: [],
    verifiedCustomer: null,
    accountSummary: null,
    lastUserUtterance: "",
    lastUserUtteranceAt: 0,
    pendingPromise: null,
    pendingEscalation: null
  };
  let astra;
  let timer;
  let gemini;
  const connected = await mcpConnected();
  gemini = await ai.live.connect({
    model: GEMINI_MODEL,
    config: {
      responseModalities: ["AUDIO"],
      systemInstruction: buildSystemInstruction(callState.meta, connected),
      tools: [{ functionDeclarations: getVoiceFunctionDeclarations() }],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: GEMINI_VOICE } } },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      realtimeInputConfig: { automaticActivityDetection: { disabled: false } }
    },
    callbacks: {
      onmessage: (message) => {
        if (message.serverContent?.inputTranscription?.text) {
          callState.lastUserUtterance = message.serverContent.inputTranscription.text;
          callState.lastUserUtteranceAt = Date.now();
        }
        if (message.serverContent?.interrupted) playout.interrupt();
        const parts = message.serverContent?.modelTurn?.parts || [];
        for (const part of parts) {
          const data = part.inlineData?.data;
          if (data && (!part.inlineData.mimeType || part.inlineData.mimeType.startsWith("audio/pcm"))) {
            playout.push(Buffer.from(data, "base64"));
          }
        }
        if (message.serverContent?.turnComplete || message.serverContent?.generationComplete) playout.finish();
        const calls = message.toolCall?.functionCalls || [];
        for (const fc of calls) void dispatchToolCall(callId, gemini, callState, fc);
      },
      onerror: (err) => console.error("Gemini Live:", err.message || err),
      onclose: (event) => console.log("Gemini Live encerrado:", event?.reason || event?.code)
    }
  });

  const astraUrl = new URL("/api/sessions/" + encodeURIComponent(sid) + "/calls/" + encodeURIComponent(callId) + "/ws", ASTRACALLS_BASE_URL);
  astraUrl.protocol = astraUrl.protocol === "https:" ? "wss:" : "ws:";
  astraUrl.searchParams.set("apiKey", ASTRACALLS_API_KEY);
  astraUrl.searchParams.set("events", "1");
  astra = new WebSocket(astraUrl, "pcm16");
  const state = { astra, gemini, playout, callState, closed: false, stopPlayout: () => clearInterval(timer) };
  active.set(callId, state);
  astra.on("open", () => {
    console.log("Áudio conectado para chamada", callId, "PCM paced 60ms");
    timer = setInterval(() => {
      if (astra.readyState !== WebSocket.OPEN || astra.bufferedAmount > 1920) return;
      const frame = playout.nextFrame();
      if (frame) astra.send(frame, { binary: true });
    }, FRAME_MS);
    const opening = callState.meta.direction === "outbound"
      ? "A ligação de saída foi atendida. Apresente-se como assistente virtual do Grupo Top, diga que está ligando para tratar de um acerto e use find_customer_for_this_call para localizar o cadastro antes de falar de valores."
      : "A ligação recebida foi atendida. Apresente-se como assistente virtual do Grupo Top, acolha a pessoa e use find_customer_for_this_call para localizar o cadastro antes de falar de valores.";
    gemini.sendRealtimeInput({ text: opening });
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
  console.log("Gemini Live conectado para chamada", callId, "direção:", callState.meta.direction);
}
function closeCall(id) {
  const s = active.get(id);
  if (!s || s.closed) return;
  s.closed = true;
  active.delete(id);
  s.stopPlayout();
  console.log("PCM playout stats:", JSON.stringify(s.playout.stats));
  try { s.astra.close(); } catch {}
  try { s.gemini.close(); } catch {}
  console.log("Sessão de voz finalizada:", id);
}
async function answerIncoming(event) {
  if (event.source && event.source !== "whatsapp") return;
  if (event.video || active.size || pendingCall || pendingOutbound.size) return;
  const sid = await resolveSession();
  if (event.sessionId !== sid || active.size || pendingCall || pendingOutbound.size) return;
  pendingCall = true;
  try {
    await api("/api/sessions/" + encodeURIComponent(sid) + "/calls/" + encodeURIComponent(event.id) + "/accept", { method: "POST", body: "{}" });
    await runCall(event.id, { direction: "inbound", phone: event.phone || event.peer || "" });
  } finally { pendingCall = false; }
}
async function startOutboundCall(phone) {
  if (!(await mcpConnected())) throw new Error("Conecte o MCP do BagTop antes de iniciar uma cobrança com dados reais.");
  if (active.size || pendingCall || pendingOutbound.size) throw new Error("Já existe uma chamada em andamento.");
  const number = digits(phone);
  if (number.length < 10 || number.length > 15) throw new Error("Informe um telefone com DDI e DDD.");
  const sid = await resolveSession();
  const result = await api("/api/sessions/" + encodeURIComponent(sid) + "/calls", {
    method: "POST",
    body: JSON.stringify({ phone: number, video: false, record: false })
  });
  const callId = result?.call?.callId || result?.callId;
  if (!callId) throw new Error("AstraCalls não retornou o identificador da chamada.");
  pendingOutbound.set(callId, { direction: "outbound", phone: number });
  return { ok: true, callId, status: "ringing" };
}
async function startSSE() {
  const sid = await resolveSession();
  const url = new URL("/api/events", ASTRACALLS_BASE_URL);
  url.searchParams.set("apiKey", ASTRACALLS_API_KEY);
  url.searchParams.set("clientId", "gemini-live-bridge");
  const response = await fetch(url, { headers: { accept: "text/event-stream" } });
  if (!response.ok || !response.body) throw new Error("Falha ao conectar SSE AstraCalls: HTTP " + response.status);
  console.log("Escutando chamadas WhatsApp na sessão", sid);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error("SSE AstraCalls encerrado.");
    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split("\n\n");
    buffer = chunks.pop() || "";
    for (const chunk of chunks) {
      const line = chunk.split("\n").find(x => x.startsWith("data:"));
      if (!line) continue;
      try {
        const event = JSON.parse(line.slice(5).trim());
        if (event.type === "incoming" && AUTO_ANSWER === "true") {
          answerIncoming(event).catch(err => console.error("Falha ao atender chamada:", err.message));
        }
        if (event.type === "call-status" && pendingOutbound.has(event.id)) {
          if (event.status === "connected") {
            const meta = pendingOutbound.get(event.id);
            pendingOutbound.delete(event.id);
            runCall(event.id, meta).catch(err => console.error("Falha ao conectar Gemini à chamada de saída:", err.message));
          } else if (event.status === "ended") {
            pendingOutbound.delete(event.id);
          }
        }
        if (event.type === "call-ended" && pendingOutbound.has(event.id)) pendingOutbound.delete(event.id);
      } catch {}
    }
  }
}
function dialPage(code) {
  const safeCode = JSON.stringify(code);
  return "<!doctype html><html lang='pt-BR'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Grupo Top — Ligação com Gemini</title><style>body{font-family:Arial,sans-serif;background:#f3f5f7;margin:0;display:grid;min-height:100vh;place-items:center}.card{background:white;padding:28px;border-radius:18px;max-width:420px;width:calc(100% - 56px);box-shadow:0 8px 35px #0001}h1{font-size:22px;color:#173344}p{color:#53616b;line-height:1.45}input,button{width:100%;box-sizing:border-box;padding:14px;border-radius:10px;font-size:16px;margin-top:10px}input{border:1px solid #ccd4da}button{border:0;background:#173d50;color:white;font-weight:700;cursor:pointer}#status{margin-top:14px;font-size:14px}</style><div class='card'><h1>Grupo Top — Cobrança por voz</h1><p>Informe o WhatsApp do cliente. O AstraCalls fará a ligação e o Gemini conduzirá a conversa após a pessoa atender.</p><form id='f'><input id='phone' type='tel' placeholder='Ex.: 5567999999999' required><button id='b'>Ligar com Gemini</button></form><div id='status'></div></div><script>const code=" + safeCode + ";document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();const b=document.getElementById('b');const s=document.getElementById('status');b.disabled=true;s.textContent='Iniciando chamada...';try{const r=await fetch('/outbound',{method:'POST',headers:{'content-type':'application/json','x-voice-admin-code':code},body:JSON.stringify({phone:document.getElementById('phone').value})});const d=await r.json();if(!r.ok||!d.ok)throw new Error(d.error||'Não foi possível iniciar');s.textContent='Chamada iniciada. ID: '+d.callId+'. O Gemini assume quando o cliente atender.';}catch(err){s.textContent=err.message;b.disabled=false;}});</script></html>";
}
async function requestHandler(req, res) {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/health") {
    return json(res, 200, { ok: true, service: "astracalls-gemini-live-bridge", model: GEMINI_MODEL, activeCalls: active.size });
  }
  if (req.method === "GET" && url.pathname === "/status") {
    return json(res, 200, { ok: true, sessionConfigured: !!sessionId, activeCalls: active.size, pendingOutbound: pendingOutbound.size, model: GEMINI_MODEL, mcpConnected: await mcpConnected() });
  }
  if (req.method === "GET" && url.pathname === "/connect") {
    if (!connectCodeMatches(url.searchParams.get("code"))) return html(res, 403, "Acesso não autorizado.");
    try {
      const authUrl = await beginMcpOAuth();
      res.writeHead(302, { location: authUrl, "cache-control": "no-store" });
      return res.end();
    } catch (err) {
      return html(res, 500, "Não foi possível iniciar a autorização MCP: " + String(err.message || err));
    }
  }
  if (req.method === "GET" && url.pathname === "/oauth/callback") {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const oauthError = url.searchParams.get("error");
    if (oauthError) return html(res, 400, "Autorização não concluída: " + oauthError + ". Feche a página e tente novamente.");
    try {
      const info = await completeMcpOAuth(code, state);
      return html(res, 200, "<!doctype html><html lang='pt-BR'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>MCP conectado</title><body style='font-family:Arial,sans-serif;max-width:620px;margin:60px auto;padding:20px'><h2>Conexão com o BagTop concluída</h2><p>O Gemini Voice Bridge foi autorizado com seu usuário do sistema.</p><p>Unidades disponíveis: " + info.unidades + ".</p><p>Você já pode fechar esta página. A consulta de dados será feita somente durante as ligações e respeitará as permissões do seu usuário.</p></body></html>");
    } catch (err) {
      return html(res, 400, "Falha na autorização MCP: " + String(err.message || err) + ". Volte ao link /connect e tente novamente.");
    }
  }
  if (req.method === "GET" && url.pathname === "/dial") {
    const code = url.searchParams.get("code") || "";
    if (!VOICE_ADMIN_CODE || !safeMatch(code, VOICE_ADMIN_CODE)) return html(res, 403, "Acesso não autorizado.");
    return html(res, 200, dialPage(code));
  }
  if (req.method === "POST" && url.pathname === "/outbound") {
    const code = req.headers["x-voice-admin-code"] || "";
    if (!VOICE_ADMIN_CODE || !safeMatch(code, VOICE_ADMIN_CODE)) return json(res, 403, { ok: false, error: "Acesso não autorizado." });
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      const result = await startOutboundCall(body.phone);
      return json(res, 200, result);
    } catch (err) {
      return json(res, 400, { ok: false, error: String(err.message || err) });
    }
  }
  return json(res, 404, { error: "not_found" });
}
const server = http.createServer((req, res) => {
  requestHandler(req, res).catch(err => {
    console.error("HTTP handler:", String(err.message || err).slice(0, 300));
    if (!res.headersSent) json(res, 500, { error: "internal_error" });
    else res.end();
  });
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

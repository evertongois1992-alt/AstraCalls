import http from "node:http";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { GoogleGenAI } from "@google/genai";
import WebSocket from "ws";
import { OPENAI_MODEL, OPENAI_BACKEND_MODEL, OPENAI_VOICE, normalizeKey, getOpenAIKey, saveOpenAIKey, removeOpenAIKey, selectTestProvider, openAIStorageReady } from "./openai-config.js";
import { connectOpenAILive, validateOpenAIKey } from "./openai-live.js";
import { PcmPlayout, FRAME_MS } from "./pcm-playout.js";
import { beginMcpOAuth, completeMcpOAuth, connectCodeMatches, mcpConnected } from "./mcp-client.js";
import { getVoiceFunctionDeclarations, executeVoiceFunction, findCustomersByPhone, loadCustomerAccount, isCollectible, negotiationMenu } from "./voice-tools.js";
import { buildSystemInstruction, buildOpening, buildLiveInstructions, BACKEND_VOICE_FORMAT, withinCallingHours, displayName, CALL_OUTCOMES } from "./call-script.js";
import { assistantName, isFarewell, outcomeWithoutEndCall } from "./voice-style.js";
import { appendUserTranscript, appendModelTranscript, checkModelSpeech, checkModelStyle, allowedPaymentOptions } from "./rules.js";
import { pcmLooksLikeSpeech, ConversationTurnGate, investigationScheduling, inboundMediaReady, expectsCustomerReply, isBackchannel, replyStallAction, silenceBackupAction } from "./conversation-control.js";
import { createCapacity } from "./capacity.js";
import { parseTestPhones, isTestPhone, maskPhone, listScenarios, planTestOutbound } from "./test-mode.js";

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
  SYSTEM_INSTRUCTION = ""
} = process.env;

if (!GEMINI_API_KEY || !ASTRACALLS_BASE_URL || !ASTRACALLS_API_KEY) {
  throw new Error("Configure GEMINI_API_KEY, ASTRACALLS_BASE_URL e ASTRACALLS_API_KEY.");
}
const NON_BLOCKING_TOOLS = new Set(getVoiceFunctionDeclarations().filter(d => d.behavior === "NON_BLOCKING").map(d => d.name));
const COLLECTION_CONTEXT = await readFile(new URL("./cobranca-context.md", import.meta.url), "utf8");
// Personalidade e jeito de conversar (agente-prompt.md). SYSTEM_INSTRUCTION no Coolify substitui, se existir.
const AGENT_PROMPT = SYSTEM_INSTRUCTION || await readFile(new URL("./agente-prompt.md", import.meta.url), "utf8");
const thinkingLevel = String(process.env.GEMINI_THINKING_LEVEL || "minimal").toLowerCase();
const GEMINI_THINKING_LEVEL = ["minimal", "low", "medium", "high"].includes(thinkingLevel) ? thinkingLevel : "minimal";
const GEMINI_THINKING_CONFIG = GEMINI_MODEL.includes("gemini-4-live") ? { thinkingConfig: { thinkingLevel: GEMINI_THINKING_LEVEL } } : {};
// 15/12: com 1,2 s a ponte "acordava" a IA enquanto a cliente ainda pensava numa pergunta de dinheiro.
const SILENCE_NUDGE_FIRST_MS = Math.max(800, Math.min(6000, Number(process.env.SILENCE_NUDGE_FIRST_MS || 3000)));
const SILENCE_NUDGE_SECOND_MS = Math.max(1500, Math.min(8000, Number(process.env.SILENCE_NUDGE_SECOND_MS || 4500)));
// Quanto tempo a IA pode ficar calada depois que a pessoa falou antes de o vigia pedir a resposta.
const REPLY_STALL_MS = Math.max(2500, Math.min(10000, Number(process.env.REPLY_STALL_MS || 4000)));
// Fim de fala do Gemini (opcional, para teste de demora): END_SENSITIVITY_HIGH responde mais cedo.
const GEMINI_END_SENSITIVITY = ["END_SENSITIVITY_HIGH", "END_SENSITIVITY_LOW"].includes(process.env.GEMINI_END_SENSITIVITY) ? process.env.GEMINI_END_SENSITIVITY : null;
const GEMINI_SILENCE_MS = Number(process.env.GEMINI_SILENCE_MS) >= 200 && Number(process.env.GEMINI_SILENCE_MS) <= 2000 ? Number(process.env.GEMINI_SILENCE_MS) : null;
const VOICE_ACTIVITY_RMS_THRESHOLD = Math.max(60, Math.min(1200, Number(process.env.VOICE_ACTIVITY_RMS_THRESHOLD || 150)));
const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
// Nome que a assistente diz se perguntarem (vazio: "a assistente do Grupo Top").
const ASSISTANT_NAME = assistantName();
// Depois de uma despedida sem end_call, a ponte encerra sozinha se ninguém falar mais nada.
const FAREWELL_HANGUP_MS = Math.max(3000, Math.min(10000, Number(process.env.FAREWELL_HANGUP_MS || 5000)));
// Até MAX_CONCURRENT_CALLS ligações ao mesmo tempo (padrão 5). O AstraCalls aceita até
// WACALLS_MAX_CALLS por sessão (padrão 8); a conta do Gemini também tem limite de sessões ao vivo.
const capacity = createCapacity(process.env.MAX_CONCURRENT_CALLS || 5);
// Modo de teste: só estes números recebem ligação de teste ou são atendidos com cliente simulada.
const TEST_PHONES = parseTestPhones(process.env.TEST_PHONES);
let inboundTest = null; // { scenario, promisesEnabled, until }
// Painel ASTRA que pode chamar as rotas de teste direto do navegador (com a chave do próprio painel).
const PANEL_ORIGINS = String(process.env.PANEL_ORIGINS || "https://vjnuu2lpgvgpicgnejvbdo0p.38.52.128.2.sslip.io").split(",").map(s => s.trim().replace(/\/+$/, "")).filter(Boolean);
const todayMs = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Campo_Grande", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const MAX_CONCURRENT_CALLS = capacity.limit;
const { active, pendingOutbound, pendingIncoming } = capacity.state;
const hasFreeSlot = capacity.hasFreeSlot;
const phoneBusy = capacity.phoneBusy;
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
// Rotas de teste: código da página de discagem OU a chave-mestra do painel ASTRA (a mesma que a ponte usa).
function testAuthorized(req) {
  const code = req.headers["x-voice-admin-code"] || "";
  if (VOICE_ADMIN_CODE && safeMatch(code, VOICE_ADMIN_CODE)) return true;
  const key = req.headers["x-api-key"] || "";
  return Boolean(ASTRACALLS_API_KEY) && safeMatch(key, ASTRACALLS_API_KEY);
}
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
// Lembretes de jeito de falar vão junto da próxima resposta de ferramenta: não geram fala extra.
function withStyleReminders(callState, response) {
  if (!callState.styleReminders?.length || !response || typeof response !== "object") return response;
  return { ...response, lembrete_de_fala: callState.styleReminders.splice(0).join(" ") };
}
function closingReply(text) {
  const t = String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z ]/g, " ").trim();
  return isFarewell(t) || /^(?:(?:obrigad[ao]|brigad[ao]|igualmente|ok|ta bom|ta|valeu|amem|de nada|nao|nada|so isso|e isso|tchau|beijo|bjs|um abraco|abraco)\b\s*)+$/.test(t);
}
// A IA se despediu e não chamou end_call: encerra e registra o resultado mesmo assim.
function armFarewellHangup(callId, callState) {
  if (callState.outcome || callState.closed) return;
  const said = callState.modelTurnText || "";
  if (!isFarewell(said) || expectsCustomerReply(said)) return;
  const armedAt = Date.now();
  clearTimeout(callState.farewellTimer);
  callState.farewellTimer = setTimeout(() => {
    const st = active.get(callId);
    if (!st || st.callState !== callState || st.hangupScheduled || callState.outcome || callState.closed) return;
    const spokeAfter = Number(callState.lastUserUtteranceAt || 0) > armedAt;
    if (spokeAfter && !closingReply(callState.lastUserUtterance)) return; // a conversa continuou
    const inferred = outcomeWithoutEndCall(callState) || { outcome: "other" };
    callState.outcome = { ...inferred, ended_by: "ponte_encerrou_apos_despedida", at: new Date().toISOString() };
    console.log("Resultado da ligação:", JSON.stringify({ callId, direction: callState.meta.direction, ...callState.outcome }));
    scheduleHangup(callId, inferred.outcome);
  }, FAREWELL_HANGUP_MS);
  callState.farewellTimer.unref?.();
}
function markUserActivity(callState, confirmedTurn = null) {
  const now = Date.now();
  callState.lastUserVoiceAt = now;
  callState.firstResponseAudioLogged = false;
  if (confirmedTurn !== null) callState.turnGate.observeCustomerTurn(confirmedTurn, now);
  else callState.turnGate.observeActivity(now);
}
function sendInvestigationResult(gemini, callState, turn, item) {
  if (callState.closed || callState.cancelledToolIds.has(item.id)) return;
  const scheduling = investigationScheduling(turn, callState.turnGate.current, item.response.code);
  if (scheduling === "WHEN_IDLE") callState.turnGate.begin();
  gemini.sendToolResponse({ functionResponses: [{ ...item, response: withStyleReminders(callState, item.response), scheduling }] });
}
function flushInvestigationResults(gemini, callState, turn) {
  if (!turn?.completed) return;
  for (const item of turn.deferred.splice(0)) {
    try { sendInvestigationResult(gemini, callState, turn, item); }
    catch (err) { console.warn("Falha ao devolver investigação:", String(err.message || err).slice(0, 180)); }
  }
}
// Desliga a chamada depois que a despedida terminou de tocar (fila de áudio vazia por ~1s).
function scheduleHangup(callId, reason) {
  const s = active.get(callId);
  if (!s || s.hangupScheduled) return;
  s.hangupScheduled = true;
  s.callState.turnGate.close();
  const startedAt = Date.now();
  const tick = setInterval(async () => {
    const st = active.get(callId);
    if (!st || st.closed) return clearInterval(tick);
    const quietFor = Date.now() - (st.callState.lastAudioAt || 0);
    const drained = st.playout.queue.length === 0;
    const elapsed = Date.now() - startedAt;
    // Espera a despedida: se a fala veio depois do pedido, desliga quando ela termina;
    // se já tinha sido dita antes, espera no mínimo 4 s. Nunca passa de 15 s.
    const spokeAfter = (st.callState.lastAudioAt || 0) > startedAt;
    if (((spokeAfter || elapsed >= 4000) && drained && quietFor >= 1200) || elapsed >= 15000) {
      clearInterval(tick);
      try {
        const sid = await resolveSession();
        await api("/api/sessions/" + encodeURIComponent(sid) + "/calls/" + encodeURIComponent(callId), { method: "DELETE" });
      } catch (err) { console.error("Falha ao desligar:", String(err.message || err).slice(0, 200)); }
      console.log("Chamada encerrada pela assistente:", callId, reason || "");
      closeCall(callId);
    }
  }, 200);
}
function finishGuardedCall(callId, callState, outcome, code) {
  const state = active.get(callId);
  if (state?.callState !== callState || state.hangupScheduled) return;
  callState.outcome = { outcome, reason: code, ended_by: "regra_de_seguranca", at: new Date().toISOString() };
  console.log("Encerramento protegido:", callId, code);
  scheduleHangup(callId, outcome);
}
async function dispatchToolCall(callId, gemini, callState, fc, sourceTurn) {
  const current = active.get(callId);
  if (callState.closed || current?.hangupScheduled || (current && current.callState !== callState)) return;
  if (fc.id && callState.seenToolIds.has(fc.id)) return;
  if (fc.id) callState.seenToolIds.add(fc.id);
  callState.turnGate.pendingTools++;
  try {
    const args = typeof fc.args === "string" ? JSON.parse(fc.args) : (fc.args || {});
    if (fc.name === "end_call") {
      const outcome = CALL_OUTCOMES.includes(args.outcome) ? args.outcome : "other";
      callState.outcome = { outcome, ended_by: "assistente", callback_time: String(args.callback_time || "").slice(0, 80), note: String(args.note || "").slice(0, 300), at: new Date().toISOString() };
      // Log sem CPF nem valores: só o resultado, para a equipe acompanhar o piloto.
      console.log("Resultado da ligação:", JSON.stringify({ callId, direction: callState.meta.direction, customer: callState.target ? displayName(callState.target.name) : (callState.verifiedCustomer ? displayName(callState.verifiedCustomer.name) : ""), ...callState.outcome }));
      gemini.sendToolResponse({ functionResponses: [{ id: fc.id, name: fc.name, response: { ok: true, message: callState.test?.provider === "openai"
        // 15/12 15h59 (OpenAI): depois do end_call ela disse só "Perfeito." e ficou calada.
        ? "A ligação será encerrada depois da sua despedida. Se ainda não se despediu, diga agora, numa frase curta, o que ficou combinado e se despeça. Depois disso, não fale mais nada."
        : "Ligação será encerrada. Não fale mais nada." } }] });
      scheduleHangup(callId, outcome);
      return;
    }
    const toolStartedAt = Date.now();
    const result = await executeVoiceFunction(fc.name, args, callState, { sendWhatsAppText });
    console.log("[LATENCIA] ferramenta", fc.name, Date.now() - toolStartedAt, "ms; chamada", callId);
    if (active.get(callId)?.hangupScheduled || active.get(callId)?.callState !== callState) return;
    const { finish_call: terminalOutcome, ...response } = result;
    const duplicateLookup = response.code === "IDENTITY_REQUIRED"
      && fc.name === "get_customer_account" && !!callState.identityLookupDenied;
    if (response.code === "IDENTITY_REQUIRED" && fc.name === "get_customer_account") callState.identityLookupDenied = true;
    const silent = duplicateLookup || ["IDENTITY_WAIT_FOR_REPLY", "IDENTITY_ALREADY_VERIFIED"].includes(response.code);
    if (!silent) console.log("Ferramenta de voz:", fc.name, "ok:", response.ok !== false,
      "verified:", response.verified ?? "-", "code:", response.code || "-");
    if (response.code === "IDENTITY_CLARIFY_ONCE" && !callState.identityDeadline) {
      callState.identityDeadline = setTimeout(() => {
        callState.identityDeadline = null;
        if (callState.identityClarification && !callState.verifiedCustomer) {
          finishGuardedCall(callId, callState, "identity_not_confirmed", "IDENTITY_REPLY_TIMEOUT");
        }
      }, 25000).unref();
    }
    if (fc.name === "update_payment_investigation") {
      const item = { id: fc.id, name: fc.name, response };
      if (callState.test?.provider === "openai" || sourceTurn?.completed || !sourceTurn || sourceTurn !== callState.turnGate.current) {
        sendInvestigationResult(gemini, callState, sourceTurn, item);
      } else sourceTurn.deferred.push(item);
      return;
    }
    // OpenAI: a voz recebe as condições já calculadas logo após a identidade, para explicar
    // e oferecer sem esperar duas rodadas do backend (15/12: 3 a 5 s por fala).
    if (callState.test?.provider === "openai" && response.verified === true && !callState.liveFactsSent) {
      const menu = negotiationMenu(callState);
      if (menu) {
        callState.liveFactsSent = true;
        try { gemini.sendRealtimeInput({ text: "[CONTROLE_INTERNO] Contexto para as próximas falas; não fale nada só por causa deste aviso.\n" + menu }); }
        catch (err) { console.warn("Falha ao passar as condições para a voz:", String(err.message || err).slice(0, 160)); }
      }
    }
    // Campo da resposta da API, não parte do conteúdo que o modelo recebe.
    const scheduling = NON_BLOCKING_TOOLS.has(fc.name) ? { scheduling: silent ? "SILENT" : "WHEN_IDLE" } : {};
    try {
      gemini.sendToolResponse({ functionResponses: [{ id: fc.id, name: fc.name, response: withStyleReminders(callState, response), ...scheduling }] });
    } finally {
      if (terminalOutcome) finishGuardedCall(callId, callState, terminalOutcome, response.code);
    }
  } catch (err) {
    const state = active.get(callId);
    if (state?.hangupScheduled || state?.callState !== callState) return;
    console.error("Falha na ferramenta de voz:", fc.name, String(err.message || err).slice(0, 250));
    const item = { id: fc.id, name: fc.name,
      response: { ok: false, message: "Não consegui consultar o sistema agora. Não invente dados; ofereça encaminhamento humano ou peça para tentar novamente." }
    };
    if (fc.name === "update_payment_investigation") {
      if (sourceTurn?.completed || !sourceTurn || sourceTurn !== callState.turnGate.current) sendInvestigationResult(gemini, callState, sourceTurn, item);
      else sourceTurn.deferred.push(item);
    } else gemini.sendToolResponse({ functionResponses: [item] });
  } finally {
    callState.turnGate.pendingTools = Math.max(0, callState.turnGate.pendingTools - 1);
  }
}
async function runCall(callId, meta = {}) {
  if (active.has(callId)) return;
  const sid = await resolveSession();
  const useOpenAI = Boolean(meta.test && meta.test.provider === "openai");
  const openAIKey = useOpenAI ? await getOpenAIKey() : null;
  if (useOpenAI && !openAIKey) throw new Error("Chave OpenAI não configurada.");
  const playout = new PcmPlayout({ inputRate: useOpenAI ? 16000 : 24000, minStartFrames: useOpenAI ? 1 : 2 });
  const target = meta.target || null;
  const callState = {
    meta: { direction: meta.direction || "inbound", phone: meta.phone || "" },
    target,
    test: meta.test || target?.test || null,
    candidates: target ? [target] : [],
    lastAudioAt: 0,
    outcome: null,
    verifiedCustomer: null,
    accountSummary: null,
    lastUserUtterance: "",
    lastUserUtteranceAt: 0,
    pendingPromise: null,
    pendingEscalation: null,
    preloadedAccount: target?.preparedAccount || null,
    preloadedAccountCustomerId: target?.id || null,
    preloadedAccountExpiresAt: target?.preparedAt ? target.preparedAt + 10 * 60 * 1000 : 0,
    turnGate: new ConversationTurnGate({ firstMs: SILENCE_NUDGE_FIRST_MS, secondMs: SILENCE_NUDGE_SECOND_MS }),
    seenToolIds: new Set(),
    cancelledToolIds: new Set(),
    lastAssistantPlaybackAt: 0,
    mediaConnectedAt: 0,
    inboundPcmFrames: 0,
    inboundPcmBytes: 0,
    lastInboundPcmAt: 0,
    mediaGapReported: false,
    lastUserVoiceAt: 0,
    firstResponseAudioLogged: false
  };
  let astra;
  let timer;
  let gemini;
  const connected = meta.mcpConnected === true ? true : await mcpConnected();
  callState.mcpConnected = connected;
  // Mesmo roteiro para os dois provedores. Na OpenAI ele vai ao backend (que decide o que dizer),
  // com o formato de saída para voz; a voz do GPT-Live recebe o mesmo jeito de falar e a mesma abertura.
  const sharedInstruction = buildSystemInstruction({ base: AGENT_PROMPT, context: COLLECTION_CONTEXT, meta: callState.meta, connected, target, assistantName: ASSISTANT_NAME, paymentOptions: allowedPaymentOptions(process.env, { test: Boolean(callState.test) }) });
  const systemInstruction = useOpenAI ? sharedInstruction + "\n\n" + BACKEND_VOICE_FORMAT : sharedInstruction;
  const opening = buildOpening({ meta: callState.meta, target, assistantName: ASSISTANT_NAME });
  const config = {
      responseModalities: ["AUDIO"],
      ...GEMINI_THINKING_CONFIG,
      systemInstruction,
      tools: [{ functionDeclarations: getVoiceFunctionDeclarations() }],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: GEMINI_VOICE } } },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      realtimeInputConfig: { automaticActivityDetection: { disabled: false,
        ...(GEMINI_END_SENSITIVITY ? { endOfSpeechSensitivity: GEMINI_END_SENSITIVITY } : {}),
        ...(GEMINI_SILENCE_MS ? { silenceDurationMs: GEMINI_SILENCE_MS } : {}) } }
    };
  const callbacks = {
      onmessage: (message) => {
        if (message.serverContent?.inputTranscription?.text) {
          if (callState.test && callState.lastSpeaker === "model" && callState.modelTurnText) console.log("[TESTE] IA:", callState.modelTurnText);
          const echoBefore = callState.echoCount || 0;
          const wasModelSpeaking = callState.lastSpeaker === "model";
          appendUserTranscript(callState, message.serverContent.inputTranscription.text);
          if (!callState.userTurnEcho) {
            markUserActivity(callState, callState.lastValidUserTurn);
            callState.lastCustomerSpeechAt = Date.now();
            // "Uhum"/"sim" enquanto a IA fala não corta a IA; só uma fala de verdade corta.
            if (useOpenAI && wasModelSpeaking && !isBackchannel(callState.userTurnText)) { callState.turnGate.interrupt(); playout.interrupt(); }
          }
          if ((callState.echoCount || 0) > echoBefore) console.warn("Eco provável descartado (a voz da IA voltou pela linha), chamada", callId);
        }
        if (message.serverContent?.outputTranscription?.text) {
          if (callState.test && callState.lastSpeaker === "user" && callState.userTurnText) console.log("[TESTE] Pessoa" + (callState.userTurnEcho ? " (eco)" : "") + ":", callState.userTurnText);
          // Vigia do que a IA falou: desconto, parcelamento, ameaça ou "registrei" sem sucesso do sistema.
          const said = appendModelTranscript(callState, message.serverContent.outputTranscription.text);
          for (const v of checkModelStyle(said, callState)) {
            console.warn("Regra de fala acionada:", v.id, "chamada", callId);
            (callState.styleReminders ||= []).push(v.reminder);
          }
          callState.turnGate.observeText(message.serverContent.outputTranscription.text);
          for (const v of checkModelSpeech(said, callState)) {
            console.warn("Regra de fala acionada:", v.id, "chamada", callId);
            callState.turnGate.queueCorrection(v.id, v.correction);
          }
        }
        if (message.serverContent?.interrupted) {
          callState.turnGate.interrupt();
          playout.interrupt();
        }
        const parts = message.serverContent?.modelTurn?.parts || [];
        for (const part of parts) {
          const data = part.inlineData?.data;
          if (data && (!part.inlineData.mimeType || part.inlineData.mimeType.startsWith("audio/pcm"))) {
            callState.turnGate.observeAudio();
            playout.push(Buffer.from(data, "base64"));
            callState.lastAudioAt = Date.now();
            if (!callState.firstResponseAudioLogged && callState.lastUserVoiceAt) {
              console.log("[LATENCIA] primeira resposta de áudio após atividade de fala:", Date.now() - callState.lastUserVoiceAt, "ms; chamada", callId);
              callState.firstResponseAudioLogged = true;
            }
          }
        }
        for (const id of message.toolCallCancellation?.ids || []) callState.cancelledToolIds.add(id);
        const calls = message.toolCall?.functionCalls || [];
        const sourceTurn = calls.length ? callState.turnGate.begin() : null;
        for (const fc of calls) void dispatchToolCall(callId, gemini, callState, fc, sourceTurn);
        if (message.serverContent?.generationComplete && !playout.finished) playout.finish();
        if (message.serverContent?.turnComplete) {
          if (!playout.finished) playout.finish();
          const done = callState.turnGate.complete();
          flushInvestigationResults(gemini, callState, done);
          armFarewellHangup(callId, callState);
        }
      },
      onerror: (err) => { console.error(useOpenAI ? "OpenAI Live: falha de sessão" : "Gemini Live:", useOpenAI ? "" : (err.message || err)); if (useOpenAI) scheduleHangup(callId, "openai_error"); },
      onclose: (event) => { console.log(useOpenAI ? "OpenAI Live encerrado" : "Gemini Live encerrado:", event?.reason || event?.code); if (useOpenAI && active.has(callId)) scheduleHangup(callId, "openai_closed"); }
  };
  gemini = useOpenAI
    ? await connectOpenAILive({ apiKey: openAIKey, systemInstruction, liveInstructions: buildLiveInstructions({ meta: callState.meta, target, assistantName: ASSISTANT_NAME }), opening, declarations: getVoiceFunctionDeclarations(), callbacks })
    : await ai.live.connect({ model: GEMINI_MODEL, config, callbacks });

  const astraUrl = new URL("/api/sessions/" + encodeURIComponent(sid) + "/calls/" + encodeURIComponent(callId) + "/ws", ASTRACALLS_BASE_URL);
  astraUrl.protocol = astraUrl.protocol === "https:" ? "wss:" : "ws:";
  astraUrl.searchParams.set("apiKey", ASTRACALLS_API_KEY);
  astraUrl.searchParams.set("events", "1");
  astra = new WebSocket(astraUrl, "pcm16");
  const state = { astra, gemini, playout, callState, closed: false, stopPlayout: () => clearInterval(timer) };
  active.set(callId, state);
  astra.on("open", () => {
    console.log("Áudio conectado para chamada", callId, "PCM paced 60ms");
    callState.mediaConnectedAt = Date.now();
    timer = setInterval(() => {
      const now = Date.now();
      const mediaReady = inboundMediaReady(callState, now);
      if (!mediaReady && !callState.mediaGapReported
          && now - (callState.lastInboundPcmAt || callState.mediaConnectedAt) >= 8000) {
        callState.mediaGapReported = true;
        console.warn("MEDIA_RX_GAP: ausência de PCM de entrada; retomadas suspensas", callId,
          "frames:", callState.inboundPcmFrames);
      }
      if (astra.readyState !== WebSocket.OPEN || astra.bufferedAmount > 1920) return;
      const frame = playout.nextFrame();
      if (frame) {
        astra.send(frame, { binary: true });
        callState.lastAssistantPlaybackAt = Date.now();
      } else if (!state.hangupScheduled && !callState.outcome) {
        const action = callState.turnGate.takeAction({
          drained: playout.finished && !playout.playing && playout.queue.length === 0 && astra.bufferedAmount === 0,
          mediaReady,
          lastPlaybackAt: callState.lastAssistantPlaybackAt
        });
        const stall = action ? null : replyStallAction(callState, {
          now,
          replyMs: REPLY_STALL_MS,
          drained: playout.finished && !playout.playing && playout.queue.length === 0 && astra.bufferedAmount === 0,
          mediaReady,
          pendingTools: callState.turnGate.pendingTools,
          backendBusy: Boolean(gemini.isBusy?.())
        });
        const backup = action || stall ? null : silenceBackupAction(callState, {
          now,
          drained: playout.finished && !playout.playing && playout.queue.length === 0 && astra.bufferedAmount === 0,
          mediaReady,
          pendingTools: callState.turnGate.pendingTools,
          backendBusy: Boolean(gemini.isBusy?.()),
          lastPlaybackAt: callState.lastAssistantPlaybackAt,
          recentlyNudged: now - (callState.lastControlActionAt || 0) < 8000 || callState.turnGate.nudges > 0
        });
        if (backup) {
          callState.lastControlActionAt = now;
          const g = callState.turnGate, t = g.current;
          // Mostra por que a retomada normal não agiu, para o próximo teste.
          console.warn("[RETOMADA] reserva:", backup.kind, "após", backup.quietMs, "ms de silêncio; relógio:",
            JSON.stringify({ completed: t?.completed, interrupted: t?.interrupted, actionTaken: t?.actionTaken, sameTurn: t ? t.customerTurn === g.customerTurn : null }), "chamada", callId);
          try { gemini.sendRealtimeInput({ text: backup.text }); }
          catch (err) { console.warn("Falha na retomada de reserva:", String(err.message || err).slice(0, 180)); }
        }
        if (stall) {
          callState.lastControlActionAt = now;
          try {
            gemini.sendRealtimeInput({ text: stall.text });
            console.warn("[LATENCIA] IA sem responder", stall.waitedMs, "ms depois da fala da pessoa; pedi a resposta. Chamada", callId);
          } catch (err) { console.warn("Falha no vigia de resposta:", String(err.message || err).slice(0, 180)); }
        }
        if (action) {
          callState.lastControlActionAt = now;
          try {
            gemini.sendRealtimeInput({ text: action.text });
            if (action.kind === "nudge") console.log("Retomada automática após silêncio:", action.number, "chamada", callId);
            else if (action.kind === "finish_sentence") console.log("Frase da IA ficou cortada; pedi para terminar:", callId);
            else console.log("Correção de fala aplicada entre turnos:", callId);
          } catch (err) { console.warn("Falha no controle de conversa:", String(err.message || err).slice(0, 180)); }
        }
      }
    }, FRAME_MS);
    callState.turnGate.begin();
    if (!useOpenAI) gemini.sendRealtimeInput({ text: opening });
  });
  astra.on("message", (data, isBinary) => {
    if (isBinary) {
      const audio = Buffer.from(data);
      if (audio.length < 2 || audio.length % 2 !== 0) return;
      callState.inboundPcmFrames++;
      callState.inboundPcmBytes += audio.length;
      callState.lastInboundPcmAt = Date.now();
      if (callState.inboundPcmFrames === 1 || callState.mediaGapReported) {
        console.log("MEDIA_RX_OK: PCM de entrada recebido", callId,
          "frames:", callState.inboundPcmFrames,
          "after_ms:", callState.lastInboundPcmAt - callState.mediaConnectedAt);
      }
      callState.mediaGapReported = false;
      if (Date.now() - (callState.lastAssistantPlaybackAt || 0) > 300
          && pcmLooksLikeSpeech(audio, VOICE_ACTIVITY_RMS_THRESHOLD)) {
        markUserActivity(callState);
      }
      gemini.sendRealtimeInput({ audio: { data: audio.toString("base64"), mimeType: "audio/pcm;rate=16000" } });
    } else {
      try {
        const event = JSON.parse(data.toString());
        if (event.type === "call-ended") closeCall(callId);
      } catch {}
    }
  });
  astra.on("close", () => closeCall(callId));
  astra.on("error", (err) => { console.error("AstraCalls WS:", err.message); closeCall(callId); });
  console.log(useOpenAI ? "OpenAI Live conectado para chamada" : "Gemini Live conectado para chamada", callId, "direção:", callState.meta.direction);
}
function closeCall(id) {
  const s = active.get(id);
  if (!s || s.closed) return;
  s.closed = true;
  active.delete(id);
  s.stopPlayout();
  console.log("PCM playout stats:", JSON.stringify(s.playout.stats));
  const cs = s.callState;
  console.log("MEDIA_RX_STATS:", JSON.stringify({ callId: id,
    frames: cs.inboundPcmFrames, bytes: cs.inboundPcmBytes,
    mediaEstablished: cs.inboundPcmFrames > 0,
    gapAtClose: cs.mediaGapReported }));
  cs.closed = true;
  cs.turnGate.close();
  clearTimeout(cs.identityDeadline);
  clearTimeout(cs.farewellTimer);
  if (cs.styleCounts && Object.keys(cs.styleCounts).length) console.log("Jeito de falar fora da regra na chamada", id, ":", JSON.stringify(cs.styleCounts));
  if (cs.test) {
    if (cs.lastSpeaker === "model" && cs.modelTurnText) console.log("[TESTE] IA:", cs.modelTurnText);
    if (cs.lastSpeaker === "user" && cs.userTurnText) console.log("[TESTE] Pessoa" + (cs.userTurnEcho ? " (eco)" : "") + ":", cs.userTurnText);
  }
  if (cs.echoCount) console.log("Eco provável na chamada", id, ":", cs.echoCount, "vez(es)");
  try { s.astra.close(); } catch {}
  try { s.gemini.close(); } catch {}
  if (!s.callState.outcome) {
    // Sem end_call: se houve despedida ou um resultado confirmado pelo sistema, registra esse resultado.
    const inferred = cs.inboundPcmFrames === 0 ? null : outcomeWithoutEndCall(cs);
    const outcome = inferred || { outcome: cs.inboundPcmFrames === 0 ? "media_receive_unconfirmed" : "hung_up_without_close" };
    console.log("Resultado da ligação:", JSON.stringify({ callId: id, direction: s.callState.meta.direction, ...outcome }));
  }
  console.log("Sessão de voz finalizada:", id);
}
async function answerIncoming(event) {
  if (event.source && event.source !== "whatsapp") return;
  if (event.video || active.has(event.id) || pendingIncoming.has(event.id)) return;
  if (!hasFreeSlot()) { console.log("Chamada recebida não atendida: limite de", MAX_CONCURRENT_CALLS, "ligações simultâneas."); return; }
  pendingIncoming.add(event.id);
  try {
    const sid = await resolveSession();
    if (event.sessionId !== sid) return;
    await api("/api/sessions/" + encodeURIComponent(sid) + "/calls/" + encodeURIComponent(event.id) + "/accept", { method: "POST", body: "{}" });
    const phone = event.phone || event.peer || "";
    let test = null;
    if (inboundTest && Date.now() < inboundTest.until && isTestPhone(phone, TEST_PHONES)) {
      test = { scenario: inboundTest.scenario, promisesEnabled: inboundTest.promisesEnabled, provider: inboundTest.provider };
      inboundTest = null; // vale para uma ligação só
      console.log("[TESTE] Ligação recebida com cliente simulada:", test.scenario);
    }
    try { await runCall(event.id, { direction: "inbound", phone, test }); }
    catch (err) { if (test?.provider === "openai") { try { await api("/api/sessions/" + encodeURIComponent(sid) + "/calls/" + encodeURIComponent(event.id), { method: "DELETE" }); } catch {} } throw err; }
  } finally { pendingIncoming.delete(event.id); }
}
// Antes de discar, a equipe escolhe QUEM vai receber a ligação. Assim a assistente
// já sabe para quem liga e por quê, e não precisa abrir pedindo CPF a um desconhecido.
const outboundLookups = new Map(); // telefone -> { at, candidates }
const LOOKUP_TTL_MS = 10 * 60 * 1000;
function summarizeForOperator(account) {
  return {
    total_collectible: account.total_collectible,
    total_in_investigation: account.total_in_investigation,
    total_in_responsibility_review: account.total_in_responsibility_review,
    open_orders: account.orders.length,
    collectible_orders: account.orders.filter(isCollectible).length,
    total_awaiting_settlement: account.total_awaiting_settlement,
    total_with_active_promise: account.total_with_active_promise,
    can_call: account.eligibility.can_call,
    decision: account.eligibility.decision,
    reason: account.eligibility.reason
  };
}
async function lookupOutboundTarget(phone) {
  if (!(await mcpConnected())) throw new Error("Conecte o MCP do BagTop antes de iniciar uma cobrança com dados reais.");
  const number = digits(phone);
  if (number.length < 10 || number.length > 15) throw new Error("Informe um telefone com DDI e DDD.");
  const found = await findCustomersByPhone(number);
  if (!found.ok) throw new Error(found.code === "NO_UNIT_SCOPE" ? "Seu usuário não tem unidade autorizada para consulta." : "Telefone inválido.");
  if (!found.candidates.length) throw new Error("Esse telefone não está no cadastro de nenhum cliente das suas unidades. Não vou ligar.");
  const candidates = await Promise.all(found.candidates.slice(0, 5).map(async c => {
    const account = await loadCustomerAccount(c);
    return { ...c, account: summarizeForOperator(account) };
  }));
  outboundLookups.set(number, { at: Date.now(), candidates });
  return {
    ok: true,
    candidates: candidates.map(c => ({ candidate_ref: c.ref, name: displayName(c.name), units: c.units.map(u => u.name), ...c.account }))
  };
}
async function startOutboundCall(phone, candidateRef) {
  if (!(await mcpConnected())) throw new Error("Conecte o MCP do BagTop antes de iniciar uma cobrança com dados reais.");
  if (!hasFreeSlot()) throw new Error("Já há " + MAX_CONCURRENT_CALLS + " ligações em andamento. Espere uma terminar.");
  if (!withinCallingHours()) throw new Error("Fora do horário de ligação de cobrança (" + (process.env.OUTBOUND_HOURS || "8-20") + "h, horário de MS).");
  const number = digits(phone);
  const lookup = outboundLookups.get(number);
  if (!lookup || Date.now() - lookup.at > LOOKUP_TTL_MS) throw new Error("Busque o cliente antes de ligar.");
  const target = lookup.candidates.find(c => c.ref === String(candidateRef || ""));
  if (!target) throw new Error("Escolha o cliente que vai receber a ligação.");
  if (!target.account.can_call) throw new Error(target.account.reason);
  // Nova checagem logo antes de discar: a busca pode ter até 10 minutos, e nesse tempo
  // a cliente pode ter pago, prometido ou o pedido pode ter mudado de situação.
  const fresh = await loadCustomerAccount(target);
  if (!fresh.eligibility.can_call) {
    outboundLookups.delete(number);
    throw new Error("Conferi de novo antes de ligar. " + fresh.eligibility.reason);
  }
  target.account = summarizeForOperator(fresh);
  target.preparedAccount = fresh;
  target.preparedAt = Date.now();
  if (phoneBusy(number)) throw new Error("Já existe uma ligação em andamento para esse número.");
  if (!hasFreeSlot()) throw new Error("Já há " + MAX_CONCURRENT_CALLS + " ligações em andamento. Espere uma terminar.");
  let callId;
  if (!capacity.reserve()) throw new Error("Já há " + MAX_CONCURRENT_CALLS + " ligações em andamento. Espere uma terminar.");
  try {
    const sid = await resolveSession();
    const result = await api("/api/sessions/" + encodeURIComponent(sid) + "/calls", {
      method: "POST",
      body: JSON.stringify({ phone: number, video: false, record: false })
    });
    callId = result?.call?.callId || result?.callId;
    if (!callId) throw new Error("AstraCalls não retornou o identificador da chamada.");
    outboundLookups.delete(number);
    pendingOutbound.set(callId, {
      direction: "outbound", phone: number,
      target: { id: target.id, ref: target.ref, name: target.name, cpf: target.cpf, units: target.units, openOrders: target.account.collectible_orders, sharedPhone: lookup.candidates.length > 1, preparedAccount: target.preparedAccount, preparedAt: target.preparedAt },
      mcpConnected: true
    });
    // Se ninguém atender e o AstraCalls não avisar o fim, libera a vaga depois de 90 s.
    const id = callId;
    setTimeout(() => { if (pendingOutbound.has(id)) { pendingOutbound.delete(id); console.log("Vaga liberada: ligação sem resposta", id); } }, 90000).unref();
  } finally { capacity.release(); }
  return { ok: true, callId, status: "ringing", customer: displayName(target.name) };
}
async function startTestOutbound({ scenario, phoneIndex, promisesEnabled, provider = "gemini" }) {
  const plan = planTestOutbound({ scenario, phoneIndex, promisesEnabled, phones: TEST_PHONES, today: todayMs() });
  plan.test.provider = provider;
  if (phoneBusy(plan.phone)) throw new Error("Já existe uma ligação em andamento para o número de teste.");
  if (!capacity.reserve()) throw new Error("Já há " + MAX_CONCURRENT_CALLS + " ligações em andamento. Espere uma terminar.");
  let callId;
  try {
    const sid = await resolveSession();
    const result = await api("/api/sessions/" + encodeURIComponent(sid) + "/calls", {
      method: "POST", body: JSON.stringify({ phone: plan.phone, video: false, record: false })
    });
    callId = result?.call?.callId || result?.callId;
    if (!callId) throw new Error("AstraCalls não retornou o identificador da chamada.");
    pendingOutbound.set(callId, { direction: "outbound", phone: plan.phone, target: plan.target, test: plan.test });
    console.log("[TESTE] Ligação de teste:", scenario, "provedor:", provider, "para", maskPhone(plan.phone));
    const id = callId;
    setTimeout(() => { if (pendingOutbound.has(id)) pendingOutbound.delete(id); }, 90000).unref();
  } finally { capacity.release(); }
  return { ok: true, callId, status: "ringing", phone: maskPhone(plan.phone) };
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
            runCall(event.id, meta).catch(async err => { console.error("Falha ao conectar a IA à chamada de saída:", err.message); if (meta.test?.provider === "openai") { try { await api("/api/sessions/" + encodeURIComponent(sid) + "/calls/" + encodeURIComponent(event.id), { method: "DELETE" }); } catch {} } });
          } else if (event.status === "ended") {
            pendingOutbound.delete(event.id);
          }
        }
        if (event.type === "call-ended" && pendingOutbound.has(event.id)) pendingOutbound.delete(event.id);
      } catch {}
    }
  }
}
function testPage(code) {
  const safeCode = JSON.stringify(code);
  const data = JSON.stringify({ scenarios: listScenarios(), phones: TEST_PHONES.map(maskPhone) }).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Teste do atendimento</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:24px auto;padding:0 16px;color:#222}.c{border:1px solid #ddd;border-radius:10px;padding:12px;margin:10px 0}.c b{display:block}.c small{color:#555;display:block;margin:4px 0}button{margin:6px 6px 0 0;padding:8px 12px}#status{margin:12px 0;font-weight:600}</style>
<h2>Teste do atendimento (cliente simulada)</h2>
<p>Nada aqui é cliente real e nada é gravado no BagTop. A IA só liga para o número de teste.</p>
<p id="phones"></p><p id="pick" hidden><label>A IA liga para: <select id="phone"></select></label></p>
<label><input type="checkbox" id="prom"> Simular promessa ligada (nada é gravado)</label>
<div id="status"></div><div id="list"></div>
<script>
const code=${safeCode};const D=${data};
const s=document.getElementById('status'),list=document.getElementById('list');
document.getElementById('phones').textContent=D.phones.length?'Números de teste: '+D.phones.join(', '):'Modo de teste desligado: falta o número de teste no Coolify.';
const sel=document.getElementById('phone');D.phones.forEach((p,i)=>{const o=document.createElement('option');o.value=i;o.textContent=p;sel.appendChild(o);});if(D.phones.length>1)document.getElementById('pick').hidden=false;
async function post(path,body){const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json','x-voice-admin-code':code},body:JSON.stringify(body)});const d=await r.json();if(!r.ok||!d.ok)throw new Error(d.error||'Não foi possível concluir');return d;}
for(const c of D.scenarios){const el=document.createElement('div');el.className='c';
for(const [tag,txt] of [['b',c.title],['small',c.summary],['small','Cliente: '+c.customer_name+' · 3 últimos do CPF: '+c.cpf_last3],['small','Como testar: '+c.how_to_play]]){const e=document.createElement(tag);e.textContent=txt;el.appendChild(e);}
const promises=()=>document.getElementById('prom').checked;
if(c.calls_you){const b=document.createElement('button');b.textContent='A IA liga para mim';b.onclick=async()=>{b.disabled=true;s.textContent='Ligando...';try{const r=await post('/test/outbound',{scenario:c.key,promises:promises(),phone_index:Number(sel.value||0)});s.textContent='Chamando '+r.phone+'. Atenda como a cliente.';}catch(e){s.textContent=e.message;}b.disabled=false;};el.appendChild(b);}
const b2=document.createElement('button');b2.textContent='Eu ligo para a IA';b2.onclick=async()=>{try{await post('/test/inbound',{scenario:c.key,promises:promises()});s.textContent='Pronto. Nos próximos 20 minutos, a primeira ligação de um dos números de teste será atendida como '+c.customer_name+'.';}catch(e){s.textContent=e.message;}};el.appendChild(b2);
list.appendChild(el);}
</script></html>`;
}
function dialPage(code) {
  const safeCode = JSON.stringify(code);
  return `<!doctype html><html lang='pt-BR'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>Grupo Top — Cobrança por voz</title>
<style>body{font-family:Arial,sans-serif;background:#f3f5f7;margin:0;display:grid;min-height:100vh;place-items:center}.card{background:white;padding:28px;border-radius:18px;max-width:460px;width:calc(100% - 56px);box-shadow:0 8px 35px #0001}h1{font-size:22px;color:#173344}p{color:#53616b;line-height:1.45}input,button{width:100%;box-sizing:border-box;padding:14px;border-radius:10px;font-size:16px;margin-top:10px}input{border:1px solid #ccd4da}button{border:0;background:#173d50;color:white;font-weight:700;cursor:pointer}button:disabled{opacity:.5}.c{border:1px solid #dde3e8;border-radius:12px;padding:12px;margin-top:10px}.c b{color:#173344}.c small{color:#53616b;display:block;margin-top:4px}#status{margin-top:14px;font-size:14px}</style>
<div class='card'><h1>Grupo Top — Cobrança por voz</h1><p>1. Informe o WhatsApp e busque o cliente. 2. Confira quem é e o saldo. 3. Ligue. A assistente abre dizendo quem é, chama o cliente pelo nome e só pede o CPF depois de dizer o motivo.</p>
<form id='f'><input id='phone' type='tel' placeholder='Ex.: 5567999999999' required><button id='b'>Buscar cliente</button></form><div id='list'></div><div id='status'></div></div>
<script>
const code=${safeCode};
const brl=v=>Number(v||0).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
const s=document.getElementById('status'),list=document.getElementById('list');
async function post(path,body){const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json','x-voice-admin-code':code},body:JSON.stringify(body)});const d=await r.json();if(!r.ok||!d.ok)throw new Error(d.error||'Não foi possível concluir');return d;}
document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();list.innerHTML='';s.textContent='Buscando no cadastro...';const phone=document.getElementById('phone').value;
try{const d=await post('/outbound/lookup',{phone});s.textContent='';
for(const c of d.candidates){const el=document.createElement('div');el.className='c';
const extra=((c.total_in_investigation||c.total_in_responsibility_review)?' · com o gerente: '+brl(c.total_in_investigation+c.total_in_responsibility_review):'')+(c.total_awaiting_settlement?' · esperando acerto (não é débito): '+brl(c.total_awaiting_settlement):'')+(c.total_with_active_promise?' · com promessa no prazo: '+brl(c.total_with_active_promise):'')+(c.can_call?'':' · não vou ligar: '+c.reason);
el.innerHTML='<b></b><small></small>';el.querySelector('b').textContent=c.name;el.querySelector('small').textContent=c.decision==='data_unknown'?(c.units||[]).join(', ')+' · '+c.reason:(c.units||[]).join(', ')+' · a cobrar: '+brl(c.total_collectible)+' em '+c.collectible_orders+' pedido(s)'+extra;
const btn=document.createElement('button');btn.textContent='Ligar para '+c.name.split(' ')[0];btn.disabled=!c.can_call;
btn.onclick=async()=>{btn.disabled=true;s.textContent='Iniciando chamada...';try{const r=await post('/outbound',{phone,candidate_ref:c.candidate_ref});s.textContent='Chamando '+r.customer+'. A assistente assume quando atenderem.';}catch(err){s.textContent=err.message;btn.disabled=false;}};
el.appendChild(btn);list.appendChild(el);}
}catch(err){s.textContent=err.message;}});
</script></html>`;
}
async function requestHandler(req, res) {
  const url = new URL(req.url || "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/health") {
    return json(res, 200, { ok: true, service: "astracalls-voice-bridge", model: GEMINI_MODEL, openai_model: OPENAI_MODEL, activeCalls: active.size, maxConcurrentCalls: MAX_CONCURRENT_CALLS });
  }
  if (req.method === "GET" && url.pathname === "/status") {
    return json(res, 200, { ok: true, sessionConfigured: !!sessionId, activeCalls: active.size, pendingOutbound: pendingOutbound.size, pendingIncoming: pendingIncoming.size, maxConcurrentCalls: MAX_CONCURRENT_CALLS, model: GEMINI_MODEL, openaiConfigured: Boolean(await getOpenAIKey()), openaiModel: OPENAI_MODEL, mcpConnected: await mcpConnected() });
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
  if (url.pathname.startsWith("/test/")) {
    const origin = String(req.headers.origin || "").replace(/\/+$/, "");
    if (origin && PANEL_ORIGINS.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "content-type, x-api-key, x-voice-admin-code");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    }
    if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  }
  if (url.pathname === "/test/providers") {
    res.setHeader("Cache-Control", "no-store");
    if (!testAuthorized(req)) return json(res, 403, { ok: false, error: "Acesso não autorizado." });
    try {
      if (req.method === "POST") {
        const body = JSON.parse(await readBody(req) || "{}");
        if (body.action === "remove") await removeOpenAIKey();
        else if (body.action === "save") {
          if (!openAIStorageReady()) throw new Error("Armazenamento protegido não configurado.");
          const key = normalizeKey(body.api_key);
          await validateOpenAIKey(key);
          await saveOpenAIKey(key);
        } else if (body.action === "test") {
          const key = await getOpenAIKey();
          if (!key) return json(res, 400, { ok: false, error: "Configure uma chave primeiro." });
          await validateOpenAIKey(key);
        } else return json(res, 400, { ok: false, error: "Ação inválida." });
      } else if (req.method !== "GET") return json(res, 405, { ok: false, error: "Método inválido." });
      return json(res, 200, { ok: true, openai_configured: Boolean(await getOpenAIKey()), key_storage_ready: openAIStorageReady(), openai_model: OPENAI_MODEL, openai_backend: OPENAI_BACKEND_MODEL, openai_voice: OPENAI_VOICE, gemini_model: GEMINI_MODEL });
    } catch {
      return json(res, 400, { ok: false, error: "Não foi possível configurar ou testar a OpenAI. Confira a chave, créditos, acesso ao GPT-Live e armazenamento protegido." });
    }
  }
  if (req.method === "GET" && url.pathname === "/test/scenarios") {
    if (!testAuthorized(req)) return json(res, 403, { ok: false, error: "Acesso não autorizado." });
    return json(res, 200, { ok: true, enabled: TEST_PHONES.length > 0, phones: TEST_PHONES.map(maskPhone), scenarios: listScenarios() });
  }
  if (req.method === "GET" && url.pathname === "/teste") {
    const code = url.searchParams.get("code") || "";
    if (!VOICE_ADMIN_CODE || !safeMatch(code, VOICE_ADMIN_CODE)) return html(res, 403, "Acesso não autorizado.");
    return html(res, 200, testPage(code));
  }
  if (req.method === "POST" && (url.pathname === "/test/outbound" || url.pathname === "/test/inbound")) {
    if (!testAuthorized(req)) return json(res, 403, { ok: false, error: "Acesso não autorizado." });
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      if (!TEST_PHONES.length) throw new Error("Modo de teste desligado: falta cadastrar o número de teste (TEST_PHONES) no Coolify.");
      if (!listScenarios().some(s => s.key === body.scenario)) throw new Error("Cenário de teste não encontrado.");
      const provider = selectTestProvider(body.provider, body.provider === "openai" ? Boolean(await getOpenAIKey()) : false);
      if (url.pathname === "/test/inbound") {
        inboundTest = { scenario: body.scenario, promisesEnabled: Boolean(body.promises), provider, until: Date.now() + 20 * 60 * 1000 };
        return json(res, 200, { ok: true, armed_until_minutes: 20 });
      }
      return json(res, 200, await startTestOutbound({ scenario: body.scenario, phoneIndex: body.phone_index, promisesEnabled: body.promises, provider }));
    } catch (err) {
      return json(res, 400, { ok: false, error: String(err.message || err) });
    }
  }
  if (req.method === "POST" && url.pathname === "/outbound/lookup") {
    const code = req.headers["x-voice-admin-code"] || "";
    if (!VOICE_ADMIN_CODE || !safeMatch(code, VOICE_ADMIN_CODE)) return json(res, 403, { ok: false, error: "Acesso não autorizado." });
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      return json(res, 200, await lookupOutboundTarget(body.phone));
    } catch (err) {
      return json(res, 400, { ok: false, error: String(err.message || err) });
    }
  }
  if (req.method === "POST" && url.pathname === "/outbound") {
    const code = req.headers["x-voice-admin-code"] || "";
    if (!VOICE_ADMIN_CODE || !safeMatch(code, VOICE_ADMIN_CODE)) return json(res, 403, { ok: false, error: "Acesso não autorizado." });
    try {
      const body = JSON.parse(await readBody(req) || "{}");
      const result = await startOutboundCall(body.phone, body.candidate_ref);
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

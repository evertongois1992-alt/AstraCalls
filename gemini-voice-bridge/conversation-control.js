// Conversation pacing helpers for the Gemini Live voice bridge.
// Input audio from AstraCalls is signed 16-bit mono PCM at 16 kHz.
export function pcmLooksLikeSpeech(buffer, rmsThreshold = 150) {
  if (!buffer || typeof buffer.readInt16LE !== "function" || buffer.length < 160) return false;
  const samples = Math.floor(buffer.length / 2);
  let sumSquares = 0;
  let peak = 0;
  for (let i = 0; i < samples; i++) {
    const value = buffer.readInt16LE(i * 2);
    const magnitude = Math.abs(value);
    sumSquares += value * value;
    if (magnitude > peak) peak = magnitude;
  }
  const rms = Math.sqrt(sumSquares / samples);
  return rms >= rmsThreshold && peak >= Math.max(320, rmsThreshold * 2.2);
}

function normalized(text) {
  return String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

// 15/12 (Gemini): o turno acabou em "metade agora no começo", sem ponto. Frase cortada
// recebe um pedido para terminar a frase, não um "Pode falar, estou te ouvindo".
export function sentenceLooksCut(text) {
  const t = String(text || "").trim();
  return t.length >= 12 && !/[?.!…:;]["”')\]]*$/.test(t);
}
export const FINISH_SENTENCE_INSTRUCTION = "[CONTROLE_INTERNO] Sua última frase ficou incompleta. Termine a frase com naturalidade, sem recomeçar do início e sem comentar este aviso.";

export function expectsCustomerReply(text) {
  const raw = String(text || "").trim();
  if (!raw) return false;
  const t = normalized(raw);
  if (/\b(tenha um bom dia|tenha uma boa tarde|tenha uma boa noite|ate logo|obrigado pela atencao|obrigada pela atencao|vou encerrar|tchau|ate mais)\b/.test(t)) return false;
  if (raw.includes("?")) return true;
  return /\b(qual|quando|quanto|como|consegue|pode|prefere|me diga|me conta|lembra|sabe|esta comigo|ta comigo|quer|seria|poderia|tem como|o que acha|o que aconteceu|qual seria)\b/.test(t);
}

export function silenceNudgeInstruction(number) {
  if (number === 1) {
    return "[CONTROLE_INTERNO] A cliente ficou em silêncio depois da sua pergunta. Retome com uma frase curta e natural ligada ao assunto, por exemplo: 'E aí, o que você acha?'. Não responda pela pessoa nem repita a pergunta literalmente.";
  }
  return "[CONTROLE_INTERNO] A cliente continua em silêncio. Faça uma última frase curta oferecendo repetir a pergunta ou retornar depois. Não presuma resposta nem compromisso; depois aguarde.";
}

// "Uhum", "sim", "tá" enquanto a IA fala é sinal de que a pessoa está ouvindo, não um pedido
// para a IA parar. Só uma fala de verdade corta o áudio da IA.
const BACKCHANNEL_WORDS = new Set(["uhum", "u-hum", "aham", "ahan", "hum", "hm", "mhm", "sim", "ta", "ok", "okay",
  "certo", "entendi", "isso", "ah", "e", "a", "oi", "hmm", "uhm"]);
export function isBackchannel(text) {
  const ws = normalized(text).replace(/[^a-z\s-]/g, " ").split(/\s+/).filter(Boolean);
  return !ws.length || (ws.length <= 3 && ws.every(w => BACKCHANNEL_WORDS.has(w)));
}

// 15/12 19h25 (OpenAI): a pessoa respondeu "também não consigo ainda essa semana, não" e a IA
// ficou uns 20 s calada, até ela perguntar "tá aí?". A retomada antiga só cobria o silêncio da
// cliente; aqui foi a IA que não respondeu. Este vigia pede a resposta quando a pessoa falou,
// a IA não soltou áudio desde então e nada está em andamento (ferramenta ou backend).
export const REPLY_STALL_MAX = 3;
export function replyStallInstruction(lastUtterance) {
  const said = String(lastUtterance || "").replace(/["“”<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 200);
  return "[CONTROLE_INTERNO] A pessoa acabou de dizer" + (said ? ": \"" + said + "\"" : " algo") +
    " e você ainda não respondeu. Responda agora a isso, curto e natural, seguindo o roteiro. Não comente este aviso.";
}
export function replyStallAction(state, { now = Date.now(), replyMs = 4000, drained = true, mediaReady = true,
  pendingTools = 0, backendBusy = false } = {}) {
  const spokeAt = Number(state.lastCustomerSpeechAt || 0);
  if (!spokeAt || !mediaReady || !drained || pendingTools || backendBusy) return null;
  if (!Number(state.lastAudioAt || 0) || Number(state.lastAudioAt) >= spokeAt) return null; // já respondeu
  if (state.replyStallFor === spokeAt || (state.replyStalls || 0) >= REPLY_STALL_MAX) return null;
  const quietSince = Math.max(spokeAt, Number(state.lastUserVoiceAt || 0));
  if (now - quietSince < replyMs) return null;
  state.replyStallFor = spokeAt;
  state.replyStalls = (state.replyStalls || 0) + 1;
  return { kind: "reply_stall", waitedMs: now - spokeAt, text: replyStallInstruction(state.lastUserUtterance) };
}

// Reserva da retomada. A retomada normal depende do relógio de turnos; quando ele trava
// (15/12: OpenAI mandando silêncio sem parar; Gemini cortado pelo eco da própria voz), a
// conversa ficava parada até a pessoa falar. Esta reserva olha só o que aconteceu de fato:
// quando a IA soltou voz pela última vez e quando a pessoa falou pela última vez.
export const SILENCE_BACKUP_MS = 6000;
export const CUT_FINISH_MS = 1500;
export function silenceBackupAction(state, { now = Date.now(), drained = true, mediaReady = true, pendingTools = 0,
  backendBusy = false, lastPlaybackAt = 0, recentlyNudged = false, backupMs = SILENCE_BACKUP_MS } = {}) {
  const spokeAt = Number(state.lastAudioAt || 0);
  if (!spokeAt || !mediaReady || !drained || pendingTools || backendBusy || recentlyNudged) return null;
  if (Number(state.lastCustomerSpeechAt || 0) > spokeAt) return null; // a pessoa respondeu: é com o vigia de resposta
  const turn = state.modelTurnCount || 0;
  if (state.silenceBackupTurn === turn || (state.silenceBackups || 0) >= 4) return null;
  const quiet = now - Math.max(spokeAt, Number(lastPlaybackAt || 0));
  const text = state.modelTurnText || "";
  let action = null;
  if (sentenceLooksCut(text) && quiet >= CUT_FINISH_MS) action = { kind: "finish_sentence", text: FINISH_SENTENCE_INSTRUCTION };
  else if (expectsCustomerReply(text) && quiet >= backupMs) action = { kind: "nudge_backup", text: silenceNudgeInstruction(1) };
  if (!action) return null;
  state.silenceBackupTurn = turn;
  state.silenceBackups = (state.silenceBackups || 0) + 1;
  return { ...action, quietMs: quiet };
}

// Depois de uma proposta a pessoa costuma pensar: a primeira retomada espera mais.
export function looksLikeOffer(text) {
  return /\b(reais|parcela|parcelas|vezes|entrada|metade|restante|a vista)\b/.test(normalized(text));
}
export const OFFER_FIRST_NUDGE_MS = 5000;

// Single conversation clock. generationComplete drains audio but only
// turnComplete opens a window for a reminder. Noise never resets the budget.
export class ConversationTurnGate {
  constructor({ firstMs = 1200, secondMs = 2200, quietMs = 500 } = {}) {
    Object.assign(this, { firstMs, secondMs, quietMs, current: null, serial: 0,
      customerTurn: 0, lastActivityAt: 0, nudges: 0, recentNudges: [],
      corrections: new Map(), pendingTools: 0, closed: false });
  }
  begin(now = Date.now()) {
    if (this.closed) return null;
    if (this.current && !this.current.completed) return this.current;
    this.current = { id: ++this.serial, startedAt: now, customerTurn: this.customerTurn,
      completed: false, completedAt: 0, hadAudio: false, text: "",
      interrupted: false, deferred: [], actionTaken: false };
    return this.current;
  }
  observeActivity(now = Date.now()) {
    this.lastActivityAt = Math.max(this.lastActivityAt, now);
  }
  observeCustomerTurn(turn, now = Date.now()) {
    this.observeActivity(now);
    if (!Number.isInteger(turn) || turn <= this.customerTurn) return;
    this.customerTurn = turn;
    this.nudges = 0;
    if (this.current && !this.current.completed) this.current.customerTurn = turn;
  }
  observeAudio(now = Date.now()) {
    const t = this.begin(now);
    if (t) t.hadAudio = true;
    return t;
  }
  observeText(text, now = Date.now()) {
    let t = this.current;
    if (!t || (t.completed && t.customerTurn !== this.customerTurn)) t = this.begin(now);
    if (t) t.text += text;
  }
  interrupt() {
    if (this.current) {
      this.current.interrupted = true;
      this.current.actionTaken = true;
    }
  }
  complete(now = Date.now()) {
    const t = this.current;
    if (!t || t.completed) return null;
    t.completed = true;
    t.completedAt = now;
    return t;
  }
  queueCorrection(id, text) {
    if (!this.closed && !this.corrections.has(id)) this.corrections.set(id, text);
  }
  takeAction({ now = Date.now(), drained, lastPlaybackAt = 0, mediaReady = true } = {}) {
    const t = this.current;
    if (!mediaReady || this.closed || !t || !t.completed || !drained || this.pendingTools || t.deferred.length
        || t.interrupted || t.customerTurn !== this.customerTurn || t.actionTaken) return null;
    const quietSince = Math.max(t.completedAt, lastPlaybackAt, this.lastActivityAt);
    if (now - quietSince < this.quietMs) return null;
    // Apply guardrails between turns rather than interrupting spoken audio.
    if (this.corrections.size) {
      const text = "[CONTROLE_INTERNO] " + [...this.corrections.values()].join(" ");
      this.corrections.clear();
      t.actionTaken = true;
      this.begin(now);
      return { kind: "correction", text };
    }
    if (t.hadAudio && !this.finishedCutSentence && sentenceLooksCut(t.text) && now - quietSince >= Math.min(this.firstMs, 1200)) {
      this.finishedCutSentence = true; // uma vez por ligação
      t.actionTaken = true;
      this.begin(now);
      return { kind: "finish_sentence", text: FINISH_SENTENCE_INSTRUCTION };
    }
    if (!t.hadAudio || (!expectsCustomerReply(t.text) && this.nudges !== 1) || this.nudges >= 2) return null;
    const delay = this.nudges === 0 ? (looksLikeOffer(t.text) ? Math.max(this.firstMs, OFFER_FIRST_NUDGE_MS) : this.firstMs) : this.secondMs;
    if (now - quietSince < delay) return null;
    // Hard burst limit even if echo/late transcription looks like new speech.
    this.recentNudges = this.recentNudges.filter(at => now - at < 8000);
    if (this.recentNudges.length >= 2) return null;
    const number = ++this.nudges;
    this.recentNudges.push(now);
    t.actionTaken = true;
    this.begin(now);
    return { kind: "nudge", number, text: silenceNudgeInstruction(number) };
  }
  close() {
    this.closed = true;
    this.corrections.clear();
    if (this.current) this.current.deferred.length = 0;
  }
}
// The local investigation result may arrive after the question was spoken.
// A silent result updates context without generating that question a second time.
export function investigationScheduling(turn, current, code) {
  return !turn || turn !== current || turn.interrupted || turn.hadAudio || turn.text.trim()
    || ["NO_NEW_CUSTOMER_ANSWER", "CUSTOMER_ANSWER_REQUIRED"].includes(code) ? "SILENT" : "WHEN_IDLE";
}

// Decoded PCM, including silent frames, proves the inbound media path was
// working recently. No packets is not evidence that the customer is quiet.
export function inboundMediaReady(state, now = Date.now()) {
  return Number(state.inboundPcmFrames) > 0
    && Number(state.lastInboundPcmAt) > 0
    && now - state.lastInboundPcmAt <= 8000;
}

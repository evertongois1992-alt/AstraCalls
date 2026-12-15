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
    const delay = this.nudges === 0 ? this.firstMs : this.secondMs;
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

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
    return "[CONTROLE_INTERNO] A cliente ficou em silêncio. Retome com uma frase curta e natural, por exemplo: 'Pode falar, estou te ouvindo'. Não responda pela pessoa nem repita a pergunta literalmente.";
  }
  return "[CONTROLE_INTERNO] A cliente continua em silêncio. Faça uma última frase curta oferecendo repetir a pergunta ou retornar depois. Não presuma resposta nem compromisso; depois aguarde.";
}

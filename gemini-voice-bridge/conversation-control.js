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
    return "A pessoa ficou em silêncio depois da sua última fala. Retome AGORA com uma frase curta, natural e acolhedora. Não repita literalmente a pergunta. Você pode perguntar se ela está ouvindo ou reformular a pergunta de modo mais simples. Não responda pela pessoa, não presuma a resposta e não avance como se ela tivesse concordado.";
  }
  return "A pessoa continua em silêncio. Faça uma última intervenção breve e respeitosa: diga que ela pode falar quando estiver pronta ou ofereça retornar em outro momento. Não repita a mesma frase. Depois aguarde; não invente resposta nem compromisso.";
}

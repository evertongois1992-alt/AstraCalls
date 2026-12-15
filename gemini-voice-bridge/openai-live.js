import WebSocket from "ws";
import { OPENAI_MODEL, OPENAI_BACKEND_MODEL, OPENAI_VOICE } from "./openai-config.js";

const ENDPOINT = "wss://api.openai.com/v1/live/sessions";
const WS_OPEN = 1;

// Preserve the current 16 kHz Astra media path; OpenAI uses mono PCM16LE at 24 kHz.
export function upsample16to24(input) {
  const samples = Math.floor(input.length / 2);
  if (samples % 2) throw new Error("PCM16 frame must contain an even number of samples");
  const output = Buffer.alloc(samples * 3);
  for (let i = 0, j = 0; i < samples; i += 2, j += 6) {
    const a = input.readInt16LE(i * 2), b = input.readInt16LE(i * 2 + 2);
    output.writeInt16LE(a, j);
    output.writeInt16LE(Math.round((a + b) / 2), j + 2);
    output.writeInt16LE(b, j + 4);
  }
  return output;
}
export function normalizeSchema(schema) {
  if (Array.isArray(schema)) return schema.map(normalizeSchema);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => [
    key, key === "type" && typeof value === "string" ? value.toLowerCase() : normalizeSchema(value)
  ]));
}
export function responseTools(declarations) {
  return declarations.map(d => ({
    type: "function", name: d.name, description: d.description,
    parameters: normalizeSchema(d.parameters), strict: false
  }));
}

export function connectOpenAILive({ apiKey, systemInstruction, opening, declarations = [], callbacks = {}, probe = false, Socket = WebSocket }) {
  return new Promise((resolve, reject) => {
    const ws = new Socket(ENDPOINT, { headers: { Authorization: "Bearer " + apiKey }, handshakeTimeout: 12000, maxPayload: 1024 * 1024 });
    let ready = false, closing = false, settled = false, audioIdle = null, closeTimer = null;
    let audioTail = Buffer.alloc(0);
    const toolGroups = new Map(), callGroups = new Map();
    const send = event => {
      if (ws.readyState !== WS_OPEN) throw new Error("Sessão de voz OpenAI não está conectada.");
      ws.send(JSON.stringify(event));
    };
    const emit = content => callbacks.onmessage?.(content);
    const fail = () => {
      if (!settled) { settled = true; clearTimeout(startTimer); reject(new Error("A OpenAI não iniciou a sessão. Confira a chave, créditos e acesso ao GPT-Live.")); }
      if (!closing) { closing = true; ws.terminate(); }
    };
    const startTimer = setTimeout(fail, 15000);
    function maybeContinue(group) {
      if (closing || !group.complete || group.continued || !group.calls.size || group.outputs.size !== group.calls.size) return;
      group.continued = true;
      // The continuation is session-scoped, according to the Live API.
      send({ type: "response.create" });
      for (const id of group.calls) callGroups.delete(id);
      toolGroups.delete(group.id);
    }
    function finishAudio() {
      clearTimeout(audioIdle);
      audioIdle = null;
      emit({ serverContent: { generationComplete: true, turnComplete: true } });
    }
    const adapter = {
      sendRealtimeInput({ audio, text }) {
        if (closing) return;
        if (audio?.data) {
          const bytes = Buffer.concat([audioTail, Buffer.from(audio.data, "base64")]);
          const size = bytes.length - bytes.length % 4;
          audioTail = Buffer.from(bytes.subarray(size));
          if (size) send({ type: "session.input_audio.append", audio: upsample16to24(bytes.subarray(0, size)).toString("base64") });
        } else if (text) {
          send({ type: "session.instructions.append", delegation_id: null, content: String(text).slice(0, 1200) });
        }
      },
      sendToolResponse({ functionResponses }) {
        if (closing) return;
        for (const f of functionResponses || []) {
          const group = callGroups.get(f.id);
          if (!group || group.outputs.has(f.id)) continue;
          send({ type: "response.item.create", item: { type: "function_call_output", call_id: f.id, output: JSON.stringify(f.response) } });
          group.outputs.add(f.id);
          maybeContinue(group);
        }
      },
      close() {
        if (closing) return;
        closing = true;
        clearTimeout(audioIdle);
        if (ready && ws.readyState === WS_OPEN) {
          send({ type: "session.close" });
          closeTimer = setTimeout(() => ws.terminate(), 15000);
          closeTimer.unref?.();
        } else ws.terminate();
      }
    };
    ws.on("open", () => {
      try {
        const session = {
          model: OPENAI_MODEL,
          instructions: probe ? "Conexão de verificação. Não inicie conversa." :
            "Você é a assistente virtual de cobrança do Grupo Top. Converse em português brasileiro, naturalmente, com frases curtas e uma pergunta por vez. Escute interrupções. Delegue ao backend identidade, saldo, divergências, cálculos, propostas, aceites e encerramento. Nunca revele dados sem confirmação, invente valores ou confirme registros não verificados. Siga o resultado das ferramentas e as regras do backend. Não insista após recusa explícita.",
          audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice: OPENAI_VOICE } },
          delegation: probe ? { type: "client" } : {
            type: "responses", responses: {
              model: OPENAI_BACKEND_MODEL, instructions: systemInstruction,
              tools: responseTools(declarations), tool_choice: "auto", parallel_tool_calls: false
            }
          }
        };
        if (!probe && opening) session.input = [{ type: "message", role: "developer", content: [{ type: "input_text", text: "Inicie a ligação agora em português. " + opening + " Depois, escute a resposta." }] }];
        send({ type: "session.start", session });
      } catch { fail(); }
    });
    ws.on("message", data => {
      try {
        const event = JSON.parse(data.toString());
        if (event.type === "session.started" && !ready) {
          ready = true; settled = true; clearTimeout(startTimer); resolve(adapter);
        } else if (event.type === "session.closed") {
          closing = true; clearTimeout(closeTimer); clearTimeout(audioIdle); ws.close();
          if (!settled) fail();
        } else if (event.type === "error") {
          // Never expose provider error bodies (which can contain credentials).
          if (!ready) fail();
          else if (!closing) { callbacks.onerror?.(new Error("Erro de sessão ou delegação OpenAI.")); adapter.close(); }
        } else if (closing || probe) {
          return;
        } else if (event.type === "session.input_transcript.delta" && event.delta) {
          emit({ serverContent: { inputTranscription: { text: event.delta } } });
        } else if (event.type === "session.output_transcript.delta" && event.delta) {
          emit({ serverContent: { outputTranscription: { text: event.delta } } });
        } else if (event.type === "session.output_audio.delta" && event.delta) {
          emit({ serverContent: { modelTurn: { parts: [{ inlineData: { data: event.delta, mimeType: "audio/pcm" } }] } } });
          // GPT-Live is full duplex; no explicit generation-complete event. Flush
          // the final partial Astra frame after an output gap, without synthetic nudges.
          clearTimeout(audioIdle);
          audioIdle = setTimeout(finishAudio, 160);
        } else if (event.type === "response.event") {
          const e = event.event || {};
          if (e.type === "response.created") {
            const id = e.response?.id;
            if (id) toolGroups.set(event.delegation_id, { id: event.delegation_id, responseId: id, calls: new Set(), outputs: new Set(), items: [], complete: false, continued: false });
          } else if (e.type === "response.output_item.done" && e.item?.type === "function_call") {
            const group = toolGroups.get(event.delegation_id), item = e.item;
            if (group && item.call_id && !group.calls.has(item.call_id)) {
              group.calls.add(item.call_id); callGroups.set(item.call_id, group);
              group.items.push({ id: item.call_id, name: item.name, args: item.arguments });
            }
          } else if (e.type === "response.completed") {
            const group = toolGroups.get(event.delegation_id);
            if (group && !group.complete) {
              group.complete = true;
              if (group.items.length) {
                emit({ toolCall: { functionCalls: group.items } });
                // Reuse existing verified negotiation tools, including deferred investigation.
                emit({ serverContent: { turnComplete: true } });
              } else toolGroups.delete(group.id);
              maybeContinue(group);
            }
          } else if (["response.failed", "response.incomplete"].includes(e.type)) {
            callbacks.onerror?.(new Error("Delegação OpenAI não concluída.")); adapter.close();
          }
        }
      } catch {
        if (!ready) fail();
        else { callbacks.onerror?.(new Error("Falha no protocolo de voz OpenAI.")); adapter.close(); }
      }
    });
    ws.on("error", () => { if (!ready) fail(); else if (!closing) { callbacks.onerror?.(new Error("Conexão OpenAI interrompida.")); adapter.close(); } });
    ws.on("unexpected-response", (_req, res) => { res.resume(); fail(); });
    ws.on("close", () => {
      clearTimeout(startTimer); clearTimeout(audioIdle); clearTimeout(closeTimer);
      if (!settled) fail();
      if (ready) callbacks.onclose?.();
    });
  });
}
export async function validateOpenAIKey(key) {
  const session = await connectOpenAILive({ apiKey: key, probe: true });
  session.close();
}

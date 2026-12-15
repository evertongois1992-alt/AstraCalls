import crypto from "node:crypto";
import WebSocket from "ws";
import { OPENAI_MODEL, OPENAI_BACKEND_MODEL, OPENAI_VOICE } from "./openai-config.js";

const ENDPOINT = "wss://api.openai.com/v1/live/sessions";
const OPEN = WebSocket.OPEN;
const AUDIO_IDLE_MS = 650;
const TURN_FALLBACK_MS = 2500;
// 15/12 15h59: a OpenAI manda áudio a ligação inteira, inclusive silêncio (131 s de áudio numa
// ligação de 132 s). Para a ponte, a IA "nunca parava de falar": a retomada não disparava, o
// vigia de resposta não via a demora e o desligamento esperava o limite de 15 s depois do
// "Perfeito". Silêncio só passa como pausa dentro de uma fala; fora dela é descartado.
const SILENT_PEAK = 64;
export function isSilentPcm(buffer, peakLimit = SILENT_PEAK) {
  if (!buffer || buffer.length < 2) return true;
  for (let i = 0; i + 1 < buffer.length; i += 2) {
    if (Math.abs(buffer.readInt16LE(i)) > peakLimit) return false;
  }
  return true;
}
const makeId = () => crypto.randomUUID();
// 15/12: com "low" cada rodada do backend levou 1,2 a 3 s. "minimal" é mais rápido; se o
// modelo do backend não aceitar, a sessão volta sozinha para "low" (ver o erro de validação).
const reasoning = String(process.env.OPENAI_BACKEND_REASONING || "minimal").toLowerCase();
const BACKEND_REASONING = ["minimal", "low", "medium", "high"].includes(reasoning) ? reasoning : "minimal";

export function normalizeSchema(schema) {
  if (Array.isArray(schema)) return schema.map(normalizeSchema);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => [
    key, key === "type" && typeof value === "string" ? value.toLowerCase() : normalizeSchema(value)
  ]));
}
export function responseTools(declarations = []) {
  return declarations.map(d => ({
    type: "function",
    name: d.name,
    description: d.description,
    parameters: normalizeSchema(d.parameters),
    strict: false
  }));
}
function connectionError(status) {
  if (status === 401) return new Error("A OpenAI recusou a chave. Confira se ela está correta.");
  if (status === 403) return new Error("O projeto não tem permissão para usar o GPT-Live.");
  if (status === 429) return new Error("A OpenAI informou limite ou saldo insuficiente para esta API.");
  return new Error("Não foi possível conectar ao GPT-Live (HTTP " + status + ").");
}
// Reserva para quando o servidor não manda as instruções da ligação (ex.: verificação da chave).
// Na ligação, o servidor manda buildLiveInstructions (call-script.js), o mesmo jeito de falar do Gemini.
function defaultLiveInstructions() {
  return [
    "Você é a assistente virtual de cobrança do Grupo Top. Fale sempre em português brasileiro, com voz acolhedora, natural e profissional.",
    "Use frases curtas, uma pergunta por vez e dê tempo para a pessoa responder.",
    "Backchannel policy: use confirmações breves e moderadas, sem competir com a fala da pessoa.",
    "Interruption policy: quando a pessoa falar, pare de falar e escute. Não dispute a fala nem repita uma pergunta que já foi respondida.",
    "Delegation policy:",
    "Backend tools: localizar clientes, confirmar identidade, consultar saldos, investigar pagamentos, calcular negociações, preparar e confirmar promessas, encaminhar exceções e encerrar ligações.",
    "Delegate to the backend when: a pessoa pedir informações de cadastro, dívida, valores, pagamentos, datas ou parcelas, ou quando for necessário executar qualquer ação no sistema. Aguarde o resultado verificado.",
    "Do not delegate when: a pessoa apenas cumprimentar, fizer conversa simples ou precisar esclarecer o que está pedindo.",
    "Se o resultado de uma ferramenta vier com scheduling SILENT, não repita a pergunta nem narre a investigação; continue ouvindo. Se vier WHEN_IDLE, espere a pessoa terminar de falar antes de comunicar o resultado.",
    "Nunca invente dados, prometa descontos, confirme acordos ou diga que registrou algo sem confirmação do backend. Se houver dúvida, pergunte com naturalidade."
  ].join("\n");
}

export function connectOpenAILive({
  apiKey, systemInstruction = "", liveInstructions = "", opening = "", declarations = [], callbacks = {},
  probe = false, Socket = WebSocket
}) {
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new Socket(ENDPOINT, {
        headers: { Authorization: "Bearer " + apiKey },
        handshakeTimeout: 12000,
        maxPayload: 1024 * 1024
      });
    } catch {
      reject(new Error("Não foi possível iniciar a conexão com a OpenAI."));
      return;
    }
    let ready = false, closing = false, settled = false, finalized = false;
    let closeTimer = null, startTimer = null, audioIdle = null, turnFallback = null;
    let validationError = null, lastOutputAt = 0, droppedSilence = 0;
    // Medição real da espera: fim da fala da pessoa -> início do backend -> fim do backend -> primeiro áudio.
    let lastInputAt = 0, awaitingAudioSince = 0, reasoningFallbackSent = false;
    const timing = (...args) => { if (!probe) console.log("[LATENCIA] OpenAI", ...args); };
    const toolGroups = new Map();
    const callGroups = new Map();

    const send = event => {
      if (closing || ws.readyState !== OPEN) throw new Error("Sessão GPT-Live indisponível.");
      ws.send(JSON.stringify(event));
    };
    const emit = message => callbacks.onmessage?.(message);
    const fail = error => {
      if (!settled) {
        settled = true;
        clearTimeout(startTimer);
        reject(error);
      } else if (probe) {
        validationError = error;
      } else {
        callbacks.onerror?.(error);
      }
      if (!closing) {
        closing = true;
        try { ws.terminate(); } catch {}
      }
    };
    const finishAudio = () => {
      clearTimeout(audioIdle);
      clearTimeout(turnFallback);
      audioIdle = null;
      turnFallback = null;
      emit({ serverContent: { generationComplete: true, turnComplete: true } });
    };
    const scheduleTurnFallback = () => {
      clearTimeout(turnFallback);
      turnFallback = setTimeout(() => {
        if (!lastOutputAt || Date.now() - lastOutputAt >= AUDIO_IDLE_MS) finishAudio();
      }, TURN_FALLBACK_MS);
      turnFallback.unref?.();
    };
    const getGroup = delegationId => {
      const id = delegationId || "default";
      let group = toolGroups.get(id);
      if (!group) {
        group = { id, calls: new Set(), outputs: new Set(), items: [], complete: false, continued: false, createdAt: Date.now() };
        toolGroups.set(id, group);
      }
      return group;
    };
    const maybeContinue = group => {
      if (closing || !group.complete || group.continued || !group.calls.size || group.outputs.size !== group.calls.size) return;
      group.continued = true;
      send({ type: "response.create", event_id: makeId() });
      for (const id of group.calls) callGroups.delete(id);
      toolGroups.delete(group.id);
    };

    const seenEventTypes = new Set();
    const adapter = {
      // Backend trabalhando ou resposta calculada esperando virar áudio: a voz não está "travada".
      isBusy() {
        const now = Date.now();
        // Um grupo esquecido (backend que nunca respondeu) não pode calar o vigia para sempre.
        return [...toolGroups.values()].some(g => now - g.createdAt < 15000)
          || Boolean(awaitingAudioSince && now - awaitingAudioSince < 8000);
      },
      sendRealtimeInput({ audio, text }) {
        if (closing) return;
        if (audio?.data) {
          const bytes = Buffer.from(audio.data, "base64");
          const evenLength = bytes.length - (bytes.length % 2);
          if (evenLength) send({
            type: "session.input_audio.append",
            event_id: makeId(),
            audio: bytes.subarray(0, evenLength).toString("base64")
          });
        } else if (text) {
          send({
            type: "session.instructions.append",
            event_id: makeId(),
            delegation_id: null,
            content: String(text).slice(0, 1800)
          });
        }
      },
      sendToolResponse({ functionResponses }) {
        if (closing) return;
        for (const f of functionResponses || []) {
          const group = callGroups.get(f.id);
          if (!group || group.outputs.has(f.id)) continue;
          send({
            type: "response.item.create",
            event_id: makeId(),
            item: {
              type: "function_call_output",
              call_id: f.id,
              output: JSON.stringify({ ...(f.response ?? {}), ...(f.scheduling ? { scheduling: f.scheduling } : {}) })
            }
          });
          group.outputs.add(f.id);
          maybeContinue(group);
        }
      },
      async waitForValidation() {
        await new Promise(r => setTimeout(r, 2500));
        if (validationError) throw validationError;
      },
      close() {
        if (closing) return;
        if (!ready || ws.readyState !== OPEN) {
          closing = true;
          try { ws.terminate(); } catch {}
          return;
        }
        try {
          send({ type: "session.close", event_id: makeId() });
          closeTimer = setTimeout(() => {
            if (!finalized) {
              closing = true;
              try { ws.terminate(); } catch {}
            }
          }, 15000);
          closeTimer.unref?.();
        } catch {
          closing = true;
          try { ws.terminate(); } catch {}
        }
      }
    };

    startTimer = setTimeout(() => fail(new Error("A OpenAI não iniciou a sessão GPT-Live. Confira a chave e o acesso ao modelo.")), 15000);
    ws.on("open", () => {
      try {
        const session = {
          model: OPENAI_MODEL,
          instructions: probe ? "Verificação técnica de conexão. Não fale nem inicie uma conversa." : (liveInstructions || defaultLiveInstructions()),
          audio: { format: { type: "audio/pcm", rate: 16000 }, output: { voice: OPENAI_VOICE } },
          input: !probe && opening ? [{
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: String(opening).replace(/[<>]/g, "").slice(0, 1200) + " Continue em português brasileiro. Depois de cumprir essa orientação inicial, pare e escute a pessoa." }]
          }] : [],
          delegation: {
            type: "responses",
            responses: {
              model: OPENAI_BACKEND_MODEL,
              instructions: systemInstruction || "Verifique a disponibilidade do backend. Não execute ações.",
              tools: probe ? [] : responseTools(declarations),
              tool_choice: "auto",
              parallel_tool_calls: false,
              // Raciocínio "high" fazia a voz esperar e preencher com "um momento". As contas e as
              // regras de dinheiro são feitas no código; o backend só decide a próxima fala.
              reasoning: { effort: BACKEND_REASONING },
              max_output_tokens: 1600
            }
          }
        };
        send({ type: "session.start", event_id: makeId(), session });
      } catch {
        fail(new Error("Não foi possível iniciar a sessão GPT-Live."));
      }
    });
    ws.on("message", data => {
      let event;
      try { event = JSON.parse(data.toString()); }
      catch { if (!ready) fail(new Error("A OpenAI retornou uma resposta inválida.")); return; }

      if (event.type === "session.started") {
        if (ready) return;
        ready = true;
        settled = true;
        clearTimeout(startTimer);
        resolve(adapter);
        return;
      }
      if (event.type === "session.closed") {
        finalized = true;
        clearTimeout(closeTimer);
        clearTimeout(audioIdle);
        clearTimeout(turnFallback);
        closing = true;
        try { ws.close(); } catch {}
        return;
      }
      if (event.type === "error" || event.type === "session.error") {
        const code = String(event.error?.code || "");
        // A documentação diz que a sessão continua aberta e a configuração pode ser corrigida
        // com session.update: tenta "low" uma vez antes de desistir.
        if (code === "responses_validation_failed" && !probe && !reasoningFallbackSent && BACKEND_REASONING !== "low" && ws.readyState === OPEN) {
          reasoningFallbackSent = true;
          console.warn("OpenAI: backend recusou raciocínio", BACKEND_REASONING, "- voltando para low");
          try {
            ws.send(JSON.stringify({ type: "session.update", event_id: makeId(), session: { delegation: { type: "responses", responses: { reasoning: { effort: "low" } } } } }));
            return;
          } catch {}
        }
        const err = code === "responses_validation_failed"
          ? new Error("A chave foi aceita, mas o backend GPT-6.3 Astra não foi validado neste projeto.")
          : new Error("A OpenAI rejeitou a configuração da sessão GPT-Live.");
        if (!ready || probe) fail(err);
        else {
          callbacks.onerror?.(err);
          adapter.close();
        }
        return;
      }
      if (closing || probe) return;
      // Eventos que a ponte não usa ficam registrados uma vez por ligação, para os testes
      // mostrarem o que a OpenAI fez num silêncio (pausa, retomada etc.).
      if (event.type === "session.paused" || event.type === "session.resumed") console.warn("OpenAI:", event.type);
      else if (event.type && !seenEventTypes.has(event.type) && !/(delta|response\.event|appended|updated)$/.test(event.type)) {
        seenEventTypes.add(event.type);
        console.log("OpenAI evento:", event.type);
      }

      if (event.type === "session.input_transcript.delta" && event.delta) {
        lastInputAt = Date.now();
        emit({ serverContent: { inputTranscription: { text: event.delta } } });
      } else if (event.type === "session.output_transcript.delta" && event.delta) {
        emit({ serverContent: { outputTranscription: { text: event.delta } } });
      } else if (event.type === "session.output_audio.delta" && event.delta) {
        const silent = isSilentPcm(Buffer.from(event.delta, "base64"));
        // Silêncio fora de uma fala é descartado; dentro dela (pausa entre palavras) passa,
        // mas não segura o fim do turno.
        if (silent && !audioIdle) { droppedSilence++; return; }
        if (!silent) {
          lastOutputAt = Date.now();
          if (awaitingAudioSince) {
            timing("primeiro áudio depois do backend:", lastOutputAt - awaitingAudioSince, "ms");
            awaitingAudioSince = 0;
          }
          clearTimeout(turnFallback);
          turnFallback = null;
        }
        emit({ serverContent: { modelTurn: { parts: [{ inlineData: { data: event.delta, mimeType: "audio/pcm;rate=16000" } }] } } });
        if (!silent) {
          clearTimeout(audioIdle);
          audioIdle = setTimeout(finishAudio, AUDIO_IDLE_MS);
        }
      } else if (event.type === "response.event") {
        const nested = event.event || {};
        const group = getGroup(event.delegation_id);
        if (nested.type === "response.created") {
          group.startedAt = Date.now();
          if (lastInputAt) timing("backend começou", group.startedAt - lastInputAt, "ms depois da última fala da pessoa");
        }
        if (nested.type === "response.output_item.done" && nested.item?.type === "function_call") {
          const item = nested.item;
          if (item.call_id && !group.calls.has(item.call_id)) {
            group.calls.add(item.call_id);
            callGroups.set(item.call_id, group);
            group.items.push({ id: item.call_id, name: item.name, args: item.arguments });
          }
        } else if (nested.type === "response.completed") {
          group.complete = true;
          if (group.startedAt) timing("backend levou", Date.now() - group.startedAt, "ms", group.items.length ? "(com ferramenta)" : "(resposta final)");
          if (!group.items.length) awaitingAudioSince = Date.now();
          if (group.items.length) {
            emit({ toolCall: { functionCalls: group.items } });
            maybeContinue(group);
          } else {
            toolGroups.delete(group.id);
          }
          // A completed Responses delegation is not proof that GPT-Live has spoken.
          // Wait for Live audio; use a fallback only if no audio follows at all.
          if (!lastOutputAt || Date.now() - lastOutputAt >= AUDIO_IDLE_MS) scheduleTurnFallback();
        } else if (nested.type === "response.failed" || nested.type === "response.incomplete") {
          const err = new Error("O backend de negociação da OpenAI não concluiu a tarefa.");
          callbacks.onerror?.(err);
          adapter.close();
        }
      }
    });
    ws.on("unexpected-response", (_request, response) => {
      const status = response.statusCode || 0;
      response.resume();
      fail(connectionError(status));
    });
    ws.on("error", () => {
      if (!ready) fail(new Error("Não foi possível conectar à OpenAI. Confira a rede e a chave."));
      else if (!closing) {
        const err = new Error("A conexão de voz com a OpenAI foi interrompida.");
        if (probe) validationError = err;
        else callbacks.onerror?.(err);
      }
    });
    ws.on("close", () => {
      if (!probe && ready) console.log("OpenAI áudio: trechos de silêncio descartados fora da fala:", droppedSilence);
      clearTimeout(startTimer);
      clearTimeout(closeTimer);
      clearTimeout(audioIdle);
      clearTimeout(turnFallback);
      if (!settled) fail(new Error("A conexão com a OpenAI foi encerrada antes de iniciar."));
      if (ready) callbacks.onclose?.();
    });
  });
}

export async function validateOpenAIKey(key) {
  const session = await connectOpenAILive({ apiKey: key, probe: true });
  try { await session.waitForValidation(); }
  finally { session.close(); }
}

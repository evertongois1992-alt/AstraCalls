import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeKey, sealKey, unsealKey, getOpenAIKey, saveOpenAIKey, removeOpenAIKey, selectTestProvider } from "./openai-config.js";
import { connectOpenAILive, normalizeSchema, responseTools } from "./openai-live.js";

const secret = "ab".repeat(32);
const key = "sk-example_1234567890123456789";

test("API key is encrypted at rest and tampering or wrong key is rejected", () => {
  const box = sealKey(key, secret);
  assert.ok(!box.includes(key));
  assert.equal(unsealKey(box, secret), key);
  assert.throws(() => unsealKey(box, "cd".repeat(32)));
  assert.throws(() => normalizeKey("not-a-key"));
});

test("credential can be replaced, read and removed from persistent storage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "astracalls-key-"));
  try {
    const path = join(dir, "secret.json");
    assert.equal(await getOpenAIKey(path, secret), null);
    await saveOpenAIKey(key, path, secret);
    assert.equal(await getOpenAIKey(path, secret), key);
    assert.ok(!(await readFile(path, "utf8")).includes(key));
    await removeOpenAIKey(path);
    assert.equal(await getOpenAIKey(path, secret), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("only the explicitly selected and configured test provider can use OpenAI", () => {
  assert.equal(selectTestProvider(undefined, false), "gemini");
  assert.equal(selectTestProvider("gemini", false), "gemini");
  assert.throws(() => selectTestProvider("openai", false));
  assert.equal(selectTestProvider("openai", true), "openai");
  assert.throws(() => selectTestProvider("production", true));
});

test("JSON schema types are normalized for Responses function tools", () => {
  const normalized = normalizeSchema({
    type: "OBJECT",
    properties: { amount: { type: "NUMBER" }, items: { type: "ARRAY", items: { type: "STRING" } } },
    required: ["amount"]
  });
  assert.equal(normalized.type, "object");
  assert.equal(normalized.properties.amount.type, "number");
  assert.equal(normalized.properties.items.items.type, "string");
  const [tool] = responseTools([{ name: "lookup", description: "safe", behavior: "BLOCKING", parameters: { type: "OBJECT", properties: {}, required: [] } }]);
  assert.equal(tool.type, "function");
  assert.equal(tool.name, "lookup");
  assert.equal("behavior" in tool, false);
});

class FakeSocket extends EventEmitter {
  static last;
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = 0;
    this.sent = [];
    FakeSocket.last = this;
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open");
    });
  }
  send(value) { this.sent.push(JSON.parse(value)); }
  server(event) { this.emit("message", Buffer.from(JSON.stringify(event))); }
  close() { this.readyState = 3; this.emit("close"); }
  terminate() { this.readyState = 3; this.emit("close"); }
}

test("GPT-Live starts with the official session protocol, backend delegation and Bossa voice", async () => {
  const pending = connectOpenAILive({ apiKey: key, opening: 'A pessoa atendeu a ligação que você fez. Fale agora só esta frase, com naturalidade: "Olá, tudo bem?" Depois fique em silêncio e espere a pessoa responder.', Socket: FakeSocket });
  await new Promise(resolve => setImmediate(resolve));
  const socket = FakeSocket.last;
  assert.equal(socket.url, "wss://api.openai.com/v1/live/sessions");
  assert.equal(socket.options.headers.Authorization, "Bearer " + key);
  assert.equal(socket.sent[0].type, "session.start");
  assert.equal(socket.sent[0].session.model, "gpt-live-1.1");
  assert.equal(socket.sent[0].session.audio.format.rate, 16000);
  assert.equal(socket.sent[0].session.audio.output.voice, "bossa");
  assert.equal(socket.sent[0].session.delegation.responses.model, "gpt-6.3-astra");
  assert.equal(socket.sent[0].session.input[0].role, "developer");
  assert.equal(socket.sent[0].session.input[0].content[0].type, "input_text");
  assert.match(socket.sent[0].session.input[0].content[0].text, /Olá, tudo bem/);
  assert.match(socket.sent[0].session.input[0].content[0].text, /Fale agora só esta frase/);
  assert.doesNotMatch(socket.sent[0].session.input[0].content[0].text, /diga exatamente:/);
  socket.server({ type: "session.started", session: { id: "live-test" } });
  const session = await pending;
  assert.equal(socket.sent.length, 1);
  session.close();
  socket.server({ type: "session.closed", usage: {} });
});

test("GPT-Live streams audio and text instructions using documented event types", async () => {
  const pending = connectOpenAILive({ apiKey: key, Socket: FakeSocket });
  await new Promise(resolve => setImmediate(resolve));
  const socket = FakeSocket.last;
  socket.server({ type: "session.started", session: { id: "live-test" } });
  const session = await pending;
  const audio = Buffer.alloc(1920, 3);
  session.sendRealtimeInput({ audio: { data: audio.toString("base64") } });
  session.sendRealtimeInput({ text: "Retome com naturalidade." });
  assert.equal(socket.sent[1].type, "session.input_audio.append");
  assert.equal(Buffer.from(socket.sent[1].audio, "base64").length, 1920);
  assert.equal(socket.sent[2].type, "session.instructions.append");
  assert.equal(socket.sent[2].delegation_id, null);
  session.close();
  socket.server({ type: "session.closed", usage: {} });
});

test("Responses delegation tool calls are returned before requesting continuation", async () => {
  const messages = [];
  const pending = connectOpenAILive({ apiKey: key, callbacks: { onmessage: m => messages.push(m) }, Socket: FakeSocket });
  await new Promise(resolve => setImmediate(resolve));
  const socket = FakeSocket.last;
  socket.server({ type: "session.started", session: { id: "live-test" } });
  const session = await pending;
  socket.server({ type: "response.event", delegation_id: "delegation-1", event: { type: "response.created", response: { id: "resp-1" } } });
  socket.server({ type: "response.event", delegation_id: "delegation-1", event: { type: "response.output_item.done", item: { type: "function_call", call_id: "call-1", name: "lookup", arguments: "{\"id\":\"1\"}" } } });
  socket.server({ type: "response.event", delegation_id: "delegation-1", event: { type: "response.completed", response: { id: "resp-1" } } });
  assert.equal(messages.find(m => m.toolCall)?.toolCall.functionCalls[0].id, "call-1");
  session.sendToolResponse({ functionResponses: [{ id: "call-1", name: "lookup", response: { ok: true, value: 10 }, scheduling: "SILENT" }] });
  const output = socket.sent.find(e => e.type === "response.item.create");
  assert.equal(output.item.type, "function_call_output");
  assert.match(output.item.output, /"scheduling":"SILENT"/);
  assert.ok(socket.sent.some(e => e.type === "response.create"));
  session.close();
  socket.server({ type: "session.closed", usage: {} });
});

test("Live output audio and transcript deltas reach the existing call pipeline", async () => {
  const messages = [];
  const pending = connectOpenAILive({ apiKey: key, callbacks: { onmessage: m => messages.push(m) }, Socket: FakeSocket });
  await new Promise(resolve => setImmediate(resolve));
  const socket = FakeSocket.last;
  socket.server({ type: "session.started", session: { id: "live-test" } });
  const session = await pending;
  socket.server({ type: "session.input_transcript.delta", delta: "Já paguei." });
  socket.server({ type: "session.output_transcript.delta", delta: "Vou verificar." });
  socket.server({ type: "session.output_audio.delta", delta: Buffer.alloc(1920, 3).toString("base64") });
  assert.equal(messages[0].serverContent.inputTranscription.text, "Já paguei.");
  assert.equal(messages[1].serverContent.outputTranscription.text, "Vou verificar.");
  assert.equal(Buffer.from(messages[2].serverContent.modelTurn.parts[0].inlineData.data, "base64").length, 1920);
  session.close();
  socket.server({ type: "session.closed", usage: {} });
});

test("GPT-Live recebe as instruções da ligação (mesmo roteiro do Gemini) e o backend raciocina rápido", async () => {
  const pending = connectOpenAILive({ apiKey: key, systemInstruction: "ROTEIRO COMPLETO", liveInstructions: "IDIOMA (regra número um) INSTRUÇÕES DA LIGAÇÃO", opening: "Em português do Brasil. Fale agora só esta frase.", Socket: FakeSocket });
  await new Promise(resolve => setImmediate(resolve));
  const socket = FakeSocket.last;
  const session0 = socket.sent[0].session;
  assert.equal(session0.instructions, "IDIOMA (regra número um) INSTRUÇÕES DA LIGAÇÃO");
  assert.equal(session0.delegation.responses.instructions, "ROTEIRO COMPLETO");
  assert.equal(session0.delegation.responses.reasoning.effort, "minimal");
  socket.server({ type: "session.started", session: { id: "live-test" } });
  const session = await pending;
  session.close();
  socket.server({ type: "session.closed", usage: {} });
});

test("se o backend recusar o raciocínio mínimo, a sessão volta para low uma vez, sem derrubar a ligação", async () => {
  const errors = [];
  const pending = connectOpenAILive({ apiKey: key, liveInstructions: "X", callbacks: { onerror: e => errors.push(e) }, Socket: FakeSocket });
  await new Promise(resolve => setImmediate(resolve));
  const socket = FakeSocket.last;
  socket.server({ type: "session.started", session: { id: "live-test" } });
  const session = await pending;
  socket.server({ type: "error", error: { code: "responses_validation_failed" } });
  const update = socket.sent.find(e => e.type === "session.update");
  assert.equal(update.session.delegation.responses.reasoning.effort, "low");
  assert.equal(errors.length, 0);
  socket.server({ type: "error", error: { code: "responses_validation_failed" } }); // de novo: aí desiste
  assert.equal(errors.length, 1);
  socket.server({ type: "session.closed", usage: {} });
});

test("backend em andamento conta como ocupado; áudio da voz libera o vigia de resposta", async () => {
  const pending = connectOpenAILive({ apiKey: key, Socket: FakeSocket, callbacks: { onmessage() {} } });
  await new Promise(resolve => setImmediate(resolve));
  const socket = FakeSocket.last;
  socket.server({ type: "session.started", session: { id: "live-test" } });
  const session = await pending;
  assert.equal(session.isBusy(), false);
  socket.server({ type: "response.event", delegation_id: "d1", event: { type: "response.created" } });
  assert.equal(session.isBusy(), true);
  socket.server({ type: "response.event", delegation_id: "d1", event: { type: "response.completed" } });
  assert.equal(session.isBusy(), true); // resposta pronta esperando virar áudio
  socket.server({ type: "session.output_audio.delta", delta: Buffer.alloc(320, 3).toString("base64") });
  assert.equal(session.isBusy(), false);
  session.close();
  socket.server({ type: "session.closed", usage: {} });
});

test("silêncio contínuo da OpenAI não chega à ponte nem segura o fim do turno", async () => {
  const got = [];
  const pending = connectOpenAILive({ apiKey: key, Socket: FakeSocket, callbacks: { onmessage(m) { got.push(m); } } });
  await new Promise(resolve => setImmediate(resolve));
  const socket = FakeSocket.last;
  socket.server({ type: "session.started", session: { id: "live-test" } });
  const session = await pending;
  const silence = Buffer.alloc(640).toString("base64");
  const voice = Buffer.alloc(640); voice.writeInt16LE(4000, 0);
  socket.server({ type: "session.output_audio.delta", delta: silence });
  assert.equal(got.length, 0); // silêncio antes de qualquer fala: descartado
  socket.server({ type: "session.output_audio.delta", delta: voice.toString("base64") });
  socket.server({ type: "session.output_audio.delta", delta: silence }); // pausa dentro da fala: passa
  assert.equal(got.filter(m => m.serverContent?.modelTurn).length, 2);
  await new Promise(r => setTimeout(r, 750));
  assert.ok(got.some(m => m.serverContent?.turnComplete), "o turno termina mesmo com silêncio chegando");
  const before = got.length;
  socket.server({ type: "session.output_audio.delta", delta: silence });
  assert.equal(got.length, before); // silêncio depois da fala: descartado
  session.close();
  socket.server({ type: "session.closed", usage: {} });
});

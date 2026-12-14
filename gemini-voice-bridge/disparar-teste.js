// Dispara ligações de teste de dentro do contêiner da ponte (usado por uma tarefa do Coolify).
// Fala só com as rotas de teste deste mesmo serviço, que só ligam para os números de TEST_PHONES
// e só usam clientes simuladas. O código de acesso vem do ambiente e nunca é impresso.
// Uso: node disparar-teste.js promessa_vencida:1 nota_vencida:2 [--promessa]
//      node disparar-teste.js receber nota_a_vencer [--promessa]
import { parseTestPhones, parseTestCommand } from "./test-mode.js";

const phones = parseTestPhones(process.env.TEST_PHONES);
const base = "http://127.0.0.1:" + (process.env.PORT || "8080");
const code = process.env.VOICE_ADMIN_CODE || "";

async function post(path, body) {
  const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "x-voice-admin-code": code }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.ok) throw new Error(d.error || ("HTTP " + r.status));
  return d;
}

try {
  if (!code) throw new Error("Código de acesso ausente no ambiente.");
  if (!phones.length) throw new Error("Modo de teste desligado: TEST_PHONES vazio.");
  const jobs = parseTestCommand(process.argv.slice(2), phones.length);
  const results = await Promise.allSettled(jobs.map(j => j.kind === "inbound"
    ? post("/test/inbound", { scenario: j.scenario, promises: j.promisesEnabled })
    : post("/test/outbound", { scenario: j.scenario, phone_index: j.phoneIndex, promises: j.promisesEnabled })));
  let failed = 0;
  results.forEach((r, i) => {
    const j = jobs[i];
    if (r.status === "fulfilled") {
      console.log("OK", j.scenario, j.kind === "inbound" ? "esperando a sua ligação por 20 minutos" : "chamando " + r.value.phone);
    } else { failed += 1; console.log("FALHOU", j.scenario, String(r.reason?.message || r.reason)); }
  });
  process.exit(failed ? 1 : 0);
} catch (err) {
  console.log("FALHOU", String(err.message || err));
  process.exit(1);
}

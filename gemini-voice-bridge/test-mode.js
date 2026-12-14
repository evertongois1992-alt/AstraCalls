// Modo de teste: a IA atende ou liga só para os números de TEST_PHONES, com clientes simulados.
// Nunca consulta nem grava cliente real no BagTop (as ferramentas de voz respeitam callState.test).
import { TEST_SCENARIOS, scenarioCustomer, scenarioRaw } from "./test-scenarios.js";
import { buildAccountSummary } from "./voice-tools.js";

const onlyDigits = v => String(v || "").replace(/\D/g, "");

export function parseTestPhones(raw) {
  return String(raw || "").split(/[,;\s]+/).map(onlyDigits).filter(p => p.length >= 10 && p.length <= 15);
}

// Celular do Brasil chega com ou sem o 9 extra pelo WhatsApp: compara DDD + últimos 8 dígitos.
function brKey(phone) {
  let d = onlyDigits(phone);
  if (d.startsWith("55") && d.length >= 12) d = d.slice(2);
  if (d.length !== 10 && d.length !== 11) return "";
  return d.slice(0, 2) + d.slice(-8);
}
export function isTestPhone(phone, list) {
  const k = brKey(phone);
  return Boolean(k) && list.some(t => brKey(t) === k);
}

export function maskPhone(p) {
  const d = onlyDigits(p);
  return d.length < 6 ? "***" : "(" + d.slice(-11, -9) + ") *****-" + d.slice(-4);
}

export function testAccount(key, today) {
  const customer = scenarioCustomer(key);
  if (!customer) return null;
  return buildAccountSummary({ customer, today, ...scenarioRaw(key, today) });
}

export function listScenarios() {
  return Object.entries(TEST_SCENARIOS).map(([key, s]) => ({
    key, title: s.title, summary: s.summary, how_to_play: s.how_to_play,
    customer_name: s.customer.name, cpf_last3: s.customer.cpf.slice(-3),
    calls_you: !s.inbound_only
  }));
}

// Decide a ligação de teste. Lança erro com o motivo quando não pode ligar.
export function planTestOutbound({ scenario, phoneIndex = 0, promisesEnabled = false, phones, today }) {
  if (!phones.length) throw new Error("Modo de teste desligado: falta cadastrar o número de teste (TEST_PHONES) no Coolify.");
  const phone = phones[Number(phoneIndex) || 0];
  if (!phone) throw new Error("Número de teste inválido.");
  const customer = scenarioCustomer(scenario);
  if (!customer) throw new Error("Cenário de teste não encontrado.");
  const account = testAccount(scenario, today);
  if (!account.eligibility.can_call) {
    throw new Error("Com uma cliente real a IA também não ligaria. " + account.eligibility.reason.replace(/ Não vou ligar\.$/, "") + " Neste cenário, ligue você para o WhatsApp da empresa.");
  }
  const test = { scenario, promisesEnabled: Boolean(promisesEnabled) };
  return { phone, test, target: { ...customer, test } };
}

// Comando de disparo usado dentro do contêiner (tarefa do Coolify), sem expor nada para fora.
// Exemplos: "promessa_vencida:1 nota_vencida:2", "receber nota_a_vencer", "promessa_vencida:1 --promessa".
// Só aceita nomes de cenário e a POSIÇÃO do número de teste (1, 2...), nunca um telefone.
export function parseTestCommand(argv, phoneCount) {
  const args = argv.map(String).filter(Boolean);
  const promisesEnabled = args.includes("--promessa");
  const words = args.filter(a => a !== "--promessa");
  const known = new Set(listScenarios().map(s => s.key));
  if (!words.length) throw new Error("Diga o cenário. Ex.: promessa_vencida:1 nota_vencida:2");
  if (words[0] === "receber") {
    if (words.length !== 2 || !known.has(words[1])) throw new Error("Use: receber <cenário>");
    return [{ kind: "inbound", scenario: words[1], promisesEnabled }];
  }
  return words.map(w => {
    const [scenario, pos = "1"] = w.split(":");
    if (!known.has(scenario)) throw new Error("Cenário desconhecido: " + scenario);
    const n = Number(pos);
    if (!Number.isInteger(n) || n < 1 || n > phoneCount) throw new Error("Número de teste " + pos + " não existe (há " + phoneCount + ").");
    return { kind: "outbound", scenario, phoneIndex: n - 1, promisesEnabled };
  });
}

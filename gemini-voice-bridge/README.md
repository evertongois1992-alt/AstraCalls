# AstraCalls + Gemini Live Bridge (piloto)

Serviço isolado que atende chamadas recebidas no AstraCalls e liga o áudio bidirecional ao Gemini Live.

## Variáveis no Coolify
- GEMINI_API_KEY: chave do Google AI Studio / Gemini API.
- ASTRACALLS_BASE_URL: URL pública do AstraCalls, sem barra final.
- ASTRACALLS_API_KEY: valor de WACALLS_API_KEY no AstraCalls.
- ASTRACALLS_SESSION_ID: ID da sessão WhatsApp conectada no AstraCalls (opcional; se omitido, tenta selecionar a primeira sessão).
- GEMINI_MODEL: gemini-4-live (padrão).
- GEMINI_VOICE: Kore (padrão).
- AUTO_ANSWER: true (padrão no piloto).
- SYSTEM_INSTRUCTION: instruções de voz (opcional).

## Funcionamento
SSE /api/events recebe eventos incoming; o serviço aceita a chamada com a API key e abre /calls/{id}/ws?events=1. O áudio AstraCalls é PCM16 mono 16 kHz. O Gemini recebe 16 kHz e devolve 24 kHz, convertido para 16 kHz para o AstraCalls.

## Segurança do piloto
Use apenas número secundário e dados fictícios. AUTO_ANSWER=true atende automaticamente qualquer chamada recebida pela sessão. Para desligar, defina false e reinicie. A chave AstraCalls é usada apenas no servidor e nunca exposta no browser.

## Limitações
Este piloto só conversa; não consulta dívida nem grava acordos. As ferramentas de cobrança devem ser conectadas depois de validar áudio, interrupções e estabilidade. Uma chamada por vez é recomendada.

## Ligação de cobrança (saída)
1. Abra /dial?code=... e informe o WhatsApp do cliente.
2. "Buscar cliente" procura o telefone no cadastro (só nas unidades do usuário que autorizou o MCP) e mostra nome, unidade e saldo a cobrar.
3. Escolha o cliente e toque em "Ligar". O serviço não liga se o telefone não estiver no cadastro, se o cliente não tiver saldo a cobrar, se o saldo estiver só em investigação/responsabilidade, ou fora do horário (OUTBOUND_HOURS, padrão 8-20; OUTBOUND_DAYS, padrão seg a sáb, horário de MS).
4. A assistente abre com "Olá, tudo bem? Estou falando com Maria?". Se a pessoa confirmar, o código confere a fala transcrita e libera o assunto sem pedir CPF. Se o telefone aparece em mais de um cadastro, o código exige os 3 últimos números do CPF antes de qualquer valor.
5. Se quem atendeu não for a cliente, ela só diz que o número consta como contato no cadastro, pede um horário e encerra. Ao fim, a assistente desliga sozinha (end_call) e grava no log uma linha "Resultado da ligação" (sem CPF e sem valores).

## Onde fica cada coisa
- agente-prompt.md: personalidade, jeito de falar, adaptação à cliente, negociação (o Gemini decide COMO conversar).
- cobranca-context.md: regras de negócio da cobrança.
- call-script.js: abertura e instruções por direção da ligação.
- eligibility.js: motor de elegibilidade. Classifica cada pedido (cobrável, esperando acerto, promessa no prazo, investigação, responsabilidade, fechado com saldo, situação desconhecida) e decide se a ligação pode sair. Consulta que falhou ou veio cortada vira "não sei" e bloqueia a ligação; nunca vira "sem saldo" ou "sem promessa". A ligação de saída confere a conta de novo logo antes de discar.
- rules.js: regras rígidas no código (O QUE pode ser feito): identidade antes de valores, teto e prazo da promessa, sem desconto/parcelamento, sim explícito, vigia do que a IA falou.
- Variáveis: PROMISES_ENABLED (promessa com Pix), PROMISE_MAX_DAYS (padrão 30), PROMISE_ALLOW_PARTIAL (padrão true), SYSTEM_INSTRUCTION (substitui agente-prompt.md se definido).
- Conversa (igual no Gemini e na OpenAI): ASSISTANT_NAME (nome que ela diz se perguntarem; vazio = "a assistente do Grupo Top"), FAREWELL_HANGUP_MS (padrão 5000: encerra depois de uma despedida sem end_call), OPENAI_BACKEND_REASONING (padrão minimal; volta sozinho para low se o modelo recusar), SILENCE_NUDGE_FIRST_MS/SECOND_MS (padrão 3000/4500), REPLY_STALL_MS (padrão 4000: se a pessoa falou e a IA ficou calada esse tempo, sem ferramenta nem backend em andamento, a ponte pede a resposta; no máximo 3 vezes por ligação), GEMINI_END_SENSITIVITY e GEMINI_SILENCE_MS (opcionais, para testar a demora do Gemini). O jeito de falar fica em voice-style.js; ela se apresenta como "do Grupo Top" e só diz que é IA se perguntarem, sem nunca negar.

## Testes
node --test pcm-playout.test.js call-script.test.js rules.test.js
node --experimental-test-module-mocks --test voice-tools.test.js

## Modo de teste (cliente simulada)
- Página: `/teste?code=CODIGO_ADMIN`. Precisa da variável `TEST_PHONES` (um ou mais números, com DDI e DDD). Sem ela, o modo de teste fica desligado.
- "A IA liga para mim": disca só para o número de teste, com uma cliente inventada. Cenário em que a IA não ligaria para uma cliente real também não liga no teste (mostra o motivo).
- "Eu ligo para a IA": nos 20 minutos seguintes, a primeira ligação recebida do número de teste é atendida como a cliente do cenário.
- Nada é consultado nem gravado no BagTop: conta, itens, promessa e encaminhamento ao gerente são simulados (`test-scenarios.js`, `test-mode.js`).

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
4. A assistente abre assim: "Boa tarde! Aqui é a assistente virtual do Grupo Top. Eu falo com Maria?". Se for a cliente, diz o motivo (acerto de pedido em aberto, sem valores), pede os três últimos números do CPF e só então fala de valores.
5. Se quem atendeu não for a cliente, ela não diz o motivo; pede um horário e encerra. Ao fim, a assistente desliga sozinha (end_call) e grava no log uma linha "Resultado da ligação" (sem CPF e sem valores).

O roteiro fica em call-script.js (testado em call-script.test.js) e as regras de negócio em cobranca-context.md.

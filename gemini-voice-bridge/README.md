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

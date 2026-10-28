# Registro de decisões

## D1 — Recriar o projeto do zero

**Contexto:** a versão anterior tinha duas propostas divergentes (coleta doméstica com
gamificação, documentada em jun/2025; e monitoramento de galões em condomínios, no
protótipo Expo), backend incompleto ou ausente e documentação com inconsistências.

**Decisão:** recriar o projeto com escopo único: galões monitorados por sensor IoT em
condomínios e estabelecimentos, com dois perfis (Cliente e Empresa).

## D2 — Supabase como backend

**Decisão:** usar Supabase (PostgreSQL, autenticação, API, tempo real e Edge Functions).

**Motivos:** elimina a manutenção de um servidor próprio; banco relacional mantém a
modelagem com DER; tempo real atualiza o nível do galão na tela sem recarregar; plano
gratuito atende ao projeto.

## D3 — Aplicativo web mobile-first (PWA) com React + Vite

**Decisão:** construir o aplicativo como PWA, hospedado na Vercel.

**Motivos:** roda em qualquer celular pelo navegador e pode ser instalado na tela inicial;
dispensa build nativo e publicação em lojas; deploy automático a cada push no GitHub.

## D4 — ESP32 envia leituras diretamente para a nuvem

**Decisão:** o ESP32 (MicroPython + HC-SR04) envia a distância medida via HTTPS para uma
Edge Function, autenticado por uma chave única do dispositivo. O cálculo do nível e a
geração de alertas ficam na nuvem.

**Motivos:** firmware simples; calibração (altura do galão) ajustável sem regravar o
dispositivo; o simulador usa o mesmo endpoint.

## D5 — Alertas em dois níveis

**Decisão:** alerta de atenção em 70% e alerta de coleta em 90%. O alerta de 90% cria
automaticamente uma solicitação de coleta para a empresa.

# API e arquitetura do cOillect

Documentação técnica para quem quer entender, operar ou integrar com o cOillect: arquitetura,
modelo de dados, segurança, referência da API (REST e RPC), contrato do sensor IoT, firmware,
infraestrutura e limitações conhecidas.

> **Fonte da verdade é o código.** Este documento foi escrito a partir de
> `supabase/migrations/*.sql`, `app/src`, `firmware/`, `tools/`, `infra/azure` e
> `.github/workflows`. Onde os documentos anteriores (`docs/01` a `docs/09`) divergem do
> código, vale o código; as divergências estão listadas na
> [seção 15](#15-divergências-entre-código-e-documentação).
>
> Valores sensíveis aparecem como marcadores: `<SUPABASE_URL>`, `<ANON_KEY>`,
> `<ACCESS_TOKEN>`, `<CHAVE_DO_DISPOSITIVO>`. Nenhuma chave real está neste arquivo.

## Sumário

1. [Visão geral e arquitetura](#1-visão-geral-e-arquitetura)
2. [Decisão de design: regras de negócio no banco](#2-decisão-de-design-regras-de-negócio-no-banco)
3. [Autenticação e autorização](#3-autenticação-e-autorização)
4. [Modelo de dados](#4-modelo-de-dados)
5. [Matriz de acesso (RLS e privilégios de coluna)](#5-matriz-de-acesso-rls-e-privilégios-de-coluna)
6. [Referência da API REST (PostgREST)](#6-referência-da-api-rest-postgrest)
7. [Referência RPC (funções do banco)](#7-referência-rpc-funções-do-banco)
8. [Contrato IoT: `registrar_leitura` em detalhe](#8-contrato-iot-registrar_leitura-em-detalhe)
9. [Tempo real (Realtime)](#9-tempo-real-realtime)
10. [Regras de negócio e onde estão no código](#10-regras-de-negócio-e-onde-estão-no-código)
11. [Firmware do ESP32](#11-firmware-do-esp32)
12. [Infraestrutura e operação](#12-infraestrutura-e-operação)
13. [Como rodar e testar](#13-como-rodar-e-testar)
14. [Limitações conhecidas e trabalhos futuros](#14-limitações-conhecidas-e-trabalhos-futuros)
15. [Divergências entre código e documentação](#15-divergências-entre-código-e-documentação)

---

## 1. Visão geral e arquitetura

O cOillect monitora galões de óleo de cozinha usado instalados em condomínios e
estabelecimentos. Um ESP32 com sensor ultrassônico HC-SR04 na tampa mede a distância até a
superfície do óleo e envia essa distância para a nuvem. O banco calcula o nível, gera alertas
em 70% e 90% e, no segundo limite, abre sozinho um pedido de troca. A empresa coletora troca o
galão cheio por um vazio (o sensor vai junto), registra a reciclagem e devolve o galão ao
estoque depois de higienizado.

![Arquitetura do cOillect](diagramas/01_arquitetura.png)

<sub>Versão vetorial: [`diagramas/01_arquitetura.svg`](diagramas/01_arquitetura.svg). Pilha completa em
[`diagramas/08_stack_tecnologica.png`](diagramas/08_stack_tecnologica.png).</sub>

```mermaid
flowchart LR
  subgraph Cliente["Local do cliente"]
    esp["ESP32 + HC-SR04<br/>MicroPython"]
  end
  subgraph Supabase
    rest["PostgREST<br/>/rest/v1"]
    auth["Auth<br/>/auth/v1"]
    db[("PostgreSQL 17<br/>PL/pgSQL + RLS + pg_cron")]
    rt["Realtime<br/>WebSocket"]
  end
  subgraph Front["Front-end"]
    vercel["Vercel<br/>PWA React + Vite"]
    apk["APK Android<br/>TWA"]
  end
  subgraph Azure["Azure (Terraform)"]
    blob["Blob: backups"]
    table["Table: leituras"]
    web["Site estático espelho"]
    ai["App Insights + Log Analytics"]
  end
  gh["GitHub Actions"]

  esp -- "HTTPS POST rpc/registrar_leitura" --> rest
  rest --> db
  db -- "publicação supabase_realtime" --> rt
  vercel -- "login" --> auth
  vercel -- "consultas e RPC (JWT)" --> rest
  rt -- "postgres_changes" --> vercel
  apk -. "abre o PWA publicado" .-> vercel
  gh -- "backup diário (service role)" --> rest
  gh -- "grava JSON e entidades (SAS)" --> blob
  gh --> table
  gh -- "ping diário" --> rest
```

### 1.1 Componentes

| Componente | Tecnologia | Papel | Onde está |
|---|---|---|---|
| Sensor | ESP32, MicroPython, HC-SR04 | Mede distância (mediana de 7 amostras) e envia por HTTPS | `firmware/` |
| Banco e regras | Supabase PostgreSQL 17 | Tabelas, cálculo do nível, alertas, fluxo de pedidos, RLS, retenção (pg_cron) | `supabase/migrations/` |
| API REST | PostgREST (Supabase Data API) | Expõe tabelas (`/rest/v1/<tabela>`) e funções (`/rest/v1/rpc/<função>`) | gerado a partir do esquema `public` |
| Autenticação | Supabase Auth (GoTrue) | Cadastro, login por e-mail e senha, recuperação de senha, emissão de JWT | `supabase/config.toml` (`[auth]`) |
| Tempo real | Supabase Realtime | Envia mudanças de `galoes`, `alertas`, `solicitacoes`, `mensagens` e `leituras` ao app | publicação `supabase_realtime` |
| App | React 19, Vite 8, `vite-plugin-pwa`, `@supabase/supabase-js` 2, Leaflet | Interface dos perfis Cliente e Empresa | `app/` |
| Hospedagem do app | Vercel | Build de `app/` a cada push na `main` | configuração no painel da Vercel |
| App Android | Trusted Web Activity (Bubblewrap) | Empacota o PWA publicado como APK | `tools/publicar-apk.sh`, `tools/android/`, `app/public/.well-known/assetlinks.json` |
| Nuvem complementar | Azure (Terraform) | Backups, arquivo de telemetria, espelho do PWA, monitoramento | `infra/azure/` |
| Automação | GitHub Actions | Backup diário no Azure e ping anti-pausa do Supabase | `.github/workflows/` |

**Não há servidor de aplicação próprio nem Edge Functions.** O `supabase/config.toml` traz a
seção `[edge_runtime]` padrão do CLI, mas não existe `supabase/functions/`: toda regra de
negócio é PL/pgSQL.

### 1.2 Fluxo de dados: uma leitura do sensor

![Sequência de uma leitura IoT](diagramas/04_sequencia_iot.png)

1. O firmware faz 7 medições, descarta as inválidas e calcula a mediana (`firmware/main.py:61-72`).
2. Envia `POST <SUPABASE_URL>/rest/v1/rpc/registrar_leitura` com `{"chave", "distancia_cm"}`
   e o cabeçalho `apikey` (papel `anon`).
3. `registrar_leitura` (SECURITY DEFINER) valida faixa, chave e intervalo mínimo, calcula o
   nível com a calibração do galão, grava em `leituras`, atualiza `galoes.nivel_pct` e, se for a
   2ª leitura seguida acima de um limite, cria alerta e/ou pedido automático.
4. As mudanças entram na publicação `supabase_realtime`; o app recebe o evento já filtrado
   pela RLS do usuário e atualiza a tela.
5. A resposta JSON volta ao ESP32, que acende o LED fixo quando o nível chega a 90%.

Detalhes completos na [seção 8](#8-contrato-iot-registrar_leitura-em-detalhe).

### 1.3 Fluxo de negócio: solicitação → entrega → troca → reciclagem

![Jornada do galão](diagramas/02_jornada_do_galao.png)

| Etapa | Quem | Chamada | Efeito |
|---|---|---|---|
| Cadastro | Cliente | `auth.signUp` + `POST /rest/v1/locais` | Perfil `cliente` criado por trigger; local cadastrado |
| Pedir galão | Cliente | `rpc/solicitar` (`tipo = entrega`) | Solicitação `pendente` |
| Agendar | Empresa | `rpc/agendar_solicitacao` | `agendada`, com `agendada_para` |
| Entregar | Empresa | `rpc/concluir_entrega` (+ `PATCH dispositivos` para vincular o sensor) | Galão `estoque → instalado` no local |
| Encher | Sensor | `rpc/registrar_leitura` | Alertas 70% e 90%; pedido de coleta `automatica` em 90% |
| Trocar | Empresa | `rpc/concluir_coleta` | Cheio `→ reciclagem`, vazio `estoque → instalado`, sensor transferido, alertas resolvidos, `reciclagens` registrada |
| Desfazer (≤ 30 min) | Empresa | `rpc/desfazer_coleta` | Reverte a troca |
| Higienizar | Empresa | `rpc/liberar_galao` | `reciclagem → estoque` |

Estados da solicitação (funções vigentes):

```mermaid
stateDiagram-v2
  [*] --> pendente: solicitar() ou registrar_leitura() automática
  pendente --> agendada: agendar_solicitacao()
  agendada --> agendada: agendar_solicitacao() reagenda
  pendente --> concluida: concluir_entrega() ou concluir_coleta()
  agendada --> concluida: concluir_entrega() ou concluir_coleta()
  pendente --> cancelada: cancelar_solicitacao()
  agendada --> cancelada: cancelar_solicitacao()
  concluida --> pendente: desfazer_coleta() sem agendada_para
  concluida --> agendada: desfazer_coleta() com agendada_para
  concluida --> [*]
  cancelada --> [*]
```

Estados do galão (`status_galao`):

```mermaid
stateDiagram-v2
  [*] --> estoque: INSERT em galoes pela empresa
  estoque --> instalado: concluir_entrega() ou concluir_coleta() como galão novo
  instalado --> reciclagem: concluir_coleta() como galão cheio
  reciclagem --> estoque: liberar_galao()
  reciclagem --> instalado: desfazer_coleta() devolve o cheio
  instalado --> estoque: desfazer_coleta() recolhe o novo
```

A restrição `check ((status = 'instalado') = (local_id is not null))` em `galoes`
(`supabase/migrations/20261028150000_esquema_inicial.sql:60`) garante que só galão instalado tem local.

---

## 2. Decisão de design: regras de negócio no banco

Todas as regras (cálculo do nível, limites, confirmação, alertas, pedido automático, troca,
transferência do sensor, reciclagem, autoria, retenção) vivem em funções PL/pgSQL e em
políticas RLS. O app (`app/src/lib/regras.js:1` diz isso explicitamente) e o firmware só
apresentam dados e chamam a API.

**Por quê:**

- **Um único ponto de verdade.** ESP32, simulador (`tools/simulador`), teste de ponta a ponta
  (`tools/teste-fluxo.mjs`) e os dois perfis do app passam pelas mesmas funções. Não há como o
  app "esquecer" uma regra.
- **Atomicidade.** Uma troca altera 5 tabelas (`galoes` ×2, `dispositivos`, `alertas`,
  `reciclagens`, `solicitacoes`); dentro de uma função, tudo acontece numa transação, com
  `SELECT … FOR UPDATE` para serializar concorrência.
- **Segurança sem backend.** O navegador recebe só a chave pública; o que cada usuário pode ver
  e fazer é decidido pelo banco (RLS + `GRANT EXECUTE` + checagens dentro das funções).
- **Firmware burro e estável.** O sensor envia só a distância; recalibrar o galão ou mudar
  limites não exige regravar o ESP32.
- **Sem serviço extra.** Uma Edge Function foi considerada (`docs/01-decisoes.md`, D4), mas uma
  função no banco atende ao mesmo contrato HTTP sem mais um componente para publicar.

**Custos da decisão:** lógica em SQL é menos familiar, testes dependem de um banco real
(`tools/teste-fluxo.mjs` roda contra o projeto) e o versionamento exige disciplina: funções
são redefinidas com `create or replace` em migrations novas (nunca editar uma migration
aplicada). Por isso a [seção 7](#7-referência-rpc-funções-do-banco) indica qual migration
contém a **versão vigente** de cada função.

---

## 3. Autenticação e autorização

### 3.1 Papéis do Postgres e chaves de API

| Quem chama | Credencial | Papel no Postgres | Uso |
|---|---|---|---|
| ESP32, simulador, ping | cabeçalho `apikey: <ANON_KEY>` | `anon` | Só `registrar_leitura` e `ping` |
| App com usuário logado | `apikey: <ANON_KEY>` + `Authorization: Bearer <ACCESS_TOKEN>` | `authenticated` | Tabelas (com RLS) e RPC de negócio |
| Scripts administrativos (seed, backup, monitor) | chave `service_role` | `service_role` (ignora RLS) | Nunca no navegador nem no firmware |

O projeto usa a chave pública no formato novo do Supabase (`sb_publishable_…`, variável
`VITE_SUPABASE_PUBLISHABLE_KEY`), que cumpre o papel da antiga *anon key*. Ela pode ficar no
navegador e no firmware: sozinha, só dá acesso ao papel `anon`, que não lê nenhuma tabela
(todas as políticas são `to authenticated`) e só executa `registrar_leitura` e `ping`.

### 3.2 Supabase Auth e JWT

- Login por e-mail e senha (`supabase.auth.signInWithPassword`, `app/src/telas/Acesso.jsx:15`);
  cadastro com metadados `nome` e `telefone` (`Acesso.jsx:91`); recuperação de senha
  (`resetPasswordForEmail`, `updateUser`).
- O Auth emite um **access token JWT** (validade `jwt_expiry = 3600` s e rotação de refresh token
  em `supabase/config.toml`; senha mínima de 8 caracteres). O `supabase-js` renova a sessão
  sozinho.
- O PostgREST valida o JWT, troca para o papel `authenticated` e expõe o `sub` em `auth.uid()`.
- **O papel de negócio (cliente/empresa) não está no JWT.** Ele fica em `perfis.papel` e é
  consultado a cada requisição por `eh_empresa()`. Promover ou rebaixar uma conta vale na
  hora, sem novo login.

### 3.3 Papéis de negócio: cliente e empresa

| Item | Implementação |
|---|---|
| Enum | `papel_usuario as enum ('cliente', 'empresa')` (`20261028150000_esquema_inicial.sql:7`) |
| Criação do perfil | Trigger `ao_criar_usuario` (`after insert on auth.users`) chama `criar_perfil()`, que insere em `perfis` com `nome` = metadado `nome` (ou a parte do e-mail antes do `@`) e `telefone` (`esquema_inicial.sql:163-176`). O papel fica no padrão `cliente`. |
| Conta da empresa | Promovida manualmente (SQL com `service_role`, como faz `tools/seed/demo.mjs`). O usuário não consegue mudar o próprio papel: `revoke update on perfis` + `grant update (nome, telefone)` (`esquema_inicial.sql:433-434`). |
| `eh_empresa()` | `language sql stable security definer set search_path = public`; devolve `exists (select 1 from perfis where id = auth.uid() and papel = 'empresa')` (`esquema_inicial.sql:148-151`). Usada nas políticas RLS e nas funções. É SECURITY DEFINER para ler `perfis` sem cair na própria RLS de `perfis` (que também chama `eh_empresa()`), evitando recursão. Executável por `authenticated` via RPC. |
| `exigir_empresa()` | Lança `'Apenas a empresa pode executar esta ação.'` com `errcode = '42501'` se `eh_empresa()` for falso (`esquema_inicial.sql:153-160`). Chamada no início das funções exclusivas da empresa. Fora da API (`revoke execute … from authenticated, anon, public` em `20261028160000_ajustes_advisors.sql:4`). |

### 3.4 SECURITY DEFINER e `search_path`

Todas as funções de negócio são `security definer`: executam com os privilégios do dono
(`postgres`), por isso conseguem escrever em tabelas que o usuário não pode alterar
diretamente (ex.: `solicitacoes`, `leituras`). Para compensar:

- cada função fixa `set search_path = public` (e `public, extensions` em
  `gerar_chave_dispositivo`, que usa `gen_random_bytes` do pgcrypto), o que impede ataques de
  *search_path hijacking*;
- cada função faz a própria checagem de autorização (`exigir_empresa()`, dono do local via
  `auth.uid()`, ou hash da chave do dispositivo);
- `revoke execute on all functions in schema public from public, anon` e `grant execute`
  explícito só para quem precisa (`esquema_inicial.sql:420-425`; funções criadas depois têm
  `revoke`/`grant` próprios).

As políticas usam `(select auth.uid())` e `(select eh_empresa())` para o Postgres avaliar a
expressão uma vez por consulta, não por linha (ajuste do Supabase Advisors,
`20261028160000_ajustes_advisors.sql`).

### 3.5 Chave de dispositivo

| Aspecto | Valor |
|---|---|
| Geração | `gerar_chave_dispositivo(dispositivo uuid)`: `encode(gen_random_bytes(24), 'hex')` → **48 caracteres hexadecimais** (192 bits) |
| Armazenamento | Só o hash: `dispositivos.chave_hash = encode(sha256(convert_to(chave, 'UTF8')), 'hex')` (64 hex, `unique`) |
| Exibição | A chave em texto é devolvida **uma única vez** pela RPC; o app mostra e não guarda (`app/src/telas/Empresa.jsx:636`) |
| Rotação | Gerar de novo sobrescreve o hash: a chave anterior deixa de valer imediatamente |
| Leitura do hash | Bloqueada para `anon` e `authenticated` via API (scripts com `service_role`, como o backup, ainda leem a coluna): `revoke select on dispositivos` + `grant select (id, codigo, galao_id, ultimo_contato_em, criado_em)` (`20261029200000_cliente_ve_sensor.sql:4-5`). `select=*` em `dispositivos` falha; é preciso listar as colunas. |
| Validação | Dentro de `registrar_leitura`, comparando o SHA-256 da chave recebida com `chave_hash` |

---

## 4. Modelo de dados

![Modelo de dados](diagramas/03_modelo_de_dados.png)

PostgreSQL 17 (`supabase/config.toml`, `major_version = 17`), esquema `public`, 11 tabelas,
todas com RLS habilitada.

```mermaid
erDiagram
  PERFIS ||--o{ LOCAIS : "cliente_id"
  LOCAIS ||--o{ GALOES : "local_id"
  GALOES |o--o| DISPOSITIVOS : "galao_id"
  DISPOSITIVOS ||--o{ LEITURAS : "dispositivo_id"
  GALOES ||--o{ LEITURAS : "galao_id"
  LOCAIS |o--o{ LEITURAS : "local_id"
  GALOES ||--o{ LEITURAS_HORA : "galao_id"
  GALOES ||--o{ ALERTAS : "galao_id"
  LOCAIS ||--o{ ALERTAS : "local_id"
  LOCAIS ||--o{ SOLICITACOES : "local_id"
  GALOES |o--o{ SOLICITACOES : "galao_id e galao_entregue_id"
  PERFIS |o--o{ SOLICITACOES : "criado_por, agendado_por, concluido_por"
  SOLICITACOES ||--o| RECICLAGENS : "solicitacao_id"
  LOCAIS ||--o{ MENSAGENS : "local_id"
  PERFIS ||--o{ MENSAGENS : "autor_id"

  PERFIS {
    uuid id PK "FK auth.users"
    papel_usuario papel
    text nome
  }
  LOCAIS {
    uuid id PK
    uuid cliente_id FK
    tipo_local tipo
    numeric latitude
    numeric longitude
  }
  GALOES {
    uuid id PK
    text codigo UK
    status_galao status
    numeric nivel_pct
  }
  DISPOSITIVOS {
    uuid id PK
    text codigo UK
    text chave_hash UK
    uuid galao_id FK "unique"
  }
  LEITURAS {
    bigint id PK
    numeric distancia_cm
    numeric nivel_pct
    numeric litros
  }
  LEITURAS_HORA {
    uuid galao_id PK
    timestamptz hora PK
    numeric nivel_medio
  }
  ALERTAS {
    uuid id PK
    tipo_alerta tipo
    timestamptz resolvido_em
  }
  SOLICITACOES {
    uuid id PK
    tipo_solicitacao tipo
    status_solicitacao status
  }
  RECICLAGENS {
    uuid id PK
    uuid solicitacao_id FK "unique"
    numeric valor_total "gerada"
  }
  MENSAGENS {
    uuid id PK
    text texto
  }
  CONFIGURACOES {
    boolean id PK "linha única"
    numeric limite_atencao
    numeric limite_coleta
  }
```

### 4.1 Enums

| Enum | Valores |
|---|---|
| `papel_usuario` | `cliente`, `empresa` |
| `tipo_local` | `condominio`, `restaurante`, `lanchonete`, `outro` |
| `status_galao` | `estoque`, `instalado`, `reciclagem` |
| `tipo_alerta` | `atencao`, `coleta` |
| `tipo_solicitacao` | `entrega`, `coleta` |
| `origem_solicitacao` | `cliente`, `automatica` |
| `status_solicitacao` | `pendente`, `agendada`, `concluida`, `cancelada` |

### 4.2 Tabelas

Colunas `criado_em timestamptz not null default now()` existem em quase todas e foram omitidas
quando não há nada a acrescentar.

#### `perfis` — um registro por usuário do Auth

| Coluna | Tipo | Regras |
|---|---|---|
| `id` | uuid | PK, FK `auth.users` `on delete cascade` |
| `papel` | `papel_usuario` | `not null default 'cliente'` |
| `nome` | text | `not null` |
| `telefone` | text | |

#### `locais` — condomínio ou estabelecimento

| Coluna | Tipo | Regras |
|---|---|---|
| `id` | uuid | PK |
| `cliente_id` | uuid | FK `perfis` `on delete cascade`, `not null`, indexada |
| `tipo` | `tipo_local` | `not null` |
| `nome`, `logradouro`, `cidade` | text | `not null` |
| `uf` | char(2) | `not null` |
| `cep`, `numero`, `complemento`, `bairro`, `observacoes` | text | |
| `latitude`, `longitude` | numeric(9,6) | faixas −90..90 e −180..180; `locais_coordenadas_juntas`: ambas nulas ou ambas preenchidas (`20261106180000_locais_coordenadas.sql`) |

#### `galoes` — galão físico e sua calibração

| Coluna | Tipo | Regras |
|---|---|---|
| `id` | uuid | PK |
| `codigo` | text | `unique` (ex.: `G-001`) |
| `capacidade_litros` | numeric(6,1) | `default 50`, `> 0` |
| `distancia_vazio_cm` | numeric(6,1) | `default 40` (sensor → fundo) |
| `distancia_cheio_cm` | numeric(6,1) | `default 5` (sensor → óleo no limite cheio); `check (distancia_vazio_cm > distancia_cheio_cm)` |
| `status` | `status_galao` | `default 'estoque'`; `check ((status = 'instalado') = (local_id is not null))` |
| `local_id` | uuid | FK `locais` `on delete set null`, indexada |
| `nivel_pct` | numeric(5,1) | `default 0`; último nível calculado |
| `ultima_leitura_em`, `instalado_em` | timestamptz | |

#### `dispositivos` — sensor ESP32

| Coluna | Tipo | Regras |
|---|---|---|
| `id` | uuid | PK |
| `codigo` | text | `unique` (ex.: `ESP32-01`) |
| `chave_hash` | text | `unique`; SHA-256 hex; **não legível por `anon`/`authenticated`** |
| `galao_id` | uuid | FK `galoes` `on delete set null`, **`unique`** (no máximo um sensor por galão) |
| `ultimo_contato_em` | timestamptz | atualizado a cada leitura aceita |

#### `leituras` — histórico de medições

| Coluna | Tipo | Regras |
|---|---|---|
| `id` | bigint | `generated always as identity`, PK |
| `dispositivo_id` | uuid | FK `dispositivos` `on delete cascade` |
| `galao_id` | uuid | FK `galoes` `on delete cascade` |
| `local_id` | uuid | FK `locais` `on delete set null` — local no momento da leitura, para o histórico do cliente atravessar as trocas (`20261029180000_ajustes_prototipo.sql:7-13`) |
| `distancia_cm` | numeric(6,1) | |
| `nivel_pct` | numeric(5,1) | |
| `litros` | numeric(6,1) | |

Índices: `(galao_id, criado_em desc)` e `(local_id, criado_em desc)`.

#### `leituras_hora` — resumo por hora das leituras antigas

| Coluna | Tipo | Regras |
|---|---|---|
| `galao_id` | uuid | PK composta com `hora`; FK `galoes` `on delete cascade` |
| `hora` | timestamptz | início da hora (`date_trunc('hour', …)`) |
| `local_id` | uuid | FK `locais` `on delete set null` |
| `nivel_medio`, `nivel_max` | numeric(5,1) | |
| `leituras` | integer | quantidade de leituras agregadas |

Preenchida por `compactar_leituras()` (`20261030120000_robustez.sql:239-279`).

#### `alertas`

| Coluna | Tipo | Regras |
|---|---|---|
| `id` | uuid | PK |
| `galao_id` | uuid | FK `galoes` `on delete cascade` |
| `local_id` | uuid | FK `locais` `on delete cascade` |
| `tipo` | `tipo_alerta` | |
| `nivel_pct` | numeric(5,1) | nível que disparou o alerta |
| `lido_em` | timestamptz | único campo alterável pelo app |
| `resolvido_em` | timestamptz | preenchido na troca |

Índice único parcial `alertas_aberto_unico (galao_id, tipo) where resolvido_em is null`: no
máximo **um alerta aberto por tipo e galão**.

#### `solicitacoes` — pedidos de entrega e coleta

| Coluna | Tipo | Regras |
|---|---|---|
| `id` | uuid | PK |
| `local_id` | uuid | FK `locais` `on delete cascade`, `not null` |
| `galao_id` | uuid | FK `galoes` `on delete set null`; galão a coletar; `check (tipo = 'entrega' or galao_id is not null)` |
| `tipo` | `tipo_solicitacao` | |
| `origem` | `origem_solicitacao` | `default 'cliente'` |
| `status` | `status_solicitacao` | `default 'pendente'` |
| `agendada_para` | timestamptz | |
| `observacoes` | text | |
| `galao_entregue_id` | uuid | FK `galoes`; galão instalado na entrega ou na troca |
| `litros_coletados` | numeric(6,1) | |
| `criado_por` | uuid | FK `perfis`; nulo em pedidos automáticos |
| `concluida_em` | timestamptz | |
| `cancelado_por` | `papel_usuario` | papel de quem cancelou (`20261029180000_ajustes_prototipo.sql:77`) |
| `cancelada_em` | timestamptz | |
| `agendado_por`, `concluido_por`, `cancelado_por_usuario` | uuid | FK `perfis`; autoria (`20261030120000_robustez.sql:93-96`) |

Índices únicos parciais:

- `solicitacao_entrega_aberta (local_id) where tipo = 'entrega' and status in ('pendente','agendada')` — uma entrega em aberto por local;
- `solicitacao_coleta_aberta (galao_id) where tipo = 'coleta' and status in ('pendente','agendada')` — uma coleta em aberto por galão.

#### `reciclagens`

| Coluna | Tipo | Regras |
|---|---|---|
| `id` | uuid | PK |
| `solicitacao_id` | uuid | FK `solicitacoes` `on delete cascade`, `unique` |
| `galao_id` | uuid | FK `galoes` `on delete set null` |
| `local_id` | uuid | FK `locais` `on delete set null` |
| `litros` | numeric(6,1) | `not null` |
| `valor_litro` | numeric(6,2) | copiado de `configuracoes` no momento da troca |
| `valor_total` | numeric(10,2) | `generated always as (round(litros * valor_litro, 2)) stored` |

#### `mensagens` — "Falar com a cOillect" (`20261029190000_mensagens.sql`)

| Coluna | Tipo | Regras |
|---|---|---|
| `id` | uuid | PK |
| `local_id` | uuid | FK `locais` `on delete cascade` |
| `autor_id` | uuid | `default auth.uid()`, FK `perfis` |
| `texto` | text | `check (length(btrim(texto)) between 1 and 2000)` |
| `lida_em` | timestamptz | marcado pela empresa |

#### `configuracoes` — parâmetros (linha única)

| Coluna | Tipo | Padrão | Regras |
|---|---|---|---|
| `id` | boolean | `true` | PK, `check (id)` → só pode existir uma linha |
| `limite_atencao` | numeric(5,1) | 70 | `check (limite_atencao < limite_coleta)` |
| `limite_coleta` | numeric(5,1) | 90 | |
| `valor_litro` | numeric(6,2) | 2.00 | R$ por litro |
| `intervalo_minimo_s` | numeric(4,1) | **4** | `between 0 and 60` (`20261030120000_robustez.sql:6-7`) |

> O valor de `intervalo_minimo_s` é **dado**, não esquema: a migration cria com 4 s, mas a
> empresa pode alterá-lo com `PATCH /rest/v1/configuracoes`. `docs/06-contrato-iot.md` registra
> que em produção ele foi reduzido para 1 s em 06/11; isso não está em nenhuma migration.

### 4.3 Objetos auxiliares

| Objeto | Definição |
|---|---|
| Trigger `ao_criar_usuario` | `after insert on auth.users` → `criar_perfil()` |
| Job pg_cron `coillect-compactar-leituras` | `'30 6 * * *'` (06:30 UTC = 03:30 em Brasília) → `select public.compactar_leituras(90)` |
| Publicação `supabase_realtime` | `galoes`, `alertas`, `solicitacoes`, `leituras`, `mensagens` |

---

## 5. Matriz de acesso (RLS e privilégios de coluna)

Todas as políticas são `to authenticated`. O papel `anon` não tem política em nenhuma tabela:
um `GET` sem login devolve `[]` (HTTP 200), como verifica `tools/teste-fluxo.mjs:120-122`.
**Nenhuma tabela tem política de DELETE**: nada é apagado pela API (um `DELETE` não afeta linhas).

Legenda: "seu local" = `local_id in (select id from locais where cliente_id = auth.uid())`.

| Tabela | SELECT | INSERT | UPDATE | Privilégio de coluna |
|---|---|---|---|---|
| `perfis` | o próprio; empresa: todos | — (só o trigger) | o próprio | UPDATE só `nome`, `telefone` |
| `locais` | cliente: os seus; empresa: todos | `cliente_id = auth.uid()` | cliente: os seus; empresa: todos | — |
| `galoes` | cliente: instalados no seu local; empresa: todos | empresa | empresa | — |
| `dispositivos` | cliente: os dos galões do seu local; empresa: todos | empresa | empresa | SELECT só `id, codigo, galao_id, ultimo_contato_em, criado_em` (nunca `chave_hash`). A restrição de coluna vale só para o SELECT: a empresa pode fazer UPDATE direto em `chave_hash` |
| `leituras` | cliente: `local_id` do seu local; empresa: todas | — (só `registrar_leitura`) | — | — |
| `leituras_hora` | cliente: seu local; empresa: todas | — (só `compactar_leituras`) | — | — |
| `alertas` | cliente: seu local; empresa: todos | — (só `registrar_leitura`) | cliente: seu local; empresa: todos | UPDATE só `lido_em` |
| `solicitacoes` | cliente: seu local; empresa: todas | — (só RPC) | — (só RPC) | — |
| `reciclagens` | cliente: seu local; empresa: todas | — (só `concluir_coleta`) | — | — |
| `mensagens` | cliente: seu local; empresa: todas | cliente, com `autor_id = auth.uid()` e local seu | empresa | UPDATE só `lida_em` |
| `configuracoes` | todos os autenticados | — | empresa | — |

Nomes das políticas (para conferência no SQL): `"perfil: ler o próprio ou empresa"`,
`"perfil: editar o próprio"`, `"local: cliente lê os seus, empresa lê todos"`,
`"local: cliente cadastra"`, `"local: cliente ou empresa edita"`,
`"galão: cliente lê os do seu local, empresa lê todos"`, `"galão: empresa cadastra"`,
`"galão: empresa edita"`, `"dispositivo: empresa lê"`,
`"dispositivo: cliente lê os dos seus galões"`, `"dispositivo: empresa cadastra"`,
`"dispositivo: empresa edita"`, `"leitura: cliente lê as do seu local, empresa lê todas"`,
`"leitura por hora: cliente lê as do seu local, empresa lê todas"`,
`"alerta: cliente lê os seus, empresa lê todos"`, `"alerta: marcar como lido"`,
`"solicitação: cliente lê as suas, empresa lê todas"`,
`"reciclagem: cliente lê as suas, empresa lê todas"`,
`"mensagem: cliente lê as do seu local, empresa lê todas"`,
`"mensagem: cliente envia pelo seu local"`, `"mensagem: empresa marca como lida"`,
`"configuração: todos leem"`, `"configuração: empresa edita"`.

Consequências práticas:

- Depois da troca, o galão cheio sai da visão do cliente (fica sem `local_id`), mas o
  histórico continua visível porque `leituras.local_id` e `reciclagens.local_id` guardam o local.
- A empresa pode alterar `galoes` diretamente (o app usa isso para cadastrar e calibrar).
  Mudanças de `status` devem passar pelas funções; a restrição `status`/`local_id` é a única
  proteção no banco contra um `PATCH` inconsistente.
- `mensagens` é um canal de mão única (cliente → empresa); a empresa não tem política de INSERT.

### Funções executáveis por papel

| Função | `anon` | `authenticated` | Checagem interna |
|---|---|---|---|
| `registrar_leitura(text, numeric)` | sim | sim | hash da chave |
| `ping()` | sim | sim | — |
| `eh_empresa()` | — | sim | — |
| `solicitar(uuid, tipo_solicitacao, uuid, text)` | — | sim | dono do local |
| `cancelar_solicitacao(uuid)` | — | sim | empresa ou dono do local |
| `agendar_solicitacao(uuid, timestamptz)` | — | sim | `exigir_empresa()` |
| `concluir_entrega(uuid, uuid)` | — | sim | `exigir_empresa()` |
| `concluir_coleta(uuid, uuid, numeric)` | — | sim | `exigir_empresa()` |
| `desfazer_coleta(uuid)` | — | sim | `exigir_empresa()` |
| `liberar_galao(uuid)` | — | sim | `exigir_empresa()` |
| `gerar_chave_dispositivo(uuid)` | — | sim | `exigir_empresa()` |
| `compactar_leituras(integer)` | — | — | só pg_cron / `service_role` |
| `exigir_empresa()`, `criar_perfil()` | — | — | internas |

---

## 6. Referência da API REST (PostgREST)

### 6.1 Convenções

| Item | Valor |
|---|---|
| Base URL REST | `<SUPABASE_URL>/rest/v1` |
| Base URL Auth | `<SUPABASE_URL>/auth/v1` |
| Cabeçalho obrigatório | `apikey: <ANON_KEY>` |
| Usuário logado | `Authorization: Bearer <ACCESS_TOKEN>` (JWT do Auth) |
| Corpo | `Content-Type: application/json` |
| Filtros | sintaxe PostgREST: `?coluna=eq.valor`, `in.(a,b)`, `gte.`, `is.null`, `order=col.desc`, `limit=` |
| Objeto único | `Accept: application/vnd.pgrst.object+json` (equivale ao `.single()` do supabase-js) |
| Retornar a linha gravada | `Prefer: return=representation` (equivale ao `.select()` após `insert`/`update`) |
| Limite de linhas | `max_rows = 1000` no `supabase/config.toml` (ver [limitações](#14-limitações-conhecidas-e-trabalhos-futuros)) |

O app usa um único cliente `createClient(VITE_SUPABASE_URL, VITE_SUPABASE_PUBLISHABLE_KEY)`
(`app/src/lib/supabase.js:10`) e o helper `rpc(nome, args)`, que transforma o erro do banco
em `Error` com a mensagem original (`supabase.js:13-17`).

### 6.2 Autenticação

```bash
# Login (devolve access_token, refresh_token, expires_in, user)
curl -X POST "<SUPABASE_URL>/auth/v1/token?grant_type=password" \
  -H "apikey: <ANON_KEY>" -H "Content-Type: application/json" \
  -d '{"email":"<EMAIL>","password":"<SENHA>"}'

# Cadastro: nome e telefone vão para raw_user_meta_data e o trigger cria o perfil "cliente"
curl -X POST "<SUPABASE_URL>/auth/v1/signup" \
  -H "apikey: <ANON_KEY>" -H "Content-Type: application/json" \
  -d '{"email":"<EMAIL>","password":"<SENHA>","data":{"nome":"Maria","telefone":"(11) 90000-0000"}}'
```

```js
await supabase.auth.signInWithPassword({ email, password });
await supabase.auth.signUp({ email, password, options: { data: { nome, telefone } } });
const { data: perfil } = await supabase.from('perfis').select('*').eq('id', sessao.user.id).single(); // App.jsx:57
```

### 6.3 Consultas que o app faz

Carga inicial (`app/src/lib/dados.jsx:9-18`), todas filtradas pela RLS do usuário:

| Chave | supabase-js | Equivalente HTTP |
|---|---|---|
| locais | `.from('locais').select('*, cliente:perfis(nome, telefone)').order('nome')` | `GET /locais?select=*,cliente:perfis(nome,telefone)&order=nome` |
| galões | `.from('galoes').select('*').order('codigo')` | `GET /galoes?select=*&order=codigo` |
| sensores | `.from('dispositivos').select('id, codigo, galao_id, ultimo_contato_em, criado_em').order('codigo')` | `GET /dispositivos?select=id,codigo,galao_id,ultimo_contato_em,criado_em&order=codigo` |
| pedidos | `.from('solicitacoes').select('*').order('criado_em', {ascending:false}).limit(300)` | `GET /solicitacoes?select=*&order=criado_em.desc&limit=300` |
| alertas | `… .limit(200)` | `GET /alertas?select=*&order=criado_em.desc&limit=200` |
| reciclagens | `… .limit(300)` | `GET /reciclagens?select=*&order=criado_em.desc&limit=300` |
| mensagens | `… .limit(100)` | `GET /mensagens?select=*&order=criado_em.desc&limit=100` |
| configurações | `.from('configuracoes').select('*').single()` | `GET /configuracoes?select=*` + `Accept: application/vnd.pgrst.object+json` |

Exemplo:

```bash
curl "<SUPABASE_URL>/rest/v1/galoes?select=*&order=codigo" \
  -H "apikey: <ANON_KEY>" -H "Authorization: Bearer <ACCESS_TOKEN>"
```

```json
[
  {
    "id": "6f1c…", "codigo": "G-001", "capacidade_litros": 50.0,
    "distancia_vazio_cm": 40.0, "distancia_cheio_cm": 5.0, "status": "instalado",
    "local_id": "a3b2…", "nivel_pct": 71.4, "ultima_leitura_em": "2026-11-28T14:02:11.52+00:00",
    "instalado_em": "2026-11-20T12:00:00+00:00", "criado_em": "2026-11-01T10:00:00+00:00"
  }
]
```

Outras leituras pontuais:

| Uso | Chamada | Arquivo |
|---|---|---|
| Histórico do cliente (10 dias) | `.from('leituras').select('nivel_pct, criado_em').eq('local_id', id).gte('criado_em', desde).order('criado_em').limit(2000)` | `app/src/telas/Cliente.jsx:278` |
| Última medição (calibração) | `.from('leituras').select('distancia_cm, criado_em').eq('galao_id', id).order('criado_em', {ascending:false}).limit(1)` | `app/src/telas/Empresa.jsx:490` |

### 6.4 Escritas diretas em tabelas que o app faz

| Ação | Perfil | supabase-js | Arquivo |
|---|---|---|---|
| Cadastrar local | Cliente | `.from('locais').insert({...f, cliente_id}).select('id').single()` e depois `.update({latitude, longitude})` com coordenadas do Nominatim | `Acesso.jsx:124-128`, `lib/geo.js` |
| Marcar alertas como lidos | Cliente | `.from('alertas').update({ lido_em }).in('id', ids)` | `Cliente.jsx:27` |
| Enviar mensagem | Cliente | `.from('mensagens').insert({ local_id, texto })` | `Comuns.jsx:40` |
| Marcar mensagem como lida | Empresa | `.from('mensagens').update({ lida_em }).eq('id', id)` | `Empresa.jsx:128` |
| Cadastrar galão | Empresa | `.from('galoes').insert({ codigo, capacidade_litros })` | `Empresa.jsx:552` |
| Calibrar galão | Empresa | `.from('galoes').update({ capacidade_litros, distancia_vazio_cm, distancia_cheio_cm }).eq('id', id)` | `Empresa.jsx:512` |
| Cadastrar sensor | Empresa | `.from('dispositivos').insert({ codigo })` | `Empresa.jsx:578` |
| Vincular / desvincular sensor | Empresa | `.from('dispositivos').update({ galao_id }).eq('id', id)` | `Empresa.jsx:331`, `Empresa.jsx:613` |
| Ajustes | Empresa | `.from('configuracoes').update({ limite_atencao, limite_coleta, valor_litro }).eq('id', true)` | `Empresa.jsx:670` |

Exemplos HTTP:

```bash
# Cliente marca alertas como lidos (só a coluna lido_em é permitida)
curl -X PATCH "<SUPABASE_URL>/rest/v1/alertas?id=in.(<ID1>,<ID2>)" \
  -H "apikey: <ANON_KEY>" -H "Authorization: Bearer <ACCESS_TOKEN>" \
  -H "Content-Type: application/json" -d '{"lido_em":"2026-11-28T14:05:00Z"}'
# → 204 No Content

# Cliente envia mensagem (autor_id é preenchido por default auth.uid())
curl -X POST "<SUPABASE_URL>/rest/v1/mensagens" \
  -H "apikey: <ANON_KEY>" -H "Authorization: Bearer <ACCESS_TOKEN>" \
  -H "Content-Type: application/json" -d '{"local_id":"<LOCAL_ID>","texto":"Podem passar amanhã?"}'
# → 201 Created

# Empresa calibra um galão
curl -X PATCH "<SUPABASE_URL>/rest/v1/galoes?id=eq.<GALAO_ID>" \
  -H "apikey: <ANON_KEY>" -H "Authorization: Bearer <ACCESS_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"capacidade_litros":7,"distancia_vazio_cm":18,"distancia_cheio_cm":3}'
```

Erros típicos de escrita direta:

| Situação | HTTP | `code` |
|---|---|---|
| Alterar coluna sem privilégio (ex.: `PATCH perfis` com `papel`) | 403 (401 sem login) | `42501` (`permission denied for table …`) |
| INSERT que viola a política (ex.: local de outro cliente, cliente inserindo galão) | 403 | `42501` (`new row violates row-level security policy …`) |
| `select=*` em `dispositivos` | 403 | `42501` |
| Violação de `check`/`unique` | 400 / 409 | `23514` / `23505` |
| UPDATE em linhas que a RLS esconde | 204, nenhuma linha alterada | — |

---

## 7. Referência RPC (funções do banco)

Todas as funções expostas são chamadas com `POST <SUPABASE_URL>/rest/v1/rpc/<nome>` e corpo
JSON com **argumentos nomeados** (os nomes dos parâmetros SQL). No supabase-js:
`supabase.rpc('<nome>', { ...args })`.

**Formato do retorno no PostgREST:** função que devolve uma linha de tabela
(`returns solicitacoes`, `returns galoes`) responde um **objeto JSON** com todas as colunas;
`returns json` responde o objeto montado; `returns text`/`timestamptz` responde uma string
JSON; `returns boolean`/`integer` responde o valor puro.

**Formato do erro** (todas as funções):

```json
{ "code": "P0001", "details": null, "hint": null, "message": "Solicitação não pode ser agendada." }
```

**SQLSTATE → HTTP** (tabela do PostgREST):

| SQLSTATE | Origem no cOillect | HTTP |
|---|---|---|
| `P0001` | `raise exception '…'` sem `errcode` (padrão) | 400 |
| `42501` | `exigir_empresa()`, `solicitar()` (local de outro), falta de `GRANT EXECUTE` | 403 com JWT, 401 sem JWT |
| `28000` | chave de dispositivo inválida | 403 |
| `22003` | distância fora da faixa | 400 |
| `PGRST202` | função inexistente ou parâmetros com nomes errados/ausentes | 404 |
| `23502`, `23514` | violação de `not null`/`check` | 400 |

### 7.1 Versão vigente de cada função

| Função | Criada em | Versão vigente em |
|---|---|---|
| `registrar_leitura(chave text, distancia_cm numeric)` | `20261028150000_esquema_inicial.sql` | **`20261030120000_robustez.sql:16-88`** (3ª versão) |
| `gerar_chave_dispositivo(dispositivo uuid)` | `esquema_inicial.sql:243-257` | mesma |
| `solicitar(local uuid, tipo tipo_solicitacao, galao uuid, observacoes text)` | `esquema_inicial.sql:264-285` | mesma |
| `agendar_solicitacao(solicitacao uuid, data timestamptz)` | `esquema_inicial.sql` | **`robustez.sql:98-113`** |
| `cancelar_solicitacao(solicitacao uuid)` | `esquema_inicial.sql` | **`robustez.sql:115-133`** (3ª versão) |
| `concluir_entrega(solicitacao uuid, galao uuid)` | `esquema_inicial.sql` | **`robustez.sql:135-159`** |
| `concluir_coleta(solicitacao uuid, galao_novo uuid, litros numeric default null)` | assinatura de 2 parâmetros no esquema inicial, **removida** (`drop function concluir_coleta(uuid, uuid)`) em `20261029180000_ajustes_prototipo.sql:102` | **`robustez.sql:161-202`** |
| `desfazer_coleta(solicitacao uuid)` | `ajustes_prototipo.sql:150-180` | **`robustez.sql:204-234`** |
| `liberar_galao(galao uuid)` | `esquema_inicial.sql:389-403` | mesma |
| `eh_empresa()` | `esquema_inicial.sql:148-151` | mesma |
| `compactar_leituras(dias integer default 90)` | `robustez.sql:254-276` | mesma |
| `ping()` | `20261030130000_ping.sql` | mesma |

### 7.2 `registrar_leitura`

Contrato completo na [seção 8](#8-contrato-iot-registrar_leitura-em-detalhe).

| Item | Valor |
|---|---|
| Quem chama | `anon` e `authenticated` (ESP32 e simulador usam só `apikey`) |
| Parâmetros | `chave text`, `distancia_cm numeric` |
| Retorno | `json` |

### 7.3 `solicitar`

Cliente pede a entrega de um galão ou a coleta antecipada de um galão instalado no seu local.

| Item | Valor |
|---|---|
| Quem chama | `authenticated`, desde que seja **dono do local** (`locais.cliente_id = auth.uid()`), inclusive se o papel for `empresa`; a função não verifica o papel |
| Parâmetros | `local uuid`, `tipo tipo_solicitacao` (`entrega` \| `coleta`), `galao uuid default null` (obrigatório para `coleta`, ignorado em `entrega`), `observacoes text default null` |
| Retorno | linha de `solicitacoes` |
| Efeitos | `INSERT solicitacoes` com `origem = 'cliente'`, `status = 'pendente'`, `criado_por = auth.uid()` |

| Erro | SQLSTATE | HTTP |
|---|---|---|
| `Local não pertence ao usuário.` | 42501 | 403 |
| `Galão não está instalado neste local.` (coleta com galão ausente, de outro local ou não instalado) | P0001 | 400 |
| `Já existe uma solicitação em aberto para este pedido.` (capturado de `unique_violation` nos índices `solicitacao_entrega_aberta`/`solicitacao_coleta_aberta`; inclui coleta automática já aberta) | P0001 | 400 |

```bash
curl -X POST "<SUPABASE_URL>/rest/v1/rpc/solicitar" \
  -H "apikey: <ANON_KEY>" -H "Authorization: Bearer <ACCESS_TOKEN>" -H "Content-Type: application/json" \
  -d '{"local":"<LOCAL_ID>","tipo":"entrega","galao":null,"observacoes":"Portaria, falar com o zelador"}'
```

```json
{
  "id": "0c9e…", "local_id": "<LOCAL_ID>", "galao_id": null, "tipo": "entrega", "origem": "cliente",
  "status": "pendente", "agendada_para": null, "observacoes": "Portaria, falar com o zelador",
  "galao_entregue_id": null, "litros_coletados": null, "criado_por": "<USUARIO_ID>",
  "criado_em": "2026-11-28T14:10:00+00:00", "concluida_em": null, "cancelado_por": null,
  "cancelada_em": null, "agendado_por": null, "concluido_por": null, "cancelado_por_usuario": null
}
```

```js
await rpc('solicitar', { local: local.id, tipo: 'coleta', galao: galao.id, observacoes: null }); // Cliente.jsx:201
```

### 7.4 `agendar_solicitacao`

| Item | Valor |
|---|---|
| Quem chama | empresa (`exigir_empresa()`) |
| Parâmetros | `solicitacao uuid`, `data timestamptz` |
| Retorno | linha de `solicitacoes` |
| Efeitos | `status = 'agendada'`, `agendada_para = data`, `agendado_por = auth.uid()`. Aceita `pendente` ou `agendada` (reagendar). Não valida se a data é futura. |

| Erro | SQLSTATE | HTTP |
|---|---|---|
| `Apenas a empresa pode executar esta ação.` | 42501 | 403 |
| `Solicitação não pode ser agendada.` (inexistente, concluída ou cancelada) | P0001 | 400 |

```bash
curl -X POST "<SUPABASE_URL>/rest/v1/rpc/agendar_solicitacao" \
  -H "apikey: <ANON_KEY>" -H "Authorization: Bearer <ACCESS_TOKEN>" -H "Content-Type: application/json" \
  -d '{"solicitacao":"<SOLICITACAO_ID>","data":"2026-11-29T13:00:00Z"}'
# → 200 {"id": "<SOLICITACAO_ID>", "status": "agendada", "agendada_para": "2026-11-29T13:00:00+00:00", "agendado_por": "<USUARIO_ID>", …}
```

### 7.5 `cancelar_solicitacao`

| Item | Valor |
|---|---|
| Quem chama | empresa (qualquer pedido) ou cliente dono do local |
| Parâmetros | `solicitacao uuid` |
| Retorno | linha de `solicitacoes` |
| Efeitos | `status = 'cancelada'`, `cancelada_em = now()`, `cancelado_por` = papel de quem cancelou (`cliente`/`empresa`), `cancelado_por_usuario = auth.uid()`. O app do cliente mostra um aviso quando `cancelado_por = 'empresa'` (`Cliente.jsx:20-22`). Não mexe em galões nem em alertas. |

| Erro | SQLSTATE | HTTP |
|---|---|---|
| `Solicitação não pode ser cancelada.` (inexistente, já encerrada ou de outro cliente) | P0001 | 400 |

```js
await rpc('cancelar_solicitacao', { solicitacao: pedido.id }); // Comuns.jsx:16
```

### 7.6 `concluir_entrega`

| Item | Valor |
|---|---|
| Quem chama | empresa |
| Parâmetros | `solicitacao uuid` (tipo `entrega`, `pendente`/`agendada`), `galao uuid` (em `estoque`) |
| Retorno | linha de `solicitacoes` |
| Efeitos | Trava a solicitação (`for update`); galão → `status = 'instalado'`, `local_id` do pedido, `nivel_pct = 0`, `instalado_em = now()`; pedido → `concluida`, `concluida_em`, `galao_entregue_id`, `concluido_por`. **Não vincula sensor**: o app faz um `PATCH dispositivos` separado logo depois (`Empresa.jsx:329-333`). |

| Erro | SQLSTATE | HTTP |
|---|---|---|
| `Apenas a empresa pode executar esta ação.` | 42501 | 403 |
| `Solicitação de entrega não encontrada ou já encerrada.` | P0001 | 400 |
| `Galão indisponível no estoque.` | P0001 | 400 |

```bash
curl -X POST "<SUPABASE_URL>/rest/v1/rpc/concluir_entrega" \
  -H "apikey: <ANON_KEY>" -H "Authorization: Bearer <ACCESS_TOKEN>" -H "Content-Type: application/json" \
  -d '{"solicitacao":"<SOLICITACAO_ID>","galao":"<GALAO_ID>"}'
```

### 7.7 `concluir_coleta` (troca)

| Item | Valor |
|---|---|
| Quem chama | empresa |
| Parâmetros | `solicitacao uuid` (tipo `coleta`, `pendente`/`agendada`), `galao_novo uuid` (em `estoque`), `litros numeric default null` |
| Retorno | linha de `solicitacoes` |

Efeitos, em uma transação:

1. Trava a solicitação e o galão antigo (`for update`).
2. Volume: `coalesce(round(litros, 1), round(capacidade_litros * nivel_pct / 100, 1))` — o valor
   informado pela equipe tem prioridade sobre a estimativa do sensor.
3. Galão antigo → `reciclagem`, `local_id = null`, `instalado_em = null`.
4. Galão novo → `instalado` no local, `nivel_pct = 0`, `instalado_em = now()`.
5. `UPDATE dispositivos set galao_id = galao_novo where galao_id = antigo` (sensor transferido).
6. Alertas abertos do galão antigo → `resolvido_em = now()`.
7. `INSERT reciclagens` com `litros` e `valor_litro` atual de `configuracoes` (`valor_total` é calculado).
8. Pedido → `concluida`, `concluida_em`, `galao_entregue_id`, `litros_coletados`, `concluido_por`.

| Erro | SQLSTATE | HTTP |
|---|---|---|
| `Apenas a empresa pode executar esta ação.` | 42501 | 403 |
| `Solicitação de coleta não encontrada ou já encerrada.` | P0001 | 400 |
| `Informe um volume entre 0,1 e % L.` (o `%` é substituído pela capacidade, ex.: `… entre 0,1 e 50.0 L.`) — volume, **após arredondar para uma casa decimal**, ≤ 0 ou acima da capacidade | P0001 | 400 |
| `Galão novo indisponível no estoque.` | P0001 | 400 |

```bash
curl -X POST "<SUPABASE_URL>/rest/v1/rpc/concluir_coleta" \
  -H "apikey: <ANON_KEY>" -H "Authorization: Bearer <ACCESS_TOKEN>" -H "Content-Type: application/json" \
  -d '{"solicitacao":"<SOLICITACAO_ID>","galao_novo":"<GALAO_VAZIO_ID>","litros":45.5}'
# → 200 {"status":"concluida","litros_coletados":45.5,"galao_entregue_id":"<GALAO_VAZIO_ID>", …}
```

Com `valor_litro = 2.00`, a reciclagem criada terá `valor_total = 91.00` (verificado em
`tools/teste-fluxo.mjs:145-152`).

### 7.8 `desfazer_coleta`

Desfaz uma troca concluída há no máximo 30 minutos.

| Item | Valor |
|---|---|
| Quem chama | empresa |
| Parâmetros | `solicitacao uuid` (tipo `coleta`, `concluida`) |
| Retorno | linha de `solicitacoes` |
| Efeitos | Galão novo → `estoque`, `local_id = null`, `nivel_pct = 0`; galão antigo → `instalado` no local (mantém o `nivel_pct` que tinha); sensor volta ao galão antigo; alertas do galão antigo resolvidos a partir de `concluida_em` são reabertos (`resolvido_em = null`); `DELETE reciclagens` da solicitação; pedido volta a `agendada` (se tinha `agendada_para`) ou `pendente`, limpando `concluida_em`, `galao_entregue_id`, `litros_coletados`, `concluido_por`. |

| Erro | SQLSTATE | HTTP |
|---|---|---|
| `Apenas a empresa pode executar esta ação.` | 42501 | 403 |
| `Troca não encontrada.` | P0001 | 400 |
| `Só é possível desfazer uma troca nos primeiros 30 minutos.` | P0001 | 400 |

### 7.9 `liberar_galao`

| Item | Valor |
|---|---|
| Quem chama | empresa |
| Parâmetros | `galao uuid` (em `reciclagem`) |
| Retorno | linha de `galoes` |
| Efeitos | `status = 'estoque'`, `nivel_pct = 0` |

| Erro | SQLSTATE | HTTP |
|---|---|---|
| `Apenas a empresa pode executar esta ação.` | 42501 | 403 |
| `Galão não está em reciclagem.` | P0001 | 400 |

```js
await rpc('liberar_galao', { galao: g.id }); // Empresa.jsx:458
```

### 7.10 `gerar_chave_dispositivo`

| Item | Valor |
|---|---|
| Quem chama | empresa |
| Parâmetros | `dispositivo uuid` |
| Retorno | `text` — a chave de 48 hex, exibida uma única vez |
| Efeitos | `dispositivos.chave_hash` = SHA-256 da nova chave; a anterior deixa de valer |

| Erro | SQLSTATE | HTTP |
|---|---|---|
| `Apenas a empresa pode executar esta ação.` | 42501 | 403 |
| `Dispositivo não encontrado.` | P0001 | 400 |

```bash
curl -X POST "<SUPABASE_URL>/rest/v1/rpc/gerar_chave_dispositivo" \
  -H "apikey: <ANON_KEY>" -H "Authorization: Bearer <ACCESS_TOKEN>" -H "Content-Type: application/json" \
  -d '{"dispositivo":"<DISPOSITIVO_ID>"}'
# → 200 "<CHAVE_DO_DISPOSITIVO>"
```

### 7.11 `eh_empresa`

| Item | Valor |
|---|---|
| Quem chama | `authenticated` |
| Parâmetros | nenhum |
| Retorno | `boolean` |
| Uso | Interno às políticas e funções; exposto via RPC mas **não usado pelo app** (o app lê `perfis.papel`). |

### 7.12 `ping`

| Item | Valor |
|---|---|
| Quem chama | `anon`, `authenticated` |
| Parâmetros | nenhum (`-d '{}'`) |
| Retorno | `timestamptz` (string, ex.: `"2026-11-28T11:17:03.12+00:00"`) |
| Efeitos | Nenhum: `select now()`, `language sql stable` (não é SECURITY DEFINER). Serve para manter o projeto do plano gratuito ativo ([12.5](#125-ping-anti-pausa)). |

```bash
curl -X POST "<SUPABASE_URL>/rest/v1/rpc/ping" -H "apikey: <ANON_KEY>" -H "Content-Type: application/json" -d '{}'
```

### 7.13 `compactar_leituras` (não exposta)

| Item | Valor |
|---|---|
| Quem chama | não executável por `anon` nem `authenticated` (`revoke … from public, anon, authenticated`; o `service_role` não é revogado explicitamente); job pg_cron `coillect-compactar-leituras` diariamente às 06:30 UTC com `dias = 90` |
| Parâmetros | `dias integer default 90` |
| Retorno | `integer` — leituras apagadas |
| Efeitos | Agrega por `(galao_id, hora)` as leituras com mais de `dias` dias em `leituras_hora` (média, máximo, contagem; `on conflict` combina com resumo existente por média ponderada) e apaga essas leituras de `leituras`. |

---

## 8. Contrato IoT: `registrar_leitura` em detalhe

![Cálculo do nível](diagramas/05_calculo_do_nivel.png)

<sub>A figura usa a calibração atual do galão de demonstração (vazio 18 cm, cheio 3 cm, 7 L), ajustada pela tela
de calibração. O seed `tools/seed/apresentacao.mjs` usa por padrão 5 L, 28 cm e 9 cm (configuráveis); os
padrões do banco para galões novos são vazio 40 cm, cheio 5 cm, 50 L.</sub>

### 8.1 Requisição

```http
POST <SUPABASE_URL>/rest/v1/rpc/registrar_leitura
Content-Type: application/json
apikey: <ANON_KEY>

{"chave": "<CHAVE_DO_DISPOSITIVO>", "distancia_cm": 23.4}
```

| Campo | Tipo | Regra |
|---|---|---|
| `chave` | texto, 48 hex | chave do dispositivo gerada por `gerar_chave_dispositivo` |
| `distancia_cm` | número | distância do sensor à superfície, 0 a 400 (o firmware arredonda para 1 casa) |

Não é preciso `Authorization`: o dispositivo se autentica pela própria chave.

### 8.2 Algoritmo (versão vigente, `20261030120000_robustez.sql:16-88`)

```mermaid
flowchart TD
  A["POST rpc/registrar_leitura"] --> B{"distancia_cm nula ou fora de 0 a 400?"}
  B -- sim --> E1["ERRO 22003 HTTP 400"]
  B -- não --> C{"existe dispositivo com chave_hash = sha256(chave)?"}
  C -- não --> E2["ERRO 28000 HTTP 403"]
  C -- sim --> D{"ultimo_contato_em mais recente que intervalo_minimo_s?"}
  D -- sim --> R1["200 ignorada: true"]
  D -- não --> F["ultimo_contato_em = now()"]
  F --> G{"galao_id nulo?"}
  G -- sim --> R2["200 vinculado: false"]
  G -- não --> H["trava o galão FOR UPDATE, calcula nível e litros, lê a leitura anterior do galão"]
  H --> I["INSERT leituras e UPDATE galoes.nivel_pct"]
  I --> J{"galão instalado?"}
  J -- não --> R3["200 vinculado: true"]
  J -- sim --> K{"nível e anterior >= limite_atencao?"}
  K -- sim --> L["alerta atencao ON CONFLICT DO NOTHING"]
  K -- não --> M
  L --> M{"nível e anterior >= limite_coleta?"}
  M -- sim --> N["alerta coleta e solicitação automática ON CONFLICT DO NOTHING"]
  M -- não --> R3
  N --> R3
```

**Cálculo do nível** (RN03):

```
nivel  = round((distancia_vazio_cm - distancia_cm) / (distancia_vazio_cm - distancia_cheio_cm) * 100, 1)
nivel  = least(100, greatest(0, nivel))
litros = round(capacidade_litros * nivel / 100, 1)
```

Exemplo com os padrões (vazio 40, cheio 5, 50 L): 15 cm → 71,4% → 35,7 L; 7 cm → 94,3% → 47,2 L.
A calibração é linear (bom para recipientes de parede reta; ver [limitações](#14-limitações-conhecidas-e-trabalhos-futuros)).

**Limites e confirmação em 2 leituras:**

- `anterior` = `nivel_pct` da leitura mais recente **do mesmo galão** antes desta (sem janela de
  tempo); sem leitura anterior, vale −1.
- Alerta `atencao`: `nivel >= limite_atencao` **e** `anterior >= limite_atencao` (padrão 70).
- Alerta `coleta` + solicitação `coleta`/`automatica`: `nivel >= limite_coleta` **e**
  `anterior >= limite_coleta` (padrão 90).
- Os `INSERT` usam `on conflict … do nothing` sobre os índices parciais: não duplicam alerta
  aberto nem coleta em aberto (se o cliente já pediu coleta daquele galão, não nasce outra).
- Só galões com `status = 'instalado'` geram alertas/pedidos. Leituras de galão em estoque ou
  reciclagem são gravadas (com `local_id` nulo), sem efeitos.

**Intervalo mínimo (rate limit por dispositivo):** se
`ultimo_contato_em > now() - intervalo_minimo_s`, a leitura é **ignorada**: nada é gravado e
`ultimo_contato_em` **não** é atualizado. O relógio conta a partir da última leitura aceita.

### 8.3 Respostas

| HTTP | Corpo | Quando |
|---|---|---|
| 200 | `{"ok":true,"vinculado":true,"galao":"G-001","nivel_pct":71.4,"litros":35.7,"aguardando_confirmacao":true}` | Leitura gravada |
| 200 | `{"ok":true,"ignorada":true,"motivo":"intervalo_minimo","intervalo_minimo_s":4}` | Antes do intervalo mínimo |
| 200 | `{"ok":true,"vinculado":false}` | Sensor sem galão (contato registrado, leitura não gravada) |
| 400 | `{"code":"22003","details":null,"hint":null,"message":"Distância fora da faixa do sensor (0 a 400 cm)."}` | `distancia_cm` nula, negativa ou > 400 (verificado **antes** da chave) |
| 403 | `{"code":"28000","details":null,"hint":null,"message":"Chave de dispositivo inválida."}` | Chave inexistente ou substituída |
| 404 | `{"code":"PGRST202", …}` | Campo ausente ou com nome errado no JSON |
| 401 | erro do gateway | `apikey` ausente ou inválida |

`galao` é o **código** do galão (não o id). `nivel_pct` e `litros` são números.

**`aguardando_confirmacao`** = galão instalado **e** `nivel >= limite_atencao` **e**
`anterior < limite_atencao`. Ou seja, a flag só olha o limite de **atenção**: ela é `true`
apenas na 1ª leitura que cruza 70%. Se o nível sobe de 85% para 95% em uma leitura, a flag
vem `false`, embora o alerta de coleta e o pedido só nasçam na leitura seguinte (que também
precisa ser ≥ 90%).

### 8.4 Sequência

```mermaid
sequenceDiagram
  autonumber
  participant E as ESP32
  participant A as PostgREST
  participant F as registrar_leitura
  participant T as Tabelas
  participant R as Realtime
  participant P as App PWA
  E->>E: 7 medições e mediana
  E->>A: POST rpc/registrar_leitura com chave e distancia_cm
  A->>F: executa como anon, SECURITY DEFINER
  F->>T: valida faixa, chave por SHA-256 e intervalo mínimo
  F->>T: INSERT leituras e UPDATE galoes
  opt 2a leitura seguida acima do limite
    F->>T: INSERT alertas e solicitacoes, sem duplicar
  end
  F-->>A: JSON com galao, nivel_pct, litros, aguardando_confirmacao
  A-->>E: HTTP 200
  T-->>R: mudanças publicadas
  R-->>P: postgres_changes filtrado pela RLS
  E->>E: LED fixo se nivel_pct >= 90 e não aguardando_confirmacao
```

---

## 9. Tempo real (Realtime)

Tabelas na publicação `supabase_realtime`: `galoes`, `alertas`, `solicitacoes`, `leituras`
(`esquema_inicial.sql:484`) e `mensagens` (`20261029190000_mensagens.sql:25`).
`dispositivos` **não** está publicada.

O app abre **um canal por sessão**, `supabase.channel('coillect-' + user.id)`
(`app/src/lib/dados.jsx:68-87`), com estas assinaturas `postgres_changes` no esquema `public`:

| Tabela | Evento | O que o app faz |
|---|---|---|
| `galoes` | `*` | Aplica a linha recebida na lista; em INSERT/DELETE recarrega galões, sensores, reciclagens e pedidos |
| `solicitacoes` | `*` | Aplica a linha e recarrega galões, sensores, reciclagens e pedidos (uma troca mexe em tudo isso) |
| `alertas` | `*` | Aplica a linha |
| `mensagens` | `*` | Aplica a linha |
| `leituras` | `INSERT` | Atualiza `ultimo_contato_em` do sensor em memória (o nível chega pelo UPDATE de `galoes`) |

- Recargas são agrupadas em 250 ms (uma leitura altera várias tabelas de uma vez).
- Como `dispositivos` não está no Realtime, o app recarrega a lista de sensores a cada 30 s.
- O Realtime aplica a RLS do assinante: o cliente só recebe eventos de linhas que pode ler.
  Quando uma linha **sai** da visão do cliente (ex.: galão trocado), não há evento para ele; por
  isso mudanças em `solicitacoes` disparam recarga.
- O app considera o sensor "sem sinal" após 10 minutos sem contato (`app/src/lib/regras.js:39`).

---

## 10. Regras de negócio e onde estão no código

| ID | Regra | Implementação |
|---|---|---|
| RN01 | Cadastro público cria sempre perfil Cliente; Empresa é promovida internamente | `criar_perfil()` + trigger `ao_criar_usuario` (`esquema_inicial.sql:163-176`); `grant update (nome, telefone) on perfis` (`:433-434`) |
| RN02 | Cliente só acessa o que é do seu local | Políticas RLS (`ajustes_advisors.sql`, `ajustes_prototipo.sql:11-13`, `mensagens.sql`, `cliente_ve_sensor.sql`, `robustez.sql:251-252`) |
| RN03 | Nível = (vazio − medida) ÷ (vazio − cheio) × 100, limitado a 0–100% | `registrar_leitura` (`robustez.sql:52-55`) |
| RN04 | Um alerta aberto por tipo e galão; resolvido na troca | índice `alertas_aberto_unico`; `concluir_coleta` (`robustez.sql:192`) |
| RN05 | Uma coleta aberta por galão e uma entrega aberta por local | índices `solicitacao_coleta_aberta`, `solicitacao_entrega_aberta` (`esquema_inicial.sql:116-119`) |
| RN06 | Só galões em estoque são entregues/instalados | `where status = 'estoque'` em `concluir_entrega` e `concluir_coleta` |
| RN07 | Na troca, o cheio vai para reciclagem e o sensor passa ao vazio | `concluir_coleta` (`robustez.sql:182-190`) |
| RN08 | Volume reciclado = último nível do galão retirado **ou valor informado pela equipe** | `concluir_coleta` (`robustez.sql:177-180`) |
| RN09 | Valor = litros × valor por litro vigente na troca | `reciclagens.valor_total` gerada; `valor_litro` copiado de `configuracoes` (`robustez.sql:194-195`) |
| RN10 | Galão só volta ao estoque após `liberar_galao` | `liberar_galao` (`esquema_inicial.sql:389-403`) |
| Extra | Alertas/pedido automático só na 2ª leitura seguida acima do limite | `registrar_leitura` (`robustez.sql:57-81`) |
| Extra | Intervalo mínimo entre leituras do mesmo sensor | `configuracoes.intervalo_minimo_s`; `registrar_leitura` (`robustez.sql:37-42`) |
| Extra | Distância aceita de 0 a 400 cm | `registrar_leitura` (`robustez.sql:27-29`) |
| Extra | Troca pode ser desfeita em até 30 minutos | `desfazer_coleta` (`robustez.sql:216-218`) |
| Extra | Autoria de agendamento, conclusão e cancelamento | colunas `agendado_por`, `concluido_por`, `cancelado_por`, `cancelado_por_usuario` |
| Extra | Leituras com mais de 90 dias viram resumo por hora | `compactar_leituras` + pg_cron (`robustez.sql:254-279`) |
| Extra | Chave do sensor guardada só como SHA-256, ilegível para `anon`/`authenticated` | `gerar_chave_dispositivo`; `cliente_ve_sensor.sql:4-5` |
| Extra | Mensagem de 1 a 2000 caracteres | `check` em `mensagens.texto` |

---

## 11. Firmware do ESP32

Código em `firmware/main.py` (MicroPython), driver em `firmware/hcsr04.py`, configuração em
`firmware/config.py` (fora do Git; modelo em `firmware/config.example.py`).

| Aspecto | Comportamento | Linha |
|---|---|---|
| Endpoint | `SUPABASE_URL + "/rest/v1/rpc/registrar_leitura"`, cabeçalhos `Content-Type` e `apikey` | `main.py:13-14` |
| Medição | `AMOSTRAS = 7` leituras com 60 ms de intervalo; válidas entre 2 e 400 cm; se a maioria falhar (3 ou menos válidas), não envia; envia a **mediana** | `main.py:61-72` |
| Distância | tempo de eco × 0,0343 / 2 (som a 343 m/s), timeout de 30 ms | `hcsr04.py` |
| Ciclo | `INTERVALO_S = 5` no exemplo (60 s sugerido para uso real); conta do **início** do ciclo, descontando o tempo de medir e enviar | `main.py:123-132` |
| Wi-Fi | Conecta se necessário (espera até 20 s), desliga economia de energia (`PM_NONE`), espera 1 s após conectar para o DNS responder | `main.py:41-58` |
| HTTP | `requests.post` com `timeout=10` (com *fallback* para versões sem `timeout`) | `main.py:75-84` |
| Watchdog | `WDT(timeout=120000)` se `USAR_WATCHDOG`; alimentado a cada ciclo, na espera do Wi-Fi e na pausa de 403 | `main.py:19`, `36-38` |
| LED | Aceso enquanto mede (pisca). Trava **fixo** quando `nivel_pct >= LED_ACENDE_EM` (90) e a resposta não traz `aguardando_confirmacao`; destrava quando o sensor passa a outro galão (troca), **exceto** se a leitura do novo galão já satisfaz a condição de travar, ou quando o nível cai abaixo de `LED_APAGA_ABAIXO` (10) | `main.py:25-33`, `105-110` |

Tratamento das respostas (`main.py:99-119`):

| Resposta | Ação |
|---|---|
| Exceção de rede | Registra no serial; se o Wi-Fi caiu, desconecta para reconectar do zero; tenta no próximo ciclo |
| 200 + `ignorada` | Registra "ignorada (intervalo mínimo)" |
| 200 + `vinculado: true` | Atualiza o LED e registra nível e litros |
| 200 sem vínculo | Registra "sensor sem galão vinculado" |
| 403 | Chave inválida: pausa 5 minutos (60 × 5 s, alimentando o watchdog) |
| Outros (400, 401, 404, 5xx) | Registra o status e a `message`; segue no próximo ciclo |

Pinos do protótipo: TRIG = GPIO 5, ECHO = GPIO 18, LED = GPIO 23.

> **Sobre o LED e a confirmação:** como `aguardando_confirmacao` só considera o limite de 70%
> ([8.3](#83-respostas)), o LED pode acender fixo já na **1ª** leitura ≥ 90% (se a anterior
> estava ≥ 70%), uma leitura antes de o alerta de coleta e o pedido automático serem criados.

---

## 12. Infraestrutura e operação

### 12.1 Vercel (PWA)

- Projeto ligado ao repositório GitHub; cada push na `main` faz o build da pasta `app/`
  (`npm run build` → `vite build` → `dist/`). Não há `vercel.json`: a configuração (raiz `app/`,
  variáveis) fica no painel da Vercel.
- PWA via `vite-plugin-pwa` (`app/vite.config.js`): `registerType: 'autoUpdate'`, manifesto em
  pt-BR, `display: standalone`, ícones 192/512/maskable. O Workbox guarda em cache **só a
  casca** do app (`**/*.{js,css,html,png,svg,woff2}`, `navigateFallback: '/index.html'`); dados
  sempre vêm ao vivo do Supabase.
- Mapa: Leaflet com tiles do OpenStreetMap (`app/src/mapa.jsx`); coordenadas obtidas uma vez no
  cadastro do local pelo Nominatim (`app/src/lib/geo.js`, timeout de 6 s, falha não bloqueia o cadastro).

### 12.2 APK Android (TWA)

- `tools/publicar-apk.sh <x.y.z>` gera o `twa-manifest.json` a partir do manifesto publicado
  (`tools/android/twa-manifest.cjs`: pacote `app.vercel.coillect`, `minSdkVersion` 24), compila
  com Bubblewrap, assina, verifica com `apksigner` e publica como release no GitHub.
- O APK abre o PWA da Vercel em tela cheia; para ocultar a barra do navegador, o site publica
  `/.well-known/assetlinks.json` (`app/public/.well-known/assetlinks.json`) com a impressão
  digital SHA-256 do certificado de assinatura. A chave de assinatura fica fora do Git.
- Detalhes em [09-app-android.md](09-app-android.md).

### 12.3 Azure (Terraform, `infra/azure/`)

Provider `azurerm ~> 4.0`, grupo `coillect-rg`, região padrão `brazilsouth`.

| Recurso Terraform | Função |
|---|---|
| `azurerm_storage_account.st` | Conta `Standard`, replicação **RA-GRS**, TLS 1.2, versionamento de blobs e *soft delete* de 7 dias |
| `azurerm_storage_account_static_website.site` | Espelho do PWA no contêiner `$web` (404 → `index.html`), publicado por `tools/publicar-azure.sh` |
| `azurerm_storage_container.backups` | Contêiner privado `backups` |
| `azurerm_storage_table.leituras` | Table `leituras` (arquivo de telemetria) |
| `azurerm_storage_management_policy.ciclo` | Backups vão para *cool* após 30 dias e são apagados após 90; versões antigas apagadas após 30 |
| `data.azurerm_storage_account_sas.backup` | SAS para a Action: só objetos de Blob e Table, permissões de escrita/criação (**sem leitura nem listagem**), válido até 01/11/2027; sai no output sensível `sas_backup` |
| `azurerm_log_analytics_workspace.log` | Workspace `coillect-log`, retenção de 30 dias |
| `azurerm_application_insights.ai` | `coillect-ai` |
| `azurerm_monitor_diagnostic_setting.servicos` | Logs e métricas de Blob e Table no Log Analytics |
| `azurerm_application_insights_standard_web_test.app` | Testes de disponibilidade (5 min, 3 regiões) na Vercel e no espelho Azure; **desligados por padrão** (`testes_disponibilidade_ativos = false`, por custo) |
| `azurerm_monitor_action_group.email` + `azurerm_monitor_metric_alert.*` | Alerta por e-mail se o app falhar em 2+ regiões ou se a disponibilidade do Storage cair abaixo de 99% |
| `azurerm_portal_dashboard.painel` | Painel "cOillect - Monitoramento" (`dashboard.json.tftpl`) |

Variáveis: `subscription_id`, `regiao`, `nome_storage`, `url_vercel`, `email_alertas`,
`testes_disponibilidade_ativos`. Saídas: `url_azure`, `url_azure_secundaria`, `storage`, `sas_backup`.

### 12.4 Backup diário (`.github/workflows/backup-azure.yml`)

- `cron: '30 6 * * *'` (03:30 em Brasília) e `workflow_dispatch`; Node 22; roda
  `tools/backup-azure.mjs` com os secrets `SUPABASE_SERVICE_ROLE_KEY` e `AZURE_STORAGE_SAS`.
- Exporta as 11 tabelas (paginando de 1000 em 1000 com o cabeçalho `Range`) para
  `backups/<AAAA-MM-DD>/<tabela>.json` no Blob.
- Grava as leituras dos últimos 2 dias (`DIAS_LEITURAS`) na Table `leituras` com
  `PartitionKey = galao_id` e `RowKey = id` com 12 dígitos (PUT *insert-or-replace*:
  reexecutar não duplica).
- `tools/backup.mjs` salva as 11 tabelas e uma lista resumida de usuários do Auth em `backups/` (fora do Git); não grava entidades na Azure Table.

### 12.5 Ping anti-pausa

`.github/workflows/manter-ativo.yml`: `cron: '17 11 * * *'` (08:17 em Brasília) faz
`POST /rest/v1/rpc/ping` só com a chave pública, para o projeto do plano gratuito do Supabase
não ser pausado por inatividade.

### 12.6 Variáveis de ambiente e configuração (só nomes)

| Onde | Variáveis |
|---|---|
| App (`app/.env.local`, Vercel) | `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` |
| Firmware (`firmware/config.py`) | `WIFI_SSID`, `WIFI_SENHA`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `CHAVE_DISPOSITIVO`, `PINO_TRIG`, `PINO_ECHO`, `PINO_LED`, `AMOSTRAS`, `INTERVALO_S`, `LED_ACENDE_EM`, `LED_APAGA_ABAIXO`, `USAR_WATCHDOG` |
| Action de backup | `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` (secret), `AZURE_STORAGE_ACCOUNT`, `AZURE_STORAGE_SAS` (secret), `DIAS_LEITURAS` (opcional) |
| Action de ping | `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` |
| Simulador | `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `DISPOSITIVO_CHAVE` (ou CLI ligado) |
| Seeds | `DEMO_SENHA_EMPRESA`, `DEMO_SENHA_CLIENTE`, `DEMO_SENHA`, `DEMO_VAZIO_CM`, `DEMO_CHEIO_CM` |
| Scripts de publicação | `ANDROID_DIR` (APK), `CONTA` (espelho Azure) |

Scripts administrativos (`tools/seed/*`, `tools/teste-fluxo.mjs`, `tools/monitor.mjs`,
`tools/backup.mjs`) obtêm as chaves em tempo de execução pelo Supabase CLI
(`npx supabase projects api-keys`) e não gravam essas chaves de API em disco. Atenção: a saída do seed inclui a
chave do dispositivo e fica em disco se for redirecionada (como em `seed.txt`, que já está no `.gitignore`).

---

## 13. Como rodar e testar

### 13.1 Banco

```bash
npx supabase@2.122.0 login
npx supabase@2.122.0 link --project-ref <PROJECT_REF>
npx supabase@2.122.0 db push --linked        # aplica migrations pendentes
npx supabase@2.122.0 db advisors --linked    # checagens de segurança e desempenho
```

Para alterar o esquema, crie uma migration nova em `supabase/migrations/`; nunca edite uma
aplicada. Localmente, `npx supabase start` sobe Postgres, PostgREST, Auth e Realtime nas portas
de `supabase/config.toml` (API em 54321); o `config.toml` aponta um `seed.sql` que não existe no
repositório, então os dados de exemplo vêm dos scripts em `tools/seed/`.

### 13.2 App

```bash
cd app
cp .env.example .env.local     # preencha VITE_SUPABASE_URL e VITE_SUPABASE_PUBLISHABLE_KEY
npm install
npm run dev                    # http://localhost:5173
npm run build && npm run preview
npm run lint                   # oxlint
```

### 13.3 Teste de ponta a ponta

```bash
node tools/seed/demo.mjs > seed.txt && node tools/teste-fluxo.mjs seed.txt
```

`tools/seed/demo.mjs` **apaga os dados operacionais** e recria contas de demonstração, um
local, os galões G-001 (instalado) a G-004 (estoque) e o sensor ESP32-01 com chave nova.
`seed.txt` contém credenciais: está no `.gitignore` e não deve ser versionado.

`tools/teste-fluxo.mjs` usa a API pública exatamente como o app e o sensor e executa
**25 verificações**:

| Grupo | Verificações |
|---|---|
| Sensor | chave inválida rejeitada; login dos dois perfis; 500 cm recusado; 40 cm → 0%; 1ª leitura > 70% sem alerta (`aguardando_confirmacao`); 2ª gera alerta de atenção; sem duplicar; 1ª > 90% sem troca; 2ª gera alerta de coleta e pedido automático |
| Segurança | cliente vê só o próprio sensor e ninguém lê `chave_hash`; cliente não se promove a empresa; cliente não executa RPC da empresa; visitante sem login não lê dados |
| Empresa | agenda; conclui troca (47,2 L estimados); desfaz troca; refaz com 45,5 L informados; reciclagem de R$ 91,00; alertas resolvidos; sensor transferido; histórico do local atravessa a troca |
| Cliente | pede galão e o duplicado é bloqueado; cancelamento pela empresa visível ao cliente; autoria de agendamento e conclusão; leitura em menos de 4 s ignorada |

O teste zera `intervalo_minimo_s` durante a execução e restaura o valor original ao chegar ao fim (sem `finally`: uma falha ou interrupção no meio pode deixá-lo alterado).

### 13.4 Simulador e monitor

```bash
node tools/simulador/simulador.mjs --chave <CHAVE_DO_DISPOSITIVO> --distancia 15
node tools/simulador/simulador.mjs --chave <CHAVE_DO_DISPOSITIVO> --encher --de 38 --ate 5 --passo 0.8 --intervalo 5
node tools/monitor.mjs ESP32-01   # acompanha leituras, alertas e pedidos (usa service_role via CLI)
```

O simulador usa o mesmo endpoint e a mesma chave do ESP32 (serve de plano B sem hardware).

---

## 14. Limitações conhecidas e trabalhos futuros

| Limitação | Detalhe | Caminho sugerido |
|---|---|---|
| Sem fila offline no ESP32 | Sem rede, a medição do ciclo é descartada | Buffer em memória/flash com reenvio e carimbo de tempo do dispositivo |
| Calibração linear | O nível assume seção constante; em bombonas com "ombro" a conversão distância → volume é aproximada | Tabela de calibração por galão (vários pontos) ou modelo geométrico |
| Confirmação sem janela de tempo | `anterior` é a última leitura do galão, mesmo que antiga | Exigir 2 leituras dentro de uma janela |
| LED × confirmação | LED pode acender na 1ª leitura ≥ 90% ([8.3](#83-respostas)) | Incluir flag de confirmação para o limite de coleta na resposta |
| Consultas com limite no app | Pedidos (300), alertas (200), reciclagens (300), mensagens (100). O histórico pede `limit(2000)` em ordem **crescente**, mas o `max_rows = 1000` do PostgREST (valor do `config.toml`; o padrão da nuvem também é 1000) corta em 1000 linhas: com envios a cada 5 s, os 10 dias ficam truncados nas leituras **mais antigas** | Paginar, usar `leituras_hora`/agregação no banco ou ordenar decrescente |
| Entrega e vínculo do sensor não atômicos | `concluir_entrega` não vincula o sensor; o app faz um `PATCH dispositivos` separado | Parâmetro opcional de dispositivo na RPC |
| Empresa pode editar `galoes` diretamente | Um `PATCH` de `status` pula as regras das funções (a `check` de `status`/`local_id` é a única barreira) | Restringir UPDATE por coluna (calibração) e mover mudanças de estado só para RPC |
| `desfazer_coleta` não revalida o galão antigo | Se o galão antigo já foi liberado nos 30 min, ele volta a `instalado` sem checagem | Exigir `status = 'reciclagem'` |
| Backup sem restauração testada | O SAS só escreve; não há script de restauração nem teste periódico | Script de restore e ensaio agendado |
| Retenção × backup | `compactar_leituras` (pg_cron) e a Action de backup rodam no mesmo horário (06:30 UTC) | Defasar os horários |
| Intervalo mínimo fora das migrations | O valor em produção (1 s segundo `docs/06`) não está versionado | Migration de dados ou campo na tela de Ajustes |
| Mensagens de mão única | Empresa não responde pelo app | Política de INSERT para a empresa e `autor` com papel |
| Testes dependem de banco remoto | `teste-fluxo.mjs` roda contra o projeto ligado e recria dados | Rodar contra `supabase start` em CI |

---

## 15. Divergências entre código e documentação

| Documento | O que diz | O que o código faz |
|---|---|---|
| `docs/01-decisoes.md` (D2) | Supabase "com Edge Functions" | Não há Edge Functions; regras em PL/pgSQL (a própria D4 explica que a Edge Function foi descartada) |
| `docs/02-requisitos.md` (RN08) | Volume reciclado = último nível do galão | `concluir_coleta` aceita `litros` informados pela equipe; o nível é só o padrão |
| `docs/04-modelo-de-dados.md` | 9 tabelas e 9 funções | Faltam `mensagens`, `leituras_hora`, `compactar_leituras`, `ping`, `eh_empresa` e as colunas `cancelada_em`, `agendado_por`, `concluido_por`, `cancelado_por_usuario`, `configuracoes.intervalo_minimo_s` |
| `docs/06-contrato-iot.md` | Intervalo mínimo de 1 s | Migration cria com **4 s**; 1 s seria ajuste de dados em produção, não versionado. O firmware envia a cada 5 s |
| `docs/06-contrato-iot.md` | `aguardando_confirmacao` "quando a 1ª leitura passa do limite" | Só considera o limite de **atenção** (70%), nunca o de coleta |
| `docs/06-contrato-iot.md`, `docs/08-integracao-iot.md` | LED acende fixo junto com a troca (2ª leitura ≥ 90%) | Pode acender na 1ª leitura ≥ 90% se a anterior já estava ≥ 70% |
| `docs/07-ambiente-e-testes.md` | Teste de ponta a ponta verifica 20 comportamentos | `tools/teste-fluxo.mjs` tem **25** verificações |
| `docs/05-arquitetura.md` e `README.md` | Arquitetura só com Supabase + Vercel | Há também Azure (Terraform), GitHub Actions (backup e ping) e APK TWA |
| `docs/09-app-android.md` | "Enquanto o repositório for privado" | O repositório é público |
| Diagrama `04_sequencia_iot` | Confere "a chave, a faixa e o intervalo" | Ordem real: faixa → chave → intervalo (distância inválida dá 400 mesmo com chave errada) |

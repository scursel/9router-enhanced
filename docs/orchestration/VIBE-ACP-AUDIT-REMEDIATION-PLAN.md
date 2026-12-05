# Correção dos achados da auditoria do Mistral Vibe ACP — plano de implementação

> **Para agentes:** execute as tarefas em ordem, uma por commit, com a suite e o gate verdes antes de avançar. Passos usam checkbox (`- [ ]`). Ler `open-sse/AGENTS.md` antes de editar qualquer coisa em `open-sse/`.
>
> **Revisão 2 (05/12/2026):** incorpora a auditoria do Codex (dispatch `ctx_52d2c411a4fd`): bloqueadores das Tarefas 1, 6, 7, 8 e 12 corrigidos, além dos ajustes das Tarefas 2, 4, 9, 14 e dos gates por commit. Todos os achados foram re-verificados no código (arquivo:linha) antes desta revisão.

**Objetivo:** fechar todos os achados acionáveis da auditoria de `76b22187...HEAD` (commits `08f24615`, `4c894e23`, `bc2ee66e`): gates de baseline vermelhos, ordem do registry, hardcodes contra o AGENTS.md, erros colapsados, cap de sessão de 180s, tree-kill no Windows, brecha do PUT e smells de duplicação. O histórico enviado fica intocado; todo commit novo é Conventional Commits.

**Arquitetura:** provider `mistral-vibe` (ACP) registrado de ponta a ponta — registry, executor, rotas de provider (create/update/validate/test), modal do dashboard e usage. As correções seguem as convenções do repo: constantes em `open-sse/config/` (runtimeConfig) e `open-sse/translator/schema/`, stall-timeout (não cap total) para sessões, tree-kill via `taskkill /T` no Windows, snapshots de baseline regenerados a cada commit que toca o registry ou a resolução de alias.

**Stack:** JavaScript ESM, vitest em `tests/` (pacote independente, `TZ=UTC`).

**Spec:** este documento. Evidência: auditoria Standards+Spec da sessão de 05/12/2026 + auditoria do plano pelo Codex (worker_done `ctx_52d2c411a4fd`), ambos com achados verificados no código.

## Achados cobertos

| # | Achado (auditoria) | Fixo | Tarefa |
|---|---|---|---|
| 1 | `verify-providers.mjs` E `verify-alias.mjs` vermelhos (`+ provider added: mistral-vibe`; `~ idToAlias`, `~ modelKeys` — ambos exclusivamente mistral-vibe) | snapshots regenerados, gates verdes | 1 |
| 2 | `p160` prependado no array do registry (fora da ordem p0…p159) | `p160` após `p159` + snapshot regenerado | 2 |
| 3 | AGENTS.md stale: "add models to `providerModels.js`" (models hoje co-localizados no registry) | doc atualizado | 3 |
| 4 | Role strings hardcoded no executor (`system/developer/user/assistant`, `assistant`, `user`, `stop`, `end_turn`) | constantes de schema (`ROLE`, `OPENAI_FINISH`, `CLAUDE_STOP`) | 4 |
| 5 | Timeouts hardcoded (`10000` no `isVibeKey`, `180000` no execute) | runtimeConfig com `envMs` | 5 e 6 |
| 6 | Cap total de 180s mata chats longos; caminho não-streaming sem proteção de stall; whoami perde o próprio timeout quando o cap sai | stall-timeout interno + whoami com timeout composto | 6 |
| 7 | Erros engolidos: catch genérico engole seleção de modelo; erro RPC no `set_config_option` vira rejeição genérica; falhas pós-200 no `pull()` fora do catch; terminal de abort genérico | erros distintos com status/mensagem em todos os caminhos | 7 |
| 8 | Windows: `child.kill` mata só o filho direto; fixture de teste não roda em Windows e só grava o PID pai | `taskkill /F /T` + fixture Windows + PIDs pai e neto | 8 |
| 9 | PUT: `existing.providerSpecificData` só checado quando a requisição traz apiKey; conexão legada com proxy fica presa sem caminho de recuperação | checagem da config resultante + recuperação | 9 |
| 10 | Guarda Vibe duplicada em rotas; rota de teste (HTTP 200) e preflight de proxy do testUtils fora da regra | helper único cobrindo todas as rotas | 12 |
| 11 | `requiresVibeProxy` (nome mente: detecta proxy incompatível) | rename | 10 |
| 12 | `isVibeKey` no executor inveja dados do serviço mistral (whoami/plan_type) | verificação muda para junto do whoami | 11 |
| 13 | Ids JSON-RPC 1..4 mágicos | constantes nomeadas | 13 |
| 14 | POST /validate duplicado na modal (single/bulk) | função única parametrizada | 14 |

## Decisões

- **p160:** segue a convenção do próprio arquivo ("fork-only providers start after upstream's last slot"). Não houve decisão de UI; Vibe-em-primeiro, se desejado, é sort explícito de UI (fora de escopo).
- **Timeout:** alinhado ao repo oficial — nenhum executor upstream usa `AbortSignal.timeout` (cap total). **Correção da revisão 2:** o cap de 180s é a única coisa que hoje limita o whoami (o execute passa `lifetime` explícito ao `isVibeKey`, executor:130) — ao removê-lo, o whoami fica sem prazo algum. O whoami passa a compor o próprio timeout com o sinal externo (`AbortSignal.any`). **Semântica correta da pipeline** (verificada em `streamingHandler.js:89-98` e `streamHandler.js`): no stall, a pipeline aborta o `streamController`/`executorSignal` e emite terminal de erro 504 — ela **não** chama o `cancel()` do stream do executor; o `finally` da sessão (remoção do home) só roda quando o gerador avança. Por isso o stall-timer **interno** da sessão é o mecanismo que garante terminate + throw + finally em todos os caminhos (stream e não-stream); o listener de abort no sinal externo continua matando o filho, mas o cleanup não pode depender da pipeline.
- **Status dos erros:** whoami indisponível (infra) → 503; seleção de modelo falhou (incluído erro RPC no `set_config_option`), resposta incompleta e sessão rejeitada → 502 com mensagem específica; falhas pós-200 propagam a mensagem real para o terminal de erro da pipeline (não 504 genérico); abort do cliente sempre repropagado antes do mapping.
- **Windows:** tree-kill via `taskkill /F /T` (precedente em `src/lib/appUpdater.js`); a fixture de teste precisa rodar em Windows (launcher nativo) e provar a morte do neto, não só do pai.
- **PUT (T9):** a guarda avalia a config **resultante** (existente + update): update que limpa a config de proxy legada é aceito (recuperação); update que a mantém recebe 400 com mensagem orientando como limpar. O executor em runtime continua como última linha de defesa.
- **Scope creep mantido por decisão de produto:** fluxo `sourceConnectionId`, `proxyPoolId` no validate (ignorado para não-vibe), medidor duplo de usage para Vibe (`includeBothMeters`).
- **Histórico:** os 3 commits enviados permanecem; sem rebase/force-push.
- **Baselines:** cada commit que tocar `open-sse/providers/registry/` regenera o snapshot de providers no mesmo commit (a ordem do array muda a ordem das chaves do JSON); mudanças em alias/registry regeneram também o snapshot de alias.

## Decisões de teste

- Teste bom valida comportamento externo (status/mensagem HTTP, chunks, morte do processo), não internos; hermético (stub do binário via `VIBE_ACP_BIN`), `os.tmpdir()`, `TZ=UTC`, offline.
- **Por commit (exigência da auditoria):** suíte offline com `tests/results.json` regenerado + os **quatro gates** verdes: `verify-providers`, `verify-alias`, `verify-oauth-urls`, `verify-no-regression`.
- `tests/unit/mistral-vibe.test.js` estendido: stall abort (janela curta via env), erros distintos por modo de falha (inclusive erro RPC no `set_config_option` e falha pós-200 mid-stream), descendente neto morto em todas as plataformas com fixture compatível com Windows (launcher com extensão/.cmd ou spawn com shell), marker gravando PID pai E neto, terminação idempotente aguardada.
- Rotas de provider: testes de nível de rota seguindo prior art (`compatible-provider-connections.test.js`, `aggregator-providers-batch.test.js`) — brecha do PUT com recuperação, guarda nas rotas (create/update/validate/test), preflight de proxy do testUtils.
- CI é ubuntu-only: o caminho `taskkill` (Tarefa 8) é validado manualmente numa máquina Windows local; o caminho POSIX fica coberto no CI.

## Fora de escopo

- Reescrever o histórico dos 3 commits enviados.
- Consolidar os campos de proxy num tipo único (Data Clump) — cross-cutting, normalização já existe em `src/lib/network`.
- mistral-vibe em primeiro no dashboard via ordem do registry.
- Upstream do provider para `decolua/9router`.
- Mudar o medidor duplo de usage.

## Restrições globais

- Commits em Conventional Commits; um commit por tarefa, tree verde a cada commit (suíte offline + quatro gates).
- Sem chamadas ao vivo: nada de `localhost:20128`, `~/.9router`, `tests/translator/real` ou `*.real.test.js`.
- `git add` só com caminhos exatos; hook pre-commit `check-no-secrets` roda automático; nada de credencial real em fixture.
- Testes focados por tarefa + suíte/gates por commit (acima); `npx eslint .` limpo nos arquivos tocados.
- Tarefa que tocar o registry regenera o snapshot de providers; se tocar alias, também o de alias.

---

## Tarefa 1 — `fix(baseline): regenerate providers and alias snapshots with mistral-vibe`

**Arquivos:** `tests/__baseline__/providers-baseline.json`, `tests/__baseline__/alias-baseline.json` (só os regens).

- [x] `node tests/__baseline__/snapshot-providers.mjs` — confere que o diff só adiciona a entrada `mistral-vibe`.
- [x] `node tests/__baseline__/verify-alias.mjs --snapshot` — confere que o diff só adiciona `mistral-vibe` em `idToAlias`/`modelKeys` (a auditoria provou que as diferenças são exclusivamente mistral-vibe).
- [x] Os quatro gates verdes: `verify-providers`, `verify-alias`, `verify-oauth-urls`, `verify-no-regression`.
- [x] Commit.

## Tarefa 2 — `fix(registry): append mistral-vibe after orcarouter in provider order`

**Arquivos:** `open-sse/providers/registry/index.js`, `tests/__baseline__/providers-baseline.json`.

- [x] Mover `p160,` da primeira posição do array para logo após `p159,` (import já está na posição certa).
- [x] Confirmar com `rg -n 'REGISTRY\s*\[\s*0|REGISTRY\.at\(0\)' --glob '!*.md'` que nada depende da posição (a auditoria não achou dependência).
- [x] **Regenerar o snapshot de providers no mesmo commit** — a ordem do array muda a ordem das chaves do JSON do snapshot (comparação byte a byte). Gate `verify-providers` verde.
- [x] Commit.

## Tarefa 3 — `docs(agents): align open-sse AGENTS.md with registry-co-located models`

**Arquivos:** `open-sse/AGENTS.md`.

- [x] Atualizar "How to add → Provider" (remove o passo de `config/providerModels.js`; models vêm do `registry/{id}.js`) e o bullet do directory map de `providerModels.js` se stale.
- [x] Commit.

## Tarefa 4 — `refactor(mistral-vibe): use schema constants for roles and finish reasons`

**Arquivos:** `open-sse/executors/mistral-vibe.js`.

- [x] Lista de roles aceitas (executor:121) → `[ROLE.SYSTEM, ROLE.DEVELOPER, ROLE.USER, ROLE.ASSISTANT]` de `open-sse/translator/schema/roles.js`; `role: "assistant"` (chunks e mensagem) → `ROLE.ASSISTANT`; **o atalho de mensagem única `prompt[0].role === "user"` (executor:132) → `ROLE.USER`** (esquecido na revisão 1).
- [x] `finish_reason: "stop"` (não-stream e chunk final) → `OPENAI_FINISH.STOP`; checagem `stopReason !== "end_turn"` → `CLAUDE_STOP.END_TURN` (`finishReasons.js`).
- [x] Suíte + gates verdes; commit.

## Tarefa 5 — `refactor(mistral-vibe): move whoami timeout into runtimeConfig`

**Arquivos:** `open-sse/config/runtimeConfig.js`, `open-sse/executors/mistral-vibe.js`.

- [x] Adicionar `VIBE_WHOAMI_TIMEOUT_MS = envMs("VIBE_WHOAMI_TIMEOUT_MS", 10 * 1000)` no runtimeConfig (perto dos outros timeouts de env).
- [x] `isVibeKey` usa a constante no default do signal. Comportamento idêntico.
- [x] Suíte + gates verdes; commit.

## Tarefa 6 — `fix(mistral-vibe): replace 180s session cap with stall-based abort`

**Arquivos:** `open-sse/config/runtimeConfig.js`, `open-sse/providers/registry/mistral-vibe.js`, `open-sse/executors/mistral-vibe.js`, `tests/unit/mistral-vibe.test.js`.

- [x] Adicionar `VIBE_STALL_TIMEOUT_MS = envMs("VIBE_STALL_TIMEOUT_MS", STREAM_STALL_TIMEOUT_MS)` no runtimeConfig.
- [x] Remover `AbortSignal.timeout(180000)` da lista de sinais do execute (fica `stop.signal` + sinal do cliente).
- [x] **Whoami com timeout composto (bloqueador da auditoria):** o execute passa `lifetime` explícito ao `isVibeKey` (executor:130) — sem o cap de 180s, o whoami fica sem prazo. Na chamada, compor: `AbortSignal.any([AbortSignal.timeout(VIBE_WHOAMI_TIMEOUT_MS), lifetime])`.
- [x] No gerador da sessão: stall-timer resetado a cada linha lida do ACP; ao expirar, terminar o processo — a leitura pendente falha, o erro superfura e o `finally` (remoção do home) roda. Limpar o timer no `finally`. **Não depender da pipeline:** no stall dela, o `streamController` é abortado por sinal (terminal 504 via `onAbortTerminal`, `streamingHandler.js:89-98`) e o `cancel()` do executor NÃO é chamado — o cleanup depende do gerador avançar, e o stall-timer interno é o que garante isso nos dois caminhos.
- [x] Declarar `stallTimeoutMs` na entrada do provider no registry para a pipeline usar o mesmo valor. **Regenerar o snapshot de providers no mesmo commit.**
- [x] Testes: sessão que nunca emite linha aborta dentro da janela (env com janela curta no teste); sessão com tokens lentos não é morta; whoami respeita o próprio timeout mesmo com sinal externo nunca disparado. Suíte + gates verdes; commit.

## Tarefa 7 — `fix(mistral-vibe): surface plan, model-selection and session failures distinctly`

**Arquivos:** `open-sse/executors/mistral-vibe.js`, `tests/unit/mistral-vibe.test.js`.

- [x] Erros da sessão passam a carregar status: `Mistral plan verification unavailable` → 503; `Vibe did not select the requested model`, `Incomplete Vibe response`, `Vibe ACP rejected the request`, `Vibe ACP unavailable or session interrupted` → 502 com a mensagem específica.
- [x] **Erro RPC no `set_config_option` (bloqueador da auditoria):** resposta com `error` no pacote id 4 hoje cai no ramo genérico "rejected the request" (executor:82) — tratar como falha de seleção de modelo com mensagem própria.
- [x] **Falhas pós-200 (bloqueador da auditoria):** erros do `session.next()` dentro do `pull()` ocorrem fora do catch do execute (executor:134,147,159) — propagar status/mensagem no erro do ReadableStream para o terminal de erro da pipeline emitir a mensagem real (não o 504 genérico).
- [x] No catch do execute: repropagar abort primeiro; mapear erros com status; 502 genérico só como último fallback.
- [x] Testes: cada modo de falha com status/mensagem esperados (stub que não seleciona modelo, que responde erro RPC no id 4, que devolve stopReason errado, que morre antes do primeiro chunk, que morre mid-stream). Suíte + gates verdes; commit.

## Tarefa 8 — `fix(mistral-vibe): tree-kill the ACP process tree on Windows`

**Arquivos:** `open-sse/executors/mistral-vibe.js`, `tests/unit/mistral-vibe.test.js`.

- [x] No `terminate()`: win32 → spawn de `taskkill` com `/F /T /PID` (assíncrono, `windowsHide`, tolerante a erro — precedente em `src/lib/appUpdater.js`); POSIX inalterado (kill do grupo). Terminação idempotente e aguardada.
- [x] **Fixture compatível com Windows (bloqueador da auditoria):** o binário stub sem extensão com shebang não roda com `spawn` sem shell no Windows — usar launcher executável nativo (`.cmd`/`.bat` ou spawn com shell) quando `process.platform === "win32"`.
- [x] Marker do teste grava **PID pai E PID do neto** (hoje só o pai, teste:26-50); o teste afirma que **ambos** morrem após o cancelamento, em todas as plataformas (remover o guard `process.platform !== "win32"`).
- [x] Suíte verde no Linux (CI cobre POSIX). Validação manual em Windows continua aberta (CI é ubuntu-only; não há máquina Windows neste worker). Commit.

## Tarefa 9 — `fix(providers): guard resulting proxy config on update, with recovery`

**Arquivos:** `src/app/api/providers/[id]/route.js`, teste novo de rota.

- [x] No PUT, avaliar a config **resultante** (existente + update) contra a restrição de proxy incompatível — incondicional, não só quando `apiKey !== undefined`.
- [x] **Recuperação (ajuste da auditoria):** update que limpa/retira a config de proxy legada é aceito; update que a mantém recebe 400 com mensagem orientando como limpar. A conexão não fica presa sem saída.
- [x] Teste de rota (prior art: `compatible-provider-connections.test.js`): rename de conexão legada com proxy → 400; update que limpa o proxy → 200. Suíte + gates verdes; commit.

## Tarefa 10 — `refactor(mistral-vibe): rename requiresVibeProxy to hasIncompatibleVibeProxy`

**Arquivos:** `open-sse/executors/mistral-vibe.js`, as rotas, testes.

- [x] Rename da função e dos usos (rotas importam). Comportamento idêntico. Suíte + gates verdes; commit.

## Tarefa 11 — `refactor(mistral-vibe): move vibe plan-key check beside mistral whoami logic`

**Arquivos:** `open-sse/services/usage/mistral.js`, `open-sse/executors/mistral-vibe.js`, rotas/testUtils (imports).

- [x] `isVibeKey` muda para o serviço de usage do mistral, ao lado da lógica whoami/plan_type existente; mantém o nome exportado. Executor/rotas/testUtils importam de lá. **Confirmar antes que `services/usage/mistral.js` não importa de `executors/`** (sem dependência circular — a auditoria não achou, mas confirmar).
- [x] Suíte + gates verdes; commit.

## Tarefa 12 — `refactor(providers): one vibe guard for every route, including the test route`

**Arquivos:** `src/app/api/providers/route.js`, `src/app/api/providers/[id]/route.js`, `src/app/api/providers/validate/route.js`, `src/app/api/providers/[id]/test/testUtils.js`, local do helper.

- [x] Helper único (exportado junto às funções de checagem do provider) que avalia os candidatos a config e devolve erro ou null; rotas de create/update/validate chamam.
- [x] **Rota de teste HTTP 200 (bloqueador da auditoria):** o teste de conexão (`testSingleConnection`, resposta 200 com corpo JSON) também aplica a guarda: config de proxy numa conexão mistral-vibe → resultado inválido com a mensagem de proxy, em vez de proxyar o whoami. O **preflight de proxy do testUtils** (testUtils:1376-87, `resolveConnectionProxyConfig` + `testProxyUrl`) é pulado para mistral-vibe antes de qualquer chamada.
- [x] Testes de rota existentes continuam verdes (a brecha de comportamento fechou na Tarefa 9 — este commit é dedup + cobertura da rota de teste). Suíte + gates verdes; commit.

## Tarefa 13 — `refactor(mistral-vibe): name the ACP JSON-RPC request ids`

**Arquivos:** `open-sse/executors/mistral-vibe.js`.

- [x] Constantes nomeadas para os ids do protocolo (initialize / new session / set model / prompt). Sem mudança de comportamento. Suíte + gates verdes; commit.

## Tarefa 14 — `refactor(dashboard): dedupe the provider validate call in AddApiKeyModal`

**Arquivos:** `src/app/(dashboard)/dashboard/providers/[id]/AddApiKeyModal.js` (caminho corrigido na revisão 2 — route group `(dashboard)`).

- [x] Extrair a função que monta e envia o POST `/validate` usada pelos caminhos single e bulk, **parametrizando o payload** (os dois caminhos hoje diferem no corpo — manter as diferenças sem duplicar o envio). Suíte + gates verdes; commit.

---

## Integração (verificação final)

- [x] Suíte completa offline: `cd tests && TZ=UTC npx vitest run` — verde, com `tests/results.json` regenerado.
- [x] Os quatro gates verdes: `verify-no-regression`, `verify-providers`, `verify-alias`, `verify-oauth-urls`.
- [x] `npx eslint .` limpo nos arquivos tocados.
- [ ] Validação manual em Windows da Tarefa 8 registrada (quem validou, quando).
- [ ] Dashboard confere: provider mistral-vibe listado na nova posição, teste de conexão funciona (com e sem proxy legado), modal de key valida single e bulk.

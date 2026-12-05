# Correção dos achados da auditoria do Mistral Vibe ACP — plano de implementação

> **Para agentes:** execute as tarefas em ordem, uma por commit, com a suite e o gate verdes antes de avançar. Passos usam checkbox (`- [ ]`). Ler `open-sse/AGENTS.md` antes de editar qualquer coisa em `open-sse/`.

**Objetivo:** fechar todos os achados acionáveis da auditoria de `76b22187...HEAD` (commits `08f24615`, `4c894e23`, `bc2ee66e`): gate de baseline vermelho, ordem do registry, hardcodes contra o AGENTS.md, erros colapsados, cap de sessão de 180s, tree-kill no Windows, brecha do PUT e smells de duplicação. O histórico enviado fica intocado; todo commit novo é Conventional Commits.

**Arquitetura:** provider `mistral-vibe` (ACP) registrado de ponta a ponta — registry, executor, rotas de provider (create/update/validate/test), modal do dashboard e usage. As correções seguem as convenções do repo: constantes em `open-sse/config/` (runtimeConfig) e `open-sse/translator/schema/`, stall-timeout (não cap total) para sessões, tree-kill via `taskkill /T` no Windows, snapshot do baseline regenerado a cada commit que toca o registry.

**Stack:** JavaScript ESM, vitest em `tests/` (pacote independente, `TZ=UTC`).

**Spec:** este documento. Evidência: auditoria Standards+Spec da sessão de 05/12/2026; os dois achados factuais críticos (baseline vermelho e ordem do p160) foram verificados independentemente antes deste plano.

## Achados cobertos

| # | Achado (auditoria) | Fixo | Tarefa |
|---|---|---|---|
| 1 | `verify-providers.mjs` vermelho (`+ provider added: mistral-vibe`) — snapshot não regenerado | snapshot regenerado, gate verde | 1 |
| 2 | `p160` prependado no array do registry (fora da ordem p0…p159) | `p160` após `p159` | 2 |
| 3 | AGENTS.md stale: "add models to `providerModels.js`" (models hoje co-localizados no registry) | doc atualizado | 3 |
| 4 | Role strings hardcoded no executor (`system/developer/user/assistant`, `assistant`, `stop`, `end_turn`) | constantes de schema (`ROLE`, `OPENAI_FINISH`, `CLAUDE_STOP`) | 4 |
| 5 | Timeouts hardcoded (`10000` no `isVibeKey`, `180000` no execute) | runtimeConfig com `envMs` | 5 e 6 |
| 6 | Cap total de 180s mata chats longos; caminho não-streaming sem proteção de stall | stall-timeout interno + stall declarado no provider | 6 |
| 7 | Erros engolidos pelo catch genérico (seleção de modelo, resposta incompleta, whoami indisponível → tudo 502 genérico) | erros distintos por status/mensagem | 7 |
| 8 | Windows: `child.kill` mata só o filho direto; descendentes órfãos | `taskkill /F /T` | 8 |
| 9 | PUT: `existing.providerSpecificData` só checado quando a requisição traz apiKey | checagem incondicional | 9 |
| 10 | Guarda Vibe duplicada em 3 rotas + testUtils inconsistente | helper único | 12 |
| 11 | `requiresVibeProxy` (nome mente: detecta proxy incompatível) | rename | 10 |
| 12 | `isVibeKey` no executor inveja dados do serviço mistral (whoami/plan_type) | verificação muda para junto do whoami | 11 |
| 13 | Ids JSON-RPC 1..4 mágicos | constantes nomeadas | 13 |
| 14 | POST /validate duplicado na modal (single/bulk) | função única | 14 |

## Decisões

- **p160:** segue a convenção do próprio arquivo ("fork-only providers start after upstream's last slot"). Não houve decisão de UI; Vibe-em-primeiro, se desejado, é sort explícito de UI (fora de escopo).
- **Timeout:** alinhado ao repo oficial — nenhum executor upstream usa `AbortSignal.timeout` (cap total); a proteção é stall-based na pipeline (`STREAM_STALL_TIMEOUT_MS`, `pipeWithDisconnect`), e ao cancelar dispara o `cancel()` do stream, que mata o ACP e remove o home. Cap de 180s removido; stall interno protege também o caminho não-streaming.
- **Status dos erros:** whoami indisponível (infra) → 503; seleção de modelo falhou / sessão incompleta → 502 com mensagem específica; abort do cliente sempre repropagado antes do mapping.
- **Scope creep mantido por decisão de produto:** fluxo `sourceConnectionId`, `proxyPoolId` no validate (ignorado para não-vibe), medidor duplo de usage para Vibe (`includeBothMeters`).
- **Histórico:** os 3 commits enviados permanecem; sem rebase/force-push.
- **Baseline:** cada commit que tocar `open-sse/providers/registry/` regenera o snapshot no mesmo commit.

## Decisões de teste

- Teste bom valida comportamento externo (status/mensagem HTTP, chunks, morte do processo), não internos; hermético (stub do binário via `VIBE_ACP_BIN`), `os.tmpdir()`, `TZ=UTC`, offline.
- `tests/unit/mistral-vibe.test.js` estendido: stall abort (janela curta via env), erros distintos por modo de falha, descendente órfão morto em todas as plataformas (stub spawna descendente sempre).
- Rotas de provider: testes de nível de rota seguindo prior art (`compatible-provider-connections.test.js`, `aggregator-providers-batch.test.js`) — brecha do PUT, guarda nas três rotas, caso do testUtils.
- Gate: `verify-no-regression` + os três `verify-*` a cada commit; CI é ubuntu-only, então o caminho `taskkill` (Tarefa 8) é validado manualmente numa máquina Windows local; o caminho POSIX fica coberto no CI.

## Fora de escopo

- Reescrever o histórico dos 3 commits enviados.
- Consolidar os campos de proxy num tipo único (Data Clump) — cross-cutting, normalização já existe em `src/lib/network`.
- mistral-vibe em primeiro no dashboard via ordem do registry.
- Upstream do provider para `decolua/9router`.
- Mudar o medidor duplo de usage.

## Restrições globais

- Commits em Conventional Commits; um commit por tarefa, tree verde a cada commit.
- Sem chamadas ao vivo: nada de `localhost:20128`, `~/.9router`, `tests/translator/real` ou `*.real.test.js`.
- `git add` só com caminhos exatos; `node scripts/check-no-secrets.mjs` antes de cada commit; nada de credencial real em fixture.
- Testes focados por tarefa; suíte completa + gate no fim (Integração).
- Tarefa que tocar o registry regenera o snapshot do baseline no próprio commit.

---

## Tarefa 1 — `fix(baseline): regenerate providers snapshot with mistral-vibe`

**Arquivos:** `tests/__baseline__/providers-baseline.json` (só o regen).

- [ ] Rodar `node tests/__baseline__/snapshot-providers.mjs` e conferir que o diff só adiciona a entrada `mistral-vibe`.
- [ ] Rodar `node tests/__baseline__/verify-providers.mjs` e `node tests/__baseline__/verify-no-regression.mjs tests/results.json` (ou rodar a suite para regenerar results) — ambos verdes.
- [ ] Commit.

## Tarefa 2 — `fix(registry): append mistral-vibe after orcarouter in provider order`

**Arquivos:** `open-sse/providers/registry/index.js`.

- [ ] Mover `p160,` da primeira posição do array para logo após `p159,` (import já está na posição certa, linha 158).
- [ ] Suite do feature + gate verdes (nenhuma dependência de `REGISTRY[0]` foi encontrada na auditoria, mas confirmar com `grep -rn "REGISTRY\[0\]"` antes).
- [ ] Commit.

## Tarefa 3 — `docs(agents): align open-sse AGENTS.md with registry-co-located models`

**Arquivos:** `open-sse/AGENTS.md`.

- [ ] Atualizar "How to add → Provider" (remove o passo de `config/providerModels.js`; models vêm do `registry/{id}.js`) e o bullet do directory map de `providerModels.js` se stale.
- [ ] Commit.

## Tarefa 4 — `refactor(mistral-vibe): use schema constants for roles and finish reasons`

**Arquivos:** `open-sse/executors/mistral-vibe.js`.

- [ ] Lista de roles aceitas → `[ROLE.SYSTEM, ROLE.DEVELOPER, ROLE.USER, ROLE.ASSISTANT]` de `open-sse/translator/schema/roles.js`; `role: "assistant"` (nos chunks e na mensagem) → `ROLE.ASSISTANT`.
- [ ] `finish_reason: "stop"` (não-stream e chunk final) → `OPENAI_FINISH.STOP`; checagem `stopReason !== "end_turn"` → `CLAUDE_STOP.END_TURN`.
- [ ] Suite do feature verde; commit.

## Tarefa 5 — `refactor(mistral-vibe): move whoami timeout into runtimeConfig`

**Arquivos:** `open-sse/config/runtimeConfig.js`, `open-sse/executors/mistral-vibe.js`.

- [ ] Adicionar `VIBE_WHOAMI_TIMEOUT_MS = envMs("VIBE_WHOAMI_TIMEOUT_MS", 10 * 1000)` no runtimeConfig (perto dos outros timeouts de env).
- [ ] `isVibeKey` usa a constante no default do signal. Comportamento idêntico.
- [ ] Suite do feature verde; commit.

## Tarefa 6 — `fix(mistral-vibe): replace 180s session cap with stall-based abort`

**Arquivos:** `open-sse/config/runtimeConfig.js`, `open-sse/providers/registry/mistral-vibe.js`, `open-sse/executors/mistral-vibe.js`, `tests/unit/mistral-vibe.test.js`.

- [ ] Adicionar `VIBE_STALL_TIMEOUT_MS = envMs("VIBE_STALL_TIMEOUT_MS", STREAM_STALL_TIMEOUT_MS)` no runtimeConfig.
- [ ] Remover `AbortSignal.timeout(180000)` da lista de sinais do execute (fica `stop.signal` + sinal do cliente).
- [ ] No gerador da sessão: timer de stall resetado a cada linha lida do ACP; ao expirar, terminar o processo (a leitura pendente falha e o erro superfura). Limpar o timer no `finally`.
- [ ] Declarar `stallTimeoutMs` na entrada do provider no registry para a pipeline de streaming usar o mesmo valor.
- [ ] **Regenerar o snapshot do baseline no mesmo commit** (a entrada do provider mudou).
- [ ] Testes: sessão que nunca emite linha após o prompt aborta dentro da janela (env com janela curta no teste); sessão com tokens lentos não é morta. Suite verde; commit.

## Tarefa 7 — `fix(mistral-vibe): surface plan, model-selection and session failures distinctly`

**Arquivos:** `open-sse/executors/mistral-vibe.js`, `tests/unit/mistral-vibe.test.js`.

- [ ] Erros da sessão passam a carregar status: `Mistral plan verification unavailable` → 503; `Vibe did not select the requested model`, `Incomplete Vibe response`, `Vibe ACP rejected the request`, `Vibe ACP unavailable or session interrupted` → 502 com a mensagem específica de cada um.
- [ ] No catch do execute: repropagar abort primeiro; mapear erros com status; 502 genérico só como último fallback.
- [ ] Testes: cada modo de falha responde com status/mensagem esperados (stub do ACP que não seleciona o modelo, que devolve stopReason errado, que morre etc.). Suite verde; commit.

## Tarefa 8 — `fix(mistral-vibe): tree-kill the ACP process tree on Windows`

**Arquivos:** `open-sse/executors/mistral-vibe.js`, `tests/unit/mistral-vibe.test.js`.

- [ ] No `terminate()`: win32 → spawn de `taskkill` com `/F /T /PID` (assíncrono, `windowsHide`, tolerante a erro — precedente em `src/lib/appUpdater.js`); POSIX inalterado (kill do grupo).
- [ ] O stub do teste passa a spawnar o descendente órfão em todas as plataformas (remover o guard `process.platform !== "win32"`) e o teste afirma que o descendente morre após o cancelamento.
- [ ] Suite verde no Linux (CI cobre POSIX); **validar manualmente numa máquina Windows** antes de fechar a tarefa (CI é ubuntu-only). Commit.

## Tarefa 9 — `fix(providers): check legacy proxy config on update without new key`

**Arquivos:** `src/app/api/providers/[id]/route.js`, teste novo de rota.

- [ ] No PUT, incluir o `providerSpecificData` existente na checagem de proxy incompatível incondicionalmente (hoje só quando `apiKey !== undefined`).
- [ ] Teste de rota (prior art: `compatible-provider-connections.test.js`): PUT de rename numa conexão mistral-vibe legada com proxy → 400 com a mensagem de proxy. Commit.

## Tarefa 10 — `refactor(mistral-vibe): rename requiresVibeProxy to hasIncompatibleVibeProxy`

**Arquivos:** `open-sse/executors/mistral-vibe.js`, as 3 rotas, testes.

- [ ] Rename da função e dos usos (3 rotas importam). Comportamento idêntico. Suite verde; commit.

## Tarefa 11 — `refactor(mistral-vibe): move vibe plan-key check beside mistral whoami logic`

**Arquivos:** `open-sse/services/usage/mistral.js`, `open-sse/executors/mistral-vibe.js`, rotas/testUtils (imports).

- [ ] `isVibeKey` muda para o serviço de usage do mistral, ao lado da lógica whoami/plan_type existente; mantém o nome exportado. Executor/rotas/testUtils importam de lá (executor → services é layering correto; o inverso não).
- [ ] Suite verde; commit.

## Tarefa 12 — `refactor(providers): extract the vibe connection guard shared by the routes`

**Arquivos:** rotas `providers/route.js`, `providers/[id]/route.js`, `providers/validate/route.js`, `providers/[id]/test/testUtils.js`, local do helper.

- [ ] Helper único (exportado junto às funções de checagem do provider) que recebe os candidatos a config + apiKey e devolve erro ou null; as três rotas chamam.
- [ ] testUtils: caso mistral-vibe com config de proxy → 400 (mesma regra), em vez de tentar proxyar o whoami.
- [ ] Testes de rota existentes continuam verdes (a brecha de comportamento já fechou na Tarefa 9 — este é dedup puro). Commit.

## Tarefa 13 — `refactor(mistral-vibe): name the ACP JSON-RPC request ids`

**Arquivos:** `open-sse/executors/mistral-vibe.js`.

- [ ] Constantes nomeadas para os ids do protocolo (initialize / new session / set model / prompt). Sem mudança de comportamento. Suite verde; commit.

## Tarefa 14 — `refactor(dashboard): dedupe the provider validate call in AddApiKeyModal`

**Arquivos:** `src/app/dashboard/providers/[id]/AddApiKeyModal.js`.

- [ ] Extrair a função que monta e envia o POST `/validate` (incluindo `proxyPoolId`) usada pelos caminhos single e bulk. Sem mudança de payload. Commit.

---

## Integração (verificação final)

- [ ] Suíte completa: `cd tests && TZ=UTC npx vitest run` — verde, sem regressão vs. baseline (`verify-no-regression.mjs`).
- [ ] Os três verify de baseline verdes.
- [ ] `npx eslint .` limpo nos arquivos tocados.
- [ ] Validação manual em Windows da Tarefa 8 registrada (quem validou, quando).
- [ ] Dashboard confere: provider mistral-vibe listado na nova posição, teste de conexão funciona, modal de key valida.

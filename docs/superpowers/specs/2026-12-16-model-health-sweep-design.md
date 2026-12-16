# Teste e limpeza de modelos por provider (botão + rotina diária) — design

Data: 2026-12-16 · Status: revisado após auditoria do Codex, aguardando aprovação
Executores previstos do plano: Muse Code e Cursor (sem contexto da conversa — este documento é a fonte).

## Intenção

Providers mudam o catálogo sem aviso: modelos são descontinuados, e alguns só existem em
planos que a conta não tem. Hoje esses modelos ficam na lista do 9Router, aparecem para os
clientes em `/v1/models`, e dentro de combos fazem cada requisição falhar e cair para o
próximo membro. O objetivo é que o 9Router descubra isso sozinho e limpe — sem nunca
confundir um problema de **conta** (cota, chave, cobrança, provider fora do ar) com um
problema de **modelo**.

## Objetivos

1. **Botão no provider** ("Testar e limpar modelos") que testa cada modelo do provider,
   **um por vez e devagar**, e age sobre os que falham por motivo do próprio modelo.
2. **Rotina diária**, no mesmo esquema do import automático, só nos providers que o usuário
   **ligar** individualmente.
3. **Corrigir os bugs da auditoria do import** (seção "Auditoria do import").

## Não-objetivos

- Não reativar nada automaticamente. Desativado fica desativado até o usuário reativar.
- Não testar modelos já desativados.
- Não avaliar qualidade de resposta — só "o modelo atende ou não".
- v1 não testa modelos de imagem, áudio (stt/tts), vídeo, música, systemone nem busca: só
  **llm (chat)** e **embedding**. Os demais aparecem como "não testável". (Imagem custa
  dinheiro por chamada; os outros não têm probe barato e confiável.)

## Anti-objetivos (falhou mesmo que "funcione")

- Desativar/remover um modelo por causa de cota, rate limit, cobrança (402), chave inválida ou
  expirada, permissão de conta, conta banida, 5xx, timeout ou erro de rede.
- O teste alterar o roteamento do tráfego real (cooldown, lock, backoff, rotação, uso, cota,
  circuit breaker de conta).
- Esvaziar um combo.
- Um modelo removido "ressuscitar" no import do dia seguinte.
- Qualquer caminho pelo qual um cliente externo ou uma API key comum dispare a varredura ou
  apague modelos.
- Gravar texto bruto de erro do upstream (pode conter segredo) em settings, kv ou log.

## Arquitetura (decisão minha, após auditoria)

### Serviço em processo, sem header de ativação

A varredura é um módulo servidor (`src/lib/modelHealth/`), chamado **em processo** pela rota
do botão e pelo scheduler. **Não existe header/flag HTTP de "modo diagnóstico"** no caminho
`/v1` — isso eliminaria a superfície de ataque apontada na auditoria
(`src/dashboardGuard.js:206-209` aceita loopback, CLI token **ou** API key comum, cada um
sozinho; `custom-server.js:89-113` não limpa headers arbitrários; em dev o Host é confiado).

### Probe read-only por conta

Novo probe que testa **uma conexão específica** e **não toca estado de produção**:
- Monta o request pelo mesmo caminho de tradução + dispatch de executor que o chat usa
  (`open-sse/handlers/chatCore.js` — tradução ~`:338`, dispatch ~`:613`), mas **antes/fora**
  da seleção de conta e combos (`src/sse/handlers/chat.js:224`).
- **Sem** retry, sem fallback de conta, sem `markAccountUnavailable`
  (`src/sse/services/auth.js:353`), sem gravar rotação sticky (`auth.js:262-295`), sem
  limpar/gravar erro da conexão, sem breaker, sem quota/uso (`chat.js:522-530,700-707,757-804`;
  `chatCore.js:536,671-735,846-849`), sem pending-request tracking.
- **Token refresh** (decisão minha, diverge da sugestão do Codex de desligar): usa o refresh
  padrão **com persistência**. Motivo: provedores com refresh token rotativo invalidam o token
  antigo ao renovar — renovar sem persistir quebraria a conta. Persistir credencial renovada é o
  que o tráfego normal faria. Se o token estiver expirado e o refresh falhar → `inconclusive`.
- Respeita limites de concorrência por conta existentes.
- O builder deve auditar efeitos colaterais específicos de cada executor (ex. cursor, kiro,
  codex, commandcode) e listar no PR quais foram neutralizados.
- Saída por conta: `{ connectionId, outcome, status, reasonCode }` — sem texto bruto.

### Quais contas contam (elegibilidade)

Contas elegíveis = as que o roteamento consideraria para aquele modelo
(`src/sse/services/auth.js:134-166`: ativa, deployment, modelos habilitados, locks, quota).
Providers `noAuth` com credencial sintética (`auth.js:105-129`) contam como uma conta elegível.
(Ollama Local é `apikey`, `open-sse/providers/registry/ollama-local.js:13` — precisa de conexão.)

## Classificação do erro

### Categorias

| Categoria | Ação |
|---|---|
| `ok` | nada |
| `discontinued` | remover (ver Ações) |
| `not_in_plan` | desativar |
| `account` (401, 402, 403 de permissão/conta, 429, quota, saldo, chave, conta suspensa) | nada |
| `transient` (5xx, timeout, rede, abort, overloaded) | nada |
| `capability` (rota/kind errado: "does not support", 405) | nada (`inconclusive`) |
| `inconclusive` (todo o resto) | nada, só reportado |

### Regras de segurança (precedência de cima para baixo)

1. `account` e `transient` vencem tudo. Qualquer evidência de auth, cobrança, quota, rate limit
   ou instabilidade → não é problema de modelo.
2. `capability` → `inconclusive`.
3. `not_in_plan` só com texto explícito de plano/assinatura/tier **que identifique o modelo**
   (id do modelo no texto ou código estruturado do provider, ex. `model_not_available_on_plan`).
   403 genérico ("forbidden", "permission") → `account`.
4. `discontinued` só com **evidência que identifica o modelo**: código estruturado
   (ex. `model_not_found`, `model_deprecated`) ou mensagem que contenha o id do modelo +
   palavra de retirada (not found / does not exist / deprecated / decommissioned / retired).
   **404 sozinho, "not found" genérico, "does not exist" sem o id → `inconclusive`.**
5. Exceções por provider em uma tabela de config (ex. **commandcode** sintetiza 404 de
   qualquer "not found" — `open-sse/executors/commandcode.js:195-211` — então nunca usa status;
   **codex** tem 404 não relacionados a modelo — `open-sse/executors/codex.js:146`).
6. O classificador é função pura, padrões em um único arquivo de config, testes table-driven
   com mensagens reais.

### Veredito com várias contas (decidido com o usuário: "se for cota não pode remover")

- Qualquer conta elegível `ok` → `ok`.
- Age **só se todas as contas elegíveis** deram resposta definitiva de modelo:
  todas `discontinued` → remove; mistura `discontinued`/`not_in_plan` ou todas `not_in_plan` → desativa.
- **Veto (nada é feito):** qualquer conta elegível em cooldown, sem credencial utilizável,
  `account`, `transient`, `capability` ou `inconclusive`; ou zero contas responderam.

### Confirmação (decisão minha)

Remover/desativar exige o mesmo veredito em **duas tentativas independentes**:
- **Botão:** os candidatos a ação são retestados numa segunda passada no fim da mesma
  varredura, com pelo menos 60 s entre as duas. Só age se as duas concordarem. (O botão continua
  resolvendo tudo numa execução só.)
- **Rotina diária:** o primeiro veredito vira estado "suspeito" persistido; age só se o
  modelo der o mesmo veredito na rodada do dia seguinte. Se no meio o modelo passar ou der
  inconclusivo, o estado suspeito é apagado.

### Trava contra problema de conta

1. **Aquecimento:** primeiro modelo testado sozinho; se todas as contas derem `account`/`transient`,
   a varredura do provider para e reporta "conta/provider com problema".
2. **3 modelos seguidos** com veto por `account` → para (cota acabou no meio).
3. **Proporção suspeita:** se mais de 80% dos modelos testados (mínimo 5 testados) forem
   candidatos a ação, nada é aplicado; o resumo mostra "suspeito — revise".

## Ações

### `discontinued` → o modelo some
- **Modelo custom/importado** (registro em `customModels` — identidade inclui `type`,
  `src/lib/db/repos/aliasRepo.js:38-39,74-75`): apagado + entra na lista de removidos.
- **Modelo embutido** (`open-sse/config/providerModels.js`) ou que **só existe na lista viva**
  `/models` de provider compatível: não há registro → **desativado** + lista de removidos.
- **Aliases do usuário** que apontam para o modelo: removidos e reportados no resumo.

### `not_in_plan` → desativado
- Registro existente (`src/lib/db/repos/disabledModelsRepo.js`). Fica visível como desativado;
  o usuário reativa quando quiser. Não é retestado.

### Combos (decidido com o usuário)
- Removido ou desativado **sai de todos os combos**, usando `modelCandidates`
  (`src/shared/utils/comboModelLinks.js`), com reset de rotação **depois do commit**
  (como `/api/combos/remove-model`).
- Combo que ficaria vazio **não é alterado** → aviso. `removeModelFromCombos`
  (`src/lib/db/repos/combosRepo.js:216-241`) hoje esvazia sem perguntar e grava separado —
  precisa de variante que pule combos que esvaziariam e rode dentro da transação de aplicação.

### Aplicação atômica
Todas as ações do provider são aplicadas **no fim**, em **uma transação**: revalida (modelo
ainda existe, não foi reativado/reimportado durante a varredura, combos atuais), apaga custom,
desativa, grava lista de removidos, remove aliases, poda combos. Reset de rotação após o commit.
Cancelar antes da aplicação = nada muda.

## Lista de removidos (tombstone) — corrige o bug nº 1 do import

- Novo escopo kv (ex. `removedModels`, chave = storage alias, valor = `[{ id, reason, at }]`),
  `reason ∈ { discontinued, not_in_plan, user }`. Identidade canônica: `(storageAlias, modelId)`.
- Incluído em backup/export/replace do DB (`src/lib/db/index.js:99-110,131`). Cloud sync
  referenciado em `docs/ARCHITECTURE.md:159-161` não existe neste checkout — fora de escopo.
- **Quem grava:** a varredura; o import com teste (falha classificada); **apagar modelo na mão**
  (`DELETE /api/models/custom`) com `reason: "user"`.
- **Quem lê:** o import automático pula ids da lista.
- **Restaurar:**
  - modelo custom removido → aparece no modal de import manual marcado "removido" e selecionável
    (hoje `candidates.js:106-135` o trataria como existente/não-selecionável se ainda houvesse
    alias/built-in — ajustar); importar limpa o tombstone;
  - adicionar à mão (`POST /api/models/custom` / AddCustomModelModal) limpa o tombstone;
  - embutido/lista viva removido (desativado + tombstone) → botão "Enable" do provider reativa
    e limpa o tombstone.

## Ritmo

- Sequencial, 1 modelo por vez, 3 s entre testes (constante configurável), cada modelo testado
  em cada conta elegível em sequência.
- Kinds não suportados no v1 → "não testável", sem chamada.

## Concorrência

- **Lease por provider persistido** (kv com expiração), compartilhado por: import manual,
  import automático, botão e rotina diária. Quem não pega o lease responde "já em execução".
- O tick do `scheduler.js` ganha guarda de reentrância (hoje ticks podem se sobrepor,
  `scheduler.js:24-30,52-54`; o lock de `autoImport.js:79-91` é só do módulo).

## Botão (tela do provider)

- "Testar e limpar modelos" na seção de modelos. Confirmação única explicando as regras.
- Rota nova de dashboard (ex. `POST /api/providers/[id]/health-sweep`) que **exige sessão de
  admin do dashboard** (cookie JWT válido, ou `requireLogin=false` + requisição local) —
  **rejeita** API key comum e CLI token sozinho.
- Progresso ao vivo em NDJSON (padrão de `POST /api/models/import/[providerId]`): modelo atual,
  contadores. Fechar = cancelar (nada aplicado se ainda não chegou na aplicação).
- Resumo final: por categoria, com **código de motivo** e status HTTP (sem texto bruto), combos
  alterados, combos não alterados (ficariam vazios), aliases removidos.
- A rota antiga `POST /api/providers/[id]/test-models` (paralela, sem uso na UI) é removida ou
  passa a usar o probe novo — builder decide, mas ela não pode continuar disparando em paralelo.

## Rotina diária

- **Opt-in por provider (decidido com o usuário).** Toggle "Testar diariamente" na tela do
  provider, salvo em settings (ex. `autoModelHealthRules[providerId] = { enabled, updatedAt }`),
  independente da regra de import.
- Liga/desliga global próprio (independente do import automático), mesma hora do import.
  Quando os dois rodam no mesmo tick, import primeiro, depois teste.
- Cartão do Perfil (`AutoModelImportCard`) ganha a seção "Teste diário de modelos": global,
  providers ligados, último resultado (códigos de motivo), modelos em estado "suspeito",
  botão "rodar agora".
- `lastRunAt` com a semântica de `isAutoImportDue`; se todos os providers abortarem por
  problema de conta, não marca como rodado.
- Fail-open: erro em um provider é registrado (código) e não derruba os outros nem o timer.

## Auditoria do import — correções incluídas

1. **Modelo apagado volta no dia seguinte** (comentário de `autoImport.js` afirma o contrário;
   `onlyNew` só compara com o que existe agora) → lista de removidos.
2. **Sem conta ativa, o import automático usa o catálogo público** → o import automático
   pula providers sem conta elegível (mesma regra de elegibilidade acima, `noAuth` sintético
   conta); o modal manual continua podendo usar o catálogo.
3. **Falha no "testar antes" não é lembrada** → `runImport.js:93-107` passa a guardar o
   veredito estruturado (hoje descarta o status); `autoImport.js:67-69` guarda o detalhe, não
   só contagem. O import com teste usa o **probe read-only novo** (não pode deixar conta de
   castigo) e as mesmas regras de classificação/confirmação; `discontinued`/`not_in_plan`
   confirmados entram na lista de removidos.
4. **Import automático com teste roda sequencial** (hoje `IMPORT_TEST_CONCURRENCY = 4`).
5. **`src/lib/modelImport/internal.js:18-24`** encaminha a primeira API key ativa sem
   necessidade (o CLI token basta para as rotas internas) → remover o encaminhamento.
6. **Erros brutos persistidos/logados** (`autoImport.js:70-73,115-120`) → trocar por códigos.

Cada correção ganha teste que falha antes e passa depois.

## Segurança (prioridade do repo)

- Sem ativação HTTP do probe; rota do botão só com sessão de admin; API key comum nunca
  dispara varredura nem apaga modelo.
- Descoberta de modelos de provider compatível (`src/app/api/providers/[id]/models/route.js:656-667`
  faz fetch de URL configurada com bearer) → aplicar a validação de destino/redirect existente
  (`src/lib/modelSync/connectionCatalog.js:145`), com permissão explícita para providers locais
  autorizados.
- Persistir e logar só códigos de motivo + status; nunca texto bruto de upstream.
- Ação destrutiva só com evidência que identifica o modelo + unanimidade das contas +
  confirmação dupla + trava de proporção.

## Testes (vitest, `tests/`, `TZ=UTC`, gate `tests/__baseline__/verify-no-regression.mjs`)

- Classificador: table-driven com mensagens reais por provider; precedência; 404 nu e
  "not found" genérico → inconclusive; exceções commandcode/codex.
- Probe read-only: nenhuma escrita em cooldown/lock/sticky/uso/quota/breaker/erro de conexão
  (espiões nos repos/serviços); sem retry/fallback; refresh persiste; refresh falho → inconclusive.
- Veredito multi-conta: quota numa conta + not_found noutra → nada; conta em cooldown → veto;
  zero respondentes → veto.
- Confirmação: botão (duas passadas) e diária (suspeito → age no dia seguinte; limpa se passar).
- Travas: aquecimento, 3 `account` seguidos, 80%.
- Aplicação: transação única, combo que esvaziaria intocado, aliases removidos, revalidação.
- Segurança da rota: API key comum → 401/403; CLI token sozinho → 403; sessão admin → ok.
- Import: tombstone pulado; provider sem conta elegível pulado (noAuth não); restauração pelos
  três caminhos; sequencial.
- Lease: botão durante rotina → "já em execução"; ticks sobrepostos não rodam duas vezes.

## Deixado ao builder

- Nomes exatos de módulos, rotas, chaves de settings e escopos kv.
- Layout dos componentes (estilo do modal de import e do `AutoModelImportCard`).
- Destino da rota antiga `test-models` (desde que não teste em paralelo).
- Lista exata de padrões/códigos do classificador e exceções por provider, respeitando as regras.
- Duração do lease e intervalo exato da segunda passada (≥ 60 s).
- Strings de UI em inglês com `translate()`, como o restante do dashboard.

## Rodada 3 — allowlist de assinaturas, veto de corpo inteiro e lista de revisão (2026-12-16)

Após três auditorias externas, o desenho de ação automática mudou (esta seção substitui as regras de classificação por texto das seções anteriores onde divergir): três rodadas de padrões de texto não convergiram — cada rodada encontrava um novo formato de erro de provider em que cota/limite/acesso convivia com "modelo não encontrado". A regra do usuário é inegociável: erro de cota, rate limit, capacidade, cobrança, crédito, auth, permissão ou transitório **nunca** remove nem desativa um modelo.

1. **Veto de corpo inteiro.** No probe, o corpo bruto completo do upstream (todos os campos aninhados, códigos numéricos, `metadata.raw`, `details[]`) fica só em memória, junto com todos os campos parseados e os dois status (HTTP bruto e o sintetizado pelo executor). Antes de qualquer classificação, o corpo inteiro é varrido por vocabulário de veto (quota, limit, exceeded, exhausted, capacity, overloaded, unavailable, retry, credit, balance, billing, payment, insufficient, token/api key, permission, forbidden, access, denied, timeout, network...) e por status/códigos numéricos 401/402/403/408/429/5xx em qualquer profundidade. Qualquer ocorrência → nunca destrutivo. O corpo bruto nunca é persistido, logado, retornado ou renderizado — só `reasonCode` + status numérico saem do probe.
2. **Ação automática só com assinatura verificada (allowlist).** Tabela por provider (`src/lib/modelHealth/signatures.js`) com a forma estruturada exata que prova aposentadoria/fora-do-plano: openai (404 + `code: model_not_found`), codex (404 + `model_not_found` estruturado), commandcode (código estruturado `model_deprecated`/`model_not_found`), anthropic (404 + `type: not_found_error` + mensagem exatamente `model: <id>`). Remover/desativar exige: provider na allowlist **e** assinatura casando exatamente **e** veto de corpo inteiro vazio **e** unanimidade das contas **e** confirmação dupla (manual ≥60 s; diária em dia local posterior). "Fora do plano" automático só vem de código estruturado de plano de provider da allowlist — as regras de texto de entitlement/upgrade foram apagadas (inclusive o "upgrade" solto).
3. **O resto vira sugestão (`review`), nunca ação.** Provider fora da allowlist (incl. github e cursor, cujos executors reescrevem erros) ou erro "provavelmente descontinuado/fora do plano" só por texto → o modelo entra na lista de revisão por provider (kv `modelHealthReview`, chave `(id, type)`, só códigos/ids/status/hora), exibida como "Needs your review" na página do provider com botões Remove/Disable/Dismiss (rota admin `POST /api/models/health/[providerId]/review`, mesmo caminho transacional de aplicação). A rotina diária só adiciona à lista; o card do Perfil mostra a contagem pendente.
4. **Correções estruturais da rodada:** cancelamento respeitado até a borda da transação (apply verifica o sinal após o await do adapter); evidência suja de suspeitos é invalidada também em saídas excepcionais/probes que lançam; suspeitos e revisões chaveados por `(id, type)` (vereditos conflitantes entre tipos ou dias não agem; tombstone de um tipo não bloqueia o outro); executors isolados no probe (github sem reroute/cache de rota, cursor preserva o erro original e suprime debug bruto, sessões efêmeras sem tocar o store de produção).

## Rodada 4 — remoção automática só com ausência no catálogo vivo (2026-12-16)

Quatro rodadas de auditoria mostraram que decidir "descontinuado/fora do plano" pelo texto/código do erro do upstream não converge: executors reescrevem erros (o erro de stream NDJSON do commandcode virava 400 `model_not_found` com a cota apagada, 403 escondido em `details`, 429/token expirado aninhados em `metadata.raw`, e o 404 do Anthropic serve tanto para modelo aposentado quanto para modelo indisponível na organização). Decisão do usuário, inegociável: **erro de cota, rate limit, capacidade, cobrança, auth, permissão ou transitório nunca remove nem desativa um modelo.** Esta seção substitui a allowlist de assinaturas da rodada 3 como porta de ação automática:

1. **Remoção automática exige evidência independente: ausência no catálogo vivo do provider.** Durante a varredura, o catálogo de modelos é buscado **fresco, por conta elegível, sem cache** (`src/lib/modelHealth/catalog.js`, reusando `listConnectionModels`/`fetchPublic` com guarda SSRF e a rota `/api/providers/[id]/models` por conexão; resposta com `warningCode` — fallback estático disfarçado de descoberta — conta como fetch falho). Um modelo só é removido automaticamente se **todas** valerem:
   - todo fetch de catálogo teve sucesso completo (2xx, parseado, não-vazio) e o modelo está ausente de **todos** eles;
   - sanidade do catálogo: o conjunto de ausências da rodada não pode ser suspeito — **≥5 modelos** ausentes ou **>30% dos modelos conhecidos** do provider (fração só quando há ≥10 conhecidos) → catálogo suspeito, nada é removido, tudo vira review;
   - o probe falhou em classe not-found (404 ou código estruturado `model_not_found`/`model_deprecated`) em **todas** as contas, com o veto de corpo inteiro vazio — qualquer evidência de conta (incl. **403 em qualquer lugar**: status, código numérico ou aninhado em `details`) veta antes de qualquer positivo;
   - origem de catálogo do provider (builtin da config ou lista viva); modelo com registro custom vai sempre para review (registros custom não distinguem "adicionado à mão" de "importado", então todo custom é tratado como do usuário);
   - unanimidade + confirmação dupla valem, e a ausência precisa valer **nas duas passadas** (manual: ≥60 s entre elas, com refetch dos catálogos na segunda; diária: dia local posterior).
   Providers sem suporte a catálogo vivo nunca removem automaticamente — candidatos vão para review.
2. **Desativar ("fora do plano") nunca é automático.** Qualquer evidência de plano vira review `possibly_not_in_plan`; quem desativa é o usuário, com um clique.
3. **A allowlist de assinaturas foi deletada como porta de ação** (`signatures.js` removido). Texto/código que apenas "parece descontinuado" sem ausência no catálogo vira review `possibly_discontinued`. O classificador agora rotula o sinal de probe como `not_found` (classe not-found com veto limpo) — remoção só com a prova do catálogo no veredito.
4. **Isolamento por tipo (`(id, type)`) levado a sério:** efeitos por id inteiro (registro de desativados, remoção de aliases, poda de combos) só acontecem quando **todos** os tipos irmãos daquele id foram confirmados para a mesma ação; senão valem só os efeitos por tipo (apagar o registro custom daquele tipo + tombstone daquele tipo) e o restante é descartado e reportado. Vale para varredura e para decisões de review.
5. **Evidência limpa:** cadeias suspeitas legadas por id puro (sem tipo) são descartadas e nunca confirmam outro tipo (varredura e import automático); observações são gravadas no instante em que o probe resolve — antes de abort/renovação que possam lançar — e candidato que muda de veredito tem a evidência resetada.
6. **Segurança da review:** a rota exige `providerId` canônico (aliases como `cx` são rejeitados — compartilham o storage do codex sob outra lease) e `type` exato (sem default para `llm`); a entrada revisada e a geração do modelo são revalidadas **dentro** da transação de aplicação; `shadowedSources` só é afirmado quando o catálogo builtin realmente tem aquele `(id, type)` (nunca presumido).
7. **Persistência da review:** a rotina diária só acrescenta/atualiza — um resultado ok/inconclusivo do dia **não apaga** item pendente que o usuário ainda não decidiu (o reteste manual continua podendo superseder itens dos modelos testados).
8. **UI:** tipo exibido ao lado do id (chips, linhas de review, suspeitos), conflitos e ações descartadas reportados (`revalidationDropped`), aviso de catálogo suspeito, e a contagem do Perfil soma **todos** os aliases com entries pendentes (reviews só-manuais contam).
9. **Privacidade:** o store do contexto de probe é limpo ao sair (o corpo bruto nunca fica grudado em recursos async herdados); capturas acumulam corpos/mensagens distintos (evidência original sobrevive às reescritas dos executors: commandcode preserva o código estruturado do erro de stream, cursor mantém a mensagem original acima do título de debug); replay em nível de transporte (`execute` + `chatCore` + rewrites reais, duas contas, duas passadas) trava o comportamento ponta a ponta.

## Rodada 5 — decisão final: nada automático, só lista de revisão (2026-12-16)

Esta seção **substitui** as regras de ação automática de todas as seções anteriores (incluindo as rodadas 3 e 4).

A quinta auditoria reproduziu remoção indevida mesmo com a regra de "ausência no catálogo vivo". O catálogo também não é prova:
- vem filtrado pelo plano ou pela organização da conta;
- é paginado e só a primeira página era lida;
- às vezes responde 200 com um erro embutido;
- fica em cache (Kiro 5 min, MiniMax 10 min);
- usa ids diferentes do 9Router (`[1m]`, o prefixo `models/` do Gemini).

O Command Code ainda transformava "conta não encontrada" em 404. Com mais de 70 providers, cada um com seus formatos de erro e de catálogo, não existe sinal automático que prove "descontinuado" ou "fora do plano" sem risco de apagar um modelo bom por causa de um problema de conta. O usuário aprovou trocar a ação automática pela revisão.

1. **A varredura só testa e lista.**
   - O botão (agora "Test models") e a rotina diária fazem uma passada única pelos modelos, sem segunda passada e sem confirmação por dia.
   - Um modelo com sinal de "provavelmente descontinuado" (`possibly_discontinued`) ou "provavelmente fora do plano" (`possibly_not_in_plan`) entra na lista "Needs your review", por `(id, tipo)`, com o motivo e o status HTTP.
   - Nenhum `remove`/`disable` sai do probe (`verdict.js`). Um veredito legado é rebaixado para review em `sweep.js`, e `apply` só é chamado com a lista de ações vazia, para gravar a lista de revisão na transação sob lease.
   - A consulta ao catálogo vivo (`catalog.js`) foi removida, junto com a superfície de SSRF e credenciais que ela trazia.
2. **Erro de conta nunca entra na lista.** Continua valendo o veto sobre o corpo bruto inteiro (só em memória) para cota, limite, capacidade, cobrança, auth, permissão, 403 e transitórios. Esses casos ficam "inconclusivo" e nada é listado.
3. **O usuário decide.**
   - Por modelo: Remove, Disable ou Dismiss.
   - Em massa: "Apply all suggestions", com segundo clique de confirmação, aplica remove a `possibly_discontinued` e disable a `possibly_not_in_plan`.
   - A rota `POST /api/models/health/[providerId]/review` exige admin, para `{modelId, type, action}` e também para `{action: "apply_all"}`.
   - Cada decisão roda em transação própria sob lease, com tombstone, lista de desativados, aliases e poda de combos (combo que esvaziaria fica intocado).
4. **A decisão é tudo ou nada e é revalidada.**
   - A entrada guarda a geração do modelo capturada antes do teste.
   - Se o modelo mudou desde então (geração diferente, desativado ou tombstonado, ou registro custom sumiu), a decisão é recusada com `model_changed` e a entrada continua pendente.
   - Se a ação exigiria efeito no id inteiro enquanto existe outro tipo com o mesmo id, ou se não deu para ler os tipos irmãos, é recusada com `type_conflict`.
   - Nos dois casos nada é gravado.
5. **Persistência da lista.**
   - A rotina diária só acrescenta ou atualiza: um modelo que passou hoje não apaga uma entrada pendente.
   - O teste manual substitui as entradas dos modelos que testou.
   - Freios (aquecimento, 3 erros de conta seguidos, >80% de ≥5 sinalizados) param a varredura sem listar nada.
6. **Import automático.** Um candidato de import que falha no teste com sinal de review entra na cadeia de suspeitos do import. Confirmado em dia local posterior, ele é **apenas excluído do import automático** por tombstone. Nunca toca em um modelo que o usuário já tem, e o import manual limpa a exclusão.

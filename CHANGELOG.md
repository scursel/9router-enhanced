# v0.6.13-enhanced.1 (2026-12-31 — upstream v0.6.13 sync)

- **Sincronização upstream `v0.6.13`**: incorporada a release oficial completa (`42a5751f6`, 45 commits desde `v0.6.5`).
- **Segurança & Auth**: endurecimento do upstream combinado com as proteções do fork — `custom-server.js` aplica `sanitizeRequest` mantendo `TRUSTED_PROXY_HOPS` e CORS; SAML combina cache/consumo persistente no SQLite com cookie `saml_state` obrigatório, `validateInResponseTo: "always"` e auditoria de `Destination`/`Recipient`; OIDC adota verificação de endpoint em tempo de conexão (`OIDC_TRUSTED_ORIGINS` documentado em `.env.example`) mantendo a allowlist de e-mails/domínios e erro `sso_email_not_allowed`; `/api/settings` preserva `requireDashboardAdmin` (403), allowlists normalizadas e validação de `newPassword` vazio; `/api/oauth` preserva guarda 405 em GET `start-proxy`/`stop-proxy`.
- **OpenCode gratuito & Muse Ember**: removido o workaround temporário de `0.6.5-enhanced.2` em `providerModels.js`, adotando o roteamento `/responses` do upstream (`isResponsesModel`) e os endpoints OpenCode 2.7.0, preservando listagem keyless `:free` (`884f989ca`) e `redirect: "error"`.
- **Invariantes do fork preservados**: Mistral 5 Flash/Nano (inclusive `reasoning_content` no `normalizeChatReasoning`), CLI sem SQLite nativo no Node 24+, SubQ Savant 1.5 + imagem/PDF, encaminhamento de PDF Claude → OpenAI Chat, Headroom conectado ao loop de semáforo/circuit-breaker em `chat.js`, e migração `migrate.js` assíncrona com proteção de retry.

# v0.6.13 (2026-12-31)

## Features
- **CLI Tools** adds setup and restore for Mistral Vibe, Aider, Goose, Cursor Agent CLI and Zed. DeepSeek Harness now supports 9Router models and combos in both Web and Headless modes.
- **Antigravity Desktop** lets you add 9Router models and combos alongside Google models on macOS and Linux, then restore the previous setup.
- **Upstage** adds direct API key access to Solar Mini 4.5 and Solar Pro 4 for chat. (thanks @mohamadkheiry)
- **Voyage AI** adds Voyage 4, 4 Large and 4 Lite embeddings. Choose `query` or `document` as the input type and request 256, 512, 1024 or 2048 dimensions on supported models. (thanks @mohamadkheiry)
- **Deepgram** adds batch speech synthesis with Flux and Aura voices. Flux supports speed, expressivity and volume normalization, with separate speed ranges for English and other languages. (thanks @mohamadkheiry)
- **Persian** improves translations and right-to-left layout starting on the sign-in screen. The Persian README now covers per-key usage reports. (thanks @mohamadkheiry)

## Fixes
- **Security**: general improvements across the dashboard and gateway. (thanks AiChatBot and @AhooraZen)
- **OIDC** lets you test a connection without saving changes.
- **Headroom** shows proxy status and configuration errors in Token Saver. Manage optional packages and view installation logs on the 9Router host.
- **CLI Tools** applies the selected API key and restores saved model and key selections when you reopen a tool. Codex subagents inherit the main model unless you choose a different one. DeepSeek TUI reads quoted settings more reliably.
- **OpenCode Free** follows OpenCode 2.7.0 routing and model limits, sends Muse Ember to the Responses API and keeps reasoning alongside the answer in JSON replies.
- **Reasoning** maps effort settings to the ChatGPT Responses API (thanks @miqonee) and preserves reasoning in Vercel AI Gateway chat streams (thanks @hafizhlf, #6341).
- **Ollama** preserves OpenAI-compatible JSON and streaming replies (thanks @mohamadkheiry, #6366). Ollama Cloud web fetch now reads the result regardless of the fetched page’s content type (thanks @mikkihugo, #6332).
- **Kimi Code** recognizes K3.2 Flash (thanks @kalaso). **Qwen4-35B-A3B** accepts image input on Alibaba and QwenCloud (thanks @mohamadkheiry).
- **NVIDIA** restores the `nvidia/` prefix when routing models that require it. (thanks Md. Morshed Milton)
- **Model pickers** hide providers with all connections disabled and respect disabled models even when a custom entry uses the same ID. (thanks @mohamadkheiry)
- **Images** use the requested Antigravity model and report an error for unsupported models instead of silently switching to another one. (thanks @nurhikam)
- **Video** no longer retries a creation request after a connection failure, avoiding duplicate jobs and charges. Status checks can still retry. (thanks @samuelxiong630)
- **Speech-to-text tests** send a valid audio sample and accept an empty transcript for silence on self-hosted servers. (thanks Zhifu Gao)
- **Usage** ignores late results from the previous date range after you switch periods. Quota cards stay readable in narrower windows. (thanks @mohamadkheiry)

## Removed
- **GitLab Duo** and **Devin CLI** integrations have been removed.
- **Stability AI** retired its image API. 9Router now prompts you to select another image provider instead of sending requests to the retired endpoints. (thanks @mohamadkheiry)

# v0.6.5-enhanced.5 (2026-12-30)

- **Mistral 5 Nano/Flash e aliases 5-0**: `mistral-5-nano`, `mistral-5-flash`, `mistral-5-0-nano` e `mistral-5-0-flash` anunciam somente reasoning `low|high|max`, com `thinkingCanDisable: false`, e omitem `temperature` explícito. Os probes confirmaram as restrições no Nano e no alias Flash 5-0; o alias Nano 5-0 segue o mapeamento da documentação oficial, sem probe pago adicional. A asserção de sampling agora passa pelo `MistralExecutor` de produção.
- **Node 24+**: o CLI não instala mais `better-sqlite3` desnecessariamente. A validação do `sql.js` continua e o driver de produção usa o `node:sqlite` embutido.
- **Dependências**: lockfiles locais renovados e sem drift. Next/`@next/third-parties`/`eslint-config-next` 16.5.3, Undici 7.30.5, node-forge 1.7.0 e semver 6.3.2/7.8.6.

# v0.6.5-enhanced.4 (2026-12-30)

- **Mistral 5 Flash**: `mistral-5-flash` passa a anunciar somente reasoning `low|high|max` e `thinkingCanDisable: false`. Esforços `xhigh`/`max` são enviados como `max`; `none`/`minimal` caem em `low`, inclusive na capability agregada de combos.
- **Sampling do Mistral 5 Flash**: `temperature` explícito é omitido para esse modelo, cuja API controla o parâmetro por `reasoning_effort`. Isso evita o 400 de clientes que enviam `temperature` diferente de 1.

# v0.6.5-enhanced.3 (2026-12-25)

- **SubQ Savant**: `subq-savant-1.5` e `subq-savant-latest` passam a anunciar 4M de contexto e reasoning low/high/max, como o 1.4. Os três agora declaram entrada de imagem e PDF.
- **PDF de clientes Claude**: documentos PDF chegam aos modelos em formato OpenAI Chat que declaram suporte, inclusive dentro de resultado de tool. Antes eram descartados na tradução. O que não dá para repassar, como PDF por URL, deixa um aviso visível.

# v0.6.5-enhanced.2 (2026-12-22)

- **OpenCode gratuito**: `muse-ember-1.1-free` volta a usar Chat Completions. O v0.6.5 original monta o pedido no formato Responses, que essa linha recusa com um falso 429 de limite de uso.

# v0.6.5-enhanced.1 (2026-12-22 — upstream v0.6.5 sync)

- **Sincronização upstream `v0.6.5`**: incorporada a release oficial completa (`e6214d74f`). Onde o original resolve o mesmo problema, vale o código dele.
- **Catálogo de modelos**: o sincronizador por conta do fork (`src/lib/modelSync`) saiu. Agora vale o do original, com uma lista por provedor, atualização a cada 6 horas e botão **Refresh**. O fork acrescenta os nós compatíveis, OpenCode Zen e OrcaRouter, além de preço/tier, códigos fixos de aviso e `CONNECTION_MODEL_SYNC=off`.
- **Comportamento alterado**: um combo não pula mais um modelo só porque ele sumiu da lista; o erro do provedor leva ao próximo da ordem. Continuam pulados os modelos que o models.dev marca como retirados e que nenhuma conta lista ou seleciona. Um 404 não dispara mais uma sincronização. Os selos de catálogo e o botão Sync por conta deram lugar ao Refresh da página.
- **Detect, importação e revisão de saúde** pedem uma lista nova ao provedor em vez de usar a lista salva.
- **Codex**: `gpt-6.3-astra`, `gpt-6.2-astra` e `gpt-reserve` usam a janela oficial de 272 mil tokens e `gpt-6.2-sol`, a de 500 mil.
- **Segurança**: a descoberta de modelos segue o proxy da conexão e não faz nenhuma chamada quando o proxy obrigatório está indisponível. URLs fixas recusam redirecionamento, a chave do Gemini saiu da URL e a atualização manual exige sessão de administrador.

# v0.6.5 (2026-12-22)

## Features
- **Model catalog** refreshes every six hours for supported providers using one available account per provider. If a refresh fails, the last saved list stays available.
- **Models** include Claude Opus and Sonnet 5.6, Gemini Helium, Gemini 4 Carbon and Neon, and GPT-6.3 Astra on OpenAI and GitHub Copilot. Updated pricing, model limits and reasoning levels across providers.
- **Reasoning** now supports Persistent effort for GPT-6.3 Astra in Codex. Claude and Codex replay data is encrypted in SQLite, with recovery rules per provider and endpoint.
- **Usage** adds `GET /api/usage/keys` for all configured keys, including unused ones. Filter this report and `GET /api/usage/stats` by `keyId`. (thanks @nurhikam, #6229)
- **OpenRouter** shows available credits, effective budget and daily free-model requests in Usage. (thanks @rpeyron, #6230)
- **Jina Search** adds web and news search through `jina-reader` on `/v1/search`, with domain, country and language filters. (thanks @nurafandito, #6199)
- **Sign-in** adds PKCE and account eligibility checks for Antigravity. Google AI Ultra users on remote servers can paste a callback URL or authorization code. (thanks @mj10612, #6232)
- **Dashboard** lists healthy connected providers first (thanks @mj10612, #6182) and colors console messages by log level (thanks @minhtan143, #6167). Gemini now appears as Gemini (AI Studio).

## Fixes
- **Codex** preserves tool namespaces across providers. Thanks @JessenReinhart (#4601) for the original approach, @huutrungle2001 (#4810) for adapting it and testing round trips, and @CaoHoangPhuc (#5378) for identifying the Responses Lite case.
- **Gemini** restores missing tool signatures across turns.
- **ChatGPT** skips unsupported tools to prevent HTTP 400 errors. (thanks @ActiveInsighter, #6164)
- **OpenCode** preserves tool names, arguments, history and allowed choices and filters non-chat models from chat lists. (thanks @Naster17, #6154)
- **Muse Ember 1.1** uses the Responses API on OpenCode Go and supports `max` effort. Claude request translation now respects each model’s output limit. (thanks @professional-ALFIE, #6189, #6208)
- **Reasoning** preserves the upgraded effort level when the model ID already specifies a tier. (thanks @ChownYourLife, #6233)
- **CodeBuddy** uses live model metadata and honors limits for model aliases. (thanks @xyonium, #6169)
- **DeepSeek V4.1** recognizes vision model aliases and keeps tool calls paired with their results. (thanks @anojndr, #6160)
- **Combos** check the capabilities of nested combos before switching models. (thanks @mrnim94, #6213)
- **NVIDIA** prevents empty responses from Nemotron 3.5 Lightning. Updated DeepSeek V4 Pro pricing to reflect off-peak rates. (thanks @v01dgrace, #6179)
- **Usage** records successful image requests once even when token counts are missing, and releases live statistics listeners on disconnect (thanks @ntdat812, #3526).
- **Performance** reduces dashboard rendering work when transparency is disabled (thanks @keicodex, #6153). Model lookups now use a cache to avoid duplicate OpenCode catalog requests. (thanks @SomSamantray, #6216)
- **Security** strips forwarded headers from Cloudflare relay requests, updates Node.js to 22.24.0 for development and Docker, and patches dependencies.
- **Windows tests** close SQLite before removing temporary directories to prevent file lock errors. (thanks @jerviscui, #6207)

# v0.6.3-enhanced.7 (2026-12-19)

- **Detect** preserva as medições quando uma conta falha, a consulta retorna dados parciais ou outra operação confirma a janela durante o teste. O contexto e a capacidade de raciocínio têm datas de verificação independentes.
- **Importação e sincronização** separam as estimativas de exibição dos limites informados pelo provedor, inclusive em roteadores encadeados, no Kiro e no Qoder.
- **MiniMax** usa a API do protocolo configurado para resolver divergências de contexto. Uma resposta em cache não substitui uma medição mais recente.
- **Modelos selecionados e combos** usam a janela da conta correspondente, mesmo quando várias variantes apontam para o mesmo modelo. A seleção continua valendo se todos os modelos escolhidos estiverem indisponíveis.
- **Proxy** do painel, da sincronização e de `/v1/models` segue a política da conexão. Quando o proxy obrigatório fica indisponível, a descoberta não tenta uma conexão direta.

# v0.6.3-enhanced.6 (2026-12-18)

- **Catálogo models.dev alcança o provider Muse**: o provider local da Meta Model API é `muse`, mas o models.dev arquiva os mesmos modelos (`muse-ember-1.1`, `muse-spark-*`, …) sob o id upstream `meta`. Sem o alias `muse → meta` em `PROVIDER_ALIASES`, a sincronização diária do catálogo não trazia limites nem modalidades para nenhum modelo Muse: um modelo sem entrada manual ficava no piso `DEFAULT_CAPABILITIES` (200k / 64k, sem reasoning/vision) e o botão "Detect" gravava esse chute de 200k como fato `"provider"` em `modelMeta`. O schema do catálogo sobe para v4 (`CATALOG_VERSION`), para que a primeira sincronização depois do deploy refaça o arquivo mesmo que o models.dev devolva 304 (o etag não mudou, mas o mapeamento sim); sem esse bump o alias só teria efeito quando o upstream republicasse o catálogo. O arquivo antigo é substituído na primeira sincronização; não há migração a fazer à mão.
- **Muse Ember 1.1 com entrada manual de capacidades**: `PROVIDER_CAPABILITIES.muse` agora declara reasoning, vision/pdf/áudio/vídeo e os limites do models.dev (`meta/muse-ember-1.1`: contexto 1048576, saída 524288), válidos desde o primeiro start, sem depender da sincronização do catálogo nem de `capability-overrides.json`. O feed do models.dev carrega só limites e modalidades, nunca a flag de reasoning — essa continua vindo da tabela manual ou do override local. A entrada é escopada ao provider `muse`: o mesmo modelo em outro gateway (tokenharbor etc.) continua resolvendo pelos próprios números. Nota sobre combos: um membro com contexto *desconhecido* não abaixa o mínimo publicado do combo (`aggregateComboCapabilities` só considera os membros com contexto conhecido) — um combo preso em 200k está sendo segurado por um fato antigo gravado em `modelMeta`, que precisa ser apagado pelo "Detect" ou à mão. Foi o caso real do combo `forte`: as linhas antigas de `tokenharbor|muse-ember-1.1`, `tokenharbor|muse-ember-1.1:free` e `muse|muse-ember-1.1` (200k, gravadas em 11–13/dez) foram removidas à mão da instância viva, com backup em `~/.9router/backups/`.
- **Testes**: novo `muse-meta-catalog-alias.test.js` (alias, gravação de limites/modalidades no build, resolução de um modelo Muse sem entrada manual via catálogo construído — incluindo a ausência esperada do reasoning no feed — e o escopo provider da entrada manual); `model-catalog-scope.test.js` deixa de fixar a versão 3 escrita, ganha um caso que refaz um arquivo v3 com etag atual sem mandar `if-none-match` (falharia com `CATALOG_VERSION` ainda em 3) e limpa o timer que a cópia do módulo agenda.

# v0.6.3-enhanced.5 (2026-12-18)

- **Contexto de providers custom (OpenAI-compatível) lido da própria lista**: o contexto que o provider publica (`contextLength`, `context_length`, `context_window` ou `max_model_len` do vLLM, nessa ordem) agora vence o chute pelo nome do modelo em todos os leitores: a rota `/api/providers/[id]/models` (onde o chute antes sobrescrevia até um `context_length` listado, inclusive em built-ins como OpenRouter), a sincronização do catálogo da conexão e a listagem ao vivo do `/v1/models`. Quando a lista não traz contexto, o chute continua preenchido para os pickers, mas marcado com `contextLengthEstimated: true`, e o botão "Detect" e o import (manual e automático, nos dois caminhos de escrita) não o gravam mais como fato `"provider"` em `modelMeta`. Caso real: um modelo vLLM com 1M de contexto (`max_model_len: 1048576`) e id contendo "deepseek" ficava anunciado em `/v1/models` com 128k.
- **Valores antigos de contexto se corrigem**: o "Detect" agora apaga um contexto gravado como `"provider"` quando a lista atual do provider lista o modelo sem contexto (um chute gravado antes desta versão deixa de vencer o `capability-overrides.json`); se a lista não puder ser lida, nada é apagado. Quando a lista publica contexto, um nó em host público se corrige na próxima sincronização do catálogo (mais recente que o valor antigo), sem precisar de "Detect"; um nó local ou da rede interna (127.0.0.1, 192.168.x etc.) não passa pela sincronização, então o valor antigo só se corrige com "Detect" ou import. A limpeza é feita numa transação, para não apagar o que um import grave ao mesmo tempo.
- **Segurança (SSRF)**: a listagem ao vivo de nós compatíveis no `/v1/models` (`fetchCompatibleModels`) passa por `fetchPublic` com a origem configurada como confiável, como a rota do dashboard já fazia: um redirect do nó para metadados de nuvem ou outro host interno não é mais seguido (antes era um `fetch` simples que seguia qualquer redirect). Consequência: um nó local que redireciona a lista para outro host privado (outra porta ou outro IP da rede) deixa de ter a listagem ao vivo; isso fica no log como `[v1/models] live listing refused for <provider> (discovery_blocked_url)`, sem o texto do upstream nem o destino do redirect. Nó fora do ar continua sem log.
- **Testes**: `outside-src-hardening.test.js` usa `fileURLToPath` em vez de `URL.pathname` para o `cwd`, que quebrava em checkouts com espaço no caminho.

# v0.6.3-enhanced.4 (2026-12-17)

- **Teste de modelos por provider (model health sweep), só com revisão**: botão "Test models" na página do provider e rotina diária opt-in por provider (toggle "Test daily" + card no Perfil) que testam cada modelo LLM/embedding, um por vez e devagar (3 s entre testes), em cada conta elegível, pelo probe read-only em processo (sem retry, sem fallback de conta, sem tocar cooldown/sticky/uso/cota; só o refresh de token persiste, como no tráfego normal). **Nada é removido nem desativado automaticamente**: modelos que parecem descontinuados ou fora do plano vão para a lista "Needs your review" (por (id, tipo), com motivo e status HTTP), e o usuário decide por modelo (Remove / Disable / Dismiss) ou com "Apply all suggestions" (descontinuado → remove, fora do plano → desativa). Erro de cota/limite/capacidade/cobrança/auth/permissão/transitório nunca entra na lista (veto sobre o corpo bruto inteiro do erro, só em memória). A decisão do usuário passa por uma transação sob lease por provider e é revalidada contra a geração do modelo que o teste viu: se o modelo mudou desde o teste, ou se a ação exigiria efeito no id inteiro enquanto existe outro tipo com o mesmo id, nada é aplicado e a entrada continua pendente. Ao aplicar: remove modelo custom, desativa embutido/lista-viva, tombstone em `removedModels` (backup/export incluídos), remove aliases e poda combos (combo que esvaziaria fica intocado e é reportado). Travas: aquecimento, 3 erros de conta seguidos e proporção suspeita (>80% de ≥5) param o teste sem listar nada. Nada é reativado automaticamente. O teste só cobre modelos que o usuário já tem (embutidos + importados) — nunca lê a lista viva do provider. A decisão do usuário fica presa à sugestão que ele viu (`at`): uma sugestão renovada por um teste posterior é recusada, e "Apply all" aplica só as entradas que estavam na tela. Em providers com lista viva (cursor/zed/qoder, nós compatíveis) a decisão lê a lista viva uma vez para detectar outra cópia/tipo do mesmo id; se a lista não puder ser lida, nada é aplicado. 403, "account/credential not found" e status 429 aninhado (inclusive serializado e entre aspas) nunca geram sugestão. Durante o probe: redirects não são seguidos, o probe de embedding respeita o proxy da conexão (pool estrito nunca sai direto), e o log de erro do Qoder fica mudo. O lease é renovado antes de cada conta testada (pool grande não expira o lease no meio de um modelo), e um teste interrompido não mostra sugestões que não foram salvas.
- **Correções de auditoria do import automático**: modelo removido não volta no dia seguinte (tombstones consultados pelo import, com restauração manual pelo modal de import, add custom e Enable); import automático pula provider sem conta elegível (bug #2) e roda sequencial com teste; "testar antes" usa o probe read-only novo e grava suspeitos/tombstones confirmados (bug #3), com cadeado de lease compartilhado entre import, botão e rotina; erros passam a persistir só códigos (`errorCode`/`reasonCode` + status), nunca texto bruto do upstream; `internal.js` não encaminha mais a primeira API key (só o CLI token). A limpeza de tombstones do import manual agora só vale para modelos efetivamente importados. O import automático nunca sobrescreve nem ressuscita um modelo que o usuário adicionou, desativou ou removeu enquanto o teste rodava.
- **Descoberta de modelos ao vivo endurecida**: URLs configuradas passam por `fetchPublic` com a origem configurada como confiável (redirects para fora dela são recusados; endpoints locais do usuário continuam funcionando), URLs fixas de vendor usam `redirect: "error"`, e respostas carregam só `warningCode` allowlisted — sem logar corpos nem mensagens brutas.
- **Remoção**: rota paralela `POST /api/providers/[id]/test-models` excluída (sem uso na UI; disparava probes roteados em paralelo).
- **Segurança**: nenhuma ativação do probe por header/cookie/query — o probe só existe em processo. Rotas de sweep, import, custom/disabled e regras agora exigem sessão admin do dashboard (`requireDashboardAdmin`: cookie válido, ou loopback confiável sem login); API key comum e CLI token sozinhos recebem 403. settings `autoModelHealth`/`autoModelHealthRules` são retirados do PATCH genérico (donos: `/api/models/health/auto`).

# v0.6.3-enhanced.3 (2026-12-16)

- O 9Router agora encaminha chamadas de Chat Completions para `muse/muse-ember-1.1` pela API Responses da Meta, como já faz com o Muse Spark. Isso corrige o erro 403 observado com o Ember ([PR #6171](https://github.com/decolua/9router/pull/6171)).

# v0.6.3-enhanced.2 (2026-12-15)

- **Tradução Chat → Responses (`tool_choice` e `response_format`)**: preservados `tool_choice` (`none`/`auto`/`required`/função nomeada), `parallel_tool_calls` e `response_format` (`text`/`json_object`/`json_schema` mapeado para `text.format`) na conversão de OpenAI Chat Completions para OpenAI Responses (PR upstream `decolua/9router#6130`).
- **Observabilidade de respostas streaming**: `requestDetails` passa a distinguir respostas streaming com chamadas de ferramenta (`[Streaming tool calls]`) e texto Responses não capturado (`[Streaming text not captured]`) de `[Empty streaming response]` (PR upstream `decolua/9router#6131`).
- **Telemetria defensiva opt-in (`CODEX_TOOL_DIAGNOSTICS=1`)**: desligada por padrão (`0`); quando ativada, registra apenas contadores numéricos agregados de argumentos/whitespace estrutural de tool calls Codex Responses → Chat em `requestDetails.data.response.toolDiagnostics`, sem armazenar prompts, nomes, IDs ou payloads (documentado em `docs/CODEX_TOOL_DIAGNOSTICS.md`).

# v0.6.3-enhanced.1 (2026-12-15 — upstream v0.6.3 sync)

- **Sincronização upstream `v0.6.3`**: incorporada a release oficial completa (`44e0aa4f`, tag `v0.6.3`): presets nomeados no Token Saver (system prompt + conversas de exemplo com pré-pendência multi-formato e compatibilidade retroativa), opção Compact Model na configuração CLI do Claude Code (com validação e controle de acesso por API key), editor unificado de API keys (switch único pause/resume, resumo de escopo e modal aninhado de modelos), remoção da camada ambiente pesada no dashboard, fonte Material Symbols em subset, carregamento adiado do Google Analytics, batching de SSE/rAF e relógio compartilhado na página de Usage, dimensões persistidas no Provider Topology, ordenação correta de grupos e colunas de custo em `UsageTable`, seleção de chave compatível no teste de modelos, contagem dual-auth nos cards de provedor e versão `1.96.1` no header `x-command-code-version`.
- **Decisões fork vs. upstream e preservação de melhorias**:
  - `UsageStats`/`UsageTable`/`usageGrouping`: adotados `periodStats`/`liveStats`, batching rAF de SSE com evento `activity`, relógio compartilhado `TimeAgo`, skeletons, `memo()` nos gráficos/tabelas e `buildUsageGroups` (com `USAGE_VALUE_COLUMNS` corrigindo a ordenação de Input/Output em Costs); preservadas as visões `provider` e `combo` (incluindo `successRate` por combo e casos `provider`/`comboName` em `getGroupKey`), `useSyncExternalStore` em `UsageTable`, traduções e acessibilidade do fork.
  - `ProviderLimits`: adotado `<RefreshCountdown>` isolado sem perder `quotaRequestSeqRef`/`quotaAbortRef`, `connectionsError`, `shouldShowQuotaCard`, `localBalance`/FX, paginação `All` nem a ordenação `sort: "provider"`.
  - `scripts/build-icon-font.mjs`: `EXTRA_ICONS` inclui `folder_shared`, `home` e `work` (usados dinamicamente por `WebLoginButton`) para que o subset nunca perca esses ícones.
  - Mantidos os scripts `precli:pack`/`cutover:verify`/`deploy:remote`/`prepare`, `prepublishOnly`, `dompurify` direto e overrides de segurança, `./open-sse/lib/deepseek-pow-hash.js` no tracing do Next e o fast-path de `translate()` preservando espaços.
- **Endurecimento pós-auditoria independente (`audit-83281d14`, L1–L6)**: `streamHandler.js` aciona `handleDisconnect("downstream_closed")` no branch `isControllerClosed` (preservando `finalizeOnClientClose` e liberação de slot do semáforo) e propaga erro não-abort para `onFinish` em `chatCore.js` (destacando stalls e resets upstream no `lastErrorProvider` da topologia sem afetar aborts do cliente); `getInternalHeaders` em `ping.js` passa a filtrar também chaves com cota esgotada (`isKeyWithinLimit`), informar `keyName` no probe e ser reutilizado por `api/providers/[id]/test-models/route.js`; `CLAUDE_COMPACT_HEADER` unificado em fonte única (`runtimeConfig.js` reexportado por `cliTools.js`); `patchSetting` em `TokenSaverClient.js` declarado via `useCallback` antes do `useEffect`.

# v0.6.3 (2026-12-15)

## Features
- **Token Saver**: replace the single custom prompt with named presets that each hold a system prompt and example user/assistant conversations, managed and validated from the dashboard; the active preset's examples are prepended before the original messages across Messages, Responses, Chat Completions, Gemini, Kiro and Command Code request shapes (skipped when a conversation starts with tool output), and legacy single-prompt settings stay compatible.
- **Claude**: add a Compact Model option to the Claude Code CLI setup — compaction requests marked by Claude Code route to that model, the gateway validates it and enforces API key access for both the chat and compact targets, strips the private header before forwarding, and restores the previous Claude settings when the option is cleared.
- **API keys**: simplify the endpoint key editor — one pause/resume switch per key, a model-scope summary in the key list that opens the editor, and model access, usage limits and expiry saved together in one dialog with only changed fields sent; the model picker opens as a nested dialog so the editor keeps its state. (thanks @miqonee, #6114)

## Fixes
- **Dashboard rendering**: drop the full-screen ambient layer — three viewport-sized `blur(72px)` blobs with `will-change: transform` plus a `soft-light` noise overlay kept the GPU process busy on every page (hundreds of percent, under 10 FPS while moving the mouse) even when idle and with reduced motion/transparency; the static stage gradients remain, the poster-light layer stops animating, and `prefers-reduced-transparency` flattens its blend pass. (thanks @jerviscui, #6095)
- **Dashboard loading**: ship a subset Material Symbols icon font instead of the full 3.8 MB font, defer Google Analytics until the browser is idle, keep provider registry data out of lightweight config imports, import the dashboard layout directly, stop preloading Usage charts on every dashboard page, and skip runtime i18n DOM scanning on English while caching locale files.
- **Usage performance**: simplify topology effects and particle count with reduced-motion support, batch live SSE updates so period tables/charts recompute only when their data changes, share one relative-time clock, and isolate the Quota auto-refresh countdown.
- **Dashboard visuals**: replace the animated landing background with static gradients, remove the navigation backdrop blur, drop the scrim backdrop blur and use a fade for modals, and remove the full-viewport light-theme blend layer.
- **Usage**: sync live topology connections with chat requests — track concurrent requests independently, publish activity separately from batched usage stats, clear a connection as soon as its stream reaches a terminal event without dropping long-running streams, and keep in-flight requests alive with a 15-minute idle timeout.
- **Usage**: keep provider topology nodes and edges visible during live activity updates — persist the node dimensions React Flow reports and force a DOM re-measure for any node still unmeasured after 250 ms. (thanks @minhtan143, #6092)
- **Usage**: sort grouped rows by their displayed totals (cost, tokens, requests, last used) instead of the first detail row, sort the grouping column by its displayed name, and sort the Costs view Input and Output headers by the allocated cost fields. (thanks @kalaso, #6103)
- **Models**: when every active API key is restricted, model tests select a key whose allow list matches the requested model (including the chat context marker), and test errors show under compatible-provider model rows. (thanks @mj10612, #6109)
- **Providers**: count OAuth connections on API Key provider cards for dual-auth providers such as OpenDesign Go and OpenCode Go/Zen so card stats, status filters and toggles match the detail page. (thanks @hafizhlf, #6112)
- **Command Code**: send CLI version 1.96.1 in the `x-command-code-version` identity header so requests pass the upstream version gate. (thanks @shroomgaze, #6107)

# v0.6.2-enhanced.2 (2026-12-14)

- **Relatório de sucesso do combo (card em Combos)**:
  - **Um nome por membro**: a linha de sucesso grava o membro configurado (`workhorse/…`, `MS/…`), igual à de falha, em vez do provedor resolvido (`openai-compatible-chat-<uuid>/…`). No histórico antigo, o agregador junta as linhas resolvidas ao membro configurado (prefixo do `providerNodes` e aliases embutidos como `oc`→`opencode` e `cx`→`codex`), em modo fail-open. Acaba o mesmo modelo aparecendo em duas linhas, com UUID e "Historical route", e o membro configurado com "No attributed attempts".
  - **Fallback de capacidade fora do combo**: tentativas que o capacity adapter (ex.: visão) adiciona passam a gravar `meta.adapter`. Ficam fora da lista e das taxas do combo e aparecem à parte em `adapterAttempts`; linhas antigas sem a marca são inferidas pelo pool atual, nunca para um membro configurado.
  - **Taxa por requisição**: cada requisição de combo grava `meta.requestId`, herdado por combos aninhados e gerado também em chamadas fusion. O chip mostra "Requests answered · X%" (requisições com pelo menos uma resposta), e o detalhe por modelo continua contando tentativas ("attempts worked"). Janelas só com tráfego antigo voltam à taxa por tentativa; janelas mistas mostram "partial". Uma requisição cujas únicas linhas são 499 conta como falha.
  - `CAPABILITY_KEYS` exportado de `capacityAdapter.js`, sem cópia no agregador. Contagens continuam dentro do SQLite (`COUNT(DISTINCT)` com `json_valid`), e falhas de gravação de uso seguem sem afetar a resposta nem o fallback.

# v0.6.2-enhanced.1 (2026-12-13 — upstream v0.6.2 sync)

- **Sincronização upstream `v0.6.2`**: incorporada a release oficial completa (`467e8ed7`, tag `v0.6.2`): provedor ChatGPT (`cgt`/`siwc`) com Responses API, Codex `gpt-6.3-astra`/`[1m]` e CLI `0.177.1`, Cursor AgentService via proxy HTTP/TLS com import de sessão IDE e refresh DPoP, Grok no Cursor, quota do Google AI Plan no Usage, sign-in device do OpenDesign Go com Control Key no card de cota, `MiniMax-M3.1-Flash` (CN), failover Codex pré-commit de até 4 min, onboarding Antigravity sem projeto Cloud Code, chaves Moonshot/Kimi pela plataforma, budget de thinking do Kiro para chamadores OpenAI e preservação UTF-8 multipart no Ollama.
- **Fixes semânticos do merge**: `OAuthModal` passa a usar `POST` em `chatgpt/start-proxy`/`stop-proxy` (compatível com a rota endurecida que retorna `405` em `GET`); flush do `TextDecoder` no `ollamaTransform` do fork + `await` no teste UTF-8; correção do bug upstream `nowMs = Date.now` → `Date.now()` em `cursorSession.js` (evita `NaN` em `iat`/`expiresIn`) com teste sem `nowMs`; `proxyIntended` do Cursor alinhado ao `proxyFetch` (falha fechada em pool strict não resolvido); baselines de providers/aliases com `chatgpt`; capabilities `gpt-6.3-astra` (`272000`/`[1m]`) e `chatgpt` no dispatch de usage.
- **Preservação das melhorias do fork**: mantidos scripts `precli:pack`/`cutover:verify`/`deploy:remote`, `dompurify` direto e overrides de segurança, `prepublishOnly`, `localBalance`/FX, `orcarouter`/`mistral-vibe` (renumerados `p162`/`p163` após `p161` oficial = `chatgpt`), guardas SSRF/egress, fase `commentary` opt-in, F26/RH3 e todo o histórico enhanced abaixo. O provedor removido pelo oficial antes da `v0.6.2` não foi ressuscitado.
- **Endurecimento pós-auditoria independente (`audit-0.6.2-enhanced.1`)**: refresh do Cursor falha fechado sob strict proxy não resolvido (sem `fetch` direto vazando o IP do host) e repassa `proxyOptions` completo ao `proxyAwareFetch`; callback loopback do ChatGPT só grava o `client_id` emitido após validar a sessão e o `Origin` (`isLoopbackOrigin`, 403 cross-origin); `refreshChatgptToken` remove as chaves de proxy resolvidas em tempo de request antes de persistir `providerSpecificData`; `ChatGptExecutor.canRefreshCredentials` retorna `false` sem o escopo de plano, evitando refreshes inúteis em resposta ao 403 local (status 403 preservado).

# v0.6.2 (2026-12-13)

## Features
- **Cursor**: route AgentService streams through the configured HTTP proxy, support IDE session import on macOS and refresh eligible sessions automatically. Add Grok 4.7, 4.6, 4.5, 4 and 3, plus Grok Composer 2.5 and 2. (thanks @mahdidarabi, #6076)
- **Codex**: add GPT 6.3 Astra (`gpt-6.3-astra`) and its extended-context variant (`gpt-6.3-astra[1m]`), and update the Codex client version to 0.177.1 for model access. (thanks @raflyazf, #6065)
- **ChatGPT**: add a preview provider (`cgt`) for ChatGPT plans, separate from Codex and ChatGPT Web, with browser sign-in and one automatic retry if authorization fails with `invalid_grant`.
- **Google AI Plan**: show the shared monthly allowance in Usage, including remaining quota and reset times for supported models.
- **OpenDesign Go**: add device-code sign-in alongside API keys and let users enter a Control Key and Workspace ID directly on the quota card.
- **MiniMax (China)**: add `MiniMax-M3.1-Flash`. (thanks @SaladDay, #6052)

## Fixes
- **Codex**: keep queued requests eligible for failover for up to four minutes so an overload after a long wait no longer produces an empty HTTP 200 response. (thanks @raflyazf, #6064)
- **Pricing**: add rates for GPT 6.3 Astra and correct zero-cost estimates for GPT 6.2 Astra and Sol, including the pricing tier above 272K input tokens. (thanks @raflyazf, #6065)
- **Google AI Plan**: handle sign-in callbacks on the server, avoid repeated consent prompts and show authorization errors instead of a success page. An unsupported per-user quota check no longer marks a valid connection as failed.
- **Antigravity**: request a Cloud Code project when an account has none and use the returned project ID to avoid first-use 403 errors.
- **Kimi**: validate and route Moonshot Platform API keys through `api.moonshot.ai` instead of the Kimi Code endpoint, which rejected them with 401. (thanks @Marius-Ar, #6062)
- **Kiro**: translate OpenAI reasoning effort into a thinking budget for Claude models while preserving explicit Kiro settings and native GPT reasoning options. (thanks @nvcc1701, #6078)
- **Ollama**: preserve accented text, CJK characters and emoji when a UTF-8 character spans two streaming chunks. (thanks @CJstate, #6051)
- **Cursor**: report AgentService authentication errors instead of returning an empty reply. (thanks @mahdidarabi, #6076)
- **Dashboard**: remove the empty column from CLI tool cards, align sidebar spacing, simplify the total cost display and hide pagination on single-page quota lists.

# v0.6.1-enhanced.3 (2026-12-12)

- **Acúmulo desde a `.1`, integrado na `.2`**: correções e endurecimento no gateway (tradução/streaming entre formatos, raciocínio/thinking, failover de combos e liberação de locks de uso), em chaves de API e respostas de conexão, nas guardas de egress/SSRF e em mídia/busca (imagens, TTS/STT), além de ajustes no dashboard, em scripts de deploy/segredo e nos workflows de CI.
- **Renovação proativa de tokens com dono único**: removidos os inícios redundantes do `backgroundTokenRefresh` no custom-server e no `initializeApp`; a renovação passa a ser responsabilidade apenas do scheduler `tokenHealth` (boot do servidor, inclusive em modo gateway-only), sem sweeps duplicados contra refresh tokens rotativos. O switch efetivo passa a ser `TOKEN_HEALTH=off`.
- **Uso (`UsageTable`)**: a persistência dos grupos expandidos vira external store via `useSyncExternalStore` — sem `set-state-in-effect`, sem reescrever a preferência no mount e sem mismatch de hidratação; com o storage totalmente bloqueado (leitura lançando erro), expandir/recolher continua funcionando na sessão (fail-open).
- **Testes**: `key-access-handlers` isola a resolução DNS de `example.com` com fixture pública determinística (`vi.mock` parcial de `node:dns`, escopado ao arquivo), eliminando o timeout offline por latência do resolver; nenhum código de produção alterado nesse item e a validação SSRF real continua executando sobre o endereço fixturado. Cobertura nova para a persistência/hidratação do `UsageTable` e para o dono único do `tokenHealth`.

# v0.6.1-enhanced.1 (2026-12-11 — upstream v0.6.1 sync)

- **Sincronização upstream `v0.6.1`**: incorporada a release oficial completa (`2fb8f56f`, tag `v0.6.1`) mais o único commit posterior à tag (`17427458`, animações de fluxo do topology na página de uso). Entram o provedor OAuth `google-ai-plan` (`gaip`) com DPoP por sign-in e o fence de billing do plano, o sign-in do OpenCode Console (device code) para Go e Zen, a descoberta live de modelos da MiniMax com limites próprios e `MiniMax-M4`/`M3.1 Flash`, limites e expiração por API key (`401 key_expired` / `429 quota_exceeded` com `x-should-retry: false`, edição de nome/nota e medidor por linha), `Eleven v4 Turbo`/`Fish Audio Drama 3` e voz vinda do corpo, OpenRouter TTS por `/api/v1/audio/speech`, o glass design em usage/endpoint/providers/combos/quota/CLI tools, o filtro de status de provedor no header, o botão de limpar nos inputs, o prefill de nome `<provider> <n>` e o toggle de conexões de mídia nos cards, além da i18n de Combos/Token Saver (vi, zh-CN, id, th) — incluindo `placeholders`, `title` e `aria-label` traduzidos em runtime.
- **Correções oficiais absorvidas**: liberação do lock 429 assim que uma leitura fresca de uso prova que a cota voltou (com sonda em background de Claude/Codex enquanto outra conta atende), probe de uso do OAuth Claude para limpar locks resetados fora do 9Router, identidade Claude Code em primeiro lugar nos prompts de sistema de bloco único (token saver), handshake do Responses segurado por `response.metadata` no Codex (overload in-stream → failover/503 em vez de 200 vazio), remoção de lookaround de regex no schema de tools do Codex, timeout de SSE parado ao bufferizar JSON no Responses (`RESPONSES_JSON_IDLE_TIMEOUT_MS`, 504 roteável), `stop` omitido no Muse Ember 1.1 Free do OpenCode Go, venv do pipx no Headroom e bumps de segurança (`node-forge`, `dompurify`, `ws`, `cross-spawn`, `minimatch`).
- **Preservação das melhorias do fork**: mantidos `capability-overrides.json`, `resolvePickerModels`, `LIVE_CATALOG_PROVIDERS`, os provedores `orcarouter` e `mistral-vibe` (renumerados para `p161`/`p162` no índice do registro, depois do `p160` oficial = `google-ai-plan`), o rastreador de saldo local BRL/USD com FX, o sync de catálogo por conexão (`Sync` no card, `DetectMetaButton`, chips de meta/lifecycle), os coletores de cota (Alibaba/QwenCloud/Mistral) com re-leitura de conexão antes do dispatch de cookie, `hasQuotaCookie` na resposta de conexão (agora também removendo `dpopJwk`, a chave nova da v0.6.1), as guardas `strictTls`/`strictProxy`/`disableEnvFallback`, a política de saída de combos (`primary`/`min`) e o badge de saúde do provedor no header da lista.
- **Banco de dados**: `SCHEMA_VERSION` sobe de 4 para 5. A v0.6.1 acrescenta colunas em `apiKeys` (`note`, `limitType`, `limitValue`, `limitReset`, `expiresAt`) e o índice `idx_uh_key_ts`, que a sincronização aditiva aplica sozinha; o bump mantém o backup de segurança pré-mudança disparando para um banco de fork em v4 (e para um banco oficial em v2). O índice do fork `idx_uh_conn_ts` convive com o novo.
- **Decisões de conflito**: onde as duas implementações se sobrepõem vale a oficial — o glass/`pointer-coarse` → `sm:`/`lg-*` das telas, os `aria-label` interpolados (a tradução acontece no runtime de i18n, não no `translate()` da JSX), o `@layer base` + `@import "material-symbols/outlined.css" layer(base)` do `globals.css` (o fork resolvia o mesmo bug com `@font-face` próprio; o `@font-face` e o bloco duplicado foram descartados), a remoção dos toggles duplicados em `providers/page.js`, o header de duas linhas com `aria-sort` + botão de ordenação em `UsageTable`, e o restyle das tabelas de cota/uso. `translate()` manteve o splice que preserva os espaços em volta do texto traduzido (a versão oficial perde o espaço e renderiza "1Conectado"), agora com o binding `core` da oficial.
- **Correção de auditoria — egress e limites por chave**: a rota `GET /api/usage/[connectionId]` combina as duas intenções — o fork mantém FX/saldo local e a re-leitura da conexão antes de dispatchar cookies, a oficial acrescenta a leitura forçada para contas em 429 e a liberação do lock via `releaseRateLimitFromUsage` — sem perder `strictProxy`/`disableEnvFallback` dos coletores de cookie.

# v0.6.1 (2026-12-11)

## Features
- **Google AI Plan**: add the `google-ai-plan` (`gaip`) OAuth provider that serves Gemini 4 and Flash-Lite from a Google AI Ultra allowance through Gemini Interactions — PKCE + OIDC sign-in with a per-sign-in DPoP key bound to the refresh token, Gemini-shaped routing with thought signatures replayed across turns, a billing fence that sends only the plan bearer, Google's 429/403 error matrix, and a dashboard Test that probes the plan quota.
- **OpenCode Go / Zen**: add OpenCode Console sign-in (device code) as a second auth mode next to API keys; tokens refresh through the Console and the access token is used as the inference bearer.
- **MiniMax**: discover models live from the OpenAI and Anthropic model endpoints (cached 10 minutes per connection, static list as fallback), publish them in `/v1/models` with MiniMax's own output limits, and add MiniMax-M4 (1M context, 262144 output) plus M3.1 Flash to the API-key catalogs. (thanks @mikkihugo, #6045, @octo-patch, #6038)
- **API keys**: per-key usage limits in USD or tokens per period (daily/weekly/monthly) and optional expiry — `/v1` answers `401 key_expired` / `429 quota_exceeded` with `x-should-retry: false`; edit a key's name and note, and see a usage meter on each key row.
- **TTS**: add Eleven v4 Turbo and Fish Audio Drama 3, and accept the voice from the request body. (thanks @cristianob, #6049)
- **Dashboard**: liquid-glass restyle across usage, endpoint, provider, combo, quota and CLI tool screens with polished mobile layouts; provider status filter moved into the header; clear button on inputs; new connections prefilled with the next free `<provider> <n>` name; toggle media provider connections from their cards.
- **i18n**: translate the Combos and Token Saver pages (vi, zh-CN, id, th), including placeholders, titles and aria labels.

## Fixes
- **Auth**: release a 429 lock as soon as a fresh usage read shows quota is back (reset or bought outside 9Router), and run Claude/Codex lock probes in the background while another account serves; 401/403 and soft failures keep the lock.
- **Claude**: probe the live OAuth usage endpoint to clear locks reset in claude.ai or Claude Code (at most once per connection every 5 minutes), and clear model locks after the dashboard reset consumes a grant. (thanks @chisewaguri, #6003)
- **Token Saver**: keep the Claude Code identity block first on single-block system prompts so OAuth-backed Anthropic nodes stop 429-locking Opus/Sonnet. (thanks @helmipradita, #5775)
- **Codex**: hold the Responses handshake through `response.metadata` so an in-stream overload fails over or returns a real 503 instead of an empty 200; strip regex lookahead/lookbehind from tool schema `pattern` that Codex rejects. (thanks @raflyazf, #6046, @mj10612, #6041)
- **Responses**: time out stalled upstream SSE while buffering a JSON reply and return a routable 504 so combos fall back (default 120s, `RESPONSES_JSON_IDLE_TIMEOUT_MS`). (thanks @mj10612, #6050)
- **OpenRouter**: route TTS through `/api/v1/audio/speech` and return the binary audio with the upstream content type. (thanks @cristianob, #6049)
- **OpenCode Go**: omit `stop` when forwarding requests to Muse Ember 1.1 Free so the upstream accepts clients that send stop sequences. (thanks @cristianob, #6048)
- **Headroom**: resolve the pipx venv before probing so extras detection and install target the right Python, and handle paths with spaces. (thanks @mohamadkheiry, #6024)
- **Security**: bump node-forge, dompurify, ws, cross-spawn and minimatch to patched versions; `npm audit` is clean for root and CLI.
# v0.5.131-enhanced.1 (2026-12-11 — upstream v0.5.131 sync)

- **Sincronização upstream `v0.5.131`**: incorporadas todas as novidades e correções da release oficial `v0.5.131`, incluindo o transporte TLS do Claude Code até a Anthropic de primeira parte (`wreq-js` 3.3.0 e reinstalação da cópia de runtime abaixo do piso declarado), a continuidade de thinking assinado do Claude (envelope CAIS/CAQS, assinaturas lembradas pelo gateway, reenvio único sem os blocos restaurados), `xAI` TTS/STT (síntese de voz Grok e transcrição de arquivo), o provedor de busca `Desearch`, modalidades de imagem/vídeo/documento no `GLM-5.4`, capacidades declaradas para modelos customizados (`customModels`), pickers tipados filtrando por tipo antes da deduplicação, os metadados de budget Vibe da Mistral (`metadata.call_source`), `TokenType` no refresh de catálogo da Kiro, cookies `__Host-` host-only no Muse Web, o alias de reasoning do OpenDesign Go, `uniqueItems` removido do schema de tools e uso de imagem no Codex, a sonda da daemon Tailscale via `execFileSync`, `ttsConfig.models`/voz do corpo no TTS com limpeza de estado da conta no sucesso, o protocolo `BidiGenerateContent` do Gemini Live no STT (PCM + `audioStreamEnd`), o router `fal-ai` da HuggingFace, o back-off em cotas com `rate_limit_exceeded`/TPM/RPM e o keep-alive/retry de sockets obsoletos no despachante de proxy.
- **Preservação das melhorias do fork**: mantidos o overlay local de capacidades (`capability-overrides.json`) com precedência sobre as capacidades declaradas no banco, a resolução de catálogo do picker (`resolvePickerModels`: live → catálogo armazenado → registro), a lista única `LIVE_CATALOG_PROVIDERS` (qoder/qoder-cn), `mistral-vibe`/`orcarouter`, limites 1M da Mistral/SubQ/Basalt, ids GLM com hífen, execução única de TTS/STT com refresh de token, `recordModalityUsage` e `clearAccountError` best-effort, a política de saída de combos (`primary`/`min`), as guardas de segurança (`strictTls`/`strictProxy`/redaction/circuit-breaker), os coletores de cota e a recuperação de proxy, e o `runtimeRequireFor` do `lazyRuntime` (o bundler reescreve o import estático de `createRequire`).
- **Decisões de conflito**: `geminiLiveStt.js` adotou integralmente a fiação nova do upstream (áudio PCM decodificado, ack `setupComplete`, fechamento com `audioStreamEnd`, abort pelo `signal`) e a rotação por `goAway` do fork foi retirada — a retomada por byte-offset dependia do envelope `realtimeInput.mediaChunks` e das regras de replay antigas, e a semântica de retomada no protocolo novo não pôde ser verificada offline (sem API live), então reimplementá-la às cegas arriscaria transcrição duplicada ou perdida; fica documentada como pendência explícita. `buildModelGroups` voltou a aceitar catálogo live de qualquer provedor (o chamador já limita a lista `LIVE_CATALOG_PROVIDERS`), preservando o teste upstream do picker tipado. `capabilities.js` mantém a assinatura com proveniência do fork (`catalogProvider`, limites conhecidos) e aplica as capacidades declaradas no banco antes do overlay, para que um `false` explícito do operador continue vencendo.
- **Correção de auditoria — política de proxy no replay TLS do Claude**: o adapter `CLAUDE_TLS_DIRECT_FETCH` passou a receber a política de proxy do chamador (novo 4º argumento de `directFetch`, propagado por `proxyFetch`) e a reutilizá-la no replay nativo que substitui a wire do Claude Code quando o handshake `wreq-js` falha por CA não confiável, em vez de reconstruir `{ enabled, url }`. Antes, o objeto reduzido descartava `strictProxy` (um retry de proxy que falhasse podia responder por conexão direta), `disableEnvFallback` (o replay voltava a considerar `HTTPS_PROXY`) e `suppressErrorLogs`; agora `url` fica fixado no proxy já resolvido, `noProxy`/`connectionNoProxy` (já aplicados) são descartados para não reexcluir esse proxy, e `proxyIntended`/`forceFreshSocket`/`signal`/`strictTls` seguem intactos — aborto não é reenviado nem desliga a wire, `strictTls` impede o downgrade inseguro no replay e o caminho de relay continua retornando antes do adapter. Coberto por `tests/unit/claude-tls-proxy-policy.test.js` (9 casos offline, transportes mockados: falha fechada sob `strictProxy`, sucesso normal, fallback não-estrito preservado, env fallback suprimido, log suprimido, relay intocado, aborto sem replay e `strictTls` ponta a ponta).

# v0.5.131 (2026-12-09)

## Features
- **Claude**: ride the Claude Code TLS wire to first-party Anthropic — replay the captured ClientHello and handshake through wreq-js and write request headers in Claude Code's order and casing, falling back to the native path while wreq-js loads or when a TLS-inspecting proxy makes the handshake fail; bump wreq-js to 3.3.0 and reinstall a runtime copy below the declared floor instead of importing it.
- **xAI**: add Grok speech synthesis and file transcription. (thanks @mohamadkheiry, #6022)
- **Search**: add the Desearch web search provider. (thanks @Chkhikvadze, #6020)

## Fixes
- **Claude**: keep signed thinking across turns and signature format changes — recognise the CAIS/CAQS envelope, stop dropping signed-but-textless blocks Anthropic accepts, remember signatures issued through the gateway so a future format replays without a code change, keep signed thinking server-side for clients that only receive reasoning text, and resend once without restored blocks when Anthropic rejects them.
- **OpenDesign Go**: lift the chat-lane reasoning alias so `delta.reasoning` reaches OpenAI-shaped clients as thinking, matching the Responses lane. (thanks @hafizhlf, #6033)
- **Codex**: strip the unsupported `uniqueItems` tool schema keyword on dispatch; return image token usage in JSON, the final streaming done event and binary response headers. (thanks @mrnim94, #5834, @mohamadkheiry, #6023)
- **Muse Web**: seed `__Host-` cookies host-only so Chrome stops rejecting the whole `addCookies()` batch with "Invalid cookie fields". (thanks @henriqueroldan, #6017)
- **Mistral**: route Vibe-scoped keys through `metadata.call_source = "vibe_code"` so requests bill against `vibe_budget` instead of failing with HTTP 402 once `api_budget` is exhausted. (thanks @thienpvt, #6027)
- **Tailscale**: probe the daemon with `execFileSync` so pgrep no longer matches its own `/bin/sh` wrapper on dash systems, restoring Enable and the watchdog. (thanks @keicodex, #5991)
- **TTS**: fall back to `ttsConfig.models` and forward the body voice for config-driven providers such as Fish Audio, and clear the unavailable account state after a successful speech request. (thanks @keicodex, #5990, #5992)
- **STT**: use the Gemini Live `BidiGenerateContent` wire protocol for audio uploads — stream PCM as `realtimeInput.audio`, wait for the `setupComplete` ack, close with `audioStreamEnd`, and register `gemini-3.5-transcribe-live` with TEXT response modality. (thanks @mohamadkheiry, #6026)
- **HuggingFace**: send fal's own JSON through the Inference Providers router for `fal-ai` paths while self-hosted endpoints keep the legacy `{ inputs }` payload and binary reply. (thanks @juniorgaudencio00-code, #5998)
- **Kiro**: send `TokenType` in catalog refresh for API-key and external-IdP credentials so the live catalog populates instead of falling back to the static one. (thanks @keicodex, #6008)
- **Capabilities**: GLM-5.4 accepts image, video and document input; honor the capabilities a user declares for a custom model by reading the `customModels` kv scope server-side and applying only explicit booleans. (thanks @DeffaldoFarel, #5995, @pgedeon, #5984)
- **Models**: show registered custom models in typed pickers by filtering the catalog and registrations by the requested kind before deduplicating. (thanks @mj10612, #6015)
- **Fallback**: back off on provider quota wording the rules table missed — `rate_limit_exceeded`, tokens/requests per minute and "exceeded your current quota" now lock the model and skip the throttled member instead of retrying it for the whole quota window. (thanks @TINGyu123644, #5983)
- **Proxy**: cap keep-alive and replay stale sockets on the proxy dispatcher. (thanks @mahdidarabi, #6029)

# v0.5.128-enhanced.1 (2026-12-05 — upstream v0.5.128 sync)

- **Sincronização upstream `v0.5.128`**: incorporadas todas as novidades e correções da release oficial `v0.5.128`, incluindo filtros RTK (`pytest`, `go test -json`, normalização ANSI/CR e isenção de ferramentas de leitura), botão **Reconnect** para conexões OAuth, pools de deployment do Azure, melhorias de identidade/cloaking/pricing do Claude (2.1.337, cache 1h 2x, long-context, classificação de erros), recuperação de cota e handshake bootstrap do Codex, `GLM-5.4` (1M + `thinkingCanDisable: false`) e cap de 200K no Command Code, `minimax-m3.1-flash` no NVIDIA NIM, TLS `X25519:P-256:P-384` por padrão, `trustedOrigins` no SSRF guard para SearXNG local e melhorias de Antigravity/Gemini/Kiro/Ollama/Dashboard.
- **Preservação das melhorias do fork**: mantidos `capability-overrides.json`, limites 1M da Mistral / SubQ / Basalt, política de saída de combos (`primary`/`min`), `runFirecrawl` com `providerConfig.baseUrl` e fallbacks, atomidade `structuredClone` no RTK, coletores de cota Alibaba/QwenCloud e Mistral, guardas de segurança (`strictTls`/`strictProxy`/redaction/circuit-breaker) e `mistral-vibe` no registro.

# v0.5.128 (2026-12-05)

## Features
- **RTK**: add pytest and `go test -json` filters that keep failures verbatim (whole FAILURES/ERRORS section, every line of a failed test, package and build errors) while dropping passing output; normalize ANSI/OSC, carriage-return redraws and trailing blanks upstream-style, and exempt Read/read_file/view results so a later Edit still matches the bytes on disk.
- **Dashboard**: add Reconnect to an OAuth connection — rerun the provider login and write the new tokens onto the same row, keeping id, name, priority, settings and clearing stale errors and locks. (thanks @pablowinck, #5942)
- **OpenCode Go**: register `jev-1.14` as a System One model and route `/v1/systemone` through the Go lane. (thanks @mj10612, #5935)

## Fixes
- **Claude**: keep one device and account uuid per connection — the uuid read from the OAuth profile, cached 12 hours — so a token refresh no longer looks like a new machine, and UA, entrypoint and billing stay identical.
- **Claude**: add the Claude Code identity line for other clients, keep native tool names unsuffixed, and close empty tool calls with `"{}"`. (thanks @tjeudaotu, #5940, @brennanmceachran, #5956)
- **Claude**: drop what Anthropic 400s on — forced `tool_choice` with thinking, `top_k`, invalid `top_p` — falling back to `auto` where thinking cannot be disabled.
- **Claude**: advertise 2.1.337 and its measured betas, keep `Accept: application/json` while streaming, and lock a unified 429 only for its real reset window.
- **Pricing**: bill Claude at its published rates (Sonnet 5.5 cache reads, Fable 5.1, Opus 5/4.8/4.7, Mythos 5.x), bill 1-hour cache writes at 2x input, apply the long-context tier, and keep models.dev costs in the daily catalog sync. (thanks @zierocode, #5919)
- **Command Code**: seed `zai-org/GLM-5.4` so `/api/models` and the Combo selector list it, and advertise the enforced 200K output cap instead of 384K on the generic fallback. (thanks @keicodex, #5978, @aniruddhaadak80, #5881)
- **NVIDIA NIM**: coerce string-typed numeric schema constraints so tools no longer return an empty completion, drop `thinking` for minimax, and add `minimax-m3.1-flash` with the OpenAI thinking format. (thanks @khoipm06, #5929, @lutfailham96, #5948)
- **Antigravity**: mirror native request identity (`trajectory_id`, step labels, Claude tool-result turns), bound upstream 429 re-sends and answer an identical refused body locally, preserve inline text attachments with their charset, restore persisted Gemini tool signatures, and strip Claude Code/Codex/ZCode identity lines that trigger fake 429s. (thanks @hoangtuan2k5, #5918, @mj10612, #5894)
- **Codex**: hold the Responses handshake so a startup overload can rotate accounts before the stream is committed, and probe the usage endpoint to clear locks reset outside 9Router. (thanks @chisewaguri, #5924)
- **Kiro**: treat `auto` as vision-capable, resolve provider aliases in the capacity adapter, and catch network/parse errors in `refreshKiroToken` instead of returning an empty 500. (thanks @aniruddhaadak80, #5876, @ralzxz, #5954)
- **Gemini**: walk schema nodes and property maps separately so a parameter named `required`, `items` or `properties` is no longer dropped, and keep only fields the proto defines. (thanks @mj10612, #5920)
- **Stream**: exempt Ollama's native NDJSON streaming from the non-SSE guard, so `ollama.com/api/chat` streams again while HTML error pages stay blocked. (thanks @vfh-tech, #5938)
- **TLS**: default to `X25519:P-256:P-384` so networks that reset the PQ-hybrid ClientHello still connect; `NINEROUTER_TLS_ECDH_CURVE` still wins.
- **Azure**: add opt-in deployment pools — publish every active deployment in `/v1/models` and route a request to the connection that serves it. (thanks @mj10612, #5901)
- **CodeBuddy**: emit exactly one `[DONE]` and normalize finish reasons without inventing success after an upstream error. (thanks @mj10612, #5902)
- **MiniMax**: configure the response-header timeout for both Code regions and surface a connect timeout as a timeout, not a client abort. (thanks @mj10612, #5889)
- **Models**: publish context and output limits for custom catalog gateways, recognize hyphenated GLM ids, and bump the catalog schema so the next sync repopulates them. (thanks @mj10612, #5895)
- **Quota**: classify unreported Ollama Cloud limits as unknown, exclude them from bulk enable/disable, and keep undated accounts in order when sorting by reset time. (thanks @mj10612, #5898)
- **Search**: let the deployment-configured SearXNG endpoint (loopback or private network) pass the SSRF guard while client-supplied URLs and redirects stay re-validated. (thanks @hafizhlf, #5912)
- **Web Fetch**: move Firecrawl scraping to v2 and reject the unsupported plain-text format locally. (thanks @mj10612, #5888)
- **Zed**: require the PKCS#1 v1.5 fallback to yield 16+ printable ASCII characters, so random bytes are no longer accepted as an access token. (thanks @nitsuah, #5925)
- **CLI**: default Claude Code Sonnet to `claude-sonnet-5-5` ahead of the 4.5 retirement. (thanks @EslamOsama00, #5874)
- **Dashboard**: persist the chosen language in the browser and fall back to the cookie, then English. (thanks @mj10612, #5891)
- **Build**: re-export `getCodexUsage` so the CLI build resolves the import used by Codex quota recovery.

## Additional contributions
- GitBook dependency update. (thanks @nitsuah, #5921)
- Safer RTK filters. (thanks @tjeudaotu, #5941)
- GLM-5.4 support. (thanks @professional-ALFIE, #5945)
- ChatGPT Web image downloads. (thanks @muhamadgalihsaputra, #5964)
- README corrections. (thanks @mir-ashiq, #5966)
- Numbered-line detection in RTK. (thanks @aniruddhaadak80, #5973)

# v0.5.123-enhanced.10 (2026-12-03)

- A página do provedor separa modelos disponíveis dos desativados, que podem ser restaurados em uma seção recolhida.

# v0.5.123-enhanced.9 (2026-12-03)

- O painel de combos distingue tentativas por modelo, rotas do histórico e configuração do roteador.
- Os painéis de provedores e uso distinguem contas habilitadas, erros de consulta e filtros sem resultados.
- O coletor de quota do Alibaba e QwenCloud aceita exportações JSON dos cookies do console.

# v0.5.123-enhanced.8 (2026-12-03)

- **Firecrawl (API v2)**: migração do endpoint de `/v1/scrape` (descontinuado em 10/12/2026 às 15:00 UTC passando a retornar HTTP 410) para `https://api.firecrawl.dev/v2/scrape` em `open-sse/providers/registry/firecrawl.js` e `open-sse/handlers/fetch/index.js` (que passa a respeitar `providerConfig.baseUrl`), remoção de `"text"` da lista de `formats` suportados (a API v2 aceita apenas `"markdown"` e `"html"`, rejeitado com HTTP 400 antes do `fetch`), tratamento de erros `{ success: false }` e nota sobre o cache padrão de 2 dias (`maxAge: 172800000`) na v2. Adicionada cobertura de testes unitários em `tests/unit/web-fetch-formats.test.js`.
- **Segurança (`llm7`)**: `case "llm7"` em `src/app/api/providers/[id]/test/testUtils.js` agora valida `providerSpecificData.baseUrl` com `isProbeableBaseUrl` antes de enviar a chave de API (resolvendo a pendência registrada na `.1` e o item M1 da auditoria).
- **UX e diagnósticos (auditoria pós-`.7`)**: `EditConnectionModal` agora captura erros de `localBalanceAction` em `saveError` e remove o bloco de erro duplicado acima do campo de chave; `ConnectionsCard` propaga falhas HTTP do `PUT` de conexão para o modal em vez de silenciar erros 400; `GET /api/usage/[connectionId]` volta a expor `error.message` nos logs e na resposta 500 para provedores fora de `alitp-intl`/`qwencloud` mantendo a redaction para Alibaba/QwenCloud; e `hasQuotaCookie` passa a ser emitido apenas em conexões `alitp-intl` e `qwencloud` (sem alterar a redaction de `cookie` e demais segredos em outros provedores).
- **Relays externos (nota operacional)**: quem implantou um relay Cloudflare/Vercel/Deno/Netlify usando os templates anteriores à `v0.5.123-enhanced.7` deve reimplantá-lo a partir do template atualizado para que `redirect: "manual"` passe a valer no salto upstream.

# v0.5.123-enhanced.7 (2026-12-03)

- **Alibaba Token Plan & QwenCloud (Quota Tracker)**: removido o medidor local estimado de créditos do Alibaba Token Plan (antigo estimador em `open-sse/services/usage/alibabaTokenPlan.js`, helper morto `localQuota` em `quotaShared.js`, script `scripts/alitp-calibrate.mjs` e ID fantasma `qwen-cloud-token-plan`), mantendo intacto o rastreador independente de saldo local (`localBalance.js`). As chaves legadas em `providerSpecificData` (`alitpResetAt`, `untrackedCredits7d`, `untrackedCredits7dWindowStart`) passam a ser ignoradas silenciosamente sem migração destrutiva.
- **Visualizador real de cota via cookie do console (`alitp-intl` e `qwencloud`)**: novo coletor em `open-sse/services/usage/alibabaTokenPlan.js` consultando diretamente os gateways oficiais (`bailian-singapore-cs.alibabacloud.com` e `cs-data.qwencloud.com`) com descoberta/retry automático de `sec_token`, suporte às janelas de 5h, semanal e mensal, detecção de planos não suportados (Team/China) e cache compartilhado em `globalThis` (TTL de 5 min, deduplicação in-flight, cache negativo para sessão expirada e invalidação imediata no `PUT`/`DELETE` da conexão). Habilitados `features.usage` e `features.usageApikey` no registro de `qwencloud`.
- **Segurança e UX do cookie de cota**: validação estrita ASCII visível do cookie antes de qualquer `fetch` (prevenindo vazamento do segredo em exceções de `Headers`/`undici`), blindagem de erros/logs em `/api/usage/[connectionId]`, modo proxy *fail-closed* (`strictProxy: true` para pools configurados/erro e bloqueio de relay não-HTTPS), TLS estrito (`strictTls: true`) e `redirect: "manual"` em todas as requisições de credencial e nos 4 templates de relay, redaction das chaves de cookie/`sec_token` nas respostas de API com flag booleana derivada `hasQuotaCookie` (limpeza atômica de aliases e merge transacional no `PUT`), nova regra no `scripts/check-no-secrets.mjs` para tickets de sessão (`login_aliyunid_ticket` / `login_qwencloud_ticket`), e seção **"Cookie do Console (Cota)"** no `EditConnectionModal` com atualização forçada (`force: true`) e cancelamento de polling antigo no Quota Tracker. Nota de custódia: como as chaves de API, o cookie salvo integra os exports locais protegidos do banco (`/api/settings/database`), não possui transporte próprio de cloud-sync, e trafega pelo relay HTTPS do usuário quando configurado.

# v0.5.123-enhanced.6 (2026-12-02)

- Visualizador de cota da Mistral no Quota Tracker: novo coletor `open-sse/services/usage/mistral.js` consultando `GET /v1/billing/subscription`, `GET /v1/billing/budget` e `GET https://console.mistral.ai/api/vibe/whoami` (inspirado no `giienew/9router-pro` + detecção de lane `CHAT`/`API` do `OmniRoute`), exibindo o medidor correspondente a cada chave (`Vibe (USD)` ou `Studio/API (USD)` com data de reset, ou ambos em fallback) e habilitando `features.usage` / `features.usageApikey` no registro da Mistral.

# v0.5.123-enhanced.5 (2026-12-02)

- Mistral em combos (port do oficial `#5510` integrado ao `#5768` + clamping de esforço): `DefaultExecutor.transformRequest` agora injeta `reasoning_content` antes de `stripUnsupportedParams`, evitando que `mistral`, `groq` e `cerebras` recebam o placeholder `" "` rejeitado com HTTP 422 (`extra_forbidden`) em modelos DeepSeek multi-turn. O transport da Mistral declara `thinkingFormat: "openai"` e normaliza blocos `content[]` (`thinking` + `text`) em streaming passthrough, translate, SSE→JSON e non-streaming. Os níveis de `reasoning_effort` são validados/clampados para os enums aceitos por cada modelo na Mistral (`deepseek-v4*`: `none|low|high|xhigh|max`; `zai-glm-5*`/`zai-glm-latest`: `low|high|max`; `mistral-large-4*`/`mistral-large-latest`: `low|medium|high`), evitando HTTP 400 quando clientes enviam `medium`/`none`/`xhigh`. Adicionadas capacidades de 1M (`1048576`) e visão para os IDs com hífen (`deepseek-v4-1-flash-1017`, `zai-glm-5-3*`, `zai-glm-5-4`, `zai-glm-latest`) para que combos com membros Mistral não caiam para 200k.

# v0.5.123-enhanced.4 (2026-11-30)

- `GET /api/models` faz uma só `lookupModelCapabilities` por modelo (antes: caps + `hasKnownContextLimits` + `hasKnownOutputLimits` = 3 walks no catálogo). Corrige o timeout do f2 no CI após o `.3`. Workflow de testes instala `ffmpeg` e isola `XDG_CONFIG_HOME`; testes de `cli-connect` / `devin-cli` deixam de depender do env herdado do runner.

# v0.5.123-enhanced.3 (2026-11-28)

- Combos em fallback ordenado: `/v1/models` e o dashboard anunciam `max_completion_tokens` do **primeiro assento** (primário), não o mínimo entre os membros. `context_length` continua o **mínimo**. Round-robin / smart / fusion seguem anunciando o mínimo de saída (conservador). O clamp físico por membro (ex.: Workhorse/Basalt 16.384) não muda. `context_length` e `max_completion_tokens` são estimativas independentes — o cliente não deve tratar `(contexto − saída)` como orçamento seguro de prompt. Combos aninhados usam a estratégia efetiva do filho; a guarda de ciclo no discovery alinha com o `comboPath` do chat.

# v0.5.123-enhanced.2 (2026-11-23)

- O Qwen3.8 GGUF do Basalt anuncia visão, contexto de 65.536 tokens e até 16.384 tokens de saída. Modelos personalizados de nós OpenAI-compatible podem encaminhar o ID público para o `upstreamModelId` cadastrado, preservando a variante `-vision` para clientes existentes.

# v0.5.123-enhanced.1 (2026-11-23 — upstream v0.5.123 sync)

Merge do oficial decolua/9router v0.5.120–v0.5.123 (41 commits). A suíte passa sem falhas e a lista de falhas conhecidas segue vazia; rodar o gate com `TZ=UTC` (ver pendências).

- Do oficial (provedores): Synthetic (a chave é validada em `/v2/quotas`), DeepRelay, OpenDesign Go e QwenCloud, os três primeiros com leitura de quota. GPT 6.2 Sol e Astra no Codex, com a identidade de cliente do Codex em 0.167.1. Lista de modelos do Alibaba Token Plan atualizada.
- Do oficial (Antigravity e Kiro): Gemini 4 Hydrogen com decodificação longa (um `max_tokens` acima de 64K chega a 1M de saída num só turno) e os níveis Neon, além dos níveis `max` do Claude 5.5. A impressão digital do Antigravity passa a Hub 2.33.0. O Kiro se identifica como Kiro IDE 1.4.154 em toda chamada, inclusive na renovação do token, e ganha o fallback `CreateResponse` (`/v1/responses`) quando recebe 429 `USER_REQUEST_RATE_EXCEEDED`.
- Do oficial (correções): o cabeçalho de cobrança do cliente não entra mais no prompt de sistema do Claude que vai para o cache; Mistral com conteúdo em lista emite `text_delta` como texto; catálogos do Cloudflare AI e do System One atualizados, e o System One desembrulha o envelope `result` do Cloudflare; o Pi (CLI) recebe entrada, raciocínio e níveis de pensamento do modelo; o ElevenLabs atualiza os modelos de TTS e respeita o campo de voz da OpenAI; embeddings da NVIDIA com `input_type`; contagens em bilhões e trilhões nos gráficos de uso; o Command Code e o Claude aparecem nos seletores com o catálogo ao vivo.
- Do oficial (economia de tokens): nova opção REA allow. No fork ela só atua com o economizador de tokens ligado, então `x-9router-token-saver: off` continua desligando também esta injeção.
- Do oficial (dependências): `next` e `@next/third-parties` `^16.4.6`, `eslint-config-next` 16.4.6, `node-forge` `^1.4.3`, `vitest` `^4.1.12`, e `overrides` de `minimatch` e `brace-expansion` no `cli/`.
- Alibaba Token Plan: clientes Anthropic usam o endpoint Messages de Singapura, validado com uma chave do plano. Clientes OpenAI continuam usando o endereço configurável por conta. A lista de modelos combina os dois catálogos e exclui `qwen3.8-max-preview`. O `modelsFetcher` e os marcadores de uso do fork continuam ativos.
- Registro de provedores: os quatro novos ocupam `p155`–`p158` e o `orcarouter`, que só existe no fork, passou para `p159`.
- Segredos nas respostas de conexão: `opendesignControlKey` e `sessionToken` entram na lista que nunca sai nas respostas, e o caso especial da AWS saiu por ser redundante.
- Seletores de modelo: a lista de provedores com catálogo ao vivo é uma só (o par Qoder do fork mais Claude e Command Code do oficial), compartilhada pelo seletor de combo, pelos cartões das ferramentas de CLI e por `/api/providers/[id]/models`.
- Níveis de pensamento: as regras do fork (série o, `deepseek-web`, casamento por expressão) e as do oficial (Neon, Hydrogen, Claude 5.5 no Antigravity, apelido `ag`) valem juntas.
- Uso: `isUsageEligible` foi para `src/lib/usageEligibility.js` (saldo local, ou handler implementado com OAuth, lease ou chave de API), e `/api/usage` aceita conexões com lease e com saldo local. A lista de modelos do quota do Antigravity ganhou Hydrogen, Neon e os níveis `max`.
- Tradutores: ficou a lógica de streaming e de `tool_call` do fork, com o `stripAnthropicBillingHeader` e o `extractTextContent` do oficial. O `mergeUsage` mantém a guarda de estimativa antes do `preferNextInput` do oficial.
- Testes: baseline de provedores e snapshot do `golden-url-header` atualizados só com os quatro provedores novos. Quatro testes do oficial foram adaptados ao comportamento do fork: cobrança no cache do Claude (o texto do cliente é `system[0]`), Mistral em stream (a mensagem só fecha com o uso ou no fim do stream), modelo padrão do Codex e `model-sync-build-models` (o resolvedor ao vivo do opencode fazia uma chamada real a `opencode.ai`, agora trocada por falha simulada).
- Orçamento de saída: o limite de `max_tokens` de um modelo com decodificação longa passou a ser o teto de 1M do Gemini, em vez do `maxOutput` comum, que cortava o orçamento em 65536.
- Combos: o servidor e o dashboard consultam as capacidades de membros com sufixo de nível, como `cx/gpt-5.6-sol(high)`, pelo modelo base. O cartão agora mostra a janela correta de 372000 tokens. No dashboard, a busca começa pelo ID completo para preservar registros personalizados como `cx/foo(beta)`.
- **Segurança:** as chaves dos novos provedores de gateway (OpenDesign Go, DeepRelay, QwenCloud) deixam de ser enviadas ao host de uso no teste de conexão: o teste consulta só a `validateUrl`.
- **Segurança:** o teste de conexão genérico aceita apenas `http` e `https` no `baseUrl` informado pelo usuário e bloqueia endereços internos ou de metadados. As exceções para uso na LAN incluem os provedores auto-hospedados e os nós personalizados de embeddings. A checagem cobre o host literal. DNS e redirecionamentos ficam fora dessa checagem.
- **Segurança:** no `PUT` de uma conexão, enviar um segredo de `providerSpecificData` como string vazia o mantém, e enviar `null` o remove, para todos os segredos da lista (antes só valia para a AWS).
- **Segurança:** o System One verifica o acesso da chave de API antes de consultar modelos personalizados. A validação do corpo e a busca do ID upstream usam o alias do provedor para consultar o catálogo de modelos.

Pendências:

- **Segurança:** o `case "llm7"` do teste de conexão ainda usa o `baseUrl` da conta sem a proteção contra endereços internos.
- **Testes:** o teste `golden-url-header` depende do fuso horário da máquina. Rode a suíte e o gate com `TZ=UTC`, como o CI.

# v0.5.119-enhanced.8 (2026-11-23)

- **Saldo local por conexão (BRL/USD)**: suporte a saldo/orçamento local em `providerSpecificData.localBalance` para a API paga do Gemini e demais contas API-key, com conversão USD→BRL (taxa manual por padrão ou automática via `/api/fx/usd-brl` com hosts HTTPS fixos, timeout de 5s e cache de 6h em memória + SQLite), margem opcional de IOF/spread, botões atômicos de recalibração (`Ajustar saldo atual`) e recarga (`+ Adicionar crédito`), fallback automático para `usageDaily.byAccount` quando `USAGE_RETENTION_DAYS` estiver ativo, e modo opcional de pausa/failover automático (`HTTP 402` sem `retry-after` quando todas as contas estiverem esgotadas).
- **Precificação Gemini e contexto longo (`>200k` tokens)**: portada `applyLongContextTier` do OmniRoute em `open-sse/providers/pricing.js` e adicionada tabela `PROVIDER_PRICING.gemini` com degrau `>200k` (`gemini-2.5-pro`, `gemini-3.1-pro*`), `reasoning = output` e tarifas explícitas para embeddings, TTS e imagem; `PATCH /api/pricing` passa a validar `long_context` e `getPricingForModel` mescla overrides do usuário sobre os padrões preservando `long_context`.
- **Banco de dados**: `SCHEMA_VERSION` atualizado (`3 → 4`) com índice composto `idx_uh_conn_ts` em `usageHistory(connectionId, timestamp)`.
- **Dashboard**: nova seção "Saldo / Orçamento Local" em `EditConnectionModal` (corrigindo sobrescrita de `providerSpecificData` entre seções), exibição de `Saldo (BRL)` em `R$` no Quota Tracker (`ProviderLimits`) com atualização ao salvar e exibição de avisos (`raw.notice`).

# v0.5.119-enhanced.7 (2026-11-19)

- Command Code: suporte completo a WebSearch (`/v1/search` via `/alpha/web-search`), WebFetch (`/v1/web/fetch` via `/alpha/web-fetch`) e System One JEV 1.14 (`/v1/systemone` via `/provider/v1/systemone` com `typesafe/jev-1.14.0` e `typesafe/jev`), reutilizando a mesma chave CLI da conta.
- Command Code (Claude Code): interceptação automática de side-queries `web_search_20250305` em `/v1/messages` para `/alpha/web-search` (streaming SSE e JSON `stream: false`, timeout de 15s, suporte a `proxyOptions` e propagação de 401/403/429 para fallback de contas).
- Pickers & `/v1/models`: contas com `enabledModels` curado para chat não escondem mais provedores em combos de Web Search/Web Fetch nem modelos de System One; `systemone` mapeado em `MODEL_TYPE_TO_KIND` e `/v1/models/systemone` (evitando vazamento de Jev na lista LLM).
- Deploy: novo `npm run deploy:remote -- <host-ssh> [--ssh-key <chave>] [--dry-run]`, que leva o CLI a uma máquina que o roda como serviço systemd `--user`. Um deploy feito à mão instalou o pacote no prefixo global padrão do npm (`~/.local`), e não no prefixo de onde o serviço roda: o serviço continuou na versão antiga, ficou uma cópia solta, e a política `allow-scripts` do npm pulou o `postinstall` sem avisar. O script descobre a instalação pelo mesmo `~/.9router/9router-package-root` que o script de início lê, instala com `--prefix` derivado dela e confere a versão nesse diretório antes de reiniciar. Também roda o `postinstall` explicitamente, aplica o cutover guard contra a versão remota, recusa pacotes com arquivos de estado, faz backup e só termina quando `/api/version` responde a versão nova, imprimindo o comando de rollback.

# v0.5.119-enhanced.6 (2026-11-12)

- Codex: o prompt de sistema volta a ir no campo `input`, como no oficial. O formato do fork (texto de sistema no campo `instructions`) nunca foi medido contra o do oficial, então o padrão passa a ser o do oficial; ele continua disponível com `CODEX_SYSTEM_PROMPT_LAYOUT=instructions`. O desempacotamento de `additional_tools` para modelos não-Lite continua valendo nos dois formatos.

# v0.5.119-enhanced.5 (2026-11-12)

Ajustes nas diferenças entre o fork e o oficial apontadas pela auditoria.

- Publicação: `npm publish` do CLI agora recusa enviar uma versão do fork (`-enhanced`) com o nome oficial `9router`. Publicar com esse nome exige `NINEROUTER_ALLOW_OFFICIAL_PUBLISH=1` e uma versão sem o sufixo.
- Xiaomi MiMo: a quota do MiMo Desktop voltou a ser lida da sessão local quando a conta não tem token importado, como no oficial. Com várias contas MiMo sem token, todos os cartões mostram a quota da conta logada no Desktop (o oficial tem a mesma limitação).
- Command Code: o limite do plano `individual-pro` voltou a 30 e a variável `COMMAND_CODE_API_BASE_URL` voltou a valer, como no oficial.
- Imagem Alibaba Wan: o adaptador deixou de depender do identificador de um nó específico. Vale para qualquer nó personalizado cujo endereço seja da Alibaba (`dashscope.aliyuncs.com`, `dashscope-intl.aliyuncs.com`, `*.maas.aliyuncs.com`) com um modelo `wan*`, e a chamada vai para o endereço do próprio nó.
- Codex: nova variável `CODEX_SYSTEM_PROMPT_LAYOUT`. O padrão (`instructions`) mantém o comportamento do fork; `input` usa o formato do oficial. O script `scripts/codex-cache-compare.mjs` mede os tokens em cache em cada formato.

# v0.5.119-enhanced.4 (2026-11-12)

Auditoria completa das mudanças do fork contra o oficial (324 arquivos). Nenhuma mudança do fork ficou redundante com o oficial; 17 defeitos confirmados foram corrigidos, cada um com teste quando havia como testar.

- Segurança: o log de conflito de uso imprimia a chave de API do gateway em texto puro. Agora registra só se havia chave.
- Segurança (SAML): uma resposta SAML capturada podia ser reapresentada, porque a lista de pedidos pendentes era preenchida a partir de um cookie sem assinatura. Cada identificador agora só é aceito uma vez (memória do processo, 10 minutos).
- Segurança (Alibaba): o endereço por conta dos provedores Alibaba aceitava qualquer host `https`, então a chave da conta podia ser enviada a um servidor qualquer. Agora só domínios da Alibaba Cloud (`aliyuncs.com`, `alibabacloud.com`, `aliyun.com`).
- Segurança (Azure): a validação de chave Azure buscava o endpoint informado no pedido sem a proteção contra endereços internos.
- Atualização e CLI: ao parar ou atualizar, um terminal ou editor aberto dentro da pasta do app podia ser encerrado junto. A regra de pasta de trabalho agora vale só para processos do próprio servidor.
- Build: uma chave duplicada no `next.config.mjs` descartava a inclusão do `undici` no pacote standalone.
- Importação automática: salvar regras de dois provedores ao mesmo tempo podia perder uma delas.
- Quotas: consultas de quota sem tempo limite podiam travar a tela por minutos; agora desistem em 10 s.
- Dashboard: cartões de quota que só tinham uma mensagem (login expirado, falha de autenticação) ficavam escondidos; o selo "N pausadas" contava chaves de modelo em vez de contas; o rótulo de modelo descontinuado de um provedor aparecia em modelo de outro; modelos ao vivo do Qoder apareciam em um seletor e não no outro; o botão de detecção mostrava o resultado anterior depois de uma falha.
- Guarda de segredos: a palavra "example" em qualquer ponto da linha dispensava a verificação. Agora só vale para o próprio valor encontrado.

# v0.5.119-enhanced.3 (2026-11-12)

- Combos: a lista por modelo diz em palavras qual está funcionando. Cada modelo aparece como "Funcionando", "Falhando às vezes", "Não funciona" ou "Pausado", com "7/9 requisições deram certo" e o último erro. Antes havia só um ponto colorido de 6 px e uma taxa de falha. Os chips de modelo no cartão do combo ganharam o mesmo ícone, e o topo da lista resume quantos estão em cada estado.
- Configurações: o erro de hidratação que aparecia no console para qualquer idioma que não o inglês foi corrigido. A página lia o cookie de idioma já na primeira renderização, e o servidor não tem como vê-lo. O mesmo erro existe no oficial.
- Diálogo "modelo usado por combos": os três botões estouravam a largura e cortavam o texto. Agora quebram em linhas.
- Página do provedor: os cinco `alert()` que restavam (alias, modelo personalizado, exclusão em lote, proxy em lote) viraram notificações.
- Idiomas: os textos novos desta versão e da anterior foram traduzidos para os outros 32 idiomas do dashboard (tradução automática, revisada só em formato e por amostragem).

# v0.5.119-enhanced.2 (2026-11-12)

Auditoria do fork contra o oficial: segurança, testes e interface.

- Segurança: o `Access-Control-Allow-Origin: *` deixou de ser enviado nas rotas `/api/*` do dashboard. Com `requireLogin` desligado, qualquer site aberto no navegador conseguia ler `/api/providers` e `/api/keys` do gateway local. O CORS continua nas rotas do gateway (`/v1`, `/api/v1`, `/api/v1beta`).
- Segurança: `/api/settings/proxy-test` e a validação de nós compatíveis em `/api/providers/validate` recusam endereços internos para chamadas remotas. Chamadas feitas da própria máquina continuam podendo testar proxy e nó locais.
- Testes: nove testes só passavam na máquina do autor (caminho fixo de scratch, versão do Node e do app gravadas em snapshot, dependência `@testing-library/dom` não declarada, `HTTPS_PROXY` herdado do shell, comparação de `Response` com `toEqual`, leitura da porta depois do socket fechado). A suíte está verde em qualquer máquina: 6719 passam, 0 falham.
- CI: novo workflow `tests.yml` roda a suíte, o gate de regressão e os baselines em todo push e PR. O gate passa a contar arquivo de teste que falha ao carregar.
- Interface (página do provedor): cada conexão mostra o estado uma vez só. Antes o mesmo motivo de falha aparecia até três vezes na linha. "Mostrar lista de modelos (0)" virou "Nenhum modelo carregado ainda", e o status sem teste aparece como "Ainda não testado".
- Interface (saúde dos provedores): o painel mostra o nome inteiro do provedor (antes cortava em duas letras), troca jargão por frases ("Pausado após erros repetidos, nova tentativa em 12s"), fecha com Esc, cabe em tela de celular e tem botão de tentar de novo quando a leitura falha.
- Interface (combos e uso): os textos em português fixos no código passaram a ser traduzíveis, o selo de estatísticas mostra "Ainda sem tráfego" em vez de traços, e a página de combos importava `Link` sem declarar (quebrava a tela com Smart Router sem provedor; o mesmo erro existe no oficial).
- Interface (geral): falhas que só iam para o console ou para `alert()` agora aparecem como notificação; botões só de ícone ganharam nome acessível, área de toque maior e ficam visíveis com foco de teclado; textos de 9 e 10 px subiram para 11 px; 175 textos novos traduzidos para pt-BR.
- Docs: o README (inglês e pt-BR) passa a dizer que este é um fork, o que ele muda e como rodá-lo. Saíram do repositório notas de trabalho que nenhum código cita (`EXECUTION.md`, `docs/superpowers/` e quatro relatórios avulsos).

# v0.5.119-enhanced.1 (2026-11-12 — upstream v0.5.119 sync)

Merge do oficial decolua/9router v0.5.117–v0.5.119 (33 commits).

- Do oficial: Claude Fable 5.2, Haiku 5.5 e Gemini 4 Carbon; lista de modelos Claude ao vivo via OAuth; provedor SenseNova internacional; preço correto para `gemini-4-*`; um único `[DONE]` em streams passthrough; `claude-*` sem prefixo cai no Claude OAuth quando não há conexão Anthropic ativa; `zstd` só é anunciado quando o runtime sabe decodificar; `tool_result` sempre leva `is_error` para clientes Anthropic; endurecimento do NVIDIA NIM; filtros no Proxy Pools.
- Transporte: `undici` volta para 7.x e `engines.node` passa a `>=20.18.1`, como no oficial, para o Node anterior ao 22.15 continuar funcionando.
- ClinePass (quota): fica a implementação do oficial, que lê `usage-limits` em uma chamada. A versão do fork, que somava o histórico de uso em até 100 páginas, foi removida junto com seus testes.
- NVIDIA: a regra nova do oficial (400 "degraded" bloqueia só o modelo por 15 min) passa pelo filtro do fork de que 400 é erro do pedido. Os modelos EOL `z-ai/glm-5.2` e `deepseek-ai/deepseek-v4-pro` continuam fora das capabilities da NVIDIA.
- Página do provedor: o catálogo ao vivo do fork (Cursor, Zed, Qoder) agora também cobre Claude e CommandCode, como no oficial.
- Registry: `sensenova-intl` ocupa o slot p154 do oficial; `orcarouter` (só do fork) passa a p155.
- Testes: `nvidia-params.test.js` do oficial foi portado de `node:test` para vitest; snapshots de headers atualizados para a nova versão.

# v0.5.116-enhanced.3 (2026-11-11)

Auditoria da lógica do gateway depois do merge da v0.5.116.

- Segurança: o dashboard só trata um pedido como local quando o `Host` também é de loopback. Acesso por hostname próprio apontando para 127.0.0.1, ou por `0.0.0.0`, deixa de contar como local.
- Segurança (SSO): novas listas `ssoAllowedEmails` e `ssoAllowedEmailDomains` nas settings, aplicadas no login OIDC e SAML. Vazias, nada muda; preenchidas, só entram e-mails listados e `email_verified: false` é recusado. Ainda não há tela no dashboard, só a API de settings.
- Segurança (OIDC "Test"): o teste só reaproveita o segredo guardado para o mesmo issuer, exige token endpoint em https e recusa destinos de rede privada, inclusive depois de redirect. IdPs internos deixam de passar nesse botão; o login real não mudou.
- Segurança: a API de conexões deixa de devolver `cookie`, `quotaCookie`, `clientSecret`, `copilotToken`, `storageState`, `mimoPassToken` e o `sessionToken` da AWS. Salvar a conexão sem esses campos preserva os valores guardados.
- Segurança: `start-proxy` e `stop-proxy` do OAuth só aceitam POST (GET responde 405). A checagem de IP privado em URLs de imagem usa a mesma regra do guard de SSRF, cobrindo os formatos IPv6 que escapavam. `/systemone` entra nos prefixos públicos.
- Contas: o bloqueio de conta é gravado de forma atômica. Um bloqueio ativo nunca é encurtado, o backoff sobe uma vez por janela e sucesso em um modelo não limpa mais o bloqueio da conta inteira (`modelLock___all`). Os dois bloqueios são verificados de forma independente.
- Contas: um 400 por pedido grande demais fica restrito ao pedido, sem bloquear a conta.
- Pedidos: quando o cliente desconecta, a resposta é 499 e a busca por outras contas para. Erro ao preparar uma conta exclui só aquela conta; falha ao ler credenciais vira 503. Depois de um refresh de token, a nova resposta é adotada qualquer que seja o status. Erro do provedor no meio do stream conta para o circuit breaker, sem bloquear a conta. Requer Node 20.3 ou mais novo (`AbortSignal.any`).
- Streaming: erro do provedor no meio da resposta chega como erro (502) a clientes Claude, OpenAI e Gemini, em vez de texto parcial com fim normal.
- Streaming (OpenAI → Claude): resposta que termina sem `finish_reason` fecha os blocos e entrega os argumentos de ferramenta pendentes. O fim da mensagem espera o trailer de uso (até o `[DONE]` ou 3 s), para o uso real chegar ao cliente e ao registro.
- Streaming: uso real substitui a estimativa, em vez de ficar o maior dos dois. Chamada de ferramenta sem id ganha um id no caminho OpenAI → Responses. Em passthrough, uma última linha JSON cortada não é mais colada no `[DONE]`.
- Tradução: mensagem `developer` vira `system` para destinos que não conhecem o papel (Claude, Gemini, Kiro, Cursor); OpenAI, Responses e Codex continuam recebendo `developer`. `tool_choice: {type: "none"}` do Claude vira `"none"`. `tool_choice` plano do Responses (`{type: "function", name}`) é convertido para a forma aninhada. Lote paralelo de ferramentas respondido pela metade ganha respostas-placeholder em destinos OpenAI.
- RTK: o filtro de grep só é escolhido quando pelo menos 60% das linhas são `caminho:linha:conteúdo`, e devolve a entrada intacta se alguma linha não casar. Log com horário não é mais cortado. O aviso do limite de 2000 linhas diz quantas foram omitidas.
- Custos: tokens de reasoning da OpenAI (chat e Responses) são cobrados uma vez, não duas. Provedores que reportam reasoning por fora da saída (total = prompt + saída + reasoning) continuam somando.
- Persistência: o sql.js grava em disco no máximo 1 s depois da primeira escrita pendente, mesmo sob tráfego contínuo. Um registro de requisição que não serializa é descartado com aviso, sem travar os demais; a fila em memória fica limitada a 1000 registros.
- Tokens: a gravação de um refresh token rotacionado é tentada 3 vezes e, se falhar, gera o log `CREDENTIAL LOSS RISK`. O banco é relido dentro do lock antes do refresh, para não reenviar um token já trocado.
- Testes: os mocks de `undici` passam a atingir a cópia que o `proxyFetch` realmente importa; 46 testes faziam chamadas reais de rede e falhavam offline.

# v0.5.116-enhanced.2 (2026-11-09)

- OpenAI o1/o3/o4: parâmetros de amostragem que esses modelos recusam (`temperature`, `top_p`, penalidades, `logprobs`, `n`, `seed`) saem do pedido, e `max_tokens` / `max_output_tokens` viram `max_completion_tokens`. O esforço de thinking fica em `low` / `medium` / `high` (`none` e `minimal` descem para `low`; `xhigh` / `max` sobem para `high`). Outros modelos e o salto Claude no GitHub Copilot continuam como antes.
- Responses: mensagens system/developer do início da conversa se juntam em `instructions` com `\n\n`. As que aparecem depois de um turno de user/assistant/tool entram no `input` como `developer`, na ordem, em vez de serem descartadas.
- Codex: `gpt-6.1-sol[1m]` e `gpt-6.1-terra[1m]` entram como Lite, com janela de 872k e o id upstream do modelo base. Sufixos `[1m]`, `[900k]` e `-900k` herdam o preço do modelo base. `o3-mini` é só texto.
- Codex que não é Lite: `additional_tools` volta para `body.tools`, e o texto system/developer do prefixo é acrescentado às instruções (incluindo as padrão). Imagem nesse prefixo permanece no `input`. Modelos Lite não mudam. `response.reasoning_text.delta` passa a aparecer como `reasoning_content`.
- Responses → Chat: ferramentas em `additional_tools` entram em `tools` sem duplicar o nome.

# v0.5.112-enhanced.6 (2026-11-05)

- Imagem via Codex (`cx/gpt-image-*`): o pedido deixa de mandar `reasoning: {effort: "medium"}`. Desde 2026-11-05 o Codex converte o esforço em "complexity" do modelo de imagem e recusa com `Complexity 'medium' is not supported for this image model.`, então toda geração com modelo de imagem forçado falhava em ~3 s.
- Imagem via Codex: quando o stream traz `error`, `response.failed` ou `response.incomplete`, a mensagem real do Codex passa a chegar ao cliente. Antes aparecia sempre o genérico "Account may not be entitled (paid ChatGPT plan required)", que escondia a causa.

# v0.5.112-enhanced.5 (2026-11-04)

- Responses (Codex e afins): resposta cortada ou filtrada (`response.incomplete`) agora chega como `length` ou `content_filter`, em vez de `stop`. No caminho Responses→Responses, esse evento deixa de ganhar um `response.failed` extra.
- Responses: `response.failed`, evento `error` e stream que termina sem evento final agora chegam ao cliente como erro. Antes viravam fim normal, com texto `[Error] …` ou com argumentos de ferramenta cortados. Sem stream, retornam 502.
- Responses: texto e chamadas de ferramenta que vêm só em `output_item.done` ou `response.completed.output` deixam de se perder, sem duplicar o que já foi transmitido.
- Clientes Gemini e Antigravity: a mensagem de erro de stream não termina mais com `[DONE]`.
- Segurança: `maskSensitiveHeaders` volta a mascarar credenciais nos logs de requisição (`ENABLE_REQUEST_LOGS`). O valor inteiro vira `<redacted>`.

# v0.5.112-enhanced.4 (2026-11-04)

- Combos: respostas legítimas com termos como "recharge", "invalid API key" e "free tier limit" deixam de ser confundidas com avisos de erro. O filtro reconhece os avisos conhecidos por assinaturas específicas e preserva respostas JSON e SSE; avisos reais continuam acionando fallback.
- Contas: um 401 final do provedor volta a tentar outra conta do mesmo modelo antes de avançar para o próximo membro do combo. O cooldown configurado de 120 segundos é aplicado somente à conta e ao modelo que falharam; refresh OAuth e autenticação do cliente são preservados.

# v0.5.112-enhanced.3 (2026-11-03)

- Combo com vídeo: quando a mensagem traz vídeo e o combo tem algum modelo que lê vídeo (`videoInput`), os modelos que não leem são pulados, em vez de tentados por último. Antes, ao cair num deles, o vídeo era descartado (pelo upstream ou por executors como Copilot, chatgpt-web, muse-web e qoder) e o modelo respondia "não recebi o vídeo" com 200, encerrando o combo com a resposta errada. Combos aninhados continuam na lista (filtram os próprios membros). Se nenhum membro lê vídeo, nada muda. Uma `image_url` com `data:video/*` agora conta como vídeo, não como imagem, na escolha do modelo. Imagem, PDF e áudio continuam só reordenando.

# v0.5.112-enhanced.2 (2026-10-30)

- Vídeo em providers OpenAI-compatíveis (`cl/`, `openrouter/`, combos que caem neles): a parte `video_url` era descartada antes de chegar ao upstream, porque `video_url` não estava na lista de tipos aceitos por `filterToOpenAIFormat`. O modelo respondia "não recebi o vídeo". Agora `video_url` passa intacto. Uma `image_url` com data URI `data:video/*` é convertida para `video_url` nesses providers (antes o upstream dava 500/503). Nos alvos Gemini/Antigravity, `video_url` com data URI também vira `inlineData`, então um combo misto aceita o mesmo payload. O caminho `image_url` dos Gemini não mudou. Provider que não aceita vídeo agora devolve erro em vez de responder sem o vídeo, e o combo cai no próximo modelo.

# v0.5.112-enhanced.1 (2026-10-28 — upstream v0.5.112 sync)

- Sync com upstream v0.5.112 (v0.5.111 → v0.5.112); adaptações do fork preservadas.
- Loader lazy (`wreq-js`, `playwright-core` — OpenCode Free): mantido o loader do fork (entry lido do `package.json` recém-instalado, exports nomeados de pacotes CJS) e adotados do upstream o `package.json` âncora no diretório `runtime` e a reinstalação única quando o npm sai 0 com extração parcial. A reinstalação do upstream re-resolvia via `require.resolve`, que cai no mesmo cache de "não encontrado" que o fork corrigiu no enhanced.2; aqui ela usa a leitura direta do manifest.
- Command Code: headers do CLI oficial 1.88.0 (`commandCodeHeaders`) adotados também na consulta de uso do fork (parser de cota do fork mantido) e no botão "testar conexão" do dashboard.
- Thinking (Claude adaptive): adotada a regra do upstream que mantém `thinking.display` em modelos Claude sempre-adaptativos.
- Capabilities: `gpt-6.1-terra` (500k) do upstream adicionado; `gpt-6-luna` continua em 1.05M (verificado pelo fork).
- Registry: upstream ocupa p153 (`nace`); `orcarouter` do fork movido para p154.

# v0.5.111-enhanced.2 (2026-10-26)

- Loader lazy (`wreq-js`, `playwright-core`): o pacote baixado sob demanda só era encontrado depois de reiniciar o servidor. Quando `<DATA_DIR>/runtime/node_modules` já existe, o Node guarda em cache o `package.json` que não achou, e o `require.resolve` seguinte continua falhando mesmo com o pacote já no disco. O OpenCode Free respondia 502 `wreq-js unavailable` em toda chamada (e rodava `npm install` de novo a cada uma). Agora o entry point é lido direto do `package.json` instalado. O mesmo bug existe no upstream.

# v0.5.111-enhanced.1 (2026-10-26 — upstream v0.5.111 sync)

- Sync com upstream v0.5.111 (v0.5.109 → v0.5.111); adaptações do fork preservadas. Nenhuma feature do upstream duplica uma do fork nesta versão, então tudo foi adotado.
- `BaseExecutor.execute`: aceita os dois parâmetros — `skipUpstreamRetry` do fork (combo falha rápido) e `directFetch` do upstream (cliente TLS do OpenCode Free).
- Registry: upstream ocupa p152 (runcrate); `orcarouter` do fork movido para p153.
- Baselines (`providers`, `alias`) e snapshots de header regravados: só entram `runcrate` e os aliases TTS do `ollama-local`, e a versão nos headers.

# v0.5.109-enhanced.8 (2026-10-24)

- DeepSeek Web: os nomes dos modelos agora dizem o modo do chat web que cada ID usa. `pro` vira "Expert (web)" e os demais viram "V4.1 Flash (web default)". Os IDs legados (`deepseek-chat`, `reasoner`, `R1`, `V3.2`, `Search`) aparecem como aliases. Os IDs não mudaram, porque os combos usam esses nomes.
- DeepSeek Web: o thinking é tratado como o liga/desliga que o web tem. O seletor oferece `none`/`thinking`, ou só `thinking` nos IDs `think`/`reasoner`/`R1`. `reasoning_effort: "none"` e `thinking: {type: "disabled"}` agora desligam o thinking (antes ligavam).

# v0.5.109-enhanced.7 (2026-10-24)

- DeepSeek Web: o pacote instalado não incluía o `deepseek-pow-hash.js`, que o worker do proof-of-work importa. Toda chamada falhava com `Cannot find module` (502) e o provider ficava indisponível. O arquivo agora entra no build via `outputFileTracingIncludes`. O mesmo bug existe no upstream.

# v0.5.109-enhanced.6 (2026-10-24)

- Loader lazy: pacotes CommonJS (`playwright-core`) importados do diretório `runtime` só expunham os exports em `default`, então `const { chromium } = ...` vinha `undefined` e o login via navegador falhava com `reading 'launchPersistentContext'`. Os exports agora ficam acessíveis por nome. O mesmo bug existe no upstream.

# v0.5.109-enhanced.5 (2026-10-24)

- Pacote instalado: o carregamento lazy de `playwright-core`/`wreq-js` quebrava com `Cannot read properties of undefined (reading 'resolve')`, porque o webpack reescrevia `createRequire(...).resolve` para `(void 0).resolve`. Corrigido, e isso destrava o login via navegador e os demais providers que dependem do loader. O mesmo bug existe no upstream.

# v0.5.109-enhanced.4 (2026-10-24)

- Web login (deepseek-web): o placeholder anônimo `{"value":null,"__version":"0"}` do `userToken` não conta mais como login. Antes a captura fechava a janela em segundos, antes de você logar, e a verificação de identidade rejeitava o token. O mesmo bug existe no upstream.

# v0.5.109-enhanced.3 (2026-10-23)

- Qoder: a página do provider, a busca do combo e o `/v1/models` visível passam a anunciar o catálogo ao vivo da conta. Modelo que o Qoder não lista mais sai. Modelo novo entra. Se o fetch falha, o registry estático continua. Conta com `enabledModels` curado não tem a lista trocada.

# v0.5.109-enhanced.2 (2026-10-23)

- Qoder: promoções do catálogo vivo (`is_free` ou `price_factor` 0) saem como `tier=free` no `/v1/models` e no picker de import. Escopo visible só enriquece o tier e não troca a lista anunciada. `price_factor` nulo ou vazio não conta como free.
- Qoder: nomes estáticos de `kmodel`, `dfmodel` e `mmodel` alinhados ao catálogo, e `contextWindow` da tabela de capabilities alinhado ao `max_input_tokens` publicado.
- Qoder: falha de catálogo (HTTP, timeout interno ou rede) e falha de troca de PAT ficam suprimidas por 60s. Abort do caller não suprime. PATs distintos e regiões não compartilham a janela, e o token cru não é guardado. `forceRefresh` continua furando o cache.

# v0.5.109-enhanced.1 (2026-10-23 — upstream v0.5.109 sync)

- Sync com upstream v0.5.109 (v0.5.104 → v0.5.109); adaptações do fork preservadas.
- Combo: Smart Router/System One e failover de stream vazio (peek SSE) do upstream integrados ao continue-policy, soft-miss, trilha `[tried …]` e registro de tentativas do fork; 4xx request-scoped devolve o status/corpo do primeiro membro que rejeitou o pedido (com a trilha quando >1 membro).
- `checkFallbackError`: 400/406/413/422 agora também marcam `requestScoped: true` (sem cooldown, sem rotação de conta — semântica RH2 inalterada).
- Command Code: mantido o parser de cota do fork (mensal × compradas × grátis, orgId); adotados os aliases curtos de plano (`go`, `go-v1`…) do upstream. O probe de conexão via `/alpha/whoami` do upstream foi descartado em favor do probe de geração do fork (duplicata silenciosa no `switch`).
- Registry: upstream ocupa p139 (sensenova) e p140–p151 (*-web); `orcarouter` do fork movido para p152.
# v0.5.119 (2026-11-11)

## Features
- **Claude**: add Claude Fable 5.2 ($8/$40) as the Fable flagship and `claude-haiku-5-5` ($0.10/$0.50, 1M/128K); the advertised Claude Code version now auto-tracks the latest npm release (floor 2.1.322, pin with `CLAUDE_CLI_VERSION`), and the dashboard lists live models through the OAuth bearer
- **Antigravity**: add Gemini 4 Carbon in low/medium/high tiers plus a bare alias resolving to medium, and track the tiers in the usage quota list
- **CommandCode**: add `google/gemini-4-carbon` and `claude-fable-5-2`, and resolve the model list from the CLI's live catalog (`GET /provider/v1/models?view=client`) in the dashboard and `GET /v1/models`
- **ClinePass**: add a quota tracker mapping the five-hour/weekly/monthly plan windows into the usage-limits dashboard
- **Proxy Pools**: All/Enabled/Disabled status filter and Shift+click range selection; bulk actions and Select All now target only visible rows
- **Models**: `/v1/models` publishes `thinking_levels`, and opencode settings derive the effort variants from the same source

## Fixes
- **Transport**: keep undici on 7.30.2 — undici 8 requires Node 22.19+, so 0.5.116 crashed every outbound `fetch` on older runtimes (`createZstdDecompress.bind` is undefined below Node 22.15). 7.30.2 carries the same security fixes and the stale-socket/happy-eyeballs transport work.
- **Node floor**: declare `engines.node >= 20.18.1` in both packages (the root manifest had none, the CLI claimed `>=18`).
- **SenseNova**: add `sensenova-intl` provider on `token.sensenova.ai` for international keys (the `.cn` host returns 401 Forbidden for them)
- **Claude**: retire Fable 5.1 from the claude, GitHub Copilot and OpenCode Zen catalogs now that 5.2 replaces it; the capabilities and pricing rows stay so an existing `claude-fable-5-1` config still translates and bills correctly
- **Claude**: rename `tool_reference` blocks when cloaking tools, so tool search stays enabled instead of 400-ing and resending every definition each turn
- **Pricing**: bill gemini-4 models at their real rate ($2/$10 instead of the generic `gemini-*` $0.50/$3.00) across commandcode, antigravity and vertex ids
- **Stream**: emit a single framed `[DONE]` sentinel in passthrough streams instead of `data: [DONE]data: [DONE]` (strict SSE clients errored out)
- **OpenCode**: keep the selected Proxy Pool on the wreq-js transport, with the session cache keyed by proxy so rotation takes effect; retry the free-lane "overloaded" 429 with backoff and drop rejected session ids
- **Qoder**: keep catalog entries marked `enable:false` (still usable in the IDE) and sync upstream display names
- **Codex Image**: send GPT Image edits to the native `images/edits` endpoint, and fall back to `gpt-5.6-terra` when the account rejects `gpt-6-sol` before it locks the model
- **Codex**: advertise Codex CLI 0.167.1 — the backend rejects `0.159.0` identities with 400
- **STT**: build multipart bodies with undici's `FormData` so fetch serializes the file and model fields instead of sending `[object FormData]`
- **Muse Web**: accept Cookie-Editor JSON exports for credentials, normalized on read
- **Fal**: validate new API keys through the model catalog instead of failing with "Provider validation not supported"
- **NVIDIA NIM**: strip the params NIM 400s on, enable `dropClientMetadata`, cap the connect timeout, add the current catalogue, and cool down degraded clusters for 15m
- **Compatibility**: advertise zstd only when the runtime can decode it (Node < 22.15 returns raw compressed bytes)
- **Translator**: always emit `tool_result.is_error` for the Zed Anthropic wire, which 400s without it
- **Translator**: show SearXNG in the combo Web Search model picker by deriving the no-auth list from the full registry
- **Antigravity**: drop `~optional` from tool schemas (400 Unknown name)
- **Quota**: catch a Claude reset missed between auto-ping ticks and retry it after the failure cooldown
- **Routing**: route bare `claude-*` ids to Claude OAuth when no anthropic connection is active
- **Usage**: display Claude `output_tokens` in request details instead of 0
- **UI**: link explicit input ids to their labels

# v0.5.116 (2026-11-08)

## Features
- **CommandCode**: align data bridge with official CLI v1.88.5 and add credential auto-import
- **Antigravity**: track and display a separate Gemini 4 Argon weekly/session quota
- **Codex Image**: add GPT Image 2.6 models (`gpt-image-2.6-flare`, `gpt-image-2.6-sunburst`)
- **SenseNova**: add `sensenova-6.8-flash` and `glm-5.3`

## Fixes
- **Transport**: claude provider survives DPI-shaped networks (happy-eyeballs, undici 8, configurable TLS curve)
- **Lazy Runtime**: fix lost named exports when loading CJS deps from the runtime dir
- **OpenCode Go**: send Claude reasoning on the Messages transport
- **Codex Image**: use native OAuth image generation safely
- **Thinking**: keep thinking config on OpenAI tool-result turns (#5171)
- **OpenCode Free**: alias "terminal" tool names the free tier 429-rejects (#5319)
- **TTS**: list public voices without dashboard self-fetch auth (#1551)
- **Translator**: retain Claude cache markers for DashScope targets (#2069)
- **CLI**: launcher startup ~2.5x faster via PID-file process handling
- **Gemini**: send concrete MIME for remote images instead of `image/*`
- **Translator**: keep all Gemini tool results and follow-up parts (#2393)
- **Codex Image**: drop `reasoning.effort` on tool requests, surface real upstream errors
- **CLI**: ship `deepseek-pow-hash.js` next to the PoW worker (#5460)
- **Web Fetch**: forward the selected output format to Jina and Tavily (#2239)
- **Kiro**: stop splicing unserved regions into service hostnames; add `KIRO_INTEGRITY_GATE=off`
- **Thinking**: preserve explicit DeepSeek thinking budgets on compat nodes (#5108)
- **Tray**: report a tray that never started instead of claiming success
- **Fetch**: stop reusing dead keep-alive sockets silently dropped by upstream edges
- **CodeBuddy**: preserve client system prompts and sanitize CLI agent identity (intl WAF)
- **OpenCode Go**: use current inference endpoints (`/zen/go/v1` retired)
- **CLI Tools**: Add All Active Models now includes no-auth, alias and custom models (#5449)
- **Runtime**: pass `--global=false` so npm hooks can't create stray global installs (#5443)
- **Dedupe**: drop `tool_reference` blocks naming tools stripped by MCP dedupe (z.ai 400)

# v0.5.112 (2026-10-28)

## Features
- **MiniMax Code**: add lease auth mode that rides the desktop app's sign-in through a named-pipe/unix-socket broker (length-prefixed JSON protocol, broker-owned token refresh — no refresh token held locally since MiniMax tokens are single-use), with a dashboard lease button and usage attribution
- **Nace Drex**: add the `nace` provider to the System One lane with `drex`, `drex-v2.0` and `drex-max`
- **CommandCode**: align request headers with the official CLI 1.88.0 through a shared `commandCodeHeaders` service
- **Codex**: add `gpt-6.1-terra` (responses-lite lane, GPT-6-Lite thinking levels)

## Fixes
- **NVIDIA NIM**: normalize assistant `reasoning` aliases to `reasoning_content` before forwarding, avoiding NIM's duplicate-field 400 when clients send both.
- **Lazy Runtime**: make the on-demand wreq-js/playwright-core installer work inside published builds — fetch `createRequire` at runtime instead of the bundler-stubbed static import, mark the runtime-dir `import()` calls `webpackIgnore` so file URLs are not captured as bundle chunks, anchor npm to the runtime dir with a minimal `package.json`, and wipe + reinstall once when npm exits 0 on a partially-extracted package (#5245)
- **Docker**: bake `wreq-js` and `playwright-core` into the runner image's `node_modules` (builder-stage isolated install) so OpenCode Free resolves without runtime downloads (#5245)
- **Chat**: surface upstream SSE `error` frames in non-streaming responses — answer with the upstream status (4xx/5xx) and message instead of swallowing them into a generic 502
- **Translator**: enforce Gemini protobuf type predicates on schema `items` and `properties` instead of forwarding shapes the upstream would silently mistype
- **Providers**: keep full `LLM|id|secret` (Muse) key strings opaque in bulk-add instead of splitting on the first pipe into name/key, auto-naming them LLM 1, LLM 2, …
- **DeepSeek**: replace the vendored PoW hash implementation with a noble-hashes keccak port (DeepSeekHashV1, SHA3-256 with round 0 skipped), shrinking `deepseek-pow-hash.js` by ~430 lines
- **GitHub Copilot**: apply Claude 5.5 thinking rules to Copilot's dotted model ids (`claude-opus-5.5*`, `claude-sonnet-5.5`) and make `claude-haiku-5.5` adaptive-only on its Anthropic-native shim, whose budget-shaped thinking comes back 400

# v0.5.111 (2026-10-26)

## Features
- **Ollama**: add `ollama-local` TTS provider serving the Phonon family (15 tags, 38 preset voices), normalizing the requested format to wav/pcm, falling back to an installed tag and the `default` voice, and wrapping raw PCM in a WAV header so the dashboard can preview it
- **Ollama**: add `ollama-local` embedding adapter for `/v1/embeddings`, normalizing a saved host that carries a `/v1` or `/v1/embeddings` suffix and sending a bearer token only when an API key is configured; catalog the 14 embedding model families with their dimensions
- **Providers**: add Runcrate (`rc`) — OpenAI-compatible upstream serving DeepSeek, GLM, Qwen and gpt-oss models, validated through `GET /api/v1/billing/balance` because the public `/v1/models` answers 200 for any key
- **CommandCode**: add Kimi K3.1 Pro to the catalog with the upstream id kept verbatim, riding the existing NDJSON `/alpha/generate` lane
- **OpenCode Go**: add Kimi K3.1 Pro on the chat lane with vision/video input, 1,048,576 context, 131,072 max output and dedicated K3 pricing

## Fixes
- **CLI Tools**: stop the Pi card from resetting every `contextWindow`/`maxTokens` in `~/.pi/agent/models.json` on Apply, add per-model context-window and max-output selectors, and sanitize corrupt cap values instead of writing them back
- **CLI Tools**: treat `name === id` as unset on Apply so a hand-edited Pi model label is no longer overwritten
- **OpenCode**: normalize a caller tool that collides with the OpenCode fingerprint in place (keeping the caller's name and adopting the fingerprint schema) instead of aliasing it to `<name>_client` and restoring it on the response (#4971, #5011)
- **OpenCode Free**: restore the free tier by sending the TLS ClientHello the upstream accepts (via optional `wreq-js`, fail-open to native fetch), minting session ids from the current time instead of a sha256 digest, and always pairing the CLI `<env>` system marker with a declared tool list
- **OpenCode Free**: cap the published context window of `oc/deepseek-v4.1-flash-free` at 330k so clients compact before the backend's limit (#5097)
- **Translator**: convert `image_url` parts inside `role:"tool"` messages to Claude image blocks instead of forwarding them verbatim and failing with a 400 (#5125)
- **Headroom**: compress only text leaves and copy them back into the original fields, preserving native Claude documents, tool-use ids/inputs, tool results, signed thinking, citations and cache controls (#4670)
- **DeepSeek**: send `deepseek-flash` upstream for `deepseek-v4.1-flash`, whose catalog id the API rejects (#4940)
- **Claude**: keep adaptive thinking for Haiku 5.5 and downgrade to `enabled/10000` only below major version 5 (#5183)
- **Thinking**: keep `reasoning_effort: max` for GPT-5.6 / GPT-6 served through OpenAI Compatible nodes instead of clamping it to `xhigh` (#5186)
- **Codex Image**: drive the `image_generation` tool call from `gpt-6-sol` instead of the legacy `gpt-5.6-terra` host, and add `cx/gpt-6-sol-image`; drop the `gpt-5.6-{sol,terra,luna}-image` aliases they supersede
- **Capabilities**: match `*gpt-6*image*` before the generic `gpt-6` family pattern so `gpt-6-sol-image` resolves as an image model instead of inheriting the chat caps (vision/reasoning/1.05M window) and losing `imageOutput`

# v0.5.109 (2026-10-23)

## Features
- **Combos**: add Smart Router (System One) evaluation with adaptive session stickiness (Smart Switch, Strict Lock, Per-Turn) to retain prompt cache; introduce SmartPolicyModal and System One router picker in dashboard (#4975)
- **Combos**: add search box for combo list with case-insensitive filtering by name and model IDs, filtered count, clear action, and selective bulk actions (#9b4ea9e)
- **Image & MITM**: support reference image inputs (base64 and data URIs) for Gemini and Antigravity image generation; ensure MITM directory is auto-created on startup (#4981)
- **Web Providers**: add web provider executors (`deepseek-web`, `gemini-web`, `muse-web`, `chatgpt-web`, `uc-web`, `veoaifree-web`), shared browser pool (`browserPool`), TLS impersonation via `wreq-js` for `grok-web`, lazy runtime installer for Playwright/wreq-js, and browser session cookie capture (#38a0c44)
- **Providers**: add SenseNova provider support (`sensenova-6.8-flash-lite`, U1.5 image models) with image configuration options and connection validation (#5079)
- **Ollama**: support System One decision models (`clef`, `clef-flash`) with host path normalization (#4731)
- **RTK**: support user-authored custom system prompt injected across OpenAI, Responses, Claude, Gemini, and Kiro request shapes (#8a84204)
- **STT**: add Codex OAuth transcription provider (`cx/transcribe`), reusing existing Codex OAuth chat connections with 24 kHz PCM16 WAV conversion and bounded private temp files (#5074)

## Fixes
- **CodeBuddy**: send the plugin's request/conversation id headers (`X-Request-ID`, `X-Conversation-ID`, `X-Conversation-Request-ID`, `X-Conversation-Message-ID`) on CN and intl chat requests — without them the gateway's channel check rejects every call with `400 / 11128 "request illegal"`
- **CodeBuddy**: align the `#5024` backoff tests with the current request-scoped contract — `checkFallbackError` reports `requestScoped: true` for unclassified 4xx, and a combo now advances past a malformed CodeBuddy body instead of stopping on the first member
- **Combos**: advance past request-scoped 4xx rejections (validation, unsupported parameter, context overflow) instead of terminating combo (#5057)
- **Combos**: fall through to next member when streaming response returns HTTP 200 but produces zero content frames (#ca7b540)
- **Combos**: try next model when provider returns HTTP 400 for insufficient credits or balance too low (#4713)
- **Antigravity**: dynamically resolve unadorned models to tiered variants from client `reasoning_effort` (#82aeb90)
- **Antigravity**: update User-Agent to `hub/2.24.0` resolving HTTP 404 on Gemini 4 Argon; add `gemini-4-argon-medium` and `gemini-4-argon-low` tiers, including them in quota tracking (#4816)
- **OpenCode**: send `reasoning_effort` instead of `thinking` object for `glm-5.3-flash-free` to prevent upstream 400 rejection (#32c5f30)
- **OpenCode Free**: honor `low|high|max` reasoning efforts for `oc/deepseek-v4.1-flash-free` instead of collapsing `low` to `high` (#313559f)
- **OpenCode Free**: full reasoning support for `oc/mimo-v2.6-flash-free` across plain OpenAI `reasoning_effort` enum and SSE aggregation / translators (#b833128)
- **Transports**: allow transports to declare thinking format; nest `reasoning:{effort,summary}` for OpenCode Go and Muse on `/responses` routes (#3014)
- **Streaming**: synthesize missing `id` on streamed tool-call fragments so strict OpenAI clients do not abort (#4992)
- **Streaming**: restore original caller tool names on OpenAI passthrough path when renamed by OpenCode fingerprinting (#4986, #4994)
- **DB**: strip NUL bytes from bound strings across all SQLite drivers to prevent write errors or truncation on raw binary values (#5055, #4917)
- **Usage**: support `/api/balance` for Ollama Cloud quota tracking (session 5h, weekly 7d resets, allowance/credits) (#5026)
- **CommandCode**: resolve short plan IDs (`go`, `individual-go-v1`) with 10-credit cap, colored percentages, and dedicated `/alpha/whoami` connection probe (#4a76b8d)
- **CodeBuddy**: back off and advance combo on international connection errors (HTTP 400 "request illegal" / "conversation id missing") (#5024)
- **Codex**: skip ChatGPT Free accounts for image generation and use Go-compatible `gpt-5.6-terra` main model (#b08f12d)
- **Qoder**: treat 10605 queue capacity signals as transient rather than billing blocks; add static model config for Sonus/Cantus; restore `PROVIDER_CAPABILITIES` table (#2720cd2)
- **Capabilities**: advertise 500k context window for Grok 4.7 matching upstream limit (#b065531)
- **GitHub**: refresh Copilot fallback model catalog with current models and set default fallback to `gpt-5-mini` (#dbdbb64)
- **OpenAI**: strip and rename `max_tokens` to `max_completion_tokens` to prevent 400 rejections on modern models (#7c42d8f)
- **Kiro**: normalize Anthropic model IDs and snapshot dates to Kiro-accepted upstream aliases; fix MiniMax casing to `minimax-m2.5` (#3ce2b82)
- **Headroom**: compress native Gemini, Antigravity, and Responses tool output text (#4070)
- **Headroom**: support native CommandCode requests stored under `params.messages` (#4552)
- **Security**: bump `undici` to 7.30.1 and bind Headroom port to `127.0.0.1` in docker-compose.yml (#08ef047)
- **Docker**: pin `node:22.23.4-alpine` and `.nvmrc` to address October 2026 security CVEs (CVE-2026-111497) (#32a064e)
- **Dependencies**: upgrade Monaco editor to 0.57.0 (DOMPurify 3.4.15) and pin CDN loader copy (#5883110)
- **Dashboard**: clarify API Key Created modal guidance that keys can be viewed or copied later from the list (#a3ca2f9)
- **Media Providers**: keep connection card for OAuth providers with API-key media lanes (#00dd3df)
- **Search**: reset regex state between model matches in search filters (#5853a88)
- **Pi Settings**: declare `existingProvider` before use in POST handler to prevent ReferenceError 500 (#342ecb0)
- **Tests**: triage master test suite (GLM-5.2 effort, gpt-6.1-sol codex capabilities, image SSRF mocks, refresh known-fails) (#b6a9ca4)
# v0.5.104-enhanced.2 (2026-10-16)

## Fixes
- **Relay Proxy Pools (Cloudflare Access — KI-1)**: `proxyAwareFetch()` now injects `CF-Access-Client-Id` and `CF-Access-Client-Secret` over `https:` for trusted Cloudflare relay hosts (defaulting to `.scursel.workers.dev` or `CF_ACCESS_RELAY_HOSTS`, with trailing-dot normalization and exclusion of `.vercel.app`, `.deno.dev`, `.netlify.app` and unrelated `*.workers.dev` tenants), uses `redirect: "manual"` to prevent cross-origin redirect credential leaks, and throws an explicit error if the relay response redirects to `/cdn-cgi/access/login`.
- **Relay Health Check (`/api/proxy-pools/[id]/test`)**: `testVercelRelay()` now sends Cloudflare Access headers, sets `redirect: "manual"`, requires `HTTP 200` with `application/json`, and validates the parsed JSON object payload so blocked or empty responses are never falsely marked `active`.
- **Cloudflare Relay Worker (`cloudflare-deploy`)**: strip `cf-access-*` headers and `CF_Authorization` cookie in the Worker before forwarding requests to upstream targets (and redeployed all 6 production relay Workers).

# v0.5.104-enhanced.1 (2026-10-15 — upstream v0.5.104 sync)

Merged upstream `v0.5.104` (40 commits since v0.5.99); the upstream release notes follow below.

## Fork fix carried in this release
- **Command Code**: the credential health check no longer marks working connections as `error` with "Your Command Code CLI is out of date". It had no `commandcode` case and fell through to the generic probe, which omitted the registry `x-command-code-version` / `x-cli-environment` headers, so upstream answered 403 `upgrade_required`. The check now sends the real request envelope with those headers (through the connection proxy, bounded timeout, stream always cancelled) and classifies the first stream event with the executor's own inspector. `upgrade_required` and quota (402/432) are reported as warnings, not invalid credentials. Upstream v0.5.104 has no equivalent change.
- **Health probes**: the generic probe now forwards registry `transport.headers`, except `content-type`/`content-length`/`host` and anything credential-shaped (`auth|token|key|cookie|secret`), so a registry header can never replace the user's credential.
- `x-command-code-version` stays `0.25.7` on purpose: newer values make upstream remap models (e.g. `deepseek-v4-flash` to `v4.1-flash`) and change the stream shape.

## Overlap decisions (fork vs upstream)
- **Combo fallback**: upstream's "HTTP 200 with zero usable content" fallback (#4750) is adopted as one more *soft miss* inside the fork's continue-policy flow (kept as the fallback response, recorded as a failed attempt), so it can never surface as an error body carrying HTTP 200.
- **Codex**: upstream's removal of `gpt-5.5` adopted; the fork's `gpt-6` / `gpt-6.1-sol` / `gpt-6-luna` entries are kept.
- **OpenCode**: upstream's new free-tier fingerprint and its test expectations adopted wholesale.
- **Capabilities**: fork's Claude pattern block kept (dash spellings, Claude 3.x guards, Haiku 4.5 limits, Fable adaptive-only) and extended with upstream's `pdf: true` and `haiku-5*` / `haiku-4*` / `opus-4*` / `sonnet-4*` patterns.
- **`/v1/models`**: fork's visible-scope filter kept; upstream's per-provider disabled-model check and no-auth free providers merged in (verified they do not bypass the scope).
- **Node deletion**: upstream's custom-model pruning is applied inside the fork's atomic `deleteProviderNodeInTx`, so every delete path gets it.
- **Model picker**: upstream's regex/negation search and Select/Deselect All adopted; the fork's stored-catalog resolution and memo dependencies kept. Select/Deselect All buttons render only when the caller supplies a batch handler.
- **Registry index**: upstream's new `nous` took `p138`; the fork-only `orcarouter` moved to `p139`.

# v0.5.104 (2026-10-15)

## Features
- **Gemini**: add Gemini 4 Argon (`gemini`/`vertex`, plus a `high` tier on Antigravity) — non-dismissible gemini-level thinking, 1M context, Vertex defaults to `global` location
- **Usage**: Cursor IDE quota via DashboardService (spend + request buckets) (#4689)
- **Cursor**: resolve Auto (Server Picks) to the account's default agent model (#4692)
- **Quota**: anchored auto-ping schedule at fixed local times with timezone/DST support and schedule modal (#4848); unify mode selection into a 3-way toggle, default timezone to local, bring schedule config to the quota page
- **Providers**: add Nous Research OAuth + free-tier provider
- **UI**: model picker regex/negation search, Select/Deselect All, provider filtering, and per-provider wildcards

## Fixes
- **Streaming**: fill a missing `id` on streamed tool-call fragments so strict OpenAI-compatible clients stop aborting the turn with "Expected 'id' to be a string" (#4992)
- **OpenCode**: restore the caller's tool name on the openai→openai passthrough path, so a fingerprint-renamed tool (`read` → `read_client`) no longer reaches the client as a tool it never declared (#4986, #4994)
- **Nous**: add missing attribution tags to API-key requests through compatible Chat Completions connections, preserving caller tags and identities (#4745)
- **Cursor**: recover long sessions from empty AgentService turns (#4690); hold strictProxy on the AgentService h2 path (#4696)
- **OpenCode**: encode inverted timestamp in translated session IDs so non-OpenCode clients pass Zen free-tier checks (#4780); inject `reasoning_content` placeholder for Zen multi-turn chats (#4805); move free tier to `/inference/v1` with the v2 client fingerprint (#4842)
- **OpenCode Zen**: use attested free-tier identity for `-free` models on keyed lane (#4784)
- **OpenCode Go**: route `claude-haiku-5-5` to `/messages` with adaptive thinking (#4727); drop `response_format` for the deepseek family (relay rejects with a bare 400)
- **Capabilities**: add missing OpenCode Free reasoning entries (space-bunny & co) so `reasoning_effort` stops being silently stripped; advertise PDF input for current Claude models (#4761)
- **Combos**: fallback when a model returns HTTP 200 with zero usable content (#4750)
- **Qoder**: surface add-on (free-credit promo) quota in the quota tracker (#4758)
- **Translator**: return Claude messages for forced SSE JSON responses (#4789)
- **Vertex**: honor API-key project/location for Gemini 4 Argon (#4821)
- **GitHub**: route Copilot embeddings to `api.githubcopilot.com` (#4793)
- **Codex**: drop retired gpt-5.5 from registry, image, and auto-ping; CLI preset default to `gpt-6.1-sol`
- **Gemini**: drop sampling params and order functionResponse-last for Gemini 4 (#4802)
- **Models**: expose no-auth free providers in `/v1/models`; prune custom models on node deletion
- **Usage**: token fallback for `input_tokens` rows in 24h/today stats; stable key masking
- **Dashboard**: unclip proxy dropdown and tooltips via body portal

# v0.5.99-enhanced.1 (2026-10-08 — upstream v0.5.99 sync)

Merged upstream `v0.5.99` (28 commits). Upstream additions integrated:
- **Bedrock**: AWS Bedrock and Bedrock-xAI with AWS SSO profile support via `@aws-sdk/credential-providers`.
- **MiniMax Code**: MiniMax Code credits provider via OAuth.
- **Key Access Control**: Per-API-key access restrictions on combos and models integrated with `/v1/models` visible-scope filtering.
- **Antigravity**: Claude Sonnet 5.5 and Opus 5.5 with reasoning variants and quota routing; MITM default updated to Gemini 3.8 Flash.
- **Gemini Fixes**: Uniquify duplicate tool call IDs, sanitize `$ref` in function responses, handle MCP `properties` parameter.
- **Codex / Image Usage**: Exact image token usage persistence from SSE events.
- **Capabilities**: GLM-5.2/5.3 context window updated to 1M; GLM-5.3 thinkingCanDisable: false.

## Kept from the fork on purpose
- **Dynamic Antigravity Quota Parser**: Keeps `parseAntigravityQuotaModels` discovering models dynamically from Google's Cloud Code `agentModelSorts` and `deprecatedModelIds` rather than upstream's static array.
- **Claude Minimum Budget Floor**: Keeps `CLAUDE_MIN_BUDGET_TOKENS` (1024) floor in `claude-budget` and skips `"auto"` on OpenAI/Step/Responses formats.
- **Visible-scope /v1/models**: Clients default to combos and dashboard-visible models only (`?scope=all` adds full catalog), combined with upstream's key-access filter.
- **Resilience**: Per-account chat semaphore and circuit breakers with HALF_OPEN probe handling, soft-error combo guard, finish-close stream usage recording.
- **Quota & DB**: Local sliding-window meter for Alibaba Token Plan (`alitp-intl`), schema version 3, and readable provider errors with Portuguese i18n.
- **Registry index**: Renumbered fork-only `orcarouter` to `p138` (upstream uses `p134..p137` for minimax-code and bedrock).

# v0.5.99 (2026-10-08)

## Features
- **Antigravity**: refresh model catalog with Gemini 3.8 Flash (High/Medium/Low), Gemini 3.6 Flash, and Gemini 3.1 Pro High; remove deprecated 3.5/3-flash models; update MITM default to `gemini-3.8-flash-medium`
- **Antigravity**: add Claude Sonnet 5.5 and Opus 5.5 support with reasoning effort variants, pricing, and family quota routing
- **Bedrock**: add Amazon Bedrock (`bedrock` and `bedrock-xai`) provider with static keys, AWS SSO profiles, native SigV4 signer, and shared EventStream decoder (#4157)
- **Hermes**: per-profile configuration across API, Dashboard card, and CLI menu with bulk apply, scoped reset, and auxiliary roles (#4660)
- **Hermes**: audio transcription via 9router — an "Audio STT" toggle in the card points the profile's `stt.openai.base_url` at `/v1/audio/transcriptions` with an STT-kind model picker (#4763)
- **API Keys**: per-API-key access control — restrict keys to allowed combos and models via interactive modal
- **ElevenLabs**: add Scribe speech-to-text support (#4537)
- **Proxy Pools**: add Netlify serverless relay proxy pool with digest-deploy API and dashboard management modal
- **Providers**: add MiniMax Code (`mcode`) credits provider
- **System One**: support Cloudflare AI `clef-flash` endpoint
- **Codebuddy CN**: sync catalog with 2026-09-30 server config
- **Dashboard**: open 9Remote sidebar item directly to website

## Fixes
- Avoid Headroom compression warnings caused by large unchanged tool schemas (#4809).
- **Dashboard**: fix mobile layouts for API Keys card (alignment, code wrap), header breadcrumbs (overflow collision), model chips (full width, break-all), and Claude CLI settings
- **Gemini**: do not treat properties map as schema node when tool parameter is named `properties` (#4620); rename `$ref` keys in `functionResponse` payloads
- **Translator**: uniquify duplicate `tool_call_ids` for Gemini (#4532)
- **Capabilities**: mark GLM-5.3 as unable to disable thinking (#4656); correct GLM-5.2/5.3 context window to 1M (#4544)
- **Combos**: show compatible node models in picker without an active connection (#4659)
- **CLI**: take `connect` models from server; add `show`, `--save`, Pi and Oh My Pi; store full model IDs in TUI combos
- **Kimi**: route Responses clients to Kimi Code `/responses` endpoint
- **Cursor**: forward reasoning effort to AgentService Run; reject empty turns without successful stop
- **Codex**: preserve explicit tool strict flags; track exact image token usage
- **Ollama**: report `prompt_eval_cached_count` as cached tokens in usage tracking
- **Muse**: route Responses-only models to declared transport and nest reasoning effort
- **TTS**: accept server model and voice in self-hosted example

# v0.5.95-enhanced.1 (2026-10-01 — upstream v0.5.95 sync)

Merged upstream `v0.5.95` (45 commits). Where the fork had built the same thing, the official version was adopted: the model-registry slots for tokenharbor/dahl/atria/agnes/bai (renumbered p125–p133 alongside the new tinyfish/v1m/muse entries), the tool dedup signature (`dedupeTools(tools, { clientTool, model })`, now covering same-name DeepSeek models), the catalog overlay on canonical capability entries (routed through the fork's `refine()`), the zed/cline live-catalog providers in the model selector, the credential re-read before a usage refresh plus its invalid_grant throw (replacing the fork's silent fallback), the `xhigh` thinking clamp keyed off `supportedLevels` (the fork's `minimal → low` mapping stays), the capability tables for Sonnet 5.5/Opus 5.5/GPT-5.4+/devin-cli, and the ghost-model removal in the codex registry (gpt-5.4/mini/spark; the fork's opt-in `-900k` ids stay).

## Kept from the fork on purpose
- **API keys never reach the usage JSON** — `publicApiKeyBuckets()` replaces the full key with a one-way hash before `/api/usage/*` returns the buckets.
- **`anthropic-beta` gating** — `forwardableClientBeta` keeps `context-1m-*` scoped to opus/sonnet models.
- **Combo `contextWindow`/`maxOutput` stay the minimum across members** in `aggregateComboCapabilities`; `/v1/models` publishes them from that aggregate through `makeComboMemberResolver` (which also resolves custom connection prefixes and model aliases). Upstream's static-seat `comboSeatLimits`/`comboSeatCapabilities` were therefore not ported — only their `ALIAS_TO_ID` transport-alias mapping, absorbed into the resolver.
- **`applyJsonSchemaFallback` stays pure** — upstream still mutates `sys.content`, which accumulated the schema prompt on every retry (F27/RM9).
- **Per-account circuit breakers, capacity gates, `skipUpstreamRetry` and the stream-readiness budget** in `handleSingleModelChat` — the fork flow replaces upstream's simpler per-account call; upstream's `providerOverrides` setting was merged into it.
- **Combo soft-error guard** (`COMBO_SOFT_ERROR_GUARD`), stream usage on finish-close (`finalizeOnClientClose`), `/v1/models` visible-scope filtering (`?scope=all`), model meta/detect/add-to-combo, readable provider errors and the mobile/icon layout — all unchanged.

## Merge fixes
- Registry index: adopted upstream slots for tokenharbor (p125), dahl (p126), atria (p127), agnes (p129), bai (p130), tinyfish (p131), v1m (p132) and muse (p133); fork-only orcarouter moved to p136 (p134/p135 stay vacant as the upstream-side buffer).
- `accountFallback.checkFallbackError` keeps the fork's auth-status and literal-404 pre-checks and gains upstream's per-provider rule filter (`provider` parameter threaded through `auth.js`).
- `open-sse/utils/stream.js`: upstream's deferred-`response.completed` watchdog now drives the fork's `finalizeStream()`; both state machines coexist (`finishForwarded` + `completionFlushTimer`).
- `ModelSelectModal`: upstream's standalone `fetchCombos` was dropped — the fork's concurrent `fetchModalData` already fetches `/api/combos`.
- Codex registry: upstream removed the ghost gpt-5.4/mini/spark models (#4202); the fork's opt-in `-900k` ids (and `CODEX_900K_CAPS`) are preserved.

## Baselines
- `tests/__baseline__/providers-baseline.json`: muse entry added (upstream); the fork's orcarouter entry is preserved.

# v0.5.95 (2026-10-01)

## Features
- **Hermes**: sync the auxiliary role picker with Hermes 0.21.5 (`hermes_cli/config_defaults.py`) — add TTS Audio Tags, Triage Specifier, Kanban Decomposer, Profile Describer, Review and Goal Judge; drop Web Extract, which stopped calling an LLM
- **CLI**: Hermes profile selection in the settings menu — per-profile status header, Quick Setup and Reset scoped to the picked profile, plus "Apply to All Profiles"
- **Dashboard**: per-profile Hermes config — profile selector with status dots and run command, Apply/Reset scoped to the selected profile, per-profile Manual Config paths, and an "Apply to All Profiles" action
- **Hermes**: profile-aware settings API — target a profile with `?profile=`/body, list them via `GET /api/cli-tools/hermes-profiles`, and apply endpoint + API key to every profile in one call (`applyToAll`)
- **Providers**: add Meta Muse provider with OAuth login and model catalog; add v1m System One provider
- **GLM**: add Z.ai OAuth login to GLM Coding (dual-auth)
- **Codex**: add GPT-6.1 Sol; expose 1M context variants for GPT-6 and GPT-5.6; add gpt-daybreak/reserve models and route bare `gpt-5.x`/`gpt-6.x` slugs to codex
- **Claude**: add Claude Sonnet 5.5 (plus `claude-opus-5.5` models in the Kiro registry)
- **CLI**: add `connect` command for remote 9Router servers
- **Providers**: per-provider custom header overrides from the registry
- **Agnes**: seed the 2.5/3.0 model ids in the registry
- **Usage**: sync `?provider=` URL param with provider filter for bookmarkable deep links (#4395)
- **Dashboard**: drop NEW badges in sidebar, mark 9Remote as HOT

## Fixes
- **Hermes**: stop breaking the config write when an earlier save left the `model: ""` sentinel behind (duplicate-key handling in `config.yaml`)
- **Claude**: preserve intentional prefill from non-messages[] source formats; keep a trailing user turn so cleanup never yields assistant prefill
- **Claude**: cache a tool loop's final tool results with the 4th breakpoint
- **Claude**: resolve Sonnet 5.x to adaptive thinking so no forged thinking placeholders are sent; inject unsigned thinking placeholders for opencode-go DeepSeek `/messages` (#4436)
- **Thinking**: add `xhigh` to claude-adaptive thinking levels
- **Claude**: keep a user turn whose only block is `container_upload`
- **Capabilities**: publish real GPT-6/GPT-5.4+ context windows and combo token limits
- **Responses**: wait for real usage before emitting `response.completed`, bounded by a 3s watchdog
- **Codex**: stop refresh-token reuse that logs accounts out on auto-ping; preserve hosted web search on GPT-6 Sol/Luna; remove ghost models
- **Grok CLI**: send Grok CLI 1.0.44 so proxy stops returning HTTP 426
- **Proxy**: auto-fallback to insecure TLS on self-signed cert errors; hold strictProxy when no proxy resolves
- **Translator**: strip `errorMessage` and other non-standard schema keywords from Gemini tool schemas; dedupe same-name tools for DeepSeek models (#3333)
- **Codebuddy**: parse the 6004 rate limit error and extract `resetsAtMs`; forward `recurring` for codebuddy-intl quota packs (#4422)
- **CLI Tools**: replace `sk_9router` placeholder with first active dashboard API key
- **Dashboard**: exclude hidden providers from usage stats provider list
- **Capabilities**: add deepseek-v4-1-flash vision alias; add zed to live catalog providers
# v0.5.91-enhanced.7 (2026-09-28)

## Combos skip a member whose "success" is an error notice
- Some free providers answer HTTP 200 with their error message as the reply (aihubmix: "Sorry, to prevent abuse of free resources, accounts that have not been recharged…"). The combo took that as a success, showed the notice to the user and never tried the next member. Chat combos now recognise these notices and move on to the next member.
- Only phrasings specific to provider notices count (recharge, insufficient balance/credit, quota exceeded, prevent abuse, invalid API key, 余额不足…), and only in a short reply or at the very start of a longer one. A reply that merely talks about rate limits is left alone.
- Streams: the router holds back at most the first 60 characters (or 8 s) while it checks, and not at all once the model starts reasoning or calling tools. What the user receives is unchanged.
- A skipped member counts as a failed attempt in the combo stats. If every member answers with a notice, the last one is returned, as before.
- Turn it off without a restart with `COMBO_SOFT_ERROR_GUARD=off`.

# v0.5.91-enhanced.6 (2026-09-28)

## Combo success % and usage now count agent traffic
- Agents such as Hermes close a streamed `/v1/chat/completions` answer as soon as it reaches its end (`finish_reason`), before the provider's final usage chunk and `[DONE]`. Those answers were recorded nowhere: no row in Usage, no `DONE` line in the log, request details stuck on "Streaming in progress", and no success counted for the combo, so the combo % stayed empty. A stream closed after its end now counts as a completed request with its tokens (from the provider, or estimated when it sent none). A stream the client closes before the end still counts as aborted.
- Same fix `/v1/responses` already had for Codex, now for chat completions (passthrough and translated streams).

# v0.5.91-enhanced.5 (2026-09-28)

## `/v1/models` lists only combos and the models each provider shows
- `GET /v1/models` (and `/v1/models/{kind}`, `/v1/models/free`) now return the combos plus, per provider, the models its dashboard page lists: the built-in list minus disabled models, custom/imported models and aliases. Before, every id from each account's synced catalogue and each compatible node's own `/models` was advertised too — about 3,700 entries on a real install, almost none usable.
- `?scope=all` keeps the previous full routable catalogue for tooling (combo pruning, reconcilers). Looking up one model (`/v1/models/{provider}/{model}`) still searches the full catalogue. Routing is unchanged: any routable id keeps working even when not listed.

# v0.5.91-enhanced.4 (2026-09-26)

## Dashboard fits phone screens
- Header: smaller icon buttons and spacing on phones so the page title is no longer cut to a few letters; the provider search no longer pushes the menu off screen.
- Pages and cards use tighter padding on phones, giving content more width.
- Provider page: model ids wrap instead of showing "open…", and the model actions move to their own line; the connection checkbox lines up with its row.
- Actions that only appeared on mouse hover (test, remove, add to combo, detect, row actions) are always visible on touch screens.
- Endpoint: the API key text no longer overlaps its toggle and buttons; the local URL gets more room.
- Quota: each quota shows name, reset time and hide button on one line and the bar with the full used/total on the next, instead of "0…" / "US$…".
- Translator, Skills, PXPIPE and Chat: no more content running past the right edge (file names, copy buttons, period tabs, History/Clear bar).

## Polish for the model import, context/reasoning and add-to-combo UI
- Model rows: context, reasoning, combo and "disabled" chips share one shape and size; the context chip tooltip gives the exact token count and its source; the model name is readable (no tiny italics); cards have regular widths (two per line on wide screens).
- The **+** (add to combo) stays faintly visible with a mouse instead of leaving an empty gap; its popover has a title, shows how many models each combo has and marks combos that already include the model.
- **Detect** uses a clearer icon and opens its result inside the screen with a title.
- **Icons across the whole dashboard render at their intended size.** Both the `material-symbols` package CSS and our own globals pinned every icon at 24px outside any CSS layer, so Tailwind size and visibility classes on icons (`text-sm`, `text-[18px]`, `hidden sm:inline`, …) were ignored. The icon font is now declared in `globals.css` and the icon rule sits in `@layer base`. Side effects fixed with it: stray "→" arrows above CLI tool fields no longer show on phones; sidebar items keep their height; the smallest touch targets (API key actions, connection priority arrows, quota hide, combo reorder, CLI "clear" buttons) get a larger icon on touch screens.
- Import dialog: Portuguese texts, "Variable price" instead of `$-1000000`, labelled context filter ("Context ≥ 128k"), context and reasoning chips per model, and on phones the id pattern fields fold behind "Id filters" so the list keeps its room.
- Daily auto-import card (Settings): Portuguese texts, provider names instead of generated ids, readable error reasons, imported/failed counts as chips.
- Provider list: the error reason stays on one line (full text on hover) instead of a three-line red block.
- Translations keep the spaces around translated words ("1 Conectado", not "1Conectado").

# v0.5.91-enhanced.3 (2026-09-26)

## Model context, reasoning and add-to-combo on the provider page
- Each model shows its context window **on that provider** (e.g. `262k`) and whether it reasons, with where the value came from: reported by the provider, detected by test, model catalog, or estimated from the name (`~`).
- The import picker and the daily auto-import save the context window and reasoning the provider's `/models` list reports (OpenRouter-style `context_length` / `supported_parameters`).
- A **Detect** button per model reads the context window from the provider list and makes one small real request asking for reasoning; an outage stays unknown instead of "no reasoning".
- Measured values override the name-based estimates in `/api/models` (and so in combo capability views).
- A **+** at each model adds it to an existing combo (models already in a combo are marked) or to a new one.

# v0.5.91-enhanced.2 (2026-09-26)

## Readable provider errors in the dashboard
- Provider errors show the reason in plain words — "Out of credits", "Invalid or expired credentials", "Too many requests", "Model not found", "Provider unavailable", "Subscription or activation required", ... (17 standard reasons, translated) — with a one-line hint, instead of a bare code or the provider's raw JSON/HTML. The original error is one click away.
- Applied to the providers list, account cards, model tests, the import picker, combo member stats, proxy pools and request details.
- `describeProviderError()` (`src/shared/utils/errorReason.js`) reads stored errors (`[402]: {...}`, `HTTP 401`, HTML error pages, network failures, bare status codes); checked against the 672 errors stored on a live instance (670 classified).
- Dashboard only: the `/v1` API responses are unchanged.

# v0.5.91-enhanced.1 (2026-09-26 — upstream v0.5.91 sync)

Merged upstream `v0.5.91` (38 commits). Where the fork had built the same thing, the official version was adopted: the `bai` and `dahl` registry entries (upstream's are richer: aliases, GLM-5.3 Flash on dahl), the Zed live-models test isolation (the fork's global `DATA_DIR` guard stays as a second layer), Claude CLI 2.1.280 and GPT-6 Sol/Luna (already identical).

## Kept from the fork on purpose
- **API keys never reach the usage JSON.** Upstream keys the live `byApiKey` stats by the full API key to stop team keys (shared prefix) colliding. The buckets stay keyed that way internally, but `getUsageStats` now replaces the key with a one-way hash before `/api/usage/*` returns it (the daily-rollup path had the same exposure).
- **`anthropic-beta` forwarding:** the client's flags are merged as upstream now does, except `context-1m-*`, which stays gated to opus/sonnet (`forwardableClientBeta`) because a combo member may reject it.
- **Combo `maxOutput` stays the minimum across members** (upstream reports the maximum); upstream's server-side `resolveCaps` override is merged into the fork's aggregate.

## Merge fixes
- `opencode-go`: both sides added a `modelsFetcher`; upstream's (`type: "opencode-go"`) wins and that type is now syncable per account, which the fork's silently-overridden entry used to provide.
- Registry index renumbered (`p131`–`p136`) so fork and upstream providers do not share import slots; duplicate `bai`/`dahl` model-list configs removed.
- STT: fork usage recording and token refresh kept alongside upstream's Gemini Live transport; `chat.js` keeps the fork's 503 on account exhaustion and now also returns the last upstream's rate-limit headers.

# v0.5.91 (2026-09-26)

## Features
- **Web Search & Fetch**: add TinyFish Search and Fetch with one API-key connection, normalized results, and official provider icon
- **Providers**: add Token Harbor provider and four OpenAI-compatible aggregator providers (dahl, atria, agnes, bai)
- **Claude**: forward `x-claude-code-session-id` on OAuth requests; merge client `anthropic-beta` flags and forward rate-limit headers; return thinking text to OpenAI-format clients
- **Codex**: add GPT-6 Sol and Luna support
- **CLI Tools**: support multiple model profiles for Codex CLI
- **Hermes**: multi-role model config (delegation + auxiliary slots)
- **OpenCode Go**: complete the Go catalog (40 models) with auto-fetch + family endpoint regex
- **Usage**: show and redeem free limit resets for cc accounts
- **Cline**: expose the `cline-free/*` tier and price it at zero
- **Combos**: display vision adapter models in an ordered table view

## Fixes
- **Claude**: decloak tool names when `toolNameMap` misses (#4342); update spoofed cli version to 2.1.280 to support Opus 5.5
- **Providers API**: make POST `/api/providers` O(1) and refuse silent key overwrite (#4350)
- **Capabilities**: stop caching the catalog source per module copy (#4351)
- **OAuth**: stop Zed paste-token crash and add IDE auto-import (#4359)
- **Dashboard**: resolve combo limits with the server's capabilities (#4360); lazy-load charts and `marked`, preload in background on idle
- **Responses**: carry the streamed output items in `response.completed` (#4307)
- **STT**: dispatch live-API-only Gemini models over the Live WebSocket transport (#4006)
- **Gemini**: guard terminal model turns and unresponded functionCalls in `normalizeGeminiContents`
- **Command Code**: replay raw byte chunks to preserve all NDJSON lines
- **Translator**: stop emitting empty `<think>` markers into OpenAI content
- **CLI Tools**: refresh Codex settings after apply (#4347); keep existing `ANTHROPIC_AUTH_TOKEN` when applying Claude settings
- **Tray**: native arm64 macOS menubar binary, no Rosetta required
- **CLI**: filter model selector by active connections and noAuth providers
- **Usage**: key live byApiKey stats by full api key to prevent team-key collision and preserve API key usage attribution
- **Tailscale**: cap enable-flow health wait at 20s

# v0.5.86-enhanced.4 (2026-09-25)

## Tests no longer write to the real database
- **Fake Zed / kimchi-nope accounts**: `unit/zed-live-models.test.js` created provider connections in the developer's real `~/.9router` on every `npx vitest run` (5 Zed + 1 kimchi-nope per run). A Vitest `globalSetup` now gives every run a throwaway `DATA_DIR` and deletes it afterwards. Existing junk accounts (emails `zed-live-m*@example.com`, `guard-*@example.com`) can be deleted from the dashboard.

## Model import picker
- **Account fallback when listing models**: the picker tries up to 3 active accounts (healthy ones first) and moves past an account whose `/models` comes back empty, e.g. a Zed account with a dead token. If none answers, the provider's warning is shown instead of "No models match".

# v0.5.86-enhanced.3 (2026-09-25)

Interactive model discovery and daily auto-import. The provider page's old "Import models" / "Import free" split button is now a single "Import models" button that opens a picker dialog, available with a connection or a public catalog. The picker filters and tests models before import; filters can be saved as a daily auto-import rule that runs on a schedule.

## Model import picker

- **Import models button** (provider pages, enabled with active connection or public catalog): opens a picker dialog listing upstream models via `/models` (connection) or public catalog, marking ones already present.
- **Filters** (survive filter changes): search (id or name), tier chips (free / paid / credits / unknown), kind chips (llm / image / embedding / tts / stt, shown when more than one kind is present), "Only new", minimum context (Any / 32k / 128k / 200k / 1M), include / exclude id patterns (comma-separated globs with `*`, whole-id, case-insensitive).
- **Selection UI**: "Select all visible", "Clear"; selections survive filter changes across the session.
- **Test before import** (on by default): each selected model gets a real probe through the gateway; first model alone as a warm-up, then up to 4 in parallel; only models that answer are imported with the kind that answered. Progress streams live per model.
- **Daily auto-import rule**: "Use these filters for daily auto-import" checkbox saves the picker's filters + test setting; unchecking it deletes the rule.
- **Settings card** (Profile page, "Daily Model Auto-Import"): enable toggle, run hour (server local time, default 04:00, disabled by default), "Run now", last-run summary per provider, list of providers with rules. Scheduler checks every 15 minutes (first check 2 minutes after start) and runs once per local day at/after the hour; each run imports only new models, never removes existing ones.
- **API**: `GET/POST /api/models/import/{providerId}` (POST streams NDJSON progress), `PUT/DELETE /api/models/import/{providerId}/rule`, `GET/POST /api/models/import/auto`. Code: `src/lib/modelImport/` (candidates, runImport, rules, autoImport, scheduler), `src/shared/utils/importProviderModels.js` (filters), `ImportModelsModal.js`, `profile/AutoModelImportCard.js`. Settings keys: `autoModelImport`, `autoModelImportRules`.
- Compatible providers (`openai-compatible-*`/`anthropic-compatible-*`) keep importing as `llm` regardless of what the test probe answers, since `CompatibleModelsSection` only displays `llm` rows; TTS models can't be tested before import (no probe route exists) — importing one with "Test before import" on now fails it with a clear message instead of a false negative.

# v0.5.86-enhanced.2 (2026-09-25)

Combo fallback speed, after a side-by-side comparison with OmniRoute. A broken combo member used to hold the whole combo; each case below now falls over to the next member. Every fix ships with a test that was red before it (`tests/unit/combo-fast-failover.test.js` drives the real combo loop, chatCore and DefaultExecutor against a local mock upstream).

## Combo fallback
| Broken first member | Before | Now |
|---|---|---|
| 503 / 502 | 8–9 s, 4 calls to the same upstream | 1 call, next member immediately |
| 403 from an API-key provider | +3 s refresh ladder that cannot succeed | no refresh attempt |
| 200 with an empty stream | empty answer forwarded to the client | next member |
| error inside the stream | error forwarded to the client | next member |
| 200 then silence / no headers | stuck > 150 s | next member within 60 s |

- **No same-upstream retries while a next member waits.** Applies across nested combos too; the last member keeps the historical retries.
- **Refresh only when it can work.** New `executor.canRefreshCredentials()`: false for plain API keys; executors with their own refresh (vertex, github, OAuth ones) are unchanged.
- **Stream readiness gate** (`open-sse/utils/streamReadiness.js`): an SSE response reaches the client only after its first real output (text, reasoning, tool call — OpenAI, Claude, Gemini and Responses shapes). Bytes read meanwhile are replayed unchanged. Budget: `COMBO_STREAM_READINESS_TIMEOUT_MS` (new, 60 s) for a member with a next member; `STREAM_FIRST_CHUNK_TIMEOUT_MS` (200 s, previously used by kiro only) otherwise.
- **No pause between members.** The up-to-5 s wait on 502/503/504 before trying the next member is gone.
- **Behavior change:** an empty stream on a plain (non-combo) request is now a 502 instead of an empty 200, so account fallback can try another account.

# v0.5.86-enhanced.1 (2026-09-23 — upstream v0.5.86 sync)

Merged upstream `v0.5.86` (3 feature/fix commits plus release). Adopted official MiMo desktop login by server/cluster and v2.6 routes, Claude Opus 5.5 and CLI fingerprint, lossless proxy-pool headers, and the i18n mutation-observer fix. Enhanced-only behavior remains, including Claude 1M beta forwarding, stricter dashboard guard rules, secret scanning, combo/routing fixes, and CLI packaging safeguards. The imported MiMo proxy was also hardened so an empty server-side cookie jar never falls back to forwarding browser cookies upstream; redirects remain on the same-origin proxy; cookies are host/domain scoped across account and regional servers; unapproved redirect hosts and insecure downgrade redirects are rejected; HTTPS/session state is signed and Secure; and diagnostics no longer log upstream SSO bodies or browser cookie values.

## Upstream v0.5.86
- **Xiaomi MiMo**: server-assisted desktop login for headless/Docker deployments, five account clusters (cn/sgp/ams/ru/in), and v2.6 pro/flash/pro-ultraspeed models with dual-route (account service vs. cloud API).
- **Claude**: add Claude Opus 5.5 support; update CLI fingerprint to 2.1.280.
- **i18n**: translate React text rewrites via characterData mutation observer.
- **Proxy Pools**: preserve request headers through Vercel/Cloudflare/Deno relays.
- **MiMo login security**: keep session in the httpOnly cookie, require dashboard auth on the proxy branch, and stop forwarding authorization headers upstream.

## Capabilities
- **Catalog coverage guard** (`tests/unit/capabilities-catalog-coverage.test.js`): every `claude` and `codex` chat model in the registry must resolve to known limits, not the `DEFAULT_CAPABILITIES` floor (200k / 64k). A model added by an upstream sync that no table or pattern covers now fails the suite by name. Image-generation entries are excluded; `codex-auto-review` (virtual model) is allowlisted with its reason, and stale allowlist entries fail too.
- **Claude Haiku 4.5**: `claude-haiku-4-5-20251001` had no declared limits (the generic haiku pattern carries none). It now resolves to 200k context / 64k output, both id spellings.
- **Codex `gpt-6-luna`**: advertised with a 1.05M context window. The Codex feed says 272k, but a real request through this route consumed 822,486 prompt tokens.

## Baselines
- `tests/__baseline__/providers-baseline.json`: Claude `User-Agent` refreshed to `claude-cli/2.1.280` after the upstream fingerprint bump (upstream left its own baseline stale).

# v0.5.85-enhanced.3 (2026-09-22)

Second half of the combo reasoning/context review, plus the docs build. Each fix ships with a test that was red before it.

## Combo capabilities (what clients and the dashboard are told)
- **One merge for dashboard and `/v1/models`.** The dashboard took reasoning from the first member and the MAX output. `/v1/models` required every member to reason and took the MIN. So `[claude-sonnet-5, gpt-4o-mini]` showed "reasoning, max 128k" in the UI while clients got "no reasoning, max 16k".
  - Both now call `aggregateComboCapabilities` with a shared member resolver (`src/shared/utils/comboMemberResolver.js`: connection prefixes, static aliases, model aliases).
  - Rules follow routing:
    - modalities are a union (auto-switch);
    - tools are an intersection;
    - reasoning is advertised if any member reasons (thinking params are adapted or stripped per member);
    - context and output limits take the **minimum over members with known limits**.
  - An uncatalogued member no longer drags `context_length` down to the 200k default.

## Capability table
- Claude 3.x before 3.7 is no longer marked as reasoning. Sending it `thinking` was a 400.
- Dash-form and dated Claude 4.6+ ids and Fable ids resolve as adaptive with 1M/128k, instead of falling to the budget family at 200k/64k.
- `gemini-2.5-pro`: thinking cannot be disabled, budget range 128–32768.
- `o1`/`o3`/`o4` patterns are anchored at the start of the id. `qwen-turbo4` and `yolo4` were being treated as OpenAI reasoning models.

## Routing
- **Fusion**:
  - Panel and judge calls now keep the cyclic-combo guard. A fusion combo listing itself used to expand until it ran out of memory.
  - A failing judge (context overflow, 5xx, throw) falls back to a successful panel answer instead of discarding the panel.
  - Gemini `thought` parts and Responses reasoning items no longer reach the judge as answers.
- **`[1m]` / 1M context**: the claude executor rebuilt `anthropic-beta` from a fixed list, so the client's `context-1m-*` flag never reached Anthropic. It is now forwarded for opus/sonnet targets.
- **Member thinking suffix on passthrough** (`cc/claude-opus(high)`, `gemini-cli/…(8192)`) is now applied for every provider. Before, only Codex applied it.
- **Output tokens are clamped to the target model's documented maximum** for every format (`max_tokens`, `max_completion_tokens`, `max_output_tokens`, `generationConfig.maxOutputTokens`). A fallback from Opus (128k) to gpt-4o (16k) no longer gets a 400. Uncatalogued models are left alone.

## Docs
- The GitBook build failed on every push (`useEffect is not defined` in `LanguageSwitcher`, left half-refactored by upstream `d29b19bc`). The deploy step, which targets upstream's `9router.github.io` with upstream's key, is now skipped on forks.

# v0.5.85-enhanced.2 (2026-09-22)

Combo reasoning/context review. Each fix ships with a test that was red before it.

## Fixes
- **Combo attempts no longer share nested request state** (`src/sse/handlers/chat.js`). Every attempt, whether the next account or the next combo member, got a shallow `{ ...body }`, so chatCore's in-place normalizers leaked from one attempt into the next. A non-vision member that failed left `[Previous image omitted]` for the vision fallback. `prepareClaudeRequest`'s unsigned thinking placeholder reached a later `cc/` member (Anthropic 400), and `cache_control` breakpoints and Gemini `thinkingConfig` were lost. Each attempt now gets a `structuredClone`. Fusion panel calls are covered by the same path.
- **Adaptive thinking no longer sends `reasoning_effort:"auto"`** to OpenAI-format and StepFun members (`thinkingUnified.js`). Neither enum has `auto`, so a Claude Code combo falling back to gpt-5/openrouter/grok/step got a 400. The field is now omitted and the upstream default applies.
- **claude-adaptive maps `minimal` → `low`**. Anthropic's effort enum starts at `low`. `minimal` came from clients, from small budgets, and from `none` on models that cannot disable thinking (Fable 5.1).
- **Provider thinking override: legacy `on`/`off` never become `reasoning_effort`**. When the client already sent `thinking` (Claude Code always does), the old `else` branch shipped `reasoning_effort:"on"`. The logic moved to `open-sse/handlers/chatCore/providerThinking.js`, where it is testable.
- **Capacity-adapter history trimming** (`open-sse/services/capacityAdapter.js`, `stripHistoryForContext`):
  - Leaves the conversation untouched when it fits the adapter model's window. Before, anything longer than 6 messages was always cut, even with 1M tokens free.
  - When it must trim, it keeps the latest assistant turn with its trailing results and fills in recent turns, not just the head.
  - Cut edges never split a tool call from its result. Before, an orphaned `tool` result reached the vision fallback as a 400.

# v0.5.85-enhanced.1 (2026-09-22 — upstream v0.5.85 sync)

Merged upstream `v0.5.85` (37 commits). Every place where fork and upstream built the same thing was compared; the official implementation was adopted where it is equal or better, fork-only functionality was kept.

## Secret-leak guard

Repo audit found the fork public and HEAD clean, but git history carries `9router-0.5.69.tgz` (committed in `61b84a78`, untracked in `8e0617a5`) with build-HOME state inside: a real `jwt-secret` (dashboard admin-session HS256 key), `machine-id`, and a `db/data.sqlite` that was verified empty of credentials. The secret is confirmed no longer in use on any live instance; the blob remains public in history regardless. Prevention added so this class of mistake cannot land again:

- **`scripts/check-no-secrets.mjs`** — secret-leak guard. Scans staged additions (or explicit paths) for secret-shaped content (provider tokens, private keys, JWTs, AWS/GitHub/Slack/GitLab key patterns, hardcoded values assigned to `JWT_SECRET`/`API_KEY_SECRET`/`MACHINE_ID_SALT`) and forbidden filenames (`*.tgz`, `.env`, `jwt-secret`, `machine-id`, `*.sqlite*`/`*.db`, key material, `.build-home/`, runtime state). Allowlists the known public-by-design values (upstream Windsurf Firebase Web key, the one-char private-key test fixture) and honors a `secret-scan:allow` line marker. No bypass flag by design: false positives are fixed by extending the allowlist in the same commit. Installed as `.git/hooks/pre-commit` by `npm install` (`prepare` → `scripts/install-hooks.mjs`, no-op outside a git checkout, never overwrites a foreign hook), and re-run server-side by `.github/workflows/secret-scan.yml` (`--range` over each push/PR).
- **Guard review fixes**: staged binaries were never flagged for manual review (a binary diff has no `+++ b/` line, so the file name was never captured — now taken from `--numstat`); filename rules were case-sensitive (`Backup.TGZ`, `id_rsa.PEM` slipped through) and missed SQLite `-wal`/`-shm`/`-journal` sidecars; the `.npmrc` rule blocked by filename and is now a content rule on `_authToken`/`_auth`/`_password`; `glpat-xxx…` placeholders are allowed.
- **`CLAUDE.md`** — new "Secret hygiene — hard rules" section: never stage archives/build/state, run the guard, rotate-then-purge (never just untrack), fixtures use obviously-fake values, Firebase Web keys are identifiers not secrets, `.env.example` placeholders only.

## Adopted from upstream (fork version dropped)
- **Cursor AgentService**: upstream `c933eefc` ships the same agent.v1 MCP codec set the fork built in `4ed28c79` (same field numbers), plus the actual fixes: system prompt folded into the user turn (field 8 `custom_system_prompt` caused empty turns), `modelDetails` (field 3) for thinking variants, `encodeField` FIXED64 branch, and the tool loop wired into `execute()`. `open-sse/utils/cursorProtobuf.js` and `open-sse/executors/cursor.js` now match upstream exactly.
- **Docker publish**: upstream's verified multi-platform pipeline gates Docker Hub on the repository name (`decolua/9router`), which covers what the fork's secret-detection step (`85370bc6`/`c5a21724`) worked around — a fork publishes GHCR only. Kept the fork's `actions/checkout@v7` bump.

## Kept from the fork (upstream equivalent is narrower)
- **Combo capabilities on `/v1/models`**: the fork's `comboCapabilities` resolves members through per-connection prefixes and model aliases, recurses nested combos, emits top-level `context_length`/`max_completion_tokens`, and only promises a capability every fallback member delivers. Upstream's `aggregateComboCapabilities` (union for modalities) is still used by the dashboard combo chips.
- **Provider model import**: the fork's generic `handleImportListedModels`/`ImportModelsButtons` stays; upstream's Qoder-only handler patch is ported as a qoder/qoder-cn cross-prefix strip.

## Combined
- Combos page: upstream bulk select/delete/strategy toolbar and ctx/max chip + fork success-rate badge.
- `/v1/models` static list: upstream per-model `capabilities` + fork `lifecycle`; upstream `resolveQoderLiveModels` (qoder + qoder-cn).
- `handleForcedSSEToJson`: upstream `toolNameMap` + fork `usageEventId`; `usage.js`: upstream `getQoderUsageFor` + fork `USAGE_IMPLEMENTED_PROVIDERS`.

## Merge fixes (auto-merged but broken)
- `open-sse/providers/registry/index.js`: fork `bai.js` and upstream `qoder-cn.js` both claimed `p124` (duplicate `const`, app would not boot) — `bai` renumbered to `p128`.
- `open-sse/providers/capabilities.js`: upstream `5c217d34` deleted the `qoder` and `codebuddy-intl` overrides while keeping `PROVIDER_CAPABILITIES["qoder-cn"] = PROVIDER_CAPABILITIES["qoder"]` (now `undefined`); both blocks restored from the merge base.
- `src/app/api/models/test/ping.js`: the fork's kind allowlist silently dropped upstream's new `systemone` kind, so System One tests probed the chat endpoint; added `systemone: ["systemone"]`.
# v0.5.85 (2026-09-22)

## Features
- **System One**: add `/v1/systemone` decision endpoint for Jev models (OpenCode Zen and OpenRouter lanes), wire into sidebar and Media Providers page with interactive probe testing
- **CLI Tools**: add dynamic configuration, settings APIs, and official logos for Pi, OMP, Crush, ForgeCode, Smelt, and CodeWhale
- **Analytics & Usage**: add Requests mode, provider/model breakdown charts, All Time period filter, and refined overview cards
- **Combos**: add Cursor/Claude Default presets; support bulk select/delete and bulk strategy changes (Fallback / Round Robin / Fusion)
- **Model Capabilities**: expose model capability metadata on `/v1/models` and aggregate capabilities across combo targets
- **OpenCode Zen & MiMo**: add OpenCode Zen (`opencode-zen`) provider with free-tier fingerprint; switch default vision fallback to MiMo V2.6 Flash Free
- **Qoder CN**: add `qoder-cn` provider for qoder.com.cn with OAuth flow, COSY protocol, and CN gateway routing

## Fixes
- **Translator**: map Claude `refusal` stop_reason to `content_filter` and surface explanation; strip replayed reasoning fields for Groq, Mistral, and Cerebras (#4220)
- **Antigravity**: drop requestType `agent` to avoid false 429 `RESOURCE_EXHAUSTED`; separate weekly and short-window (5-hour) quotas and deduplicate dashboard rows
- **Responses API**: report usage on `response.completed` so clients can auto-compact (#3432)
- **Hugging Face**: migrate to Inference Providers router (`router.huggingface.co`), expand image models catalog, and add STT route
- **Qoder**: prevent signed request replay (`403/103 Duplicate request`), handle code 110 billing blocks, and preserve upstream SSE error status
- **Performance**: bound usage `lastUsed` scan to a 2-day window; map large budget tokens to `max` reasoning tier
- **Docker**: publish verified multi-platform images (linux/amd64 and linux/arm64) with configurable apk build mirrors

# v0.5.81-enhanced.6 (2026-09-21 — the 39 baseline reds are green)

The suite's documented "not all-green on a plain checkout" state is gone: the offline run now reports **0 failures** (was 3767 pass / 39 fail / 56 skip). `tests/__baseline__/known-fails.txt` is empty — any red is a regression by definition.

## Cursor AgentService codecs (was 35 reds)

- `open-sse/utils/cursorProtobuf.js` gains the agent.v1 MCP codec set: `encodeAgentValue`/`decodeAgentValue` (a full google.protobuf.Value codec — null/bool/double/string/struct/list, with a local `encodeFixed64Field` because `encodeField` has no FIXED64 branch), `encodeMcpToolDefinition`, `encodeMcpTools`, `decodeMcpArgs`, and `encodeMcpResultSuccess/Error/ToolNotFound`. Field numbers verified against Cursor's agent.proto via can1357/oh-my-pi @ `60c9a115` (`RunRequest.mcp_tools`=4, `McpToolDefinition` 1–5 with input_schema as a typed Value, `McpArgs` 1/2/3/5, `McpResult` oneof 1/2/5). This is a distinct contract from the ChatService MCP fields (field 34, JSON-string schemas) and the two are never mixed.
- `open-sse/executors/cursor.js` now exports `isAgentCapableRequest` (unlike the routing predicate, it accepts histories that already contain `tool_calls`/`role:"tool"`) and a 3-arg `buildAgentRunFrame(messages, model, tools)` that emits `mcp_tools` (field 4) when tools are declared and encodes tool history entries. **Live wire behavior is byte-identical to before**: `execute()` still routes on `isAgentTextRequest` and the call site stays 2-arg, so the new branches are export-only until the tool loop is actually wired. The tool-call/tool-result history field numbers are the only unverified ones; they are commented as assumed in-source.
- One bug was caught on the way in by the round-trip tests themselves: the Struct decode initially read the entry list one level too high, so keys came out as raw entry bytes. Fixed before landing.

## Command Code assertions follow upstream (was 4 reds)

- The OpenAI→CommandCode image-block assertions now expect both `mimeType` and `mediaType` (`toNativeImageBlock` has emitted both since `13b468b8`/`092c84ea`).
- The commandcode stream-error test now asserts the thrown `Error` (object errors still stringified readably) instead of a fake content chunk — mid-stream errors throw since the same upstream change.

## Suite hygiene

- `unit/embeddings.cloud.test.js` no longer fails to COLLECT: the `cloud/` worker sources are not part of this repo, so the suite self-skips via a guarded dynamic import and reactivates automatically if that directory ever lands. Tests kept verbatim.
- Baseline docs updated: `known-fails.txt` emptied with the fix history in its header, CLAUDE.md numbers refreshed.

# v0.5.81-enhanced.4 (2026-09-20 — upstream rate-limit policy)

## Fixes
- **Rate-limit policy**: a message-text heuristic ("does the body mention a rate limit?") priced every upstream throttle with the exponential ladder, capped at 5 minutes. Aggregators re-wrap the upstream 429 inside their own 500, so an ordinary congestion spike walked credentials up that ladder — observed live on the Cline accounts at `backoffLevel=15` (one failure away from the 5-minute tier) for an upstream that had asked for `retry_after_seconds: 5`. The new `open-sse/services/rateLimitPolicy.js` classifies the failure from the upstream's own signals and settles it from the upstream's own numbers: a **shared pool** (`limit_source: upstream_provider_shared_pool` / `…shared_capacity`) is bounded by the retry window it advertised (ceiling 60s) and no longer escalates or consumes sibling credentials — every credential shares the pool, so rotating only delayed the honest error; a **daily cap** (`limit_rpd`, `X-RateLimit-Reset`) waits for the reset the upstream states (ceiling 6h) and still rotates, because separate accounts own separate days.
- **`applyCooldownOnly`**: the account loop learns the difference between "do not rotate" and "do not wait". A pooled throttle stops the rotation — no sibling credential can clear a shared pool — while still recording the wait, so the account is paused for the window instead of hammering a saturated pool with no cooldown at all.
- **Migration 003** (`reset-inflated-cline-backoff`): clears the ladder the old heuristic already accumulated on the Cline connections. Version-gated, so a database that already recorded version 3 needs the same reset applied by hand.
- **Tests**: `tests/unit/rate-limit-policy.test.js` (classification, driven by error payloads captured live from Cline → OpenRouter), `tests/unit/rate-limit-policy-lock-site.test.js` (the real `markAccountUnavailable` call site: 1 attempt instead of 3, ~6s lock instead of 300s), `tests/unit/migration-003-reset-inflated-backoff.test.js`, `tests/unit/migration-003-post-import-ordering.test.js`. Verified against a pristine `HEAD` worktree: 39 failures before, 39 after, none new.

# v0.5.81-enhanced.5 (2026-09-21 — rate-limit policy, after two independent audit rounds)

The `.4` release shipped the policy; this one ships it correct. Two adversarial
audit rounds reviewed `.4`, both by execution rather than by reading the diff, and
between them found **eight** defects — six in how the new policy was wired (the
policy table itself was sound; the gate that reaches it was not), and two that the
first round's corrections introduced. All eight are fixed here and every fix is
pinned by a test that fails without it.

## First audit round — six wiring defects

An external review of the `.4` commit found six defects, all fixed here. The two
that mattered were invisible to the original tests, which is the interesting part:

- **`unsupported_model` was classified and then discarded.** It was in the policy
  table but in neither gate flag, so it fell through to the text rules: the
  "free tier retired" case still walked every credential of the combo and got a
  30-second transient cooldown instead of its 30-minute tier. The class was
  unreachable from `checkFallbackError` — and the tests only exercised
  `classifyUpstreamFailure` for it, so the policy looked tested while the gate
  was not. Rotation-free classes now live in one named set
  (`ROTATION_FREE_CLASSES`) so a class that is classified but never gated cannot
  pass silently again, and the invariant "`applyCooldownOnly` never accompanies
  `shouldFallback: true`" is asserted across all classes.
- **Migration 003 never ran where it was needed.** `migrate.js` runs the versioned
  chain BEFORE the legacy `db.json` import, and that import copies `backoffLevel`
  verbatim into the `data` column — so a JSON-origin database got its inflated
  ladder after the chain had run, on a boot that had already stamped version 3.
  The reset is now exported as `resetInflatedClineBackoff()` and called again
  after a successful import; the UPDATE is wrapped so a disk error cannot abort
  the boot (`driver.js` re-throws anything escaping a migration).
- **A literal 404 with a pool marker lost its historical lock.** The structured
  block preempted the 404 status rule, turning a 2-minute per-model lock into the
  30-minute tier and stopping rotation. A `code === 404` guard now runs ahead of
  the structured block: the length of an existing lock is not something a body
  marker gets to change.
- **Numeric parsing accepted malformed values.** `[\d.]+` + `parseFloat` read
  `1e3` as `1` (→ 1000ms instead of 1000000ms) and `1.2.3` as `1.2`. A
  wrong-but-plausible window is worse than no window, because a present hint also
  freezes the ladder; the reader now requires the digits to form the whole token
  and degrades to the policy default otherwise, with `retry_after_seconds_raw` as
  a fallback when the primary value is not numeric.
- **`limitSource` and the escape fold were fragile.** `stringField` stopped at the
  first backslash, so it returned `null` from the second escaping level down; the
  fold now strips every backslash, which makes every query depth-independent. A
  depth-2 regression test pins it.
- **Docs and dead code**: a comment claiming every rotation-free class "carries an
  explicit upstream window" contradicted the class defaults (and the author's own
  test, which used the no-window path), `AFFECTED_PROVIDERS` duplicated the SQL
  predicate, and `combo.js` now documents why it deliberately ignores
  `applyCooldownOnly` (there, `shouldFallback: false` means "try the next MODEL",
  which is upstream orchestration, not credential rotation).

Ablation against the pre-fix tree confirmed which assertions actually discriminate:
the pooled-throttle and retired-tier cases fail before the fix, the retry-window
reader returns `1000`/`1200`/`5000` where it must return `null`, and two original
assertions were replaced because the pre-fix code reached an identical result by a
different route (a 404 that never matched a rate-limit marker, and a loop count
that did not check whether anything was actually recorded).

## Second audit round

That second reviewer cleared D1–D6 by execution (351-combination fuzz of the
`applyCooldownOnly` invariant with zero violations, the full suite 1:1 against the
baseline, and the new assertions proven to fail on the intermediate tree) and found
two defects introduced by the D5 fix itself:

- **The escape fold was too aggressive.** Removing *every* backslash joins its
  neighbours: a generic 500 whose message contained `C:\share\d_pool` collapsed to
  `C:shared_pool`, matched the shared-pool marker, and stopped credential rotation
  for a pool that does not exist (`unavailabl\e for free` reaching the 30-minute
  retired-tier lock is the same mechanism). `unfoldEscapes` now folds only escape
  *sequences* (`\"`, `\\`, `\/`) to a fixed point — the previous single pass missed
  depth 2, removing all backslashes invented text, and folding sequences repeatedly
  covers depth 0–3 without either failure. A side effect: `limitSource` now reads
  correctly at depth 3 as well.
- **The gate set was misnamed and mis-described.** `ROTATION_FREE_CLASSES` also
  contained `daily_quota`, which by policy *must* rotate — the name and the
  comments around it claimed otherwise. It is now `STRUCTURED_CLASSES` ("the answer
  comes from the policy table, not the text rules"), and the relationship is
  asserted instead of asserted-in-prose: a new test fails if any class with
  `rotateUseful: false` is missing from the set (the exact shape of the original
  `unsupported_model` bug), and another pins that `daily_quota` stays rotatable
  while gated.

Two further findings were pinned as deliberate decisions rather than left implicit:
a literal 404's status guard wins over a body that claims a daily cap (historical
2-minute lock, rotation kept), while a 403 — which is not an auth status — lets an
explicit pool marker win over the blind status rule. And `1e3` is now read as the
valid JSON number it is (1000 s) instead of being rejected: refusing a readable
window would degrade to the exponential ladder exactly when the upstream uses that
format.

# v0.5.81-enhanced.3 (2026-09-20 — Alibaba Token Plan quota meter)

## Fixes
- **Alibaba Token Plan quota**: the locally metered weekly credit card read **11% remaining** while the vendor console read **39.7% remaining** (total 2,500) at the same instant — and reached 0% ten minutes later. Root cause: `estimateAlibabaCredits` charged cache-read tokens at the qwen3.8 list rate ($0.25/1M). On a 94.4% cache-hit workload that single term was 46% of a whole weekly plan; the rows the console counted as 1,507.5 credits were metered as 2,229.4. Cache reads are now free in the basket (`ALIBABA_TOKEN_PLAN_RATES`, measured 2026-09-20 20:53Z against the console), which puts the same rows at 1,138.7 credits. Per-model coefficient overrides (`ALIBABA_TOKEN_PLAN_MODEL_RATES`) ship empty on purpose: the vendor does not publish them and one console reading identifies one unknown — the basket is model-normalized, and pricing those rows with their own list prices lands under half the vendor's figure.
- **Alibaba Token Plan window**: the 7-day window was anchored on the first request the router happened to see (it reported reset 09-27 19:03Z for a session that began 09-20 19:03Z) and could swallow traffic from the previous bucket that was still inside the SQL fetch. It now uses the vendor's fixed weekly bucket derived from one observed reset instant (`alitpResetAt` / `quotaResetAt` in `providerSpecificData`, or a fresh 429), projected forward in 7-day steps — 09-19 15:05Z → 09-26 15:05Z, matching the console.
- **Tests**: `tests/unit/alibaba-token-plan-meter.test.js` gains the console-anchored regression (red on the pre-fix cache charge: 6 failures) plus bucket and per-model-override coverage.

# v0.5.81-enhanced.2 (2026-09-20 — dashboard UI polish)

Two externally-authored (Jules) PRs, merged after a two-axis code review; the review
fixes were committed on the PR branches before the squash.

## Fixes
- **ModelSelectModal**: the four metadata fetches (combos, provider-nodes, custom models, disabled models) now run through a single `Promise.allSettled` effect — one batched state update on open, per-endpoint fallback (a failing endpoint degrades to its empty default without blocking the others), `console.error` per failed endpoint, and a `cancelled` cleanup so a closed modal never receives stale writes. Missing `useMemo` deps (`capFilter`, `getCaps`) added: setting only the capability filter previously left combos visible and model groups unfiltered until some other dependency changed. Both `react-hooks/exhaustive-deps` warnings on the file are gone (7 eslint problems → 1 pre-existing).
- **Button**: keyboard `focus-visible` ring matching Input/Select/Toggle, `aria-busy` while loading, and Material Symbols ligature icons hidden from screen readers only when the button has a text label — icon-only buttons (e.g. the translator page's per-step load button) keep an accessible name. New source-level tripwire test `tests/unit/ui-button.test.js`, path anchored via `import.meta.url` (cwd-independent).

# v0.5.81-enhanced.1 (2026-09-19 — upstream sync)

Brings the official v0.5.81 line into the fork (see its section below). Where both
sides had solved the same problem, the better implementation was kept:

## Features
- **Codex**: opt-in 900K context variants — `cx/gpt-5.6-sol-900k`, `-terra-900k`, `-luna-900k` and `cx/gpt-6-astra-900k`. Codex advertises 272K for these models but accepts ~900K (920,043 input tokens OK, 1,000,043 rejected, live 2026-09-04). The variants advertise 900K in `/v1/models` (and so lift any combo built from them) and go upstream as the base id. The base ids keep 272K: a larger advertised window makes clients compact later and spend more subscription usage.

## Adopted from upstream
- **Translator**: Claude `tool_result` images on the OpenAI pivot now follow the tool messages in a user turn (tagged with the call id) instead of riding inside the `tool` message as parts — the OpenAI tool role is text-only and rejects images. The fork's `[tool_error]` marker, dropped-type warning and default MIME are kept.
- **Model catalog**: modalities are keyed by provider + model (`CATALOG_VERSION` 2) instead of model id alone; the fork's `costs` / `lifecycle` sections ride along in the same file.
- **Accounts**: rate-limit / quota / capacity wording now wins even under a 400/422 (account state, not a request error), and any other unmatched 4xx is treated as request-scoped. 401 stays with the fork's refresh flow.
- **Command Code quota**: billing calls are scoped to the org from `/alpha/whoami` (Teams pools), auth failures get an explicit message, and brand plan names (GOAT, Max 10×/20×) come from the official table.

## Kept from the fork
- **Command Code quota**: separate monthly / purchased / free rows with the renewal date; the official collector's `individual-pro` cap of $30 contradicts the published pricing ($80) and was not taken.
- **Usage**: DeepSeek credit balances (official `isCreditBalance`) render with the fork's pt-BR currency formatting.

## Tests
- Four Command Code translator tests are red on the pristine official v0.5.81 tree too; catalogued in `known-fails.txt` rather than masked.

# v0.5.75-enhanced.2 (2026-09-19 — audit & hardening release)

## Features — combo statistics (OmniRoute-inspired)
- **Combos**: success rate per combo and failure breakdown per member model, with zero configuration. Every failed member attempt of a combo now records its own usage row (status `error:<code>`, tokens zero, its own event id, `meta{combo,member,attempt}`) and the winning row carries the combo identity — so `GET /api/usage/combo-stats?range=1h|24h|7d|30d` aggregates honest numbers: a combo answers `successRate` only from attributed traffic (null, rendered `—`, never a fabricated 0/100), members sort worst-first with attempts, failures, last error and the LIVE breaker state merged in. The combos screen shows a compact 24h chip per card (click expands the member breakdown in place — no new page, no new settings), the Usage-by-Combo table gained a Success % column reading the same source, and pre-attribution history surfaces as an amber `parcial` badge instead of quietly skewing numbers. Usage aggregates (daily totals, lifetime counter, ring, charts) filter `error:*` by a predicate shared with the SQL twin — media/embedding `success` and legacy NULL rows keep counting exactly as before; the Alibaba local 7d meter likewise can no longer be anchored by a zero-token failure row.
- **Combos**: cyclic combos are rejected at save time (whole-graph BFS on the post-save shape: self-reference always, 2-cycles on the second save, renames that break a cycle accepted), and the runtime chain-guard turns any legacy cycle into a deterministic 400 instead of the unbounded re-expansion that could exhaust heap per request.
- **Usage history**: `getUsageHistory` hides failure rows unless `includeFailures: true`; the textual logs still show them deliberately.


## Security
- The credential-DB export/import (Settings → Database) accepted ANY value of `x-9r-cli-token` as proof of CLI origin; the token value is now verified against the machine-derived secret, mirroring the dashboard guard.
- `/v1/search` allowed a client body to point `provider_options.baseUrl` at an attacker host while the server attached the OWNER's saved provider key — credential theft for any gateway caller. Overrides may now only shadow the origin the credential belongs to (scheme+host+port), keyless BYO endpoints (SearXNG) unaffected; `169.254.x`/IPv6/redirect-to-loopback blocked with real-DNS guards.
- `/api/version/update` and `/shutdown` (LAN peer could `npm i -g` over the install or kill the app) and the `cli-tools/*-settings` env writers are now loopback-origin-only; pxpipe install/start/stop/restart likewise, with the package pinned (`pxpipe-proxy@0.13.2`) and installed `--ignore-scripts`.
- The guard's public allow-list matched by PREFIX — any child of a public path was credential-free (the new health matrix was already leaking through it); exact matching now, with explicit pre-login OIDC/SAML children.
- SAML: replay closed (missing state now FAILS instead of skipping validation; IdP-initiated rejected by design) and Destination/Recipient audited against config, never `x-forwarded-host`.
- MITM sudo password is no longer encrypted with `sha256(hardcoded repo salt)` when the machine key is unavailable — the operation refuses; previously-stored key-known blobs are purged on detection.
- Published tarballs carried the build machine's `jwt-secret`, `machine-id` and SQLite: pack excludes the HOME redirect, an audit gate ABORTS packing on any secret-looking path, and the historical `9router-0.5.69.tgz` blob was untracked (`*.tgz` ignored).
- Client IP is derived from the socket unless `TRUSTED_PROXY_HOPS=N` explicitly trusts N appending loopback proxies (first-hop `X-Forwarded-For` trust let any client rotate login lockouts and poison other users' IPs); `x-forwarded-host` is unconditionally stripped (it had been leaking into OIDC redirect URIs).

## Fixed — routing & resilience
- A client aborting (or silently dropping) a HALF_OPEN probe no longer strands the circuit breaker there forever; a watchdog (2× reset timeout) fails it closed and `settleProbe` reports disconnects immediately. The dashboard reset button cleared nothing (wrong key shape `provider:conn` vs real `provider:conn:model`) and lied `{ok:true}` — now prefix-sweeps with segment bounds, honest 404s, and the badge shows the worst model state so the button is actually reachable.
- `checkFallbackError` returned `shouldFallback:true` for 100% of errors, so a 400 from the caller's own request locked EVERY account of EVERY combo member for 30–120s (a masked 503 self-DoS). Request errors propagate untouched now; 401 defers to refresh without locking an account; per-model/upstream/backoff semantics preserved.
- Reactive 401 refresh bypassed the credential lock and `refreshWithRetry` hammered the SAME already-rotated refresh token 3× on invalid_grant — a token-family revocation risk (3 POSTs proven, now 1); transient retries kept.
- The OpenAI-format translate path never emitted `data: [DONE]` — SDK clients hung waiting for a terminal; exactly one sentinel per stream now.
- Account loop had no `catch` (exceptions escaped the fallback chain); pending-request counters now settle exactly once (flush × disconnect race and a translate-fail decrement-without-increment fixed); `applyJsonSchemaFallback` stopped mutating the shared body (retries doubled the prompt); 401 refresh stops clearing every model lock of the account, just the model's.
- `/v1/api/chat` (Ollama) turned every upstream error into an empty 200 NDJSON — status and canonical `{"error":…}` now propagate, NDJSON and non-stream replies parse.
- `/v1/audio/voices` self-fetch always 401'd under default login; `/v1/models/info` advertised a nonexistent `/v1/fetch`.
- `POST /api/providers/[id]/test-models` self-fetch was credentialess → "Test models" was permanently broken for custom nodes; real failures no longer swallowed as "No models configured".

## Fixed — catalog & models
- Aliases written via `PUT /api/models` were stored `{provider/model: alias}` — the inverse of the routing convention — so they never resolved (and could clobber real aliases); both read and write fixed, duplicates refused by both alias routes.
- `/v1/models` advertised per the FIRST connection's curation only; enabled-model evidence is now a per-account union (a model survives while ANY account lists it), and per-account curation counts as live evidence against feed-retired.
- `CONNECTION_MODEL_SYNC=off` now truly disables ALL automatic syncs (creation-time and migration included, not just the scheduler); manual sync gained per-connection single-flight + a 30s result-cached cooldown (double-clicks join instead of burning upstream quota or racing the 2-sync counters).
- Legacy (db.json) imports that aborted now RETRY on the next boot (they were skipped forever, silently emptying the app); frozen installs self-heal. sql.js backups actually produce a file (ATTACH was a no-op that threw there); a transient init failure no longer freezes the driver promise until restart.
- sql.js persistence is atomic (tmp+rename) with a boot write-check — no more silent in-memory-only runs; export/import round-trips `disabledModels`; usage retention available via `USAGE_RETENTION_DAYS` (default OFF); exit-handler flush is synchronous.
- Combos validate `models`/`kind`/`name` (empty-name renames corrupted records; non-array models exploded at route time); a duplicate-name race 400s instead of UNIQUE-500ing. Node deletion is transactional and warns (never silently prunes) combos left referencing it.

## Fixed — translator (multi-provider format bridge)
- Gemini-format clients got raw OpenAI SSE in streaming (JSON path converted; streaming didn't): a canonical `openai→gemini` response route now exists (functionCall + thought parts + real finish map).
- openai→claude streaming: tool `name` arriving after `id` produced `name:""` (deferred block open), upstreams omitting `id` (vLLM-compat) lost tool calls entirely (shared fallback id now), duplicate `finish_reason` emitted two `message_stop` (per-route guard; a state-key collision with the responses leg — the init-state "ghost fields" class — found and fixed with an ownership test).
- Partial parallel tool results left orphan `tool_use` blocks Anthropic rejects (400): the claude leg now synthesizes `[No response received]` results symmetric to the openai leg.
- The `"You are Claude Code"` persona is no longer injected into EVERY openai→claude request (paid a 1h cache breakpoint per call; OAuth-fingerprint cases keep it, client systems are never shadowed); `reasoning_effort:"minimal"` no longer requests a 512 budget below the repo's own 1024 floor.
- RTK compression is truly fail-open (mid-loop failures leave the body byte-identical, as documented); claude→openai pivot stops losing `is_error` (explicit `[tool_error]` marker) and base64 tool images (canonical data-URI parts), and warns once per request about types it cannot carry.
- `/v1beta` stops re-implementing Gemini translation outside the translator: request AND response sides delegate to the canonical converters — tools, function calls/responses, inlineData and usage survive; JSON path no longer discards tool_calls it extracted.

## Features (OmniRoute portability, usability preserved)
- Background credential-health sweep: the dashboard status dots stay fresh with zero clicks and zero configuration (per-connection backoff, `healthCheckInterval` override, `CREDENTIAL_HEALTH=off`).
- Proactive OAuth refresh sweep with a per-connection refresh circuit: tokens renew before expiry, invalid_grant never rotates-and-retries nor wipes refresh tokens, 3 failures mark `expired` without clearing model locks; shares the reactive path's lock.
- Reactive catalog sync: an upstream `404 model_not_found` kicks that connection's `/models` sync once (10min cooldown), healing pinned catalogs at the moment of error.
- models.dev lifecycle: `deprecated`/`beta` annotated (chip), `retired` hidden from `/v1/models` and combo fallback ONLY without live/curation evidence — no more manual EOL curation commits.
- Read-only provider health matrix (`/api/health/providers` + chip/popover): success rate, latency, breaker/cooldown and catalog status per provider×model; missing data is `unknown`, never `down`.
- Fork update notice revived: version compare handles `0.5.75-enhanced.N` suffixes (the NaN-blind comparison had silenced it — the same bug class fixed CLI-side months ago; cli and server copies now share one test matrix).

## Chores
- Usage recorded for the previously invisible modalities (images, video-create, tts, stt, search, web-fetch; Gemini embeddings propagates usage instead of zeros) — fire-and-forget, cannot affect responses.
- tts/stt fallback loops reached parity with chat (token refresh, lock clearing on success).
- CLI packaging never packs build-machine state; `cutover-guard` validates `cli/package.json` (the artifact actually published) and FAILS CLOSED when it cannot find an install (`NINE_ROUTER_NOT_INSTALLED=1` to declare a clean machine).
- Launcher restart drains instead of SIGKILL (LISTEN-only port ownership); process matching is fact-based (no more substring kills); tray kill awaited; dead db.json recovery and silent autostart-on-hide removed.

## Tests
- ~60 new test files pinning every fix above (all written RED-first against the audit findings); canonical regression gate `verify-no-regression.mjs` green on the final tree; provider/alias/oauth snapshot baselines byte-stable; `tests/translator` known-bugs table (AGENTS.md §8) updated, three `it.fails` flipped to green.

# v0.5.75-enhanced.1 (2026-09-17)

## Fixes
- **Providers**: removing a model now asks what to do with the combos that use it. The provider page defines which models a combo may contain, but members already saved were never re-validated against it: disabling a model left the combo pointing at something that had vanished from every list while still routing, and deleting a custom model left the reference dangling. Disabling offers a third choice — keep it in the combo — and a model a combo uses now stays in the provider's main list even while disabled, marked, instead of dropping into the collapsed disabled section. Members and any fusion judge naming the model are pruned in one transaction, so a failure cannot leave the saved routing partly edited.
- **Combo**: catalog-based member filtering is now fail-open. The per-account model catalog is a routing hint, not an authority over a combo the user configured: a stale sync, a paginated listing or a plan-scoped listing marks a model `unavailable` after two missing syncs, and a combo whose members all got marked that way was reduced to an empty member list. Empty is truthy, so all six `getComboModels` callers walked into the combo path with zero models and answered 503 without calling a single provider. Members are still stripped when at least one remains routable; when nothing survives, the stored combo is routed and the provider's real error is surfaced. The callers now test `?.length`, restoring the upstream contract of "non-empty array, or null".
- **Accounts**: the circuit breaker is keyed per model (`provider:connectionId:model`) instead of per account. Upstream locks per model (`modelLock_${model}`); an account-wide key let five 5xx from one model open the breaker for every other model on the same account — including sibling members of the same combo, silently removing the fallback the user configured. `getProviderCredentials` consults the breaker only when a model is in hand, so a call without one can no longer hide an account.
- **Accounts**: circuit-breaker failures are counted over a rolling 2-minute window instead of cumulatively for the life of the process. Nothing decayed a failure, so five unrelated blips spread over a day eventually tripped an account that was working fine. Three defects that only surface once the window is live are fixed with it: recovery cleared the counter but left the timestamps, so the first failure after recovering re-opened the breaker; `successCount` was never reset on entering DEGRADED, so a busy account closed on its very next success and DEGRADED meant nothing; and a derived `degradationThreshold` did not follow a later change to `failureThreshold`. Reported `failureCount` is now the windowed count — the number the threshold is actually compared against, so the dashboard badge stops overstating how close an account is to tripping. DEGRADED is likewise a function of the window rather than a latch: it clears as soon as the failures behind it age out, instead of requiring successes that an idle account never sends, so the badge no longer flags an account that already recovered. Failures still inside the window survive that transition, and OPEN is untouched — it stays governed by its reset timeout.
- **Accounts**: the per-account concurrency gate is opt-in again. It defaulted to 3 in-flight requests per account where upstream caps nothing; a parallel agentic client exceeds that routinely, and every request over the cap burned a 2s probe and fell through to the next account before the provider was ever called. Set `maxConcurrency` on a connection to re-enable it.
- **Chat**: a full concurrency gate is no longer reported as unavailable accounts. Skipping a saturated account to try another one still spreads load, but when no other account is left the request now waits for a slot (`ACCOUNT_CAPACITY_WAIT_MS`, default 60s) instead of answering `All accounts unavailable` in 2.0s without ever calling the provider. If the wait does expire, the error names the real cause.
- **Combo**: the final error now pairs the status with the message it came from, and lists what was tried (`[tried a:403; b:503]`). Pinning the status to the first member while the message came from the last made a fully-tried combo look like it died on member 1.
- **Usage**: every billable attempt carries a `usageEventId` generated once per attempt, so retries and account fallbacks are counted separately while a repeated write of the same event is idempotent. Removes the old heuristic that collapsed distinct events sharing a timestamp and token count. Adds migration `002-usage-event-id` (column + partial unique index).
- **Shutdown**: a single coordinator owns SIGINT/SIGTERM, installed from `instrumentation.js` at server boot — a gateway-only process (only `/v1/*` is ever hit) never runs the dashboard layout and was therefore left with no handler at all once the SQLite adapters stopped exiting on signals. It drains in-flight usage writes and buffered request details, runs every registered cleanup, then checkpoints the WAL before exiting. Bounded, and a duplicate delivery of the same signal (systemd cgroup + launcher) no longer aborts the drain.
- **CLI**: the launcher asks the server to stop and waits up to 8s before escalating to SIGKILL. It used to kill it outright, which discarded the drain above. It also stops sending the server's stdout to `/dev/null` — it now goes to `~/.9router/server.log` (capped, rotated), which is what makes routing incidents diagnosable after the fact.
- **OAuth (Cursor)**: `better-sqlite3` is imported lazily inside its strategy, so the auto-import route stays importable when the optional native binding is missing and falls through to the CLI strategy.
- **Search**: drop a redundant branch that returned the same value twice.

## Chores
- **Versioning**: the fork is now named after the upstream release it is built from plus its own build counter — `0.5.75-enhanced.1`. Inventing a higher number would claim an upstream release that does not exist; anchoring it keeps "which upstream am I on" answerable, and the next fork build is `.2`. `cutover-guard` compares numeric bases, so installing this over the official 0.5.75 is a same-version cut and a lower base is still refused. The CLI's own comparison was `Number("75-enhanced")` — NaN, so every comparison answered "same version" by accident, which would have silenced the update notice for good; it now strips the suffix explicitly, so a genuinely newer upstream release (0.5.76 and up) still shows up. The update screen adds one line for fork builds: the command it prints installs the official package and replaces the fork.

## Tests
- Repaired suites asserting contracts the code no longer has (Kiro top-level `systemPrompt`, Windsurf endpoint, `got-scraping` transport, DNS `lookup` with `all: true`, Antigravity 429 attempts, HTTP/2 Cursor catalog, module-relative paths in the security audit) and converted four `node:test` files to Vitest so they are collected at all.
- Regression baseline regenerated: `verify-no-regression.mjs` derived the test path from a hardcoded `/app/` prefix and reported every failure as new in any other checkout.

# v0.5.81 (2026-09-18)

## Features
- **Xiaomi MiMo**: merge MiMo Desktop support into `xiaomi-mimo` with dual auth (API key + Desktop/OAuth session), Preview models support, and encrypted-callback OAuth flow
- **Claude Code**: add 1M-context toggle (`[1m]` marker) and drive `CLAUDE_CODE_AUTO_COMPACT_WINDOW` directly from the dashboard
- **Models**: add DeepSeek-V4.1-Flash to DeepSeek provider, CodeBuddy-Intl, and Ollama (`deepseek-v4.1-flash:cloud`); enable `low`..`max` reasoning effort levels and vision capability for DeepSeek-V4.*
- **i18n**: integrate Persian (fa) translation

## Fixes
- **Cursor**: stop AgentService empty turns (`OUT 0`) and silent hangs — fold system prompts instead of `custom_system_prompt`, send `ModelDetails`, read Composer/Grok `thinking_delta`, ack request-context without echoing MCP tools, and reject IDE execs so the model can continue
- **RTK**: for Cursor, compress source-format `tool_result` / `role:tool` **before** translation — its translator rewrites those shapes, so post-translate compression missed them. Other providers keep the post-translate pass unchanged
- **OpenCode / OpenCode Go**: resolve 403 `FreeTierError` and 429 rate limits with canonical session format, valid User-Agent, and stable upstream session reuse; force stream and declare `forceStream` for free-tier SSE aggregation; cloak decoy tools, normalize Muse Free tool choice, and strip prior reasoning items on Responses models; route Union Alpha via Messages API
- **Kiro**: preserve underscores in tool names (`mcp__server__tool`) and restore client tool names in responses; use neutral placeholder for tool-result-only turns; forward tool-result images
- **Stream**: report aborts after HTTP 200 in-band (per-format error frames) instead of closing silently
- **Command Code**: preserve images and `reasoning_effort` on `/alpha/generate`; retry transient stream errors and avoid fake stop chunks; add Quota Tracker support
- **Zed**: harden OAuth lifecycle (preserve `systemId`, renew proxy timeout), support live model resolution, and lower display priority in OAuth list
- **Antigravity**: scope cached thought signatures to model family; strip Claude Code billing headers from system prompts; sanitize Hermes system identity
- **Codex**: route bare `codex-auto-review` requests to the Codex provider (#4135)
- **Auth**: do not cool down an account for request-scoped 4xx errors
- **Usage**: improve DeepSeek credit balance display as currency credit instead of 0/total quota bar
- **Model Catalog**: scope synced catalog to gateways and declare vision capabilities for DeepSeek V4.1-Flash IDs

# v0.5.75 (2026-09-10)

## Features
- **Video**: add OpenRouter and Vertex AI (Veo) video generation on `/v1/videos/*` via a provider adapter layer; poll requests resolve their provider from `x-connection-id` or `?provider=`
- **Antigravity**: add weekly quota tracking (Gemini weekly / Claude & GPT weekly) and free-tier handling from `retrieveUserQuotaSummary` (#3892)
- **Codex**: add GPT Image 2.5, Flare and Sunburst image models with multi-image support; add the same ids to the OpenAI catalog
- **Qoder**: surface usage to all clients and stop inlining large attachments — images upload through `/api/v2/image/upload` like qodercli, oversized file blocks become stubs, context tier auto-escalates
- **OpenCode Go**: add newly published models (glm-5.3, kimi-k3, deepseek-flash, longcat-2.0, hy4-preview, hy3 on chat/completions; qwen3.8-max, qwen3.8-flash on `/messages`; grok-4.6, gpt-5.6-luna on Responses) and list `deepseek-v4.1-flash` first in the catalog
- **CLI tools**: group the model selector by provider with full-text search and manual custom model ID entry
- **CodeBuddy-CN**: replace `deepseek-v4-flash` with `deepseek-v4.1-flash`

## Fixes
- **Tools**: scope Claude tool type defaulting to gateways declaring `requireClaudeToolType` — the global default broke Anthropic-compatible endpoints that only accept the legacy typeless tool shape (#3905)
- **Claude**: cap re-anchored `cache_control` at the 4-marker budget so a spent budget no longer 400s and triggers a full combo failover; wrap bare single-object content turns before the mid-conversation-system fold
- **Cline / Airforce**: unwrap the `{"success":true,"data":…}` envelope on non-stream chat completions (#3644); add the live Cline/ClinePass model catalog and refresh Airforce free models
- **Cline**: stop `workos:`-prefixing ClinePass API keys (401 on every request, #2333) and add clinepass token refresh
- **Kiro**: never send a top-level `systemPrompt` (`400 REQUEST_BODY_INVALID`); route requests through current runtime surfaces (#3776)
- **Codex**: strip Unicode-property tool schema patterns the validator rejects (#3922); restore the `Version` header and single-source the CLI version
- **DeepSeek**: keep Anthropic-only tool types when forwarding to `/anthropic/v1/messages`
- **Qoder**: drop the Responses usage plumbing from shared translator/handler code, which changed token accounting for every provider, not just Qoder
- **Antigravity**: normalize contents and handle intermediate tool responses; protect the OAuth token-refresh path from Google anti-abuse rate limits (#3813)
- **Providers**: clear stale connection health state (`modelLock_*`, `backoffLevel`, `rateLimitedUntil`, `errorCode`) when a connection is re-validated (#3810, #3830); remove the duplicate `qwen` provider that shadowed `alims-intl`
- **Video / Vertex**: reject job ids and model ids that would escape the request URL path (SSRF)
- **Usage**: parse the Fable weekly limit from `limits[]` instead of fabricating a row (#3847)
- **Auth**: set a 24h `maxAge` on the dashboard session cookie

## Enhanced
- **Usage**: hide quota cards for providers without a collector; group same-provider accounts; raise the usage client page size to 500
- **Providers**: Import models / Import free on Available Models; Sync refreshes the catalog and no longer duplicates Import
- **Combos**: Add Model picker uses the account catalog instead of stale registry ids (Token Plan `qwen3.8-max` / `qwen3.8-flash`)
- **Combos**: passthrough providers (Cline) keep unlisted combo members; only drop ids the catalog marked unavailable
- **Cline**: `modelsFetcher` for import/sync without stripping remapped `cl/...` members after the first catalog sync
- **Usage**: Alibaba Token Plan meters the 7-day quota only — the plan no longer offers a 5-hour window — and a vendor `insufficient_quota` 429 now overrides the local token estimate, so an exhausted week reads 2500/2500 with its reset instant instead of ~22% used
- **Build**: `cli:pack` refuses to pack a version older than the package installed on the machine (cutover guard, `ALLOW_DOWNGRADE=1` to override) and flags tarballs that are tracked release artifacts; `npm run cutover:verify` checks the live service after install

# v0.5.69 (2026-09-05)

## Features
- **Codex**: add GPT 6.0 Astra (`gpt-6-astra`) with vision, thinking and search capabilities
- **Usage**: add Claude Fable quota tracker support with weekly window normalization (`weekly fable (7d)`)
- **Dashboard**: group Antigravity Gemini and Claude quotas in Quota Tracker, prune stale hidden keys
- **OpenCode Go**: add `muse-spark-1.3-contributor` model and support parallel tool calls on Responses path (#3819)
- **Providers & Models**: align CodeBuddy-CN catalog/capabilities with server config; add GPT-5.6 Sol, Terra, Luna image aliases on Codex (#3806); refresh Qoder catalog with capability mapping and image pass-through
- **CLI tools**: replace Copilot MITM with VS Code extension setup guide
- **Gemini**: persist and replay `thoughtSignature` scoped by session namespace

## Fixes
- **Claude**: normalize adaptive auto effort (`output_config.effort`) (#3792)
- **Antigravity**: prevent Google anti-abuse rate limits during multi-account refresh (#3813)
- **Anthropic-compatible**: forward Claude beta flags to nodes fronting Anthropic (#3797)
- **Dashboard**: dynamic mode label for local/remote detection (#3801)
- **Codex**: format reset credit API errors cleanly (#3778)
- **Security**: guard cowork MCP tools probe against SSRF (#3783)
- **OpenCode Go**: track OpenCode Go quota (#3791) and send stable session headers (#3800)
- **Logger**: suppress noisy background token refresh logs
- **CLI**: export packed `.tgz` directly into workspace root instead of parent directory

## Enhanced
- **Usage**: hide quota cards for providers without a collector; group same-provider accounts; raise the usage client page size to 500
- **Providers**: Import models / Import free on Available Models; Sync refreshes the catalog and no longer duplicates Import
- **Combos**: Add Model picker uses the account catalog instead of stale registry ids (Token Plan `qwen3.8-max` / `qwen3.8-flash`)
- **Combos**: passthrough providers (Cline) keep unlisted combo members; only drop ids the catalog marked unavailable
- **Cline**: `modelsFetcher` for import/sync without stripping remapped `cl/...` members after the first catalog sync
- **Models**: sync OpenRouter/OpenCode/Kilo/ClinePass/NVIDIA catalogs so Import free works beyond OrcaRouter
- **Providers**: Import free button on connections that expose free catalog models
- **Usage**: resolve provider labels (registry name, custom node name, short Custom OpenAI id for deleted nodes)
- **Usage**: add Usage by Provider and Usage by Combo views (only entries with traffic)
- **Pricing**: when a model has no known price, fall back to OpenRouter/models.dev rates (tier + usage cost)
- **Models**: fix catalog tier precedence (provider price before markers); half-zero prices are paid; `prompt:0`+request is credits; free-wins merge lets paid overwrite unknown
- **Models**: strip `/chat/completions` (and messages/responses) when deriving per-account `/models` URL
- **Dashboard**: provider page shows last-24h requests / spent / tokens; clarify model pricing chips (`per-req`, not account balance); refresh catalog UI after manual sync
- **Chat/Search/Fetch**: combo expansion skips catalog-unavailable members on all three paths
- **Usage**: prefer official OpenCode Go quota collector (drop custom `opencodeGo.js` duplicate after upstream landed it)
- **Usage**: Alibaba Token Plan meters the 7-day quota only — the plan no longer offers a 5-hour window — and a vendor `insufficient_quota` 429 now overrides the local token estimate, so an exhausted week reads 2500/2500 with its reset instant instead of ~22% used
- **Build**: `cli:pack` refuses to pack a version older than the package installed on the machine (cutover guard, `ALLOW_DOWNGRADE=1` to override) and flags tarballs that are tracked release artifacts; `npm run cutover:verify` checks the live service after install

# v0.5.65 (2026-09-03)

## Features
- **Fetch**: add Ollama Cloud web fetch provider
- **Gemini / Antigravity**: add Gemini 3.8 Flash support and bump IDE fingerprint to 2.11.0
- **Claude**: add Claude Fable 5.1 support (adaptive thinking with `output_config.effort`), bump Claude Code fingerprint to 2.1.258 for new-model access
- **Providers**: add client-side status filter (All / Active / Inactive / No connection) on the Providers dashboard; add max height and scroll for connection list
- **Providers & Models**: streamline tokenrouter model catalog down to 22 flagship/newest models and add missing provider icons; refresh Codebuddy-CN catalog (add hy4-preview/hy3/glm-5.3/kimi-k3-1, drop EOL glm-5.0/glm-4.7)
- **Models**: capability toggles (vision, reasoning) when adding custom models with upsert and live caps refresh
- **CLI tools**: support saving and managing custom API key presets
- **Quota**: add usage and rate-limit tracking for Groq via `x-ratelimit-*` headers
- **i18n**: complete Indonesian translation (1391 keys)

- **Dashboard**: expandable account `lastError` on provider connection rows (click more/less; full message with pre-wrap)
- **Dashboard**: show which combos reference each model on the provider detail page (layers chip, full list in title)

## Fixes
- **Security**: close SSRF guard bypasses in `ssrfGuard.js` (alternate IPv6 encodings, hostname trailing dots, wildcard DNS resolution check, safe redirect handling) (#3714)
- **Model markers**: strip the `[1m]` context marker Claude Code appends to model names (`claude-opus-5[1m]`) preventing model resolution failures (#3690)
- **Claude**: drop `server_tool_use` blocks carrying foreign IDs to avoid Anthropic 400 rejections; never anchor cache breakpoints on `defer_loading` tools (#3567)
- **Antigravity**: strike-break optimistic quota readings that keep 429ing by blocking the connection+model pair for 15m after 3 strikes (#3681); preserve client identity on model catalog requests (#3414)
- **Auth**: protect root `/responses` rewrite requiring API key validation in dashboardGuard
- **Chat & Docker**: return 503 Service Unavailable when all credentials are rate-limited; explicitly bundle `node-machine-id` into standalone Docker runtime image
- **OpenCode**: route Muse Spark models to `/zen/v1/responses` and declare vision support; filter inactive free model
- **Kiro**: preserve inline images as OpenAI-compatible `image_url` parts in OpenAI MITM; remove redundant top-level `systemPrompt` from payload
- **Usage**: read Responses-shape `cached_tokens` in `extractUsageFromResponse` for non-streaming traffic
- **Models**: support single model lookup with provider-prefixed IDs (e.g. `cc/claude-sonnet-5`)
- **Translator**: route Gemini thinking through `reasoning_effort` on OpenAI-compatible wire; convert `prefixItems` and ensure array items in Gemini schema sanitizer
- **UI**: apply persisted theme before first paint to prevent flash on reload; translate combo vision adapter label

# v0.5.59 (2026-08-29)

## Features
- **Search**: new web search providers — Antigravity (Google Search grounding
  on the existing OAuth account pool, citations keyed and merged by URL) and
  Xquik (X search with `x-api-key` auth, cursor pagination, credit-based
  usage), both on `POST /v1/search`. Based on #3437 by @Nautilaceae
- **Search**: ollama-search and zai-search borrow a chat provider's API key
  instead of requiring their own connection, driven by a new
  `credentialFallback` registry field. zai-search later folded into the `glm`
  provider itself so the web search page shows the shared connection
- **Models**: daily background sync of model capabilities from models.dev —
  modalities keyed by model id (majority of sources must declare one),
  context/output limits keyed by provider + model, strictly additive and
  sitting below the hand-written tables. ETag + mtime cache, 60s startup
  delay, `MODEL_CATALOG_SYNC=off` to disable
- **Models**: add GLM-5.3-Flash (1M context, natively multimodal), DeepSeek
  V4 Vision, Grok 4.5/4.6 (500k context); correct glm-4.6v/4.5v video input
  and output limits, backfill glm-4.6v on glm-cn
- **Usage**: show the Zed plan quota on the dashboard — plan, edit
  predictions, hosted model requests and billing-cycle reset; unlimited rows
  render as "N used · Unlimited"
- **Usage**: track GPT-5.3-Codex-Spark quota windows (spark_session /
  spark_weekly) from the Codex usage response (#3431)
- **Antigravity**: quota-aware routing — on 409/429 fetch live quota for the
  exact per-model resetAt and skip only the exhausted account/model pair;
  report the earliest reset when every account is blocked (#3561)
- **Antigravity**: map image `size` to the aspect-ratio model suffix (-WxH);
  add the Gemini 3.7 Flash tiers to MITM defaultModels so they show up in
  the dashboard model-mapping table
- **Dashboard**: bulk import Grok CLI accounts from JSON — paste an array or
  drag-drop multiple .json files, all OAuth connections created in a single
  call, mirroring the codex flow
- **CLI tools**: endpoint presets shared across every tool card through one
  live-resyncing store, instead of per-card localStorage copies that never
  saw each other's saved endpoints
- **Token Saver**: configurable compression timeout (`headroomTimeoutMs`) —
  the fixed 3000 ms made busy machines time out and send inconsistently
  compressed bodies, hurting prompt caching
- **i18n**: pt-BR expanded to 1132 terms

## Fixes
- **Claude Code**: add Claude Fable 5.1 and advertise Claude Code 2.1.258 in
  both the request header and billing identity; use its permanent adaptive-thinking
  mode with `output_config.effort`
- **Stream**: record usage when a client closes on the terminal event — the
  Responses API has no [DONE] sentinel, so codex closed the socket on
  `response.completed` and cancelled the reader before flush() ran its usage
  side effects; the tail now lives in a once-guarded finalizeStream(). Also
  stop logging a disconnect for every completed Responses call
- **Stream**: parse the trailing NDJSON line an Ollama stream leaves behind
  without a closing newline — the final chunk carrying `done_reason` and the
  token counts was dropped
- **Session**: read the Claude Code session id from the
  `x-claude-code-session-id` header — `metadata.user_id` is dropped by
  Responses translation, splitting one conversation across several
  `prompt_cache_key` values and missing the upstream prefix cache
- **Usage**: preserve nested `cached_tokens` — the top-level-only read
  persisted `cached_tokens: 0` for every Responses-format provider (codex,
  grok-cli, …), billing cache hits at the full input rate
- **Usage**: GLM quotas accept CREDIT_LIMIT plans and multi-interval windows
  (5h session / 7d weekly) instead of overwriting a single "session" key
- **Models**: the catalog sync no longer erases its own output — deltas were
  measured against the previous run's writes (the second run cut `providers`
  from 20 entries to 5); one vote per provider in the modality tally, ETag
  restored from file on startup, and the worker thread dropped after the
  bundler rewrote its path into a module-not-found error
- **Executor**: CommandCode returns errors as a `type:"error"` event inside
  an HTTP 200 NDJSON stream — peek the first events before committing, abort
  and return a real 4xx/5xx so combo/account fallback triggers instead of
  streaming the error text as content
- **Search**: scope failure locks on the credential-fallback path — a failing
  search locked `modelLock___all` and took the shared glm key offline for
  chat as well; locks are now attributed to the connection's owner and
  scoped to `websearch:<provider>`
- **Providers**: connection tests get a 15s AbortSignal timeout instead of
  hanging and exhausting the browser socket pool; guard undefined provider
  names on the providers page
- **Antigravity**: sanitize competing-client branding via a config-driven
  rule table (Zed's Claude-agent prompt, opencode → antigravity) — upstream
  answers 429 Quota Exhausted. Applied in the executor so the shared
  openai-to-gemini translator leaves gemini/vertex/zed untouched
- **MiniMax**: preserve images on the sourceFormat-matched OpenAI transport
  — MiniMax-M3 resolved a Claude-shaped body posted to the OpenAI endpoint,
  silently dropping `image_url` blocks (#3418)
- **Claude**: decloak tool names in same-format streaming passthrough —
  OAuth-cloaked names (CLAUDE_TOOL_SUFFIX) leaked to the client and every
  tool call was rejected as unknown
- **Tools**: default a missing `tools[].type` to "custom" on Claude-format
  requests — strict Anthropic-compatible gateways (MiniMax) reject the
  request with 400 otherwise
- **Translator**: zai thinkingFormat sends the top-level `reasoning_effort`
  object GLM-5.2+ requires — every GLM-5.x request ran at the model default
  (max); gated on GLM-5.2+ since older GLM does not read it (#2721)
- **RTK**: system prompt injection matches each target wire format
  (Chat/Responses/Claude/Gemini/Kiro) and is exact-idempotent across retries,
  so distinct prompts sharing a long prefix are no longer collapsed (#3202).
  Also set the diagnostic before the silent null return on Responses
  translation failure so the panel is no longer blank
- **OpenCode**: route muse-spark through /zen/v1/responses (it 500s on
  chat/completions), normalizing the Chat fields the Responses API rejects
  and clamping max/ultra effort to xhigh
- **CLI**: install better-sqlite3 without build tools on Node 22+ (N-API
  13.0.3 ships per-platform prebuilds, `--ignore-scripts` skips the implicit
  node-gyp build); Node < 22 stays on 12.6.2, working installs untouched
- **CLI tools**: send the API key Codex actually reads —
  `[model_providers.9router.http_headers]` instead of auth.json (which left
  every request 401 and clobbered an existing ChatGPT login); subagent model
  moved to `agents.default_subagent_model`
- **OAuth**: refresh Cline tokens with the extension JSON contract
- **Dashboard**: clamp the API key mask length — keys shorter than 8 chars
  threw RangeError and crashed the media-provider detail page
- **UI**: wait for the Material Symbols font itself before revealing icons —
  `document.fonts.ready` resolved before the 4MB woff2 even started loading,
  leaving icons blank until a second load

# v0.5.55 (2026-08-14)

## Features
- **Auth**: native SAML 2.0 SSO alongside OIDC — AuthnRequest generation, ACS
  assertion handling, SP metadata export, admin config test, replay-protected
  via a `saml_state` cookie matched against `InResponseTo`
- **Providers**: add Alibaba Token Plan (`token-plan.ap-southeast-1`) — the
  fourth Alibaba key type, Singapore-only and OpenAI-compatible transport only
- **Providers**: add `glm-5.3` to GLM Coding and GLM (China)
- **Providers**: Kimchi accepts API keys as well as OAuth (dual auth), with a
  working Test Connection for both modes
- **Antigravity**: add Gemini 3.7 Flash and its tiered high/medium/low variants
  (also in the Gemini registry) with pricing and quota tracking
- **TTS**: add Fish Audio — model id travels in an HTTP `model` header, voice
  is a `reference_id` (preset or cloned voice model)
- **OpenCode-Go**: route by request format via declared transports instead of
  forcing every client into `/messages` — Codex/OpenAI clients no longer pay a
  lossy Responses→OpenAI→Claude double translation. Per-model `supportedFormats`
  guard; the bespoke executor is gone (its shared `_lastModel` cache could cross
  auth headers between concurrent requests)
- **Usage**: dedup + cache Claude quota calls (120s TTL keyed by access token,
  in-flight promise dedup, last-good read on soft failure) to stop multiple
  tabs tripping 429; manual refresh (↻) sends `force=1` to bypass the cache

## Fixes
- **Docker**: ship `sql.js` in the image so the pure-JS DB fallback can start —
  file tracing carried the package's JS without `dist/sql-wasm.wasm`, so a
  container with no native driver aborted with ENOENT and never got a database
  (#3248)
- **Usage**: read Gemini `usageMetadata` out of the antigravity `{ response }`
  envelope — every non-streaming antigravity request logged `IN 0 | OUT 0`
  (#3260)
- **Claude**: re-anchor passthrough cache breakpoints — the client's own
  `cache_control` markers point at pre-normalization offsets, so the tail was
  re-cached every request. Last system block and last tool pinned at 1h TTL,
  last assistant turn at 5m, mid-conversation system messages folded into the
  neighbouring user turn instead of hoisted into `body.system`
- **Combos**: detect images from Hermes and attachment payloads (`images[]`,
  `experimental_attachments`, message-level `image_url`/`audio_url`, inline
  `data:` URIs) so the Vision Adapter auto-switch fires for Hermes/Ollama/
  Vercel AI SDK shapes
- **Kiro**: intercept chat via `x-amz-target` — Kiro IDE 1.0.228+ moved
  `GenerateAssistantResponse` to `POST /` + header, bypassing MITM. Also emit
  the now-mandatory initial-response frame and map the `auto` model slot
- **Kiro**: report real output tokens and stop discarding usable turns
- **Qoder**: detect billing blocks at stream start and return a synthetic 403
  so combo/account fallback triggers instead of leaking the error into chat
- **Antigravity**: strip competitive system prompts (Zed IDE's Claude-agent
  prompt) that Antigravity flags with a 429 Quota Exhausted
- **OpenCode**: send the official client fingerprint on free-tier requests so
  the Console stops classifying traffic as unidentified and rate-limiting it;
  session id resolves conversation-stable to preserve prompt caching
- **Responses**: don't close the message on an empty `tool_calls` array — some
  providers attach one to every chunk, and the truthy check ended the message
  on the first content token (#3234)
- **Translator**: preserve `prompt_cache_key` when converting chat to responses
- **Models**: expose snake_case token limits on `/v1/models`
- **Combos**: strip `stream_options` from the Fusion panel fan-out to avoid a
  DeepSeek 400 (#3024); raise the dashboard model-test probe budget to 1024 and
  soft-pass reasoning-only responses (#3010)
- **Headroom**: the toggle reflects the `headroomEnabled` setting even when the
  proxy is down — it previously showed OFF while the engine kept calling
  `/v1/compress`; proxy status stays visible via the status chip
- **Hermes**: add the `api_key` parameter to the model block in YAML config
- **Providers**: add llm7 to provider test support

## Docs
- **i18n**: add Spanish, French, and Brazilian Portuguese README translations

## Security
- **Real IP**: `x-9r-real-ip` and the Host fallback were trusted from
  client-controlled headers whenever `custom-server.js` was not in the request
  path (`npm run start`, `start:bun`), letting a remote caller pose as local to
  skip API key auth and reach `LOCAL_ONLY_PATHS` (`/api/mcp/*`,
  `/api/tunnel/enable`, `/api/auth/reset-password`). The server now stamps a
  per-process `x-9r-peer-token` on every request it sanitizes and only trusts
  `x-9r-real-ip` behind it — falling back to Host in development and failing
  closed in production (GHSA-pjm4-8fpg-f9p6). Also fixes IPv6 loopback
  detection (`::1`, `::ffff:127.0.0.1`) and routes `npm run start` /
  `start:bun` through `custom-server.js`
- **Search**: `resolveBaseUrl()` rejects client-supplied non-public baseUrls
  (SSRF guard on `/v1/search`)
- **Login**: fresh-install remote login with the default password returns 403
  without issuing a JWT
- **Usage**: `/api/usage/request-details` redacts request/response payloads

# v0.5.50 (2026-08-05)

## Features
- **Providers**: add TokenRouter (300+ models via OpenAI-compatible gateway) with
  exact per-model pricing for 110 models and `reasoning_effort` thinking config
- **Providers**: add Self-hosted STT / TTS / Embedding — point 9Router at your own
  OpenAI-compatible speech and embedding servers (whisper.cpp, faster-whisper,
  Kokoro-FastAPI, llama-server, vLLM, Infinity). Unlike the named cloud providers
  these read `baseUrl` per connection, so one provider can front several machines
- **Combos**: default-enable vision/audio capacity adapter (auto-routes to a
  vision/audio-capable model when the target lacks that capability, falling back
  to `oc/mimo-v2.5-free`), wired into chat handler routing
- **Endpoint**: auto-provision a "Default Key" for first-time users so `/v1`
  works without a manual dashboard step
- **Codex**: support GPT-5.6 Max/Ultra reasoning-level overrides (cx/ routes only)
- **Qoder**: support PAT (Personal Access Token) connections end-to-end, alongside
  OAuth device flow
- **CLI tools**: add OpenDesign (manalkaff/opendesign) support
- **Headroom**: report effective payload savings (tool schema/history bytes broken
  out, byte-savings % reflects actual outbound reduction)
- **Ollama**: Cloud quota tracker (session + weekly) + proactive background OAuth
  token refresh scheduler for all providers

## Fixes
- **Providers**: remove Qwen (OAuth flow stopped working reliably)
- **Passthrough**: detect codex-tui/Codex Desktop as native Codex client — they
  were falling through to the translator and losing fields like `reasoning.summary`
- **OAuth**: scope antigravity header fixes to loadCodeAssist/onboardUser only
- **OAuth**: keep `open` external in the build so xAI/Grok token refresh works on
  Windows
- **OAuth**: declare missing `searchParams` in register-session handler (was a
  500 instead of JSON on error)
- **DB**: `ENABLE_REQUEST_LOGS` env var now overrides the UI setting correctly;
  observability defaults to off (opt-in)
- **Translator**: preserve Codex Responses Lite tool use across chat-native
  OpenAI-compatible providers
- **Translator**: don't drop image-only user messages in `prepareClaudeRequest`
- **Translator**: drop JSON Schema keywords Gemini rejects (`uniqueItems`,
  `contains`, `multipleOf`, `unevaluatedProperties`, `unevaluatedItems`,
  `contentSchema`)
- **Claude**: remove global header cache that leaked one client's identity
  headers onto another client/account sharing the server; gate `anthropic-beta`
  by model instead
- **Antigravity**: drop retired Gemini 3.0 quota tiers, show Gemini 3.6 Flash
  usage bars
- **Cloudflare AI**: declare API key authentication (dashboard showed "No
  connections" despite an active key)
- **GitHub Copilot**: hold monthly-exhausted accounts until UTC month reset
  instead of only cooling down 120s
- **CodeBuddy**: dodge Tencent CN content filter, add usage tracking, normalize
  codebuddy-intl messages
- **Usage**: stop losing cached prompt tokens in the forced-SSE→JSON path
- **Grok CLI**: display the public subscription tier from the OAuth token claim
- **Providers**: count apikey connections for Ollama free-tier card; free-tier/
  apikey providers without `authModes` now default to apikey (were treated
  oauth-only)
- **Build**: include static/public assets in standalone output (login page hung
  on 404s when run via PM2)
- **Server**: support IntelliJ IDEA OpenAI-compatible clients over HTTP (h2c
  upgrade handling)
- **Auth**: redirect already-logged-in sessions away from `/login`
- **CLI tools**: enable Apply button for dynamic OpenAI/Anthropic-compatible
  provider connections
- **CLI**: include complete API artifacts in the CLI package
- **TTS**: a bare self-hosted model name is the MODEL, not the voice — `kokoro`
  was parsed as a voice against a default model, 404ing or synthesising with the
  wrong one
- **Embeddings**: self-hosted embeddings no longer fall back to `api.openai.com`
  when a connection has no `baseUrl` — that silently sent the input text and API
  key to OpenAI under a provider named "Self-hosted"
- **Embeddings**: an adapter that rejects a misconfigured connection now returns
  400 with the reason instead of escaping the handler uncaught
- **Embeddings**: bound the upstream fetch with `FETCH_CONNECT_TIMEOUT_MS` — an
  endpoint that drops packets never returns headers, so the request previously
  hung indefinitely

## Docs
- **i18n**: fix port typo, add RTK Token Saver feature descriptions

# v0.5.45 (2026-07-30)

## Features
- **TTS**: add Xiaomi MiMo text-to-speech (preset voices 冰糖/茉莉/苏打/白桦/Mia/Chloe/Milo/Dean, style control, language hint dropdown with Auto-detect, i18n for Style label/placeholder)
- **Providers**: add Poolside (OpenAI-compatible)
- **Providers**: add api-airforce, baidu, bazaarlink, bluesminds, kilo-gateway, llm7, morph, sambanova, tencent
- **OAuth**: zed / trae / windsurf providers + harden callback proxies
- **CLI tools**: set Claude Code max context tokens
- **Qoder**: PAT auth + refresh model list
- **Gemini**: Gemini 3.6 Flash tier routing + Gemini 3.5 Flash Lite
- **Claude**: bump default Opus to `claude-opus-5`
- **Kiro**: add Claude Opus 5 models
- **Usage**: Kimi and DeepSeek usage handlers
- **Usage**: SuperGrok weekly pool via gRPC-web

## Fixes
- **Refresh**: rotate `refresh_token` between retry attempts
- **Kiro**: canonicalize tool history and route API keys correctly
- **Kiro**: normalize dashboard thinking intensity models
- **Cursor**: stop leaking agent tool errors as text
- **Gemini**: fill empty tool schemas after `$ref` strip
- **Antigravity**: strip `stream_options` from non-stream requests
- **Jina-reader**: recover after transient errors, use JSON POST API
- **Usage**: record exact embedding tokens
- **Tunnel**: preserve successor cloudflared PID
- **Console-log**: initialize capture at server boot + prevent SSE proxy buffering
- **Dashboard**: count dual-auth, free-tier OAuth and API-key connections correctly
- **Dashboard**: flex quota rows, thin global scrollbars, no hidden-row overflow

## Docs
- **i18n**: expand pt-BR translation to 986 terms
- README: Indonesian translation

# v0.5.40 (2026-07-20)

## Features
- **i18n**: add Khmer (km) translations
- **CLI tools**: configure Grok Build subagent models
- **Kimi**: merge OAuth into dual-auth provider, add K3 / K2.7 models
- **Dashboard**: ProviderTopology flow animation

## Fixes
- **DB**: resolve better-sqlite3 parameter binding crash
- **Translator**: pass `service_tier` through OpenAI → Responses conversion
- **Kiro**: map GPT-5.6 reasoning effort fields
- **Kiro**: validate terminal streams before emitting output
- **Kiro**: map GPT reasoning effort fields
- **Codex**: current `client_version` + refresh-aware model sync
- **Alicode-intl**: split into Coding Plan + Model Studio providers
- **Cursor**: HTTP/2 AgentService support + version bump 3.12.17
- **Dashboard**: cut duplicate API/icon spam, lazy-load provider assets


# v0.5.35 (2026-07-16)

## Features
- **xAI**: Grok Imagine video generation (`/v1/videos`) + CLI
- **CLI tools**: Grok Build setup — choose separate main/general-purpose/explore/plan models and preserve each model's context window
- **GitHub Copilot**: route Claude models through Copilot's native `/v1/messages`
- **Kiro**: add GPT-5.6 model family (#2596)
- **RTK**: `X-9Router-Token-Saver` header to bypass token savers per request
- **Providers**: quota visibility settings
- **Translator**: drop temperature for all Claude models
- **i18n**: Thai (th) + Persian (fa) translations / README

## Fixes
- **Providers**: bulk-add API keys no longer overwrite existing keys (gap-fill `Key N`)
- **Anthropic**: lowercase `anthropic-version` header to prevent duplication on `/v1/messages`
- **Alicode-intl**: use DashScope compatible-mode endpoint so standard keys work
- **Grok CLI**: align Grok Build with current subscription protocol (#2590)
- **Grok CLI**: surface `expiresAt` so proactive token refresh fires (#2546)
- **Kiro**: improve direct session cache reuse
- **Models**: populate capabilities for live-catalog LLM models
- **Models**: list compatible provider models in `/v1/models`
- **Thinking**: send explicit `thinking:{type:adaptive}` alongside `output_config.effort`
- **Translator**: strip `client_metadata` when converting openai-responses → openai

## Improvements
- **Perf**: skip inactive background services on startup

## Docs
- README: Persian YouTube tutorial

# v0.5.30 (2026-07-10)

## Features
- **Perplexity**: add Agent API provider (#2492)
- **Grok CLI**: add Grok CLI / Grok Build provider with OAuth device-code flow (#2502)
- **Featherless**: add OpenAI-compatible provider presets
- **SearXNG**: configure endpoint via SEARXNG_URL env (#2499)
- **Providers**: add max thinking level for gpt-5.6-sol (#2500)
- **Headroom**: add extras detection and install UI (#2403)
- **Headroom**: activate/uninstall extras + fix interpreter detection
- **PXPipe**: PXPIPE token saver — multimodal prompt compression (#2465)
- **Proxy-Pools**: auto-rotate strategy for no-auth providers (#2409)

## Fixes
- **Cloudflare-AI**: support accountId in bulk key import (#2449)
- **DB**: backup on schema change, MCP child cleanup, codex models, usage providers OOM
- **Codex**: avoid bare-email OAuth dedup (#2477)
- **CLI**: allow staged app bundle builds (#2479)
- **Headroom**: compress Kiro conversation state (#2488)
- **Gemini-CLI**: raise output floor for thinking and add validated toolConfig (#2486)
- **GitHub**: label Copilot profiles by account identity (#2498)
- **OpenAI-to-Claude**: unwrap bare {function:{…}} tools without parent type (#2473)
- **Translator**: clamp thinking effort max->xhigh for OpenAI format (#2466)
- **RTK/find**: detect and group Windows backslash-style find output (#2448)
- **Codex**: handle fast tier and capacity SSE (#2452)
- **Volcengine-ark**: clamp Kimi max_tokens to 32768 endpoint cap
- **Antigravity**: align provider fingerprint with IDE Desktop 2.1.1 (#2389)
- **Pricing**: update Claude/Codex model rates and add new models

## Improvements
- **i18n(zh-CN)**: complete Chinese translations for all UI strings (#2436)
- **API**: caching for tunnel and version status endpoints
- **Perf**: faster dev startup and lighter bundle

# v0.5.20 (2026-07-07)

## Features
- **Thinking**: per-model thinking level picker on provider page — appends `(level)` suffix to copied model names for forced reasoning effort across all formats (openai, claude, gemini, deepseek, kimi, qwen, zai, minimax, hunyuan, step)
- **RTK**: add JS-native git-log filter (#2423)
- **Caveman**: add targeted upstream-aligned style rules (#2424)
- **i18n**: add Farsi (fa) language support (#2385)

## Fixes
- **Thinking**: strip `(level)` suffix from upstream `body.model` so providers no longer reject requests
- **Translator**: preserve developer instructions in openai-responses conversion (#2434)
- **count_tokens**: count structured Anthropic blocks (#2419)
- **Volcengine-ark**: clamp GLM-5 max_tokens to model output ceiling (#2428)
- **Kimi**: normalize reasoning_effort to backend enum (#2427)
- **Claude**: reconcile max_tokens vs thinking budget and lift per-model ceiling (#2381)
- **Kiro**: deliver system prompt natively, add Opus 4.5/4.7/4.8, tolerate dash version ids (#2366)
- **Headroom**: proxy dashboard through app (#2372)
- **MITM**: recover from stale lock file on server start

# v0.5.18 (2026-07-03)

## Features
- **Usage**: track cached tokens + correct input/output/cache cost (#2209) — hodtien
- **Codex**: show reset credit expiry details (#2290) — Rafli Ahmad Zulfikar
- **NVIDIA**: add new models and capabilities — decolua
- **ClinePass**: add provider support — sternelee

## Fixes
- **Usage**: dedupe streaming request-details log entries — Qin Li
- **Claude**: drop foreign thinking signatures in passthrough — decolua
- Prevent non-SSE stream pipe crash and cross-IdP account overwrites (#2244) — KunN-21
- **Kiro**: route IdC auth to regional CodeWhisperer surface (#2297) — Volodymyr Saakian
- **Kiro**: add Claude Sonnet 5 model support (#2264) — Edison42
- **Xiaomi-tokenplan**: region selector, key validation, multi-connection (#2251) — MiQieR
- **Translator**: strict Anthropic content block compliance (#2225) — Sahrul Ramadhan Hardiansyah
- **Kimchi**: strip reasoning_content echo to bound multi-turn input tokens — KunN-21
- **Kimchi**: bump User-Agent to kimchi/0.1.40 (#2256) — Ansh7473
- **Codebuddy-cn**: strip empty tool_calls arrays to preserve reasoning — zmf
- **Antigravity**: preserve Claude tool delta index (#2223) — Sutarto Jordan Chrisfivo
- **MITM**: generate root CA on server startup (#2228) — Sutarto Jordan Chrisfivo

# v0.5.15 (2026-06-29)

## Features
- Add Kimchi OAuth provider — Nant361
- Refine Qwen vision/video + thinking model patterns — decolua
- Opt-in Codex auto-ping quota keep-alive — Emirhan

## Fixes
- **Responses**: handle response.done terminal events (#2142) — rifuki
- **Headroom**: skip unsafe responses tool history (#2132) — Sutarto Jordan Chrisfivo
- **Translator**: map mid-conversation system message to user (claude→openai) — decolua
- **Gemini**: normalize contents to prevent 400 invalid_argument (#2192) — warelik
- **Gemini**: backfill thoughtSignature + suppress stream done sentinel — WARELIK
- **Alicode**: preserve cache_control for DashScope providers (#2069) — Rex
- **Antigravity**: strip deprecated/readOnly/writeOnly from tool schemas — iletai, Yudhistira-Official
- **CodeBuddy CN**: show bonus packs as one-time, not monthly-replenishing — whale9820
- **Kiro**: strip leaked <thinking> tags from content stream (#2158) — hamsa0x7
- **Tray**: make Windows context menu DPI-aware — Emirhan
- **Kilocode**: expose full gateway catalog in combo model picker — jellylarper
- **OpenCode**: fix Go GLM — decolua

# v0.5.12 (2026-06-26)

## Features
- Add token-saver dashboard page — decolua
- Add bulk delete for provider connections — teddytkz
- Resolve GitHub Copilot model catalog from upstream — caiqinzhou
- Add Venice AI provider — Brokenc0de
- Add Kiro external_idp import for Microsoft SSO (CLIProxyAPI) — Stevanus Pangau
- Overhaul Blackbox provider catalog + WebUI test support — suryacagur

## Fixes
- Provider thinking compatibility (DeepSeek/Gemini) — Mink Nguyen
- Stop double-counting streaming usage at source — decolua
- Usage logging dedupe to reduce stats churn — Mink Nguyen
- Prevent non-JSON SSE lines / duplicate [DONE] from breaking clients (PR #2046) — qianze
- Resolve Gemini TTS models from catalog — nguyenha935
- Support Kiro IDC (organization) token import — quanturbo
- Preserve forced streaming for JSON clients (#2031) — Joseph Yaksich
- Preserve Responses text format (Codex) — tenglong
- Support Gemini native TTS generateContent endpoint — nguyenha935
- Add missing zh-CN endpoint key label (i18n) — weimaozhen
- CodeBuddy: only send reasoning params when client requests reasoning (#2071) — Rex
- CodeBuddy CN: show one-shot bonus packs as expiring, not monthly-replenishing
- Show custom provider models in combo picker — Sapto
- Docker: add docker-compose.yml with headroom enabled by default — nitsuahlabs
- Clarify token diagnostics vs provider billing (headroom, #1998) — Sutarto Jordan Chrisfivo
- Translate openai-responses input through OpenAI for compression (#1998) — Ankit
- Kiro: report 1M context window for claude-opus-4.8 — EdisonPVE
- Avoid stale redirects after auth changes (#2100) — Emirhan
- Mark Claude Opus 4.7 (dashed id) as 1M context — Brokenc0de
- Preserve reasoning effort through Codex translations — ntdung6868
- Token-saver: full width card layout — decolua
- Antigravity: retry transient upstream failures — Sutarto Jordan Chrisfivo
- Param-support: handle strip rules without match/drop (#1960) — Joseph Yaksich
- Translator: resolve custom provider prefix in debug endpoint (#1083) — hamsa0x7

# v0.5.8 (2026-06-21)

## Features
- **Antigravity**: native image generation support (image models tagged kind:image, hiển thị trong media-providers UI)
- **CodeBuddy CN**: API key auth + credit quota tracker
- **CodeBuddy CN**: short model prefix alias "cbcn"

## Fixes
- **MiniMax-M3**: enable vision capability
- **Headroom**: support Docker sidecar proxy
- **Antigravity**: image executor fixes
- **mimo-free**: Chrome User-Agent rotation to bypass anti-abuse gate
- **cloudflare-ai**: flatten content-part arrays to string to avoid oneOf 400 (#1926)
- **Translator**: normalize tools to Anthropic-native shape for non-Anthropic providers
- **CLI**: handle Next.js 16 nested standalone output path (#1940)
- **Codex**: preserve custom tools during request normalization
- **next.config**: add new route for responses endpoint to API

# v0.5.6 (2026-06-20)

## Features
- **Ponytail**: minimalist code generation feature
- **Headroom**: proxy lifecycle management + dashboard UI (one-click start/stop, install detection, status probing, token saver, claude↔openai shape conversion)
- **CodeBuddy CN**: new OAuth provider (copilot.tencent.com) — 15-model catalog, /v2 inference, forced streaming, OpenAI-style reasoning
- **OpenCode-Go**: align models with official endpoints; route Qwen 3.7 MiniMax via /v1/messages, GLM/Kimi/DeepSeek/MiMo via /chat/completions

## Fixes
- **Anthropic-compatible validation**: use POST /v1/messages (GET /models not spec, false "invalid" for valid keys)
- **CLI tools**: tolerate JSONC configs in all 8 settings routes (opencode, openclaw, kilo, droid, cowork, copilot, claude, cline)
- **Gemini/Antigravity**: preserve 'pattern' in tool schema translation (glob/grep)
- **Combo/Fusion**: flatten Anthropic-style tool messages in panel calls (prevent 503)
- **Models**: store provider custom models by provider scope
- **Perplexity**: use /v1/models endpoint for key validation

# v0.5.4 (2026-06-18)

## Fixes
- **Kiro**: honor thinking effort budgets
- **AG/Kiro/Xiaomi**: provider fixes
- **Combo/Fusion**: flatten tool history in panel calls to prevent 503
- **LLM selector**: show custom vision models in selector and model list
- **Image**: prevent compatible nodes from shadowing provider aliases

# v0.5.2 (2026-06-17)

## Features
- **Combo Fusion strategy** — fans the prompt out to all member models in parallel, then a configurable judge model synthesizes one final answer (quorum-grace, anonymized sources, graceful degradation)
- **Per-combo strategy selector** — pick `fallback` / `round-robin` / `fusion` / `capacity` per combo (replaces the old round-robin toggle), with a judge picker for fusion
- **Capacity auto-switch** — reorders models per request so images/PDFs route to capable models first
- **Kiro headless API-key auth** (`ksk_`) + direct `claude↔kiro` route that avoids the lossy OpenAI two-hop pivot
- **Claude auto-ping** — warms the 5h quota window right after reset so a fresh window starts immediately (per-connection toggle)

## Fixes
- **Claude 429**: stop hammering the OAuth usage endpoint — cache resetAt, throttle quota refresh to 3 min, cool down after a 429 (chat unaffected)
- **Usage logs always empty**: missing `await` on `getAdapter()` in `getRecentLogs` made `/api/usage/logs` & `/api/usage/request-logs` return nothing
- **Executors**: strip params unsupported by the provider/model (drops deprecated `temperature` for claude-opus-4 → Anthropic 400)
- **Translator**: derive deterministic tool_call ids for gemini/antigravity → OpenAI so function call/response pair correctly (fixes tool-pairing 400s)
- **Antigravity**: strip `optional` from tool schemas before sending to Gemini
- **Claude-to-OpenAI**: handle OpenAI-format responses in the non-streaming path (e.g. xiaomi-tokenplan)
- **Usage views**: show edited connection names consistently across Providers & Quota Tracker
- **Security**: hardened reverse-proxy local-access trust
- **Security**: SSRF hardening on web fetch

## Internal
- Large **open-sse / translator refactor** (~40 commits): unified provider/model registry (LiteLLM-style `models[]` + `kind` field, 100 co-located registry files), single-sourced media/OAuth/refresh/token URLs, registry-based dispatch for usage & token-refresh, DRY translator concerns (buildUsage, encodeDataUri, finishReasonMap, chunkBuilder, reasoningDelta…), ESM-safe registry init, large-file splits, dead-code removal, and golden/no-regression test gates

# v0.4.80 (2026-06-13)

## Features
- Vercel AI Gateway: support embeddings, images and credit usage (#1183)
- Add MiMo Free no-auth provider (#1789)
- Vertex: support ADC `authorized_user` credential
- Cowork: re-enable Claude Cowork with preset-only stdio MCP
- Codex: bulk add accounts via JSON (#1719)
- Kiro: enable multi-endpoint failover for GenerateAssistantResponse (#1722)

## Fixes
- Security: re-auth on DB export/import + SSRF guard on web fetch
- Auth: real client IP rate-limiting + remote default-password guard
- Cerebras/Mistral: strip unsupported `client_metadata` from downstream requests (#1742)
- SiliconFlow: update baseUrl `.cn` -> `.com` + curate verified model list (#1760)
- Gemini-to-OpenAI: route unsigned thought parts to `reasoning_content` (#1752)
- Claude-to-OpenAI: strip Anthropic billing header from system prompt (#1765)
- Anthropic-compatible: send Bearer auth for third-party gateways (#1795)
- Usage-stats: avoid partial stats on initial SSE race (#1767)
- Proxy: use `export default` in proxy.js for Next.js 16 middleware detection
- Claude passthrough: add body normalization
- GitHub Copilot: refresh missing/expired token on models discovery (#1727) + add mappable gpt-5-mini/gpt-5.4-nano slots for Copilot MITM (#1653)
- Kiro: auto-resolve profileArn to prevent 403 on IDC login, enhance profile ARN resolution, update endpoint to `runtime.us-east-1.kiro.dev` (#1713)
- Tunnel: detect system-installed Tailscale via dual-socket probe (#1723) + non-blocking probes to prevent UI freeze
- CommandCode: force `stream=true` in transformRequest (#1706)
- Qoder: increase timeouts for reasoning models and improve stream handling
- Dashboard: show provider node name instead of connection name in topology (#1770) + show explicit `kind="llm"` combos on combos page (#1684)

## Docs
- README: add Indonesian 9Router tutorial video (#1709)

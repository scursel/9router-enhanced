# Follow-up: opinião sobre a auditoria expandida (4 updates)

## Placement
Placement: this machine (local), the user named it via /orchestration.

## Contexto
Você já auditou o combo Workhorse maxOutput (task anterior, report em scratchpad). Agora o coordenador expandiu a auditoria para os **4 últimos updates de produto**. Queremos sua **opinião independente** (confirmar / corrigir / discordar), ainda **read-only** — sem editar arquivos e sem implementar o fix.

## Os 4 updates

1. `v0.5.119-enhanced.8` — `0a8fbd76` saldo local BRL/USD + pricing Gemini >200k  
2. `v0.5.123-enhanced.1` — `19515ef0` sync upstream + strip `(high)` em combo seats, long-decode Hydrogen, OpenCode free caps, Alibaba Anthropic transport (`6b770611`)  
3. `v0.5.123-enhanced.2` — `5d5b9dcd` Basalt/Workhorse exact caps `maxOutput: 16384` / ctx 65536  
4. `v0.5.123-enhanced.3` — `4122d1cb` metadata medida + `thinking_levels` nos combos em `/v1/models`

## Achados novos do coordenador (além do que você já confirmou)

### Matriz reproduzida (Node `aggregateComboCapabilities`, sem resolveCaps)

| Boundary | Claude+Workhorse maxOut/ctx | Cloud-only |
|---|---|---|
| pré-`.8` (`4f908027`) | 64000 / 262144 | 128000 / 372000 |
| `.8` | 64000 / 262144 | igual |
| `.1` (tip `5d5b9dcd^`) | 64000 / 262144 | igual |
| `.2` | **16384 / 65536** | igual |
| `.3` | **16384 / 65536** | igual |

### Por update (veredito do coordenador)

**`.8`:** risco baixo para “corta no meio”. Introduz `localBalance` → HTTP **402** sem `retry-after` quando todas as contas estão sem saldo (`chat.js` + `auth.js` + `unavailableResponse` sem retry). Sintoma diferente (falha/fallback), não teto de saída. Não mexe em capabilities de combo.

**`.1`:** não muda Claude+Workhorse (ainda 64k). Efeitos colaterais:
- Strip de `(high)` em `comboMemberResolver` / `useModelCaps` / seat caps → **correção boa** (Sol 372k).
- Hydrogen `longDecode` + clamp deixa de cortar budget longo; combo com Hydrogen ainda **anuncia** maxOutput 65536 (MIN).
- OpenCode free com tetos baixos (`jev` 32k, `flint` 65k) podem puxar MIN se estiverem no combo.
- Alibaba Anthropic transport: só `alitp-intl` + cliente Claude — irrelevante para Hermes OpenAI típico.
- Antigravity Hermes fingerprint: fake-429, não mid-stream por teto.

**`.2`:** causa principal (já confirmada por você) — 64k→16k + ctx 262k→65k.

**`.3`:** amplificador (thinking_levels + limitsKnown via ctx medido); não cria o 16k.

### Veredito do coordenador
Bug do Hermes “para no meio” em combo com Workhorse = **introduzido no `.2`**, amplificado no `.3`. `.8` e `.1` não explicam esse sintoma.

Sugestão de fix já alinhada com você: clamp por membro intacto; no discovery do combo, `maxOutput`/`max_completion_tokens` = **membro primário** (não MAX); `contextWindow` pode ficar MIN; teste misto Claude+Workhorse.

## O que entregar
1. Opinião ponto a ponto sobre `.8` e `.1` (CONFIRMA / PARCIAL / REFUTA / FALTA EVIDÊNCIA), com citações de código se discordar.
2. A matriz acima está correta? Rode de novo se quiser.
3. Algum risco **mais forte** em `.8`/`.1` para combo+Hermes mid-stop que o coordenador subestimou?
4. O plano de fix (primário para maxOutput, MIN para ctx) ainda é o que você recomendaria após ver os 4 updates? Ajustes?
5. Resposta em português, curta; relatório em scratchpad se longo.

## Constraints
Read-only. Sem commits. Sem implementar.

Placement: this machine (local), the user named it.

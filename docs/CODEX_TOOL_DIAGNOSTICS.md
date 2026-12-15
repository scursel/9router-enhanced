# Diagnóstico de argumentos de ferramentas do Codex

A opção `CODEX_TOOL_DIAGNOSTICS=1` acrescenta um resumo a
`requestDetails.data.response.toolDiagnostics` no encerramento normal do stream
Codex Responses → Chat Completions. A opção vem desligada. Remova a variável
ou use `0` para desativar a coleta nos processos lançados com essa configuração.
A gravação depende da persistência de detalhes existente e segue os mesmos
limites de tamanho e retenção. O resumo não habilita captura de conteúdo.

Use o ID e a latência do próprio registro para correlacionar as métricas.
Os comprimentos seguem a unidade de String.length em JavaScript (UTF-16).

| Campo | Leitura |
| --- | --- |
| calls | Itens de função ou custom identificados por ID distinto |
| deltas | Fragmentos de argumento ou input não vazios |
| upstreamChars | Soma dos deltas e, apenas para itens sem deltas, do primeiro snapshot final |
| snapshotChars | Soma dos primeiros argumentos completos observados por item, sem somar novamente o output terminal |
| translatedChars | Soma dos argumentos emitidos para o formato Chat |
| structuralWhitespace | Espaços, tabs, CR e LF fora de strings de argumentos JSON de funções |
| maxWhitespaceRun | Maior sequência estrutural em uma chamada, inclusive entre fragmentos |
| usageSource | upstream, estimated ou missing de acordo com o usage final disponível |
| terminal | completed, incomplete, failed ou missing |
| partial | Coleta limitada por ID inválido, excesso de itens ou delta após o snapshot |

A coleta acompanha até 128 IDs de até 256 unidades. Esses limites só afetam
o diagnóstico. O campo translatedChars inclui mesmo as chamadas além do limite.
O conteúdo livre de ferramentas custom entra apenas nas contagens de tamanho.
Os contadores não validam JSON e não incluem nomes, IDs, argumentos ou prompts.

Para triagem, procure registros com maxWhitespaceRun de pelo menos 10.000.
Esse valor identifica casos para inspeção e pode incluir JSON válido.
Uma diferença entre upstreamChars e snapshotChars pode apontar para deltas
perdidos ou repetidos, mas o snapshot também pode estar ausente. Igualdade
de comprimento não comprova igualdade de conteúdo. Interrupções antes da
finalização podem deixar o registro sem resumo.

O diagnóstico não modifica argumentos, não cancela chamadas e não faz retries.

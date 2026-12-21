# Nanika 0.1.0 — revisão de desempenho e confiabilidade

20 de dezembro de 2026 · commit `b0216d1c` · ARM64

**Primeiro, proteger os uploads do Pubshare.** A limpeza pode apagar trabalho em andamento. Depois, reduzir o custo de atualizar o Drive e antecipar a primeira página útil do Pubshare. São os pontos em que os testes mostraram maior impacto para o usuário.

## Como interpretar os resultados

A árvore local, incluindo arquivos ainda não rastreados, coincidiu com a tag `v0.1.0` antes da revisão. O build Vite público terminou em 9,91 s. Os experimentos usaram uma cópia descartável, Chromium do Playwright com Node 22.23.0 e PostgreSQL 15.19 isolado com uma CPU e 600 MiB. Sem acesso aos dados de produção, contas Google reais ou alterações nos serviços. Só os ensaios descritos foram executados. As comparações de CI vêm do histórico do GitHub.

Os números de tela medem o estado do aplicativo, antes de pintar o DOM. Os tempos SQL são de consultas isoladas. Os protótipos medem oportunidades e ainda precisam de testes integrados. As metas abaixo são propostas. Consulte o [comparativo por etapa](antes-e-depois-0.1.0.md) e a [validação posterior](catalog-remediation.md) para os experimentos repetidos após as correções.

## 1. Pubshare — integridade antes da velocidade

### 1.1. Expiração por atividade e exclusão atômica · urgente · esforço médio

[PubshareManager.cpp, linhas 523–531 e 775–815](../../backend/src/modules/pubshare/PubshareManager.cpp#L775) atualiza `updated_at` a cada bloco, mas a limpeza seleciona por `created_at` há mais de duas horas. Depois apaga apenas pelos IDs selecionados. A limpeza pode ser acionada durante uma consulta de configuração ou listagem, com intervalo mínimo de cinco minutos por processo.

* **Reprodução em SQL.** Um upload criado há 121 minutos, atualizado há cinco segundos e com 98 de 100 blocos foi removido. Um arquivo de 10 GiB, limite padrão por arquivo, leva mais de duas horas abaixo de 1,42 MiB/s, sem contar pausas.
* **Concorrência.** Simulei a conclusão entre a seleção e o DELETE. A regra atual apagou três registros, incluindo o ativo e o recém-concluído. A consulta experimental com prazo por atividade, seleção e remoção na mesma instrução e `FOR UPDATE SKIP LOCKED` apagou só o abandonado. A intercalação foi reproduzida por SQL sequencial, sem duas requisições HTTP concorrentes.
* **Entregável.** Separar a expiração de uploads inativos da retenção de arquivos concluídos. Revalidar estado e prazo sob bloqueio, definir o comportamento de pausas longas e manter a remoção física recuperável. Testar com duas conexões, finalização concorrente, bloco em andamento, cancelamento e reinício.

### 1.2. Reserva de nomes · alta · esforço médio

[A verificação](../../backend/src/modules/pubshare/PubshareManager.cpp#L357) ocorre em transação separada e só vê itens `ready`. A finalização não verifica novamente o nome. O [índice atual](../../backend/schema/baseline.sql#L633) não impõe unicidade. Reproduzi em SQL duas reservas que chegaram a `ready` como `teste.png` e `TESTE.png` na mesma raiz.

Um índice único em `(parent_id, lower(name)) NULLS NOT DISTINCT` no PostgreSQL 15 bloqueou a segunda reserva no ensaio, inclusive com pai nulo. Antes de adotar, inventariar colisões reais, decidir como liberar reservas abandonadas, mapear conflito para HTTP 409 e testar pasta versus arquivo, movimento e renomeação. O índice altera a estrutura do banco. Planejar atualização e restauração com a validação de assinatura do esquema, sem editar silenciosamente a base instalada.

### 1.3. Cota e conexões · alta · esforço baixo a médio

Em [init_upload](../../backend/src/modules/pubshare/PubshareManager.cpp#L460), o servidor soma os tamanhos sob uma trava global. A [rota de inicialização](../../backend/src/modules/pubshare/routes.cpp#L392) chama `get_config()` só para devolver o tamanho do bloco. Essa chamada recalcula a mesma soma, além de poder disparar limpeza.

| Consulta em 100 mil arquivos na raiz | Mediana atual | Experimento |
|---|---:|---:|
| Verificar se um nome está livre | 41,928 ms | 0,035 ms com o índice proposto |
| Somar bytes reservados e concluídos | 35,792 ms | 0,013 ms para ler um contador já calculado |

Cinco execuções de `EXPLAIN ANALYZE` após aquecimento por consulta. A busca de nome passou de 2.941 blocos em memória para 3. A distribuição na raiz favorece o ganho. O contador de referência mede apenas a leitura, sem manutenção, bloqueio ou recuperação.

1. Retornar o tamanho do bloco diretamente de `UploadInit`. Isso elimina a segunda soma sem alterar o contrato HTTP.
2. Substituir a soma sob trava por reserva condicional de bytes na mesma transação do item. Liberar uma vez no cancelamento, remoção e expiração. Conferir periodicamente o contador contra a soma. Medir contenção com 1, 8 e 32 clientes.
3. Em `get_config`, `get_item_by_public_id`, `create_folder`, `init_upload` e `complete_upload`, o código mantém uma conexão enquanto pede outra. O [pool só a devolve no destrutor](../../backend/src/infrastructure/database/DatabasePool.cpp#L12). Usar `RETURNING`, a própria conexão ou um escopo menor. Testar pool de uma conexão e várias requisições simultâneas. O risco de timeout foi identificado por leitura, sem medição HTTP.

### 1.4. Recuperação de blocos e espaço em disco · alta · esforço médio a alto

Em [write_chunk](../../backend/src/modules/pubshare/PubshareManager.cpp#L523), `ON CONFLICT DO NOTHING` protege a contagem, mas `staged.publish()` é chamado também em duplicatas. O [Drive local](../../backend/src/modules/drive/FileManager.cpp#L166) já confere o bloco confirmado. Adotar semântica equivalente no Pubshare, comparando conteúdo validado antes de aceitar a repetição. Só então adicionar repetição limitada a falhas transitórias. Hoje a [página](../../frontend/src/pages/pubshare/ui/PubsharePage.vue#L1316) tenta cancelar a reserva quando o upload falha.

[delete_item](../../backend/src/modules/pubshare/PubshareStorage.cpp#L330) ignora erros do sistema de arquivos. Registrar o trabalho de remoção na transação do banco, executá-lo depois de devolver a conexão, repetir com atraso e reconciliar temporários antigos. Em teste, interromper o processo entre publicação e commit, simular disco cheio e erro de remoção. Exigir um único bloco confirmado por índice, hash final correto e nenhuma divergência permanente entre cota e disco.

## 2. Drive — o custo que sobrou no navegador

### 2.1. Aplicar só as mudanças · alta · esforço médio

A API já economiza tráfego. No ensaio, o foco sem mudanças levou 0,5 a 0,7 ms com uma resposta de 110 bytes. Ao alterar o tamanho de **um arquivo**, a resposta foi de 535 bytes em todas as escalas. O [cliente reconcilia os arrays](../../frontend/src/entities/drive-entry/model/catalog-sync.ts#L20), depois [remonta as entradas](../../frontend/src/entities/drive-entry/model/catalog-loader.ts#L62), inclusive datas e objetos que continuam iguais.

| Arquivos | Alteração de um item | Protótipo com reuso | Reabertura atual, chamadas | JSON na reabertura |
|---:|---:|---:|---:|---:|
| 10.000 | 37,7 ms | 2,6 ms | 1 | 110 B |
| 25.000 | 90,2 ms | 5,9 ms | 1 | 110 B |
| 25.001 | 85,9 ms | 5,8 ms | 51 | 10.717.129 B |
| 100.000 | 359,7 ms | 24,5 ms | 200 | 42.899.896 B |

Medianas de cinco alterações por tamanho, datas distintas, transporte JSON simulado e `loadTree({ silent: true })` com o cofre bloqueado. A reabertura cria um estado novo na mesma página, após tentativa de persistência. As medidas excluem rede, SQL, decifragem, renderização e conclusão da gravação assíncrona. Uma primeira série com datas iguais e mais curtas deu 364,4 ms para 100 mil registros e 531 bytes por mudança.

O protótipo reutilizou objetos pelo DTO original no cenário bloqueado. Economizou 93% no caso de 100 mil entradas. Não acelerou a carga fria de 100 mil (764,8 → 801,0 ms em uma amostra) e ainda percorre o catálogo. **Não integrar o mapa global do ensaio.** Na implementação, manter índices por conta, sessão, geração do desbloqueio e tipo/ID. Invalidar nome, ícone, ordenação e pasta quando mudarem. Descartar a apresentação decifrada ao bloquear ou trocar de conta.

Meta inicial de mediana abaixo de 40 ms no mesmo teste de 100 mil e nenhuma entrada antiga após logout, bloqueio, novo upload, renomeação ou exclusão. Medir separadamente o p95 até o próximo quadro com o Drive desbloqueado.

### 2.2. Cache por partes e abertura por pasta · alta · esforço alto

O [IndexedDB](../../frontend/src/entities/drive-entry/model/catalog-sync.ts#L17) tem limite de 25 mil **arquivos mais pastas**, ou 16 × 1.024² caracteres serializados. A gravação completa com 25 mil levou 111,9 ms em uma amostra. Mesmo uma mudança pequena pode exigir gravar tudo novamente. Ultrapassar o limite em uma conta nova remove o benefício da persistência. O número de chamadas da tabela é do caminho silencioso de 500 em 500. A navegação com prévia começa com 100 e continua em segundo plano.

* Dividir o cache em páginas de DTOs permitidos, gravar só as páginas modificadas e atualizar o manifesto da revisão na mesma transação. Usar cotas por bytes, descarte por uso e recuperação de páginas ausentes ou corrompidas. Preservar validação pelo servidor e ausência de nomes em claro, chaves abertas e tokens persistidos.
* Carregar primeiro pasta ativa, ancestrais e itens visíveis. Buscar o restante por demanda. Separar completude da pasta e completude da conta. Busca global e seleção total precisam indicar cobertura parcial. Validar conflitos no servidor. Ordenar somente a primeira página por nome decifrado produziria uma ordem global incorreta.
* Em [catalog_routes.cpp](../../backend/src/modules/drive/catalog_routes.cpp#L31), acima de 500 IDs alterados ou com histórico perdido a sincronização volta à árvore completa. Avaliar mudanças paginadas com revisão final fixa, incluindo remoções e expiração de links. Se faltar histórico, reconstruir com segurança. Para importações grandes, medir 501 e 10 mil mudanças.
* [Lixeira](../../frontend/src/entities/drive-entry/model/trash-loader.ts#L98) já apresenta prévia. Nas páginas seguintes copia o acumulado e continua decifrando. Publicar por blocos ou por janela de tempo, adiar pastas fora do foco e preservar invalidação durante restauração.

Critério de saída para a primeira etapa de cache com espaço suficiente e revisão válida — reabrir 25.001 e 100 mil arquivos sem baixar todo o catálogo. Ensaiar também 10 mil pastas, falta de espaço local, bloqueio entre páginas e duas abas concorrentes.

### 2.3. Ordenação e busca · média · esforço baixo a alto

[Ordenar por tipo](../../frontend/src/entities/drive-entry/lib/file-list-sort.ts#L40) repete expressões regulares a cada comparação. Em 10 mil arquivos de dez extensões, calcular o tipo uma vez por item reduziu a mediana de **36,7 para 11,8 ms** após um aquecimento e cinco repetições. A sequência de IDs foi idêntica. Estender os testes a pastas no topo, ordem inversa, entradas bloqueadas e empates. Aplicar a mesma técnica à normalização de nomes se o perfil confirmar ganho.

O [ensaio de metadados](../../frontend/benchmarks/metadata-browser.mjs) com 10 mil nomes cifrados deu 229,4 ms sem workers, 240,0 ms com workers frios, 153,5 ms após pré-aquecer e 141,2 ms reutilizando. Busca com workers quentes em 1,1 ms. Uma execução. Manter o pré-aquecimento. Para buscas largas, medir a ordenação de milhares de resultados e testar índices incrementais no worker, devolvendo à interface só IDs da janela visível.

### 2.4. SQL em lote · média · esforço alto

[mutate_batch](../../backend/src/modules/drive/catalog_mutations.cpp#L71) já compartilha a transação. Ainda chama a lógica individual por item mantendo a trava da conta. Primeiro medir comandos, espera e duração de transação por lote. Começar a otimização por movimento de arquivos em uma única instrução com validação conjunta. Preservar atomicidade, nomes concorrentes, isolamento por usuário, conflitos arquivo/pasta e ordem dos resultados. Manter restauração hierárquica separada até provar equivalência.

## 3. Pubshare — antecipar o conteúdo visível · alta · esforço médio

A [API do cliente](../../frontend/src/entities/pubshare/api/pubshare-api.ts#L53) percorre as páginas de 500 em sequência. O [estado](../../frontend/src/entities/pubshare/model/pubshare-state.ts#L215) acumula tudo e só publica ao terminar. No teste com 10 mil arquivos e 50 ms simulados por página, a primeira resposta veio em **51 ms**, havia zero entradas publicadas durante a última espera e a lista foi publicada em **1.122,6 ms** após 20 chamadas. Uma amostra sem download de miniaturas.

Dar prioridade à pasta aberta com cursor estável, caminho e ordenação no servidor. A listagem por pasta atual tem [limite de mil](../../backend/src/modules/pubshare/PubshareManager.cpp#L230) e precisa de continuação. Manter seleção e progresso estáveis e cancelar páginas antigas ao navegar. Meta de primeira publicação útil em até 150 ms no mesmo cenário, inclusive em link direto para uma pasta no fim do catálogo.

## 4. Kasumi e reprodução

### 4.1. Evitar listar toda a raiz ao desbloquear · alta em cofres grandes · esforço médio

No Kasumi self-hosted desta versão, o [cliente](../../frontend/src/entities/kasumi/api/kasumi-api.ts#L76) pede os objetos à [API da instância](../../backend/src/modules/kasumi/routes.cpp#L169), que consulta o Google. Esse caminho é específico do Kasumi self-hosted. O [upload resumível do Drive](../../frontend/src/features/file-transfer/model/google-upload.ts#L172) segue um fluxo distinto.

Após escolher o commit, [openVaultWithKey](../../frontend/src/entities/kasumi/model/kasumi-vault-state.ts#L411) pede a raiz inteira e descarta a resposta. Essa chamada aquece caminhos no servidor. [list_prefix](../../backend/src/modules/kasumi/KasumiVaultService.cpp#L678) percorre até 100 páginas de mil, monta a resposta e marca a pasta como aquecida mesmo se ainda houver continuação no limite. O [cache de caminhos](../../backend/src/modules/kasumi/KasumiVaultService.cpp#L462) pode ser completamente esvaziado ao atingir 65.536 entradas válidas.

Mover o aquecimento para uma tarefa limitada do servidor. Priorizar objetos da pasta visível, deduplicar buscas e expirar gradualmente por uso. Diferenciar pasta parcialmente aquecida de listagem concluída. Cancelar trabalho obsoleto ao trocar de cofre. Preservar a verificação de propriedade antes de servir o cache. Medir chamadas ao Google, bytes de metadados, acertos e tempo até abrir um vídeo com 3 mil, 65.537 e 100 mil objetos. O impacto real na rede ainda não foi medido.

### 4.2. Primeiro quadro e busca no vídeo · média · esforço médio a alto

* O [player](../../frontend/src/entities/kasumi/model/kasumi-video-stream.ts#L568) pode procurar `moov` lendo até quatro blocos finais em sequência. A [miniatura](../../frontend/src/entities/kasumi/model/kasumi-video-thumbnail.ts#L74) já usa o próximo deslocamento sugerido pelo MP4Box. Compartilhar a descoberta de metadados e priorizar o bloco indicado, com validação de limites, continuação se o `moov` estiver dividido e alternativa se o deslocamento for inválido. Manter os seis blocos iniciais e o início independente da conclusão do lote.
* Reproduzi com amostras sintéticas de pressão que [PlaybackWindow](../../frontend/src/entities/kasumi/model/playback-window.ts#L33) planeja oito leituras e o [agendador](../../frontend/src/shared/lib/transfers/request-scheduler.ts#L30) executa no máximo seis. Oito na fila podem ser úteis. Medir espera na fila, leitura no cache, resolução do caminho, transferência, decifragem e espera do player antes de elevar a concorrência. Priorizar o bloco que falta e limitar bytes em trânsito.
* O caminho atual copia dados para cache, MP4Box e fila de anexação ao MSE. Avaliar transferência de propriedade de buffers e processamento em worker apenas após medir o pico de memória. Garantir que nenhuma cópia ainda usada seja zerada ou destacada antes da hora.

O [ensaio anterior](evolution-validation.md#6-streaming-adaptativo-do-kasumi) poupou 8 MiB de leitura local e registrou primeiro quadro em 341 → 396 ms com uma amostra por condição. Isso não estabelece regressão. Comparar p50 e p95 com cache frio e quente, arquivos faststart e `moov` no fim, RTT variável, perda temporária, seek e upload concorrente. Rejeitar qualquer otimização que aumente travamentos. Separar perfis sintéticos da medição real com Google.

## 5. Transferências e manutenção

### 5.1. Sobrepor confirmações do Drive local · alta em redes com latência · esforço médio

[uploadLocal](../../frontend/src/features/file-transfer/model/local-upload.ts#L38) aguarda uma confirmação por bloco de 4 MiB. Simulei 64 MiB já preparados, com banda compartilhada de 50 MiB/s e 50 ms de atraso por confirmação. Medianas de três execuções por estratégia, verificando os 16 índices e tamanhos.

| Estratégia | Tempo |
|---|---:|
| Caminho sequencial atual | 2.090,1 ms |
| Confirmar o primeiro bloco, depois até dois em trânsito | 1.381,0 ms |

A diferença de **34%** mede a sobreposição de esperas. O teste usa temporizadores e blocos sintéticos, sem tráfego HTTP, escrita, criptografia ou perda de pacotes. O primeiro bloco contém dados necessários à [retomada](../../frontend/src/features/file-transfer/model/transfer-recovery.ts#L174). Confirmá-lo antes do paralelismo. Respeitar o orçamento global, voltar ao sequencial em rede limitada e validar progresso com respostas fora de ordem, pausa e repetição dos mesmos bytes. Comparar o arquivo final inteiro e a reprodução concorrente.

No Google, manter o avanço pelo deslocamento confirmado. Medir adaptação do tamanho dos blocos da sessão e fila de arquivos pequenos. O [digest e a miniatura](../../frontend/src/features/file-transfer/model/file-transfer.ts#L473) já são calculados juntos. Medir qual deles atrasa o primeiro envio antes de otimizar BLAKE3 ou considerar mudanças de formato. Manter as verificações atuais.

### 5.2. Escala, observabilidade e testes de duração · esforço alto

* **Banco e disco.** O [Drive local](../../backend/src/modules/drive/FileManager.cpp#L143) usa exclusão mútua por processo. Antes de suportar múltiplas réplicas gravando no mesmo diretório, testar confirmação repetida por processos diferentes, queda durante escrita e reinício. Avaliar blocos imutáveis com publicação atômica e reconciliação. Medir custo adicional de I/O.
* **Estabilidade.** O [teste documentado](evolution-validation.md#7-resiliência-e-recuperação) cobriu 1.597 ciclos em 180 segundos. Propor 8 h em infraestrutura isolada misturando upload, reprodução, cancelamento, expiração e indisponibilidade. Acompanhar p95/p99, memória do processo, heap, arquivos temporários, conexões ocupadas, fila e bytes órfãos. Excluir nomes, conteúdo, credenciais e URLs privadas das métricas.
* **Manutenção.** Extrair por fluxo com testes de comportamento. Priorizar fila e reconciliação de `VaultHomePage.vue` (3.945 linhas), seleção e virtualização de `DriveFileList.vue` (3.484), ciclo de upload de `PubsharePage.vue` (2.328) e sincronização de `drive-state.ts` (2.018). Medir regressões de foco, seleção, navegação e número de requisições.
* **Entrega do frontend.** O build público gerou `vendor-crypto` de 535,2 kB (187,0 kB gzip). O HTML inicial pré-carrega Vue. Medir a cascata de requisições em login, Drive e link público antes de dividir pacotes. O tamanho isolado do artefato não informa o que uma rota baixa.

### 5.3. Publicação multiarquitetura · ganho operacional alto · esforço médio

O [workflow atual](../../.github/workflows/release-docker.yml#L38) usa QEMU para ARM64. O [fluxo normal, tentativa 2](https://github.com/LViniciusk/Nanika/actions/runs/50180518384/attempts/2) levou **51 min 44 s**. O [experimento com runners nativos](https://github.com/LViniciusk/Nanika/actions/runs/50186251394) levou **7 min 35 s**. Ambos concluíram com sucesso. O segundo workflow rodou em outro commit, com checkout fixado no mesmo código de produto `b0216d1c`. Diferença observada de 44 min 09 s. Cache, fila e implementação do workflow podem influenciar.

Usar jobs nativos por arquitetura, agregar os digests, testar as duas arquiteturas e só então promover o conjunto completo. Manter o changelog e o formato dos pacotes. Ensaiar falha parcial sem mudar tags estáveis. Para limpeza do registro, enumerar as referências dos manifestos e proteger imagens de plataforma, atestações e versões de retorno. Começar com simulação. Nada foi republicado nesta revisão.

## Ordem sugerida

| Etapa | Entrega | Como liberar a próxima |
|---|---|---|
| 1 | Limpeza, reservas, idempotência e conexões do Pubshare | Upload ativo sobrevive, uma reserva por nome, repetição segura e pool pequeno funcional |
| 2 | Eliminar segunda soma, reaproveitar entradas do Drive, ordenar por chaves e publicar a pasta ativa do Pubshare | Repetir os ensaios com dados idênticos e testar sessão desbloqueada e troca de conta |
| 3 | Upload local com dois blocos e aquecimento limitado do Kasumi | Integridade e retomada verificadas, sem aumento de travamentos ou consumo excessivo de RAM |
| 4 | Cache segmentado, catálogo por pasta, alterações paginadas e SQL em lote | 100 mil registros no navegador e um milhão no banco com busca, conflitos, exclusões e restauração coerentes |
| 5 | Durabilidade em múltiplos processos e testes prolongados | Sem perda de dados, contadores divergentes nem crescimento contínuo de arquivos órfãos |

A publicação nativa pode avançar separadamente. Registrar uma linha de base antes de cada alteração e manter a série histórica por perfil de dispositivo e rede.

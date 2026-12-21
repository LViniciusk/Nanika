# Validação incremental do Nanika

Trabalho local na branch `integration`. Os testes usam uma cópia do código, PostgreSQL 15 e um processo de testes C++ em rede Docker isolada, além de Vitest e Chromium locais. Nenhuma credencial de usuário ou base de produção participa dos ensaios.

> Registro histórico. A [execução da revisão de desempenho](catalog-remediation.md) documenta os novos limites de cache, paginação das alterações, transferências e testes posteriores.

## 1. Sincronização do Drive

`GET /tree` aceita a revisão da primeira página em `since`. O servidor registra IDs na mesma transação da mudança, serializa revisões por proprietário e mantém entre 512 e 575 registros após atingir o limite. Reenvia itens que mudaram, inclusive mudanças de compartilhamento, e sinaliza exclusões pelos IDs ausentes do resultado. Um lote com mais de 500 IDs, um histórico podado ou uma revisão desconhecida força nova leitura paginada. A revisão antecede a primeira página. Uma alteração concorrente pode aparecer durante a paginação e será reaplicada de modo idempotente na sincronização seguinte.

O IndexedDB guarda somente campos permitidos dos DTOs da API, incluindo nomes cifrados e chaves encapsuladas. IDs, tamanhos, datas e relações de pasta continuam visíveis como na API. O SHA-256 detecta corrupção acidental. A sessão e o servidor continuam responsáveis pela autorização. A persistência é opcional e limitada a 25 mil registros e 16 milhões de caracteres por conta. Bases maiores usam o cache em memória e recarregam integralmente ao reabrir a página. Não há exibição offline.

### Ensaio reproduzível

Em `frontend`, executar `node benchmarks/catalog-sync-browser.mjs` com Chromium do Playwright instalado. Uma execução com 10 mil arquivos sintéticos, cofre bloqueado e transporte simulado produziu os valores abaixo. Bytes de JSON sem compressão. Os tempos incluem processamento local e excluem rede, SQL e decifragem.

| Cenário | Chamadas | Bytes recebidos | Tempo |
|---|---:|---:|---:|
| Leitura completa | 20 | 3.880.095 | 58,5 ms |
| Foco sem alterações | 1 | 115 | 0,4 ms |
| Reabertura com IndexedDB válido | 1 | 115 | 45,2 ms |
| Recuperação após corrupção | 20 | 3.880.095 | 24,9 ms |

Gravar o cache levou 46 ms fora do caminho de publicação. O indicador estável é a redução de 95% das chamadas no foco e na reabertura. Os tempos são amostras individuais sujeitas a aquecimento e carga. Vitest passou nos 271 testes do módulo. Duas gravações simultâneas da mesma conta receberam revisões consecutivas enquanto outra conta concluiu sua gravação durante a espera.

### Esquema

O Nanika 0.1.0 usa apenas o esquema inicial **v1**. Na primeira inicialização, o backend aplica `backend/schema/baseline.sql` em um banco vazio e grava a identidade de `backend/schema/authority.json` na mesma transação. A identidade inclui nome, versão e assinatura do catálogo. Bases de desenvolvimento incompatíveis exigem uma instalação limpa. O servidor recusa essas bases sem apagar dados ou tentar uma conversão.

A suíte original de árvore e inicialização passou em 213 asserções distribuídas por 7 casos, incluindo poda, expiração de link sem escrita, isolamento, rollback e exclusão.

Na consolidação da v1, a suíte direcionada de inicialização passou em 158 asserções de 7 casos e as 80 verificações Python passaram. O teste com PostgreSQL 15 confirmou a assinatura após `pg_dump` e `pg_restore`. Em seguida, `--check-schema` recusou tanto uma assinatura alterada quanto a ausência da coluna, mantendo a versão 1 e o nome `nanika` nos dois cenários.

## 2. Operações em lote

`POST /tree/batch` usa uma conexão e uma transação para até 100 itens e 1 MiB. O backend reaproveita as regras de cada operação individual. Um conflito, nome alterado, destino recusado ou item de outro proprietário desfaz o lote inteiro. O navegador valida os IDs confirmados em ordem, aplica uma única atualização da lista por lote e informa confirmações anteriores em caso de erro. Itens individuais mantêm o fluxo de resolução de nomes. Em caso de perda da resposta após o commit, atualizar a lista antes de repetir.

A seleção de 101 itens requeria 101 chamadas individuais. O teste envia duas, simula conflito na segunda e verifica que apenas os 100 primeiros mudaram de pasta. O ganho é de chamadas HTTP e commits. Ainda há consultas SQL por item. Passaram 15 testes direcionados do estado do Drive, 70 da API, a verificação de tipos e 558 asserções em 28 casos nativos.

## 3. Lixeira progressiva

Antes, uma requisição retornava todos os arquivos e pastas e a primeira publicação aguardava a decifragem integral. A primeira página agora traz até 100 registros de cada tipo e até 60 antecipações por tipo da pasta aberta ou da raiz. As demais usam cursores independentes de até 500 registros de cada tipo. A prévia não avança o cursor e o cliente reconcilia por tipo e ID. Em uma lixeira de 10 mil arquivos, a primeira publicação espera no máximo 160 arquivos. A carga continua até completar a coleção para pesquisa e operações coletivas. Atualizações silenciosas mantêm a lista anterior até o fim.

Restaurar invalida uma paginação em andamento e sincroniza o Drive e a Lixeira. O teste de esvaziamento bloqueia uma página, esvazia a lista e libera a resposta antiga para verificar que ela é descartada. Passaram 55 testes direcionados do cliente, a checagem de tipos e 401 asserções em 6 casos nativos, incluindo arquivos pendentes de limpeza externa.

## 4. Metadados, busca e índices

`node benchmarks/metadata-browser.mjs` compara no Chromium o mesmo conjunto de 10 mil nomes cifrados com as funções reais do Drive e transporte sintético. O ensaio valida a busca de “acao-10000” por “Ação-10000.mp4” e o conflito por caixa. A maior distância entre disparos de um temporizador de 5 ms aproxima o impacto na interface. É uma amostra de laboratório.

| Caminho | Carga | Maior intervalo | Busca | Índice de irmãos |
|---|---:|---:|---:|---:|
| Sem workers | 237,5 ms | 29,1 ms | 28,7 ms | 17,0 ms |
| Primeira carga com workers | 252,8 ms | 10,2 ms | 3,7 ms | 14,8 ms |
| Reutilizando workers | 146,7 ms | 6,5 ms | 1,9 ms | 9,6 ms |
| Controle final sem workers | 209,5 ms | 22,3 ms | 28,8 ms | 16,6 ms |

O custo inicial inclui carregar o módulo de criptografia. Até dois workers decifram os nomes e preparam as chaves normalizadas de busca e comparação por lotes de 256. O filtro final, a montagem do mapa e a ordenação continuam na thread da interface. Filas pequenas seguem no caminho local. As cópias temporárias da chave são transferidas e zeradas no worker. Bloquear o cofre encerra o pool. Falha de inicialização, tempo limite ou resposta inválida acionam o caminho local.

## 5. PostgreSQL em escala

Reprodução em [tools/performance](../../tools/performance/README.md#isolated-catalog-scale-lab). [Métricas completas e planos resumidos](catalog-scale.json). Duas bases descartáveis em PostgreSQL 15. Os 5% de arquivos excluídos ficam no fim do intervalo de IDs, um cenário desfavorável para a paginação por chave primária. Cada mediana usa cinco execuções de EXPLAIN ANALYZE após uma de aquecimento.

| Consulta | 100 mil antes → depois | 1 milhão antes → depois |
|---|---:|---:|
| Página profunda do Drive | 0,476 → 0,478 ms | 0,435 → 0,436 ms |
| Pasta com 10 mil arquivos | 0,170 → 0,140 ms | 0,175 → 0,181 ms |
| Pasta esparsa | 0,222 → 0,128 ms | 0,520 → 0,506 ms |
| Prévia de subpastas | 3,136 → 0,858 ms | 10,698 → 1,152 ms |
| Primeira página da Lixeira | 30,017 → 1,798 ms | 338,628 → 1,877 ms |
| Cadeia de mil níveis | 2,802 → 2,864 ms | 2,795 → 2,738 ms |

A inclusão do ID na ordem do índice de arquivos completos reduziu os blocos da prévia de 10.740 para 437 na maior base. O índice parcial da Lixeira reduziu os blocos de 45.433 para 1.533. O tamanho total da relação de arquivos com seus índices cresceu 29,6 MiB na base de 1 milhão e 2,7 MiB na de 100 mil. Os demais tempos oscilaram em frações de milissegundo.

| Cinco consultas por iteração de pgbench, 8 s | 100 mil antes → depois | 1 milhão antes → depois |
|---|---:|---:|
| 1 cliente, latência média | 29,0 → 4,8 ms | 329,9 → 5,3 ms |
| 8 clientes, latência média | 62,4 → 12,1 ms | 572,7 → 13,1 ms |
| 8 clientes, iterações/s | 128,2 → 663,7 | 14,0 → 610,7 |

A melhoria do conjunto é dominada pela Lixeira. Os valores não estimam a capacidade HTTP da aplicação. No ensaio C++ com 8 leitores e 120 consultas por configuração, os pools de 2, 4 e 8 conexões terminaram sem timeout. Na base maior otimizada o p95 de espera foi de 15,6 ms, 9,6 ms e 0,004 ms, respectivamente. Como a duração total com 4 e 8 conexões foi semelhante, foi mantido o dimensionamento configurável. No teste de lock com rollback, uma segunda escrita da mesma conta aguardou a primeira enquanto a leitura da revisão terminou em 0,124 ms e 0,087 ms.

A revalidação da v1 carregou 1 milhão de arquivos e 10 mil pastas. O VACUUM paralelo excedeu os 64 MiB de memória compartilhada do contêiner após o commit. A preparação do laboratório agora usa `PARALLEL 0` nessa etapa. A manutenção concluiu sobre a carga já gravada, a assinatura foi confirmada e as 360 consultas com 2, 4 e 8 conexões terminaram sem timeout.

## 6. Streaming adaptativo do Kasumi

O primeiro bloco continua dedicado à descoberta do MP4. A janela seguinte mantém seis leituras, até 24 MiB, inclusive após seek. O início da reprodução continua independente da conclusão das seis. O cliente mede tempo de leitura e decifragem por segundo de mídia, considera velocidade de reprodução, espera e buffer, e ajusta a janela entre 2 e 8 leituras. O próximo bloco necessário é aceito mesmo se sozinho passar do orçamento. A estratégia adapta o carregamento do mesmo arquivo, sem transcodificação.

Ensaio com `tools/performance/video_playback_bench.mjs --scenario kasumi --runs 1` e comparação dos dois JSONs com `--compare`. Chromium, MSE, MP4 cifrado, servidor local e seek para 59 s. Uma amostra por condição, sem tráfego Google real.

| Perfil | Primeiro quadro | Seek | Mídia lida | RSS extra máximo |
|---|---:|---:|---:|---:|
| Local | 341 → 396 ms | 270 → 266 ms | 34,82 → 26,82 MiB | 269,39 → 244,10 MiB |
| 0,9 MiB/s, 100 ms e interrupção de 10 s | 18.174 → 18.185 ms | 7.179 → 7.156 ms | 23,13 → 23,13 MiB | 210,38 → 211,06 MiB |

Nos quatro ensaios a reprodução começou, continuou após o seek e registrou zero rebufferizações. A janela adaptativa economizou 8 MiB no cenário local. Não houve ganho de partida demonstrado e a primeira imagem local demorou 55 ms a mais nesta amostra. Passaram 9 testes específicos de streaming e adaptação.

## 7. Resiliência e recuperação

O servidor agora protege a escrita de blocos repetidos no mesmo processo, confere os bytes antes de aceitar uma confirmação duplicada e preserva blocos já confirmados. Escritas POSIX usam pwrite sem truncar, tratam escritas parciais e distinguem falta de espaço. O cliente repete o mesmo bloco cifrado até duas vezes diante de falha de rede ou HTTP 502, 503 e 504. Conflito e falta de espaço não disparam repetição automática. A trava local não coordena réplicas independentes que compartilhem o diretório de dados.

| Falha injetada | Resultado observado |
|---|---|
| tmpfs de 10 MiB cheio | 1 de 2 blocos confirmado. Após liberar espaço, 8 MiB recuperados e comparados byte a byte. |
| PostgreSQL parado por 3 s | 33 tentativas falharam durante a indisponibilidade. Dez leituras consecutivas concluídas após a volta, duas conexões disponíveis, zero timeouts do pool. |
| Cancelamento, limpeza e arquivos órfãos | 1.597 ciclos em 180 s com 3.264 asserções. Zero usuários, arquivos, blocos ou revisões restantes. |
| Cache corrompido | Chromium descartou registros inválidos e partes órfãs do Kasumi e preservou as válidas. A autenticação dos bytes continua antes da reprodução. |

Passaram 120 testes de transferências e Kasumi no frontend e 612 asserções em 45 casos C++ direcionados. O ensaio contínuo é curto e não cobre desgaste de horas, queda de energia ou replicação. Os procedimentos de reprodução estão em [Transfer fault injection](../../tools/performance/README.md#transfer-fault-injection).

## 8. Refatoração gradual e validação final

| Arquivo | Responsabilidade extraída | Linhas antes da etapa → depois |
|---|---|---:|
| DriveFileList.vue | Dimensionamento de colunas e painel de detalhes em `useExplorerColumns.ts` | 3.639 → 3.472 |
| VaultHomePage.vue | Ações individuais e em grupo em `transfer-actions.ts` | 4.025 → 3.945 |
| drive-state.ts | Modelo de entrada, leitura paginada e prévia do catálogo e Lixeira em `drive-entry.ts`, `catalog-loader.ts` e `trash-loader.ts` | 2.235 → 2.018 |
| PubsharePage.vue | Percurso de diretórios do seletor e arraste em `directory-reader.ts` | 2.424 → 2.328 |

Os quatro arquivos ainda concentram a integração com a interface. A contagem de linhas mede a divisão de responsabilidades, sem implicar redução equivalente do código total. A extração do Pubshare também corrige a espera indefinida por um arquivo arrastado quando o navegador não fornece o método de leitura.

- O Vitest passou em 1.609 testes de 100 arquivos. Os testes direcionados incluíram 81 da lista, 107 da página do Drive, 39 da Lixeira e 60 da página e do leitor de diretórios do Pubshare. Esses subconjuntos estão incluídos no total.
- Os alvos `savebox_tests` e `savebox_server` compilaram. A suíte padrão passou em 15.321 asserções de 313 casos. Os ensaios de escala e injeção de falhas exigem execução explícita e foram validados separadamente.
- As 79 verificações Python de qualidade e contratos da rodada inicial passaram. Também passaram a checagem de tipos, a formatação e o Steiger. O ESLint terminou sem erros e com oito avisos de propriedades opcionais e ordem de atributos.
- Os builds Vite público e self-hosted concluíram com avisos de tamanho de bundles e anotação de dependência. O verificador do pacote público examinou 39 arquivos JS sem encontrar marcadores exclusivos do self-hosted.
- Após a refatoração, o Chromium voltou a confirmar 20 chamadas iniciais, uma no foco, uma na reabertura e 20 para recuperação do cache adulterado. O segundo ensaio de metadados registrou 230,7 ms sem workers, 245,8 ms na primeira carga e 147,1 ms com reutilização. Os testes usaram dados sintéticos e não cobrem a latência de uma conta Google real.
- Um dump da instalação limpa foi restaurado em outra base descartável. A assinatura normalizada do catálogo coincidiu com a autoridade do repositório e o novo binário passou em `--check-schema`.

Código e validações locais. Sem push, publicação de imagem, migração de bancos existentes ou operação nos contêineres de produção.

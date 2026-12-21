# Nanika 0.1.0 · execução da revisão de desempenho

Para uma leitura por cenário, consulte [o que mudou nas 12 etapas](antes-e-depois-0.1.0.md).

A base desta rodada é a [revisão de 20 de dezembro](optimization-review-0.1.0.md) sobre `b0216d1c`. Testes locais em ARM64, Chromium do Playwright, Node 22.23, C++20 e PostgreSQL 15 em rede isolada. Dados sintéticos e sem publicação de imagens. Os tempos de transporte simulado medem a estratégia do cliente sob as condições declaradas.

## 1. Integridade do Pubshare

O catálogo continua em v1 e ganhou uma nova assinatura. Para instalações existentes, seguir o [procedimento offline](../operations/catalog-update.md). A reserva de nome cobre a raiz, pastas, arquivos e uploads pendentes. Movimentos, nomes e ícones de um mesmo PATCH agora mudam em uma transação. A expiração considera duas horas de inatividade, pula itens bloqueados e deixa a retenção dos arquivos concluídos separada.

A confirmação de um bloco repetido compara os bytes autenticados e rejeita conflito com 409. A miniatura também é preparada em arquivo temporário e publicada sob a trava de um upload ativo. Falha após publicação e antes do commit deixa um bloco sem confirmação que pode ser regravado. A limpeza de temporários abandonados e a fila persistente de exclusões rodam no início da instância e a cada cinco minutos. Exclusões e cancelamentos tentam escoar a fila já após o commit, sem manter conexão durante a remoção física.

O cliente repete o mesmo bloco até duas vezes em erro de transporte, timeout, 502, 503 ou 504. Durante a espera, libera a vaga e observa cancelamento e pausa. Um erro permanente de envio segue o fluxo de cancelamento existente.

- `savebox_tests '[api][pubshare],[migration]'` passou em 408 asserções de 10 casos. Cobertura de expiração, lock concorrente, edição atômica, reserva simultânea, repetição conflitante, rollback após publicação, remoção indisponível e recuperação da fila após reinício do gerenciador.
- 144 testes de frontend passaram em cinco arquivos, incluindo dez casos novos da política de reenvio. Typecheck e ESLint dos arquivos alterados passaram.
- `bash tools/quality/check_catalog_upgrade.sh` confirmou a recusa de duplicatas, simulação com rollback, aplicação, repetição, restauração por dump e recusa de catálogo adulterado.

- A suíte do Pubshare foi repetida com cinco sementes, com 250 asserções por execução e zero itens, blocos ou remoções pendentes ao fim.

## 2. Cota, consultas e conexões

A reserva agora ocorre no INSERT em uma atualização condicional do contador da instância. O PostgreSQL só cobra as linhas efetivamente inseridas. Concluir um envio mantém a reserva, exclusões em cascata liberam os bytes e o rollback desfaz as duas alterações. Uma conferência periódica compara o valor a uma soma na mesma visão do banco. Em caso de divergência, a correção adquire a trava e recalcula com um snapshot novo. O tamanho do bloco faz parte de `UploadInit` e a consulta pública por identificador retorna os metadados em uma leitura.

`savebox_tests '[api][pubshare],[migration]'` passou em 428 asserções de 10 casos. Uma conexão atendeu ao ciclo completo sem timeout. Das 16 tentativas concorrentes de reservar seis bytes com dez disponíveis, uma foi aceita. A conferência recuperou o valor do contador alterado no teste. A suíte de backup passou em 25 casos e o teste de atualização e restauração confirmou a contabilização das reservas anteriores.

`bash tools/performance/pubshare-quota.sh` compara o SQL de reserva de nome, leitura de cota e cancelamento em 100 mil arquivos na raiz. Cada combinação executa 192 ciclos em PostgreSQL 15 isolado com dois núcleos e 1 GiB. Os dois perfis usam o mesmo armazenamento. O ensaio inclui commits e manutenção do contador e da fila de remoções. Exclui HTTP, upload dos blocos, criptografia e remoção física. A taxa com muitos clientes continua limitada por atualizações concorrentes da mesma linha de cota.

| Clientes | Latência média anterior → atual, 1ª execução | Latência média anterior → atual, repetição | Ciclos/s anteriores → atuais, repetição |
|---:|---:|---:|---:|
| 1 | 91,296 → 2,882 ms | 93,482 → 2,523 ms | 10,70 → 396,38 |
| 8 | 350,002 → 24,625 ms | 367,136 → 18,731 ms | 21,79 → 427,10 |
| 32 | 1.447,018 → 137,362 ms | 1.531,552 → 99,191 ms | 20,89 → 322,61 |

As duas execuções somaram 2.304 ciclos sem falha. A primeira coincidiu com outras tarefas locais, incluindo compilação. A segunda iniciou na conclusão do build. Trata-se de uma medição de laboratório, sujeita à latência de escrita do host.

## 3. Atualizações incrementais no Drive

A reconciliação percorre os registros sobreviventes em ordem, separando pastas e arquivos. Reaproveita a apresentação só quando o DTO tem a mesma identidade, a sessão e o estado do cofre continuam válidos e a lista ainda corresponde à árvore recebida. Edições locais e uploads concorrentes têm caminho de reconstrução. Uma nova sessão limpa a apresentação anterior antes da primeira solicitação, mesmo com a rede indisponível.

Em `frontend`, `npm run bench:catalog-delta` executa cinco alterações por tamanho no Chromium. Em uma cópia do código anterior, o mesmo script aceita `--reference` para registrar a perda de identidade. As duas séries abaixo foram medidas sem a suíte concorrente. Cada alteração consumiu uma chamada e 535 bytes no transporte JSON simulado.

| Arquivos | Mediana anterior → atual | Carga fria anterior → atual |
|---:|---:|---:|
| 10.000 | 36,9 → 1,1 ms | 95,1 → 88,4 ms |
| 25.000 | 89,6 → 2,4 ms | 212,7 → 211,0 ms |
| 25.001 | 85,3 → 3,0 ms | 213,7 → 213,9 ms |
| 100.000 | 353,3 → 10,2 ms | 764,7 → 781,1 ms |

A redução de 97,1% na mediana de 100 mil atingiu a meta de 40 ms. A carga fria, com uma amostra por tamanho, continua cara. A atualização ainda percorre a lista e aloca arrays de referências. A persistência assíncrona fica fora dessa medição.

Com `npm run bench:catalog-delta -- --unlocked`, 20 alterações de tamanho por catálogo, nomes cifrados e decifrados pelo código real, ordenação de todos os resultados e publicação de texto para 60 registros, o p95 até o primeiro `requestAnimationFrame` caiu de 81,2 para 37,7 ms em 10 mil e de 463,8 para 64,1 ms em 100 mil. O ensaio mede o agendamento do quadro, sem o restante da tela Vue e sem miniaturas. Com carga concorrente, o segundo p95 chegou a 136 ms após a alteração.

390 testes de Drive passaram em 12 arquivos, além de typecheck e ESLint das mudanças. Cobrem IDs coincidentes entre tipos, ícone, nome, busca em outra pasta, movimento, exclusão com seleção, sessão alterada sem rede, bloqueio e uploads durante a atualização.

## 4. Ordenação e primeira página do Pubshare

A ordenação do explorador calcula uma chave por item e descarta as chaves ao concluir. A mediana para 10 mil arquivos por tipo caiu de 35,3 para 12,8 ms no mesmo ensaio, após aquecimento, com a mesma ordem de IDs. Os testes cobrem empate, nome cifrado, pasta no topo ou misturada e ambas as direções.

A página ativa do Pubshare usa o caminho completo e um cursor pelo valor do nome único entre irmãos, válido após exclusão do último item lido. O servidor oferece ordem mista por nome e continuação da listagem com pastas primeiro. O restante da árvore continua em ordem de ID, excluindo a pasta já lida. A interface informa a cobertura parcial, preserva seleção, cancela pedidos obsoletos e não espera a autenticação administrativa para exibir o conteúdo público. A ordem local usa `Intl.Collator` e pode se ajustar à medida que chegam páginas de um banco com outra collation. Cada página tem sua própria transação. Alterações concorrentes em outros clientes podem exigir atualização.

`npm run bench:pubshare` em `frontend`, com 50 ms por chamada simulada e 10 mil arquivos, mediu três repetições. A publicação útil mediana foi de 60,2 ms na raiz e 101,3 ms no link direto com a pasta no fim do catálogo. As duas ficaram abaixo da meta de 150 ms. Antes, a raiz demorava 1.118,4 ms para publicar. O custo total mediano ficou em 1.101,9 ms na raiz (20 chamadas) e 1.182,2 ms na pasta (22 incluindo resolução do link). A publicação indica a disponibilidade no estado da tela.

- 451 asserções nativas passaram incluindo cursor com caracteres especiais, exclusão do limite da página, caminho, mais de mil itens, omissão da pasta e rejeição de parâmetros inválidos.
- 343 testes Vue passaram. O novo teste Playwright revelou uma troca indevida da URL ao abrir link direto. Após corrigir, passou três vezes mantendo URL, primeiro arquivo e seleção com sessão e segunda página pendentes. Os 60 testes da página também passaram novamente. Typecheck e ESLint das mudanças passaram.
- Na grade Vue real com rede simulada, `client_browser_bench.mjs` com `NANIKA_P7_LAUNCH=1` carregou 28 miniaturas iniciais e mais 28 ao ir ao fim de 10 mil imagens. Nenhum download integral na rolagem. Em oito ciclos de abertura e fechamento houve 31 URLs de objeto criadas e revogadas, com variação de +2,61 MiB no heap após GC.

## 5. Upload local em paralelo

O primeiro bloco é confirmado antes de liberar dois envios simultâneos de 4 MiB por arquivo. A fila global mantém o limite do dispositivo e a prioridade de reprodução. A pausa é conferida inclusive ao sair da fila. A retomada considera os índices confirmados, mesmo com lacunas. Uma falha definitiva cancela e aguarda os demais envios antes de devolver o erro. O cliente preserva o protocolo atual, o digest e as verificações do arquivo inteiro.

- `npm run bench:upload-local`, 64 MiB preparados, banda simulada compartilhada de 50 MiB/s, 50 ms por confirmação e três execuções por perfil. A mediana anterior de 2.094,3 ms caiu para 1.380,7 ms (34,1%). O modo limitado a um envio mediu 2.090,0 ms.
- Em outro caso no mesmo script, com a criptografia real e um erro de transporte temporário, a repetição preservou o mesmo Blob. Com 0, 2 e 4 já confirmados e uma vaga de reprodução ocupada, a retomada enviou 1 e 3. Conferência integral de 16.778.071 bytes cifrados e 16.777.929 bytes após abrir. O teste usa o transporte em memória. A reprodução com mídia faz parte da etapa seguinte.
- 198 testes de frontend passaram em 16 arquivos. Na API e armazenamento foram 473 asserções de 24 casos. Incluem repetição, pausa na fila, ordem invertida, limite com reprodução e 3G, erro em um dos dois envios, cancelamento, contagem concorrente e retomada. Typecheck e ESLint das mudanças passaram.

`npm run bench:upload-prep` separa preparação no Chromium, fila de 30 trabalhos de 20 ms e uma sessão Google simulada de 64 MiB com confirmação sequencial, 20 ms mais 5 ms/MiB. Nenhum pedido sai para o Google. O tamanho se ajusta à conexão ao iniciar ou reconstruir a sessão, respeitando a reserva inicial de memória. Com economia de dados, o teto foi reduzido de quatro blocos de 32 MiB para um de 8 MiB. O aumento de tempo é o custo de reduzir a memória e a antecipação nesse perfil.

| Perfil simulado | Arquivos simultâneos | Duração da fila | Bloco Google | Sessão |
|---|---:|---:|---:|---:|
| 8 GiB / 4G | 3 | 201,9 ms | 32 MiB | 364,2 ms |
| 4 GiB / 4G | 2 | 302,5 ms | 16 MiB | 404,7 ms |
| 8 GiB / 3G | 1 | 604,9 ms | 4 MiB | 655,2 ms |
| 8 GiB / 4G / economia de dados | 1 | 605,1 ms | 8 MiB | 490,3 ms |

Na preparação de um PNG sintético de 3.840 × 2.160 com 174.678 bytes, a mediana de três amostras ficou em 61,8 ms para a miniatura e 2,6 ms para o digest. No binário de 64 MiB, o digest levou 120,8 ms. Esses dois custos já se sobrepõem no envio.

## 6. Kasumi e reprodução

O desbloqueio lista os HEADs, escolhe o commit e envia uma pista ao servidor com até 48 identificadores opacos. Ao rolar ou ordenar, a janela visível substitui a sugestão inicial após 100 ms. O pedido independe da abertura dos arquivos. A fila do servidor aceita 32 trabalhos em até 256 escopos de navegação. Verifica o proprietário na admissão e na execução, vence em 15 s e consulta até 12 nomes por chamada. Uma sequência por aba descarta pedidos antigos entre lotes. Uma consulta externa já enviada pode durar até seu timeout. O bloqueio ou a troca de cofre invalida o trabalho pendente.

O cache de caminhos tem limites de 65.536 registros e 32 MiB de texto contabilizado, com expiração e descarte por uso. Leituras concorrentes do mesmo caminho compartilham a consulta. Uma ausência após carregamento parcial continua permitindo resolução individual. A listagem de HEADs recusa continuação truncada.

`NANIKA_RUN_KASUMI_SCALE=1 ./savebox_tests '[kasumi]'` usa o serviço real em build de depuração e um simulador de respostas paginadas do Drive. A referência lista a raiz, a versão nova prepara 48 identificadores incluindo os dois extremos. Ambas leem o primeiro e o último objeto após o aquecimento. A coluna de consultas inclui falhas de cache durante as duas leituras e exclui o conteúdo. Uma amostra por tamanho. O tempo inclui a montagem das respostas simuladas e exclui latência do Google.

| Objetos | Consultas de metadados | Bytes de metadados | Aquecimento anterior → atual | Acertos nas leituras |
|---:|---:|---:|---:|---:|
| 3.000 | 3 → 4 | 457.969 → 7.284 | 104,0 → 9,5 ms | 2/2 → 2/2 |
| 65.537 | 67 → 4 | 10.084.026 → 7.285 | 2.133,6 → 7,7 ms | 1/2 → 2/2 |
| 100.000 | 101 → 4 | 15.392.518 → 7.285 | 3.267,7 → 7,7 ms | 1/2 → 2/2 |

O player e a miniatura usam o deslocamento sugerido pelo MP4Box e continuam por partes quando o índice está dividido. Uma sugestão inválida aciona uma busca alternativa limitada. O player permite quatro sondagens e 24 MiB adicionais para descobrir os metadados. As seis leituras iniciais foram mantidas, com o mesmo limite do agendador e prioridade de reprodução. O player aproveita buffers completos exclusivos e mantém uma cópia separada para fatias e buffers já usados. O cache persistente só recebe objetos cifrados e verificados. A leitura do conteúdo e dos metadados usa uma transação cancelável com limite de 75 ms.

O simulador do player usa vídeo H.264/AAC de 72 s, blocos de 1 MiB, decifragem real, MSE, Chromium, busca aos 59 s e um servidor HTTP local. O perfil local oferece 48 MiB/s com 5 ms e o limitado oferece 0,9 MiB/s com 100 ms e uma parada de 10 s após 5 MiB. `--jitter` adiciona de 0 a 170 ms em sequência fixa. `--split-moov` divide o índice final e acrescenta uma caixa `free` de 2 MiB. `--concurrent-upload` usa a fila real com blocos preparados e confirmação simulada a cada 250 ms, sem transferir esses bytes ao servidor. Os comandos aceitam `--cipher-cache cold` ou `warm`. No perfil quente a pré-carga ocorre antes de clicar e o ensaio recusa amostras com qualquer requisição de mídia. `--compare antes.json depois.json --require-stable` confere as condições, reprodução após a busca e p50/p95 de travamentos.

Comparação final por perfil, em sequência com o mesmo programa de medição nas duas versões. A primeira coluna numérica informa repetições por versão. As duas colunas de tempo mostram p50 e p95 interpolados em milissegundos. A última informa a mediana do incremento máximo de RSS do navegador em MiB, amostrado a cada 250 ms.

| Perfil | N | Primeiro quadro anterior → atual | Busca anterior → atual | RSS anterior → atual |
|---|---:|---|---|---:|
| Faststart local, sem cache ou agendador | 5 | 345/368,2 → 362/363,8 | 258/265,8 → 241/241,8 | 246,62 → 232,46 |
| Faststart local, quente | 3 | 200/211,7 → 197/204,2 | 115/137,5 → 127/128,8 | 179,32 → 164,33 |
| Índice dividido local, quente, upload | 3 | 235/253,9 → 221/227,3 | 125/130,4 → 123/128,4 | 186,57 → 186,01 |
| Índice dividido local, frio, variação de latência, upload | 3 | 765/774,9 → 572/581,9 | 175/184 → 222/239,1 | 276,47 → 255,28 |
| Mesmo cenário na rede limitada | 3 | 21.845/21.854,9 → 20.377/20.387,8 | 7.219/7.226,2 → 7.168/7.177,9 | 239,70 → 236,19 |

34 reproduções iniciaram, buscaram e continuaram sem travamento medido após o primeiro quadro. O formato com índice dividido usou os blocos 0, 38 e 39 na abertura, economizando duas sondagens. A busca posterior alcançou o fim do arquivo e o tráfego total permaneceu em 28,68 MiB locais e 25,12 MiB na rede limitada. O cache quente atendeu 177 leituras da versão nova sem tráfego de mídia. No cenário limitado com upload e cache frio, o p95 por leitura foi 27,6 ms em IndexedDB, 142,8 ms em fila, 16.740,8 ms em transferência compartilhada com interrupção e 7,6 ms em decifragem. Etapas sobrepostas. A resolução do caminho é medida separadamente no servidor. Em outra comparação do faststart limitado sem cache, a mediana do primeiro quadro passou de 18.195 para 18.221 ms, três amostras.

Houve aumento de 17 ms na mediana do primeiro quadro local sem cache e de 47 ms na busca local com índice dividido e upload. As amostras pequenas não permitem generalizar mudanças pequenas. Uma rodada preliminar sob carga concorrente mediu 411 ms na abertura e outra voltou à rede com cache pré-carregado. A série final usa execução isolada, com a leitura cancelável e as duas consultas enfileiradas. O limite de 75 ms continua permitindo retorno à rede sob pressão. Amostras sem confirmação de upload foram descartadas e o ensaio passou a rejeitá-las. O perfil mede mídia com objetos cifrados sintéticos e respostas de rede controladas. A conta Google real e o desempenho de dispositivos móveis ficam fora da medição.

A validação incluiu 218 asserções nativas, 75 testes de frontend, duas execuções de cada um dos dois casos Playwright de cache, typecheck, ESLint e rejeição de uma regressão artificial de travamento pelo comparador.

## 7. Cache por páginas e navegação sob demanda

O IndexedDB guarda DTOs validados por conta e pasta, com até 512 entradas e 1 MiB por página. Um manifesto referencia as páginas pelo SHA-256 do conteúdo e registra a revisão confirmada com o servidor. Páginas modificadas, remoções e manifesto mudam na mesma transação. A escrita compara o estado anterior para impedir que uma aba antiga substitua uma nova. São até 96 MiB por catálogo, 192 MiB no total e 24 snapshots recentes. O tamanho cobre dados UTF-8 serializados, sem o espaço interno do navegador. Em falha de cota o cliente tenta liberar um outro snapshot e preserva a revisão anterior caso a escrita continue falhando. Os hashes detectam corrupção acidental. A autenticação e a autorização continuam no servidor.

O primeiro acesso busca a pasta atual, ancestrais, pastas fixadas, arquivos e amostras de capa, com cursores independentes. A lista informa quando a seleção abrange apenas o que já apareceu. Busca global, movimento entre discos, navegação em uma unidade de Este Computador e operações recursivas requisitam os dados completos quando necessários. O servidor continua responsável pelos conflitos de nome. A Lixeira publica os lotes sem copiar todo o acumulado a cada página e prioriza os nomes visíveis. Bloqueio, troca de sessão e navegação invalidam leituras obsoletas.

Resultados de `npm run bench:catalog-delta` em Chromium, com transporte simulado sem latência e um ensaio de reabertura de cada tamanho. O custo de validação do cache fica visível no perfil de 100 mil. A economia de tráfego não implica redução de CPU em toda condição.

| Arquivos | Requisições anteriores → atuais | Bytes de resposta anteriores → atuais | Reabertura anterior → atual |
|---:|---:|---:|---:|
| 10.000 | 1 → 1 | 110 → 110 | 135,8 → 72,7 ms |
| 25.000 | 1 → 1 | 110 → 110 | 214,8 → 160,4 ms |
| 25.001 | 51 → 1 | 10.717.129 → 110 | 181,6 → 156,3 ms |
| 100.000 | 200 → 1 | 42.899.896 → 110 | 597,3 → 720,5 ms |

Em memória, a mediana para uma mudança em 100 mil registros foi 8,5 ms. Desbloqueado, `--unlocked` mediu 13,55 ms de mediana e 95,9 ms até o quadro no p95. Em `npm run bench:catalog-cache`, a última pasta de uma conta com 100 mil arquivos e 10 mil pastas veio em 8,6 ms, com dez arquivos, uma pasta e 4.151 bytes em uma chamada. A leitura completa solicitada depois exigiu 200 chamadas, 40.578.129 bytes e 550,2 ms. Corromper uma página do teste de 10 mil entradas mudou a reabertura de uma validação para 20 chamadas de reconstrução.

O teste de árvore passou em 121 asserções nativas. O Chromium verificou em quatro casos a regravação de uma página entre 20 após edição e exclusão, conteúdo permitido, corrupção, página ausente, cancelamento, duas abas, limite real de armazenamento e descarte por uso. O frontend passou em 486 testes direcionados antes da verificação adicional do histórico de Este Computador. A suíte da página passou novamente nos 108 casos, incluindo o novo teste que reproduzia o redirecionamento prematuro enquanto faltavam ancestrais. Typecheck, ESLint e Steiger passaram.

## 8. Sincronização paginada e movimento em lote

O servidor congela a revisão e o instante de corte das expirações na primeira resposta. O cliente mantém `since` e envia `until` e `after_change` enquanto houver continuação. O cursor usa tipo e ID das alterações, incluindo IDs removidos. Cada página transporta até 500 IDs distintos. As linhas são lidas ao vivo. Uma escrita posterior pode aparecer em dados já solicitados e será reaplicada na próxima sincronização. Não há transação aberta entre chamadas HTTP.

O navegador acumula as páginas, valida escopo, ordem, revisão e pertinência dos itens e reconcilia uma vez. Um cancelamento ou erro preserva o último catálogo. Se faltar histórico, a API manda a primeira página de uma nova leitura e o cliente abandona o lote parcial. Pastas sem subpastas podem receber mudanças de arquivo filtradas pelo destino atual. Mudanças de hierarquia ou fixações e pastas com capas que podem ter mudado pedem a janela da pasta novamente.

O histórico tem orçamento de 65.536 unidades por conta com custo mínimo de quatro por evento. A poda roda a cada 64 revisões ou em eventos de custo a partir de 64. Uma instrução acima de 16.384 itens marca a necessidade de reconstrução. A validação cobre eventos em massa e 10 mil eventos individuais. O limite de 100 itens da operação de movimento permanece. Um único comando valida o lote de arquivos, trava por ID, atualiza os itens que mudaram e retorna na ordem solicitada. A operação ainda usa as travas da conta. Lotes mistos e restaurações hierárquicas continuam no fluxo transacional individual.

Ao testar a ordem inversa de uma disputa, criar pasta depois de mover um arquivo com o mesmo identificador de nome era aceito. A validação do PostgreSQL passou a conferir o nome entre as duas tabelas, incluindo a reserva de envio pendente. A primeira consulta de conferência escolhida pelo planejador sem estatísticas recentes repetiu uma varredura do lote para cada pasta da raiz. O ensaio foi interrompido e a consulta mudou para sondagens separadas de raiz e subpasta. Uma carga de 100 mil arquivos em banco novo com 10 mil pastas passou em 6,63 s antes de executar `ANALYZE`. O [procedimento offline](../operations/catalog-update.md) identifica conflitos existentes e interrompe a atualização.

### Ensaio nativo reproduzível

Em `tools/performance/catalog-scale/delta.sh`, cada execução cria um PostgreSQL 15 novo limitado a dois núcleos e 2 GiB. O teste usa o código nativo de mutação e o handler de árvore, incluindo geração e leitura de JSON, sem HTTP. O ensaio anterior usou o mesmo medidor sobre a etapa 7. Cada linha de sincronização é uma execução por condição. Contagens de bytes de resposta sem compressão.

| Arquivos na conta | Mudanças | Páginas anteriores → atuais | Bytes anteriores → atuais | Tempo anterior → atual |
|---:|---:|---:|---:|---:|
| 100.000 | 501 | 200 → 2 | 33.843.551 → 173.658 | 2.518,1 → 32,8 ms |
| 100.000 | 10.000 | 200 → 20 | 33.853.551 → 3.349.125 | 2.529,9 → 549,4 ms |
| 1.000.000 | 501 | 2.000 → 2 | 330.915.552 → 173.658 | 25.400,7 → 31,4 ms |
| 1.000.000 | 10.000 | 2.000 → 20 | 330.925.552 → 3.349.125 | 24.968,7 → 538,2 ms |

`pg_stat_statements` contou comandos de nível superior por lote, incluindo abertura e fechamento. A espera média inclui o tempo do comando de trava da conta. Os tempos de movimento incluem o processamento da requisição pelo serviço. Doze amostras por cliente, alternando pastas. Os valores p95 de doze amostras correspondem ao máximo. Os laboratórios compartilham CPU e disco do host e a cauda variou entre rodadas.

| Conta | Itens / clientes | Comandos | Mediana anterior → atual | p95 anterior → atual | Trava média anterior → atual |
|---:|---:|---:|---:|---:|---:|
| 100 mil | 10 / 1 | 35 → 5 | 22,1 → 6,4 ms | 39,4 → 25,1 ms | < 0,01 → < 0,01 ms |
| 100 mil | 100 / 1 | 305 → 5 | 173,8 → 16,6 ms | 181,9 → 17,6 ms | < 0,01 → < 0,01 ms |
| 100 mil | 100 / 2 | 305 → 5 | 339,6 → 29,5 ms | 350,8 → 32,1 ms | 161,9 → 11,9 ms |
| 1 milhão | 10 / 1 | 35 → 5 | 186,2 → 6,8 ms | 209,6 → 25,0 ms | < 0,01 → < 0,01 ms |
| 1 milhão | 100 / 1 | 305 → 5 | 330,8 → 16,8 ms | 401,5 → 94,4 ms | < 0,01 → < 0,01 ms |
| 1 milhão | 100 / 2 | 305 → 5 | 661,7 → 30,4 ms | 797,6 → 35,7 ms | 323,9 → 12,7 ms |

### Navegador

`npm run bench:catalog-delta -- --batches` validou os 100 mil itens a cada atualização, inclusive a identidade de cada objeto sobrevivente. No Chromium, com JSON sintético e sem latência, atualizar 501 e 10 mil itens levou 40,6 e 101 ms. Desbloqueado com `--unlocked`, os mesmos lotes levaram 53,2 e 118,1 ms. Até o quadro com os primeiros 60 nomes, 153,2 e 178,5 ms. A primeira busca com 100 mil resultados ordenados demorou 169,5 ms, a busca com um resultado 23,8 ms e outra busca larga 90,1 ms. Nenhuma fez novas chamadas. A simulação mede o cliente de forma independente. Os tempos desta seção e do servidor não formam uma medida de ponta a ponta.

### Verificações adicionais

Uma segunda rodada com verificação do último item, colisão com pasta, remoção, leitura do marcador de exclusão, restauração e conferência do destino passou nas duas escalas, com 90 asserções por execução. Essa sequência adicional demorou 112,4 e 112,0 ms. Na repetição a sincronização de 10 mil mudanças levou 536,1 e 574,2 ms. A preparação da segunda massa de um milhão foi pausada durante a carga de outro laboratório para reduzir a disputa pelo disco. A medição começou após a retomada e o commit dos dados.

`bash tools/performance/catalog-scale/run.sh` conferiu as consultas em outra distribuição com 10 mil pastas, profundidade de mil níveis, 10 mil arquivos na pasta densa e 5% na lixeira. Com os índices atuais, as medianas de cinco leituras aquecidas em um milhão de registros foram 0,470 ms por página de árvore, 0,200 ms na pasta densa, 0,528 ms na esparsa, 1,045 ms nas prévias, 1,898 ms na lixeira e 2,806 ms na cadeia de ancestrais. Com oito clientes, a latência média do ciclo com cinco consultas foi 13,2 ms em 100 mil e 18,1 ms em um milhão, sem transações falhas. O ensaio detectou um escritor bloqueado em cada escala e a consulta da revisão continuou respondendo em 0,092 e 0,094 ms. A comparação interna desse script alterna índices históricos e atuais. Os índices já estavam no início da revisão.

A camada do navegador passou em 208 testes direcionados e em cinco casos Playwright. Um deles interrompe a segunda página e lê o IndexedDB antes de repetir a requisição. O manifesto só avança após a sequência válida. O OpenAPI inclui os parâmetros de continuação e os contratos de pasta pública e aquecimento. As 81 verificações Python passaram, assim como simulação, atualização, repetição, restauração e rejeição de duplicatas no banco original.

A suíte nativa completa passou em 25.615 asserções de 315 casos. A primeira execução encontrou um identificador fictício maior que o permitido no novo teste de expiração. Após encurtá-lo, o caso isolado e a suíte completa com a mesma semente passaram. Typecheck e ESLint passaram.

## 9. Escritas concorrentes e recuperação no Drive local

Um processo gravou 4 MiB de A e ficou aguardando a confirmação no PostgreSQL. Outro tentou gravar B no mesmo índice e no mesmo volume. Na implementação anterior ambos receberam sucesso em **5 de 5** ensaios. A leitura do bloco de A e do arquivo final encontrou B nos cinco. O ensaio usa processos Linux com conexões independentes e uma barreira na inserção do recibo. Cada execução cria e remove seu PostgreSQL em uma rede Docker interna.

A gravação agora mantém uma trava do sistema operacional por arquivo e índice desde a validação até o resultado da transação. O cancelamento solicita o intervalo inteiro daquele arquivo. A espera de até cinco segundos ocorre antes de ocupar uma conexão. No Linux, posições distintas continuam graváveis em paralelo com `pwrite`. O PostgreSQL serializa a decisão final sobre a linha do arquivo. Uma trava transacional do PostgreSQL por arquivo e índice protege a confirmação. Antes de consultar os recibos, o próximo escritor aguarda a liberação dessa chave em uma instrução separada. Assim a consulta enxerga o resultado mesmo se o processo anterior morreu depois de enviar `COMMIT` e antes de receber a resposta. A limpeza considera quatro horas sem atividade local e preserva envios longos que continuam progredindo.

A decisão foi manter o arquivo `.dat` e tornar cada intervalo confirmado imutável para o protocolo de upload. Uma cópia integral adicional ou um arquivo por bloco também exigiria mudar o leitor de intervalos, a movimentação e a restauração. O último recibo e a publicação para download entram na mesma transação. Se o processo parar antes da confirmação, o cliente reenvia o intervalo. Se perder apenas a resposta, o servidor compara os bytes antes de confirmar a repetição. Um objeto ausente ou menor que a área já confirmada bloqueia novas gravações. Nesse caso é preciso recuperar o volume ou cancelar e reiniciar o envio.

A movimentação para disco local também confirma apenas intervalos completos e compara repetições. O servidor exige os recibos de todos os índices, inclusive quando o último bloco já produz o tamanho final no disco. A resposta do `PUT` alimenta o progresso no navegador e elimina um `POST` por bloco. O destino vazio recebe um bloco de zero bytes, sem leitura de intervalo na origem.

### Condições de operação

* Réplicas com o mesmo banco e volume local, mesmo usuário do sistema e mesma implementação de travas. Parar todos os escritores antigos antes da troca. Preservar `.nanika-writers`, arquivo vazio de coordenação na raiz. Removê-lo com escritores ativos separa os grupos de travas.
* `NANIKA_FSYNC_CHUNKS=true` sincroniza os dados e, no Linux, a entrada do diretório antes de confirmar. A configuração chega ao backend pelo Compose. O padrão continua `false`. Nesse perfil uma falha de energia pode perder gravações que ainda estavam no cache do sistema.
* Os ensaios cobrem interrupção do processo, repetição, conflito e falta de espaço. A garantia não se estende a NFS, volumes independentes, corrupção silenciosa de bytes após a confirmação ou queda de energia do host. Windows e o caminho alternativo com `flock` não foram executados.

Para repetir em Linux, compilar `savebox_tests` e executar os perfis abaixo. A imagem de execução precisa ter as bibliotecas do binário. O teste de falta de espaço usa um tmpfs descartável de 10 MiB.

```sh
for sync in false true
do
    export NANIKA_FSYNC_CHUNKS="$sync"
    bash tools/performance/replica-upload.sh race
    bash tools/performance/replica-upload.sh disk
    bash tools/performance/replica-upload.sh cost
done
```

### Custo medido

Mesmo volume, binários de teste Debug antes e depois, processo do cliente na mesma máquina que o PostgreSQL em contêiner isolado. Cada rodada mede cinco arquivos de 64 MiB após um aquecimento, com 16 blocos de 4 MiB por arquivo. A conferência posterior de todos os bytes e recibos fica fora do cronômetro. A coluna de dois escritores usa duas tarefas no mesmo processo. O ensaio de conflito acima é que usa processos distintos.

| Sincronização | Escritores | Mediana por 64 MiB antes → depois | p95 por bloco antes → depois |
|---|---:|---:|---:|
| Desligada | 1 | 75,0 → 80,5 ms | 5,19 → 5,91 ms |
| Desligada | 2 | 65,5 → 66,9 ms | 8,94 → 8,91 ms |
| Ligada | 1 | 1.341,7 → 1.347,9 ms | 88,93 → 88,33 ms |
| Ligada | 2 | 1.353,3 → 1.352,9 ms | 174,37 → 180,14 ms |

Com sincronização desligada, cada célula é a mediana da estatística de três rodadas intercaladas. Com sincronização ligada, uma rodada por binário. O primeiro protótipo com duas transações de escrita custava 94,1 ms por 64 MiB com um escritor. A versão final espera pela chave da confirmação e grava recibo e contagem em uma instrução SQL. O custo residual no modo padrão foi de 7,3% com um escritor e 2,3% com dois. Em valores absolutos foram 5,5 e 1,5 ms, respectivamente. O ensaio exclui o transporte HTTP e a criptografia do cliente.

Nos dois perfis passaram 70 asserções com processos distintos e 10 de disco cheio em cada perfil. Foram verificados interrupção no meio de uma escrita, morte antes e durante `COMMIT`, resposta perdida, cancelamento concorrente, perda ou truncamento do arquivo, reinício e repetição idêntica ou divergente. Com o bloqueio durante `COMMIT` o servidor esperou pela decisão pendente e a segunda réplica recusou a divergência. Passaram também os 37 testes do cliente de movimentação, o typecheck, o ESLint direcionado, as 82 verificações Python e `--check-schema`.

A versão final passou na suíte nativa completa com **25.641 asserções em 315 casos**. A execução direcionada também cobriu a API de movimentação, o coletor de lixo e o ciclo completo de remoção.

## 10. Responsabilidades da interface, pesquisa e entrega

A fila do Drive, a retomada de pendências e a reconciliação das movimentações agora têm módulos separados. A descoberta pagina 200 itens, compartilha a requisição em andamento e confere os IDs de novo depois da decifragem. Trocar de sessão ou trancar interrompe a descoberta. No Pubshare, cada envio tem identidade estável e mantém a credencial só enquanto a reserva está viva. Cancelar durante uma conversão, uma pausa ou a criação da reserva libera o trabalho. Ao começar a confirmação, o cliente aguarda a resposta, sem disputar a publicação com uma exclusão. Falha do cache local de prévias preserva o envio já confirmado.

O Explorer separa janela visível, seleção e miniaturas. A mudança de pasta encerra o gesto em andamento. A seleção por intervalo usa a lista ordenada completa. O estado do Drive delega a sessão de catálogo e a projeção da lista a módulos com ciclo de vida próprio. Só um conjunto integral de entradas pode fornecer a ordem global para a busca. Uma publicação, renomeação, mudança de ordenação ou bloqueio invalida a projeção em memória.

| Arquivo | Linhas no início da etapa | Linhas no fim |
|---|---:|---:|
| `VaultHomePage.vue` | 3.974 | 3.657 |
| `DriveFileList.vue` | 3.503 | 2.992 |
| `PubsharePage.vue` | 2.325 | 1.685 |
| `drive-state.ts` | 2.192 | 1.923 |

### Busca com catálogo desbloqueado

Em `frontend`, `npm run bench:catalog-delta -- --batches --unlocked` reproduz a busca após os lotes de atualização. Medianas de três rodadas no Chromium, com 100 mil entradas e comparação com o estado imediatamente anterior à otimização da busca.

| Consulta | Antes | Depois |
|---|---:|---:|
| 100 mil correspondências | 111,8 ms | 62,3 ms |
| Uma correspondência | 31,3 ms | 10,4 ms |
| 100 mil de novo | 81,4 ms | 14,0 ms |

`npm run bench:catalog-search` mede também um protótipo incremental em worker, com arquivos de uma pasta ordenados pelo nome e retorno limitado a 60 IDs mais a contagem. As 100 verificações por rodada compararam a janela e a contagem com a aplicação, incluindo renomeações, remoções e uma janela além do fim. Houve três rodadas. A mediana da primeira construção e consulta no worker foi 386,5 ms, incluindo 32,4 ms de cópia na thread da interface. Ordenar na interface usando os nomes já processados custou 48,1 ms e a primeira busca mais 19,7 ms. Atualizar o worker com 1, 501 e 10 mil mudanças e uma remoção custou 21,4, 24,7 e 55,0 ms. As medianas de pesquisa quente ficaram entre 3,5 e 4,9 ms no worker e entre 6,5 e 7,4 ms na interface.

A aplicação conserva os workers de metadados e reutiliza a projeção local. O índice adicional fica só no benchmark por causa do custo inicial, da duplicação de nomes em claro e da necessidade de suportar seleção global, pastas e outras ordenações. Em `node benchmarks/metadata-browser.mjs`, uma rodada antes e depois da divisão do pacote, os 10 mil nomes cifrados passaram de 160,3 para 161,2 ms com pré-aquecimento, de 240,7 para 258,9 ms a frio e de 150,4 para 163,2 ms com reutilização.

### Interface no Chromium

`npm run bench:explorer -- 1000 10000 50000` verificou grade, lista, busca, seleção de 10.153 itens, mudança de ordem e navegação até o fim. Os picos montados com 10 mil arquivos foram 70, 50, 26 e 26 itens nas larguras de 1.280, 768, 390 e 320 px. Com 50 mil arquivos, o último apareceu após um salto, com 55 cartões montados.

O ensaio de 10 mil imagens manteve 28 miniaturas iniciais e 28 adicionais no fim, com zero leituras do conteúdo integral. Em oito ciclos de visualizador, a mediana foi de 418,31 para 245,57 ms e o p95 de 1.103,32 para 584,83 ms. Todas as URLs de objeto foram liberadas, 23 de 23 antes e 34 de 34 depois. O heap após coleta aumentou 2,63 e 2,64 MiB respectivamente. A amostra pequena e o aquecimento do ambiente limitam a interpretação dos tempos.

### Pacotes e tempo até o conteúdo útil

A tela de desbloqueio do Drive aquece o módulo criptográfico ao abrir. Na página de compartilhamento, o primeiro GET de metadados de um link completo começa junto com a carga da rota, sem cookies, redirecionamento ou fragmento. A requisição pertence àquela navegação, expira em 30 segundos e não é reutilizada na tentativa com senha. O código do visualizador e o módulo criptográfico começam a carregar juntos após a autorização ou na primeira digitação. O modo de economia de dados dispensa a antecipação na digitação. A interface e os workers usam o mesmo arquivo de fornecedor. Nenhum algoritmo ou formato mudou.

Em `frontend`, executar `VITE_DEPLOYMENT_MODE=public npm run build` e `NANIKA_ROUTE_LATENCY_MS=40 npm run bench:routes -- dist --actions --require-lazy`. Para a referência anterior, passar o diretório com o build original e omitir `--require-lazy`. O ensaio intercepta todas as requisições, usa metadados sintéticos cifrados, abre contextos frios no Chromium e mede cinco vezes depois de um aquecimento por rota. O gzip é uma estimativa por arquivo. O tempo até a tela usa a mediana em milissegundos. A API respondeu em 40 ms simulados, com o mesmo número de chamadas nos dois builds.

| Tela | Scripts antes → depois | JS gzip em bytes antes → depois | Tempo antes → depois | Chamadas da API |
|---|---:|---:|---:|---:|
| Login | 3 → 3 | 75.793 → 76.161 | 259,0 → 254,0 | 2 |
| Drive bloqueado | 10 → 12 | 399.422 → 216.617 | 337,5 → 322,3 | 8 |
| Link com senha | 10 → 6 | 359.093 → 84.351 | 300,7 → 210,7 | 2 |
| Link direto até o visualizador | 10 → 15 | 359.093 → 362.145 | 309,2 → 317,3 | 2 |

O custo é adiado para quando há intenção de abrir o conteúdo. Até concluir o desbloqueio, o total de JavaScript único do Drive passou de 400.577 para 405.000 bytes gzip. A mediana após enviar a frase passou de 425,8 para 424,5 ms. O link direto custou mais 8,1 ms. No link protegido, colar e enviar a senha imediatamente elevou a espera após o envio de 61,5 para 120,4 ms, com a tela de senha disponível 90,0 ms antes. Com `NANIKA_ROUTE_INPUT_MS=200` entre a primeira digitação e o envio, a espera após o envio ficou em 62,8 ms. As medidas precedem apenas o reordenamento de um atributo HTML e dois testes extras de inicialização.

Passaram 1.697 testes Vitest em 108 arquivos e 14 cenários Playwright, incluindo foco e teclado, cache, recuperação e carregamento progressivo. A verificação final repetiu 116 testes de criptografia e compartilhamento, incluindo os dois novos. Passaram TypeScript, Steiger, Prettier, builds público e self-hosted e a verificação dos 44 arquivos JS públicos. ESLint terminou sem erros. Um aviso introduzido foi corrigido e os sete anteriores eram de arquivos fora desta etapa. A divisão adia o pacote grande de criptografia e o aviso de tamanho do Vite permanece.

### Firefox e o envio direto ao Google Drive

O teste controlado reproduziu uma falha após a leitura, cálculo de digest e cifragem do arquivo. O [protocolo de envio retomável do Drive](https://developers.google.com/workspace/drive/api/guides/manage-uploads#resumable) usa HTTP 308 para confirmar um prefixo. Com `redirect: 'error'`, o Firefox 157 devolveu um erro de rede mesmo sem `Location`, também na consulta de progresso. O Chromium 156 entregou o intervalo ao aplicativo. A falha pode afetar qualquer formato em uploads com múltiplas partes. O tamanho padrão de uma parte chega a 32 MiB no cliente. A seleção de arquivo usa `input[type=file]`.

Os PUT de envio, consulta, retomada e movimentação agora pedem `X-GUploader-No-308: yes`, como no [cliente Go do Google](https://chromium.googlesource.com/external/github.com/google/google-api-go-client/%2B/refs/tags/v0.191.0/internal/gensupport/resumable.go). O preflight OPTIONS anônimo do endpoint do Drive aceitou o cabeçalho. O cliente interpreta o código de confirmação em `X-HTTP-Status-Code-Override` e valida o intervalo mesmo quando a política CORS só expõe `Range`. O HTTP 308 original também é aceito quando o navegador o entrega. O cliente exige ID na confirmação final, bloqueia redirecionamentos e não envia cookies.

Com um MP4 sintético H.264/AAC de 44.095.556 bytes, 1080p60, 17 s e duas partes, o Firefox falhou antes e concluiu depois. O Chromium concluiu em ambas as versões. Nos dois navegadores, casos de sucesso incluíram intervalo visível sem o cabeçalho de substituição e falha após 1 MiB seguida de consulta e retomada. A verificação SHA-256 do arquivo decifrado conferiu em todos. O redirecionamento de teste recebeu zero requisições. Os 149 testes direcionados de transferência e movimentação passaram.

Repetição com MP4 de 116.896.593 bytes, acento e emoji no nome. O Firefox voltou a falhar no caminho antigo. Na versão corrigida, Firefox e Chromium concluíram quatro PUT com três confirmações intermediárias cada. Também concluíram com o cabeçalho de substituição oculto e na recuperação após a interrupção de 1 MiB, com uma consulta de progresso no último caso. Os seis arquivos recuperados passaram na comparação de conteúdo e nenhum navegador seguiu o redirecionamento de controle.

Para reproduzir em `frontend`, instalar os navegadores do Playwright e usar `npm run bench:google-upload -- firefox --compare` e `npm run bench:google-upload -- chromium --compare`. Sem `NANIKA_TEST_CAPTURE`, o ensaio usa um arquivo sintético de 34 MiB com tipo MP4 e conteúdo sem codec válido, para provar independência da miniatura. Para incluir a decodificação, definir a variável com o caminho de um MP4 sintético de mais de 32 até 128 MiB. Os testes usam o seletor, a preparação e o transporte do aplicativo, com sessão sintética e receptor HTTP local em outra origem. Rodaram em Linux ARM64. O fluxo Windows foi incluído no CI para a próxima execução. O vídeo privado, o Windows real e uma sessão autenticada do Google não foram usados.

### Firefox e espaço no IndexedDB

Os [testes do catálogo](../../frontend/e2e/drive-catalog-cache.spec.ts) passaram a usar um perfil temporário do Firefox com limite de 1 MiB. A [sessão CDP do Playwright](https://playwright.dev/docs/api/class-browsercontext#browser-context-new-cdp-session) usada no teste original é exclusiva do Chromium. O teste do Kasumi separa o bloqueio de versão do encerramento do identificador em cache. O Firefox entregava o evento de mudança de versão, mas o teste com dois identificadores ficava esperando o aviso de bloqueio.

O teste de cota adaptado encontrou uma falha independente do vídeo. Após um `QuotaExceededError` no Firefox 157, a consulta direta ao IndexedDB encontrou seis páginas novas e o manifesto antigo com limite de 1 MiB. A repetição sem liberar espaço podia publicar uma revisão incompleta com 2 MiB. Nas duas condições o catálogo anterior deixava de ser lido e o cliente precisava voltar à rede.

Para gravações de várias páginas, o cliente agora consulta a estimativa de cota por até 250 ms em segundo plano. A gravação só troca o manifesto após confirmar todas as páginas e só então retira as páginas antigas. A recuperação remove apenas as páginas da tentativa sob a mesma revisão, repete uma vez se conseguiu liberar outro catálogo e preserva o último manifesto válido mesmo com páginas soltas. A leitura continua conferindo hashes, conta, pasta, tamanho, tipo e IDs. Se o próprio navegador recusar a limpeza por falta de espaço, as páginas excedentes podem permanecer até uma nova tentativa com espaço disponível.

Os experimentos com 1, 2 e 4 MiB no Firefox preservaram o catálogo anterior. O teste com cota real e estimativa indisponível passou duas vezes em cada navegador. A suíte completa passou nos 18 cenários de cada navegador, isolando a API por execução. A execução conjunta anterior atingiu o limite de cinco logins por minuto da mesma origem. Outro ensaio do Chromium excedeu os cinco segundos para localizar o botão de desbloqueio após F5. A falha não voltou a ocorrer na suíte isolada nem nas quatro repetições adicionais do fluxo. O limite de login e o tempo de espera da asserção permanecem iguais. O workflow do Windows inclui agora os dois navegadores nos testes sem API de integração. Para executar a suíte com a API, usar `NANIKA_E2E_FIREFOX=1` com `--project=firefox` e uma instância de teste nova.

Comparação do `bench:catalog-delta` no Chromium com 100 mil arquivos. Três execuções por versão na ordem A, B, B, A, A, B. Medianas de gravação de 384,9 ms em ambas as versões, reabertura de 740,1 para 727,6 ms e alteração de um item em 8,7 ms nas duas. As seis reaberturas usaram uma requisição de 110 bytes. A amostra curta não distingue melhorias pequenas de oscilação do host. O teste por pasta usou uma requisição e 4.151 bytes para abrir a última pasta e 200 requisições e 40.578.129 bytes para percorrer a conta.

## 11. Imagens nativas e promoção

O [workflow](../../.github/workflows/release-docker.yml) passa a usar seis jobs em [runners nativos Linux](https://docs.github.com/en/actions/reference/runners/github-hosted-runners), três em AMD64 e três em ARM64. Backend, frontend público e frontend self-hosted têm caches separados por arquitetura. O código-fonte, a arquitetura da máquina, a imagem obtida pelo digest, os rótulos de compatibilidade e a inicialização precisam conferir antes da emissão do relatório. Uma falha preserva o diagnóstico dos outros jobs.

A [promoção](../../deploy/release_images.py) exige os seis relatórios da mesma revisão. Verifica novamente as imagens, faz uma [prévia da união pelo Buildx](https://docs.docker.com/reference/cli/docker/buildx/imagetools/create/) e compara as plataformas e [atestações](https://docs.docker.com/build/metadata/attestations/attestation-storage/) antes de alterar qualquer referência de release. A versão sem sufixo do frontend continua pública. O changelog continua intacto.

As tags anteriores ficam em `previous.json` no artefato `rollback-<tentativa>`. O script verifica o valor antes e após cada escrita e tenta restaurar os destinos anteriores em ordem inversa se detectar falha. Há uma janela entre consulta e escrita. Uma interrupção abrupta, publicação concorrente ou falha do registro pode exigir restauração manual. Uma tag recém-criada, sem valor anterior, fica para revisão. Apagar o digest poderia afetar outros nomes.

A [simulação de retenção](../../deploy/registry_retention.py) só consulta o registro. Percorre o inventário paginado, protege digests em uso, versões de retorno, itens recentes, plataformas, assinaturas e referências entre manifestos. Recusa inventário incompleto ou alterado. O relatório permite revisar versões sem referência conhecida. Clientes externos que usam somente um digest precisam ser considerados à parte. Instruções e limites no [guia de implantação](../../deploy/README.md#image-compatibility-and-promotion).

### Validação local

- Actionlint, ShellCheck e 96 testes Python passaram. Entre eles, 11 casos de promoção e cinco de retenção. Houve ensaios de falta do sexto relatório, rótulos divergentes, falha entre nomes de uma mesma imagem, atualização concorrente e recuperação. O Buildx real uniu índices AMD64 e ARM64 de um servidor local somente leitura com os quatro descritores esperados e zero operações de escrita.
- O laboratório só dispõe de CPU ARM64. As duas imagens de frontend serviram a rota do Drive, com Kasumi ausente no perfil público e presente no self-hosted. A inspeção dos dois artefatos OCI gerados pelo Buildx confirmou a plataforma, os rótulos e a referência à atestação real de cada imagem.
- A suíte integrada passou nos 18 testes do Chromium em 40,8 s, incluindo autenticação e revogação, restauração, alteração de link e troca da frase do cofre contra o servidor C++ e o PostgreSQL de teste. A suíte nativa passou em 25.641 asserções de 315 casos. A migração offline, inclusive restauração e recusa de base adulterada, passou novamente.
- Após a correção de cota, passaram 1.711 testes do frontend em 110 arquivos, TypeScript, Steiger e Prettier. ESLint passou com sete avisos existentes. A verificação do bundle público passou e ambos os frontends ARM64 voltaram a iniciar com os artefatos finais.
- GitHub Actions, execução nativa AMD64, GHCR, publicação e rollback remoto ficaram fora do ensaio local. Os tempos históricos de 51 min 44 s e 7 min 35 s da [auditoria inicial](optimization-review-0.1.0.md) pertencem aos workflows anteriores.

### Construção do backend ARM64

A [configuração CMake](../../backend/CMakeLists.txt) baixa somente a revisão fixada do OpenTelemetry e seu submódulo de protocolo. O [CMake documenta a limitação de GIT_SHALLOW com hash específico](https://cmake.org/cmake/help/v3.28/module/ExternalProject.html). O ensaio confirmou os mesmos commits `c7b64ec6` e `790608c4` antes e depois e uma segunda configuração local sem acesso do Git à rede. A [imagem](../../Dockerfile) compila o alvo do servidor com as bibliotecas necessárias, evitando a compilação dos executáveis de exemplo.

| Etapa no mesmo construtor Buildx | Anterior | Atual |
|---|---:|---:|
| Configuração | 178,3 s | 32,3 s |
| Compilação e link | 597,9 s | 467,5 s |
| Total destas etapas | 776,2 s | 499,8 s |

Redução de 35,6% em uma medição por perfil, com 1,6 CPU, limite de 8 GiB, dependências de sistema em cache e outras verificações no host. O primeiro acesso ao GitHub falhou por MTU da rede descartável. O comparativo começou após a correção na rede do laboratório. A imagem de referência e a final iniciaram em ARM64 com PostgreSQL 15 temporário, usuário 10001, configuração e esquema conferidos. O Buildx também gerou o índice OCI com a atestação do backend e os rótulos esperados.

## 12. Estabilidade com transferências e reprodução

**Aprovado no perfil de 5 minutos em 20/12/2026.** O [resultado agregado](mixed-soak-5m.json) cobre 302,19 s, incluindo o último ciclo. O perfil de 8 horas ficou pronto para [execução separada](../../tools/performance/README.md#mixed-transfer-and-playback-soak). A validação curta não comprova estabilidade por 8 horas.

Em 61 ciclos, o laboratório iniciou 122 envios ao Drive local e 61 ao Pubshare. Concluiu 97 e 46, respectivamente, e cancelou os outros 40. As 145 comparações de intervalos, incluindo o vídeo e o envio retomado após a falha, conferiram byte a byte. O Pubshare aceitou 11 repetições de bloco durante os ciclos. Em 21 aberturas do player Vue no Chromium, houve avanço de quadros antes e depois de cada salto e zero esperas inesperadas após o primeiro quadro.

| Operação | Amostras | p95 (ms) | p99 (ms) |
|---|---:|---:|---:|
| Enviar bloco ao Drive local | 122 | 18,88 | 26,80 |
| Enviar bloco ao Pubshare | 80 | 48,51 | 64,22 |
| Ler intervalo | 145 | 10,85 | 24,58 |
| Abrir a página até o primeiro quadro | 21 | 393,77 | 549,52 |
| Saltar até o novo quadro | 21 | 83,00 | 83,20 |

O bloqueio das conexões do PostgreSQL descartável provocou três respostas de erro esperadas. Após a liberação, seis consultas consecutivas tiveram sucesso em 48,77 ms no total. A reentrega do bloco já confirmado permitiu concluir e verificar o envio. O serviço de limpeza expirou uma reserva cuja última atividade foi retrodatada em três horas. O perfil de 8 horas aguarda a expiração natural.

Nas 21 amostras entre ciclos, os máximos foram 71,95 MiB de memória residente da API, 21,18 MiB de heap JavaScript e 31 descritores de arquivo. A coleta pode perder picos durante as requisições. Ao final, as cotas conferiram e havia zero reservas, conexões ocupadas, exclusões pendentes, temporários, blocos ausentes ou bytes órfãos.

O cenário usa armazenamento temporário em RAM, dados sintéticos, API local e vídeo H.264/AAC no Pubshare via Nginx. Não mede latência do Google Drive nem de discos físicos. Os 1.597 ciclos em 180 s da [medição anterior](evolution-validation.md#7-resiliência-e-recuperação) usavam outra carga. Aqui cada ciclo começa aproximadamente a cada cinco segundos e inclui navegação pelo navegador a cada três ciclos. Comparar as contagens como vazão induziria a erro.

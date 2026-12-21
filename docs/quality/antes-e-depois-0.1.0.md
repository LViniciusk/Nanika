# Nanika 0.1.0 · o que mudou nas 12 etapas

20 de dezembro de 2026 · Comparação com a [versão anterior da 0.1.0](https://github.com/LViniciusk/Nanika/commit/b0216d1cd868e32929b10c36d876212da0f1f818)

**O ganho mais perceptível aparece em pastas grandes.** Ao abrir o Pubshare, os primeiros arquivos já ficam disponíveis enquanto o resto chega. Ao voltar ao Drive, o navegador consegue conferir se o catálogo salvo continua válido com uma única chamada. Ao mover ou editar um arquivo, a interface reaproveita os itens que permaneceram iguais.

**As mudanças de integridade evitam perda de uploads.** Um envio lento que continua progredindo sobrevive à limpeza. Se a conexão cair depois de o servidor gravar um bloco, o cliente pode reenviá-lo. A confirmação exige os mesmos bytes, inclusive quando outra instância do servidor atende à repetição.

## Onde o usuário percebe a diferença

### 1. Continuar um envio ao Pubshare

**Antes** — A limpeza usava a idade do envio. Apagou um teste com 98 de 100 blocos, que havia recebido dados cinco segundos antes. Dois envios também podiam reservar o mesmo nome.

**Agora** — A reserva vence após duas horas **sem progresso**. A limpeza verifica novamente o estado sob trava. O nome fica reservado desde o início. Repetir um bloco com conteúdo diferente gera conflito. O servidor volta a tentar exclusões físicas que falharam.

**Na prática** — Os testes preservaram o envio ativo e o recém-concluído, recusaram duplicatas e recuperaram a fila após reinício. Cinco repetições terminaram sem resíduos. Uma pausa superior a duas horas ainda pode expirar.

### 2. Iniciar vários uploads ao mesmo tempo

**Antes** — O servidor somava os tamanhos de todos os arquivos mais de uma vez e podia pedir outra conexão enquanto segurava a primeira. Quem chegava depois esperava.

**Agora** — O banco reserva e libera o espaço junto com a alteração do item. Uma rotina confere o total. O fluxo funciona com uma conexão.

**Na prática** — Em 100 mil arquivos e 32 clientes, o ciclo de reserva, consulta e cancelamento caiu de **1.532 para 99 ms** em média. Foram 2.304 ciclos sem falha nas duas rodadas.

### 3. Editar um item no Meu Drive

**Antes** — Mesmo uma única alteração fazia o navegador recriar a representação da lista inteira.

**Agora** — A interface conserva os itens iguais e atualiza os que mudaram. Bloquear o cofre ou trocar de conta invalida a apresentação anterior.

**Na prática** — Com 100 mil arquivos, a mediana de uma mudança caiu de **353,3 para 10,2 ms**. Com o Drive desbloqueado, o p95 até o próximo quadro caiu de 463,8 para 64,1 ms.

### 4. Abrir e ordenar o Pubshare

**Antes** — A tela aguardava a árvore completa e repetia cálculos a cada comparação da ordenação.

**Agora** — A pasta aberta recebe prioridade. O restante chega em páginas, a seleção é preservada e a tela sinaliza a listagem parcial. A chave de ordenação é calculada uma vez por item.

**Na prática** — Com 10 mil arquivos, os primeiros itens na raiz ficaram disponíveis em **60,2 ms**, antes **1.118,4 ms**. Ordenar por tipo caiu de 35,3 para 12,8 ms. Baixar a árvore completa ainda levou cerca de 1,1 s.

### 5. Enviar um arquivo ao disco local

**Antes** — A cada bloco o navegador esperava a confirmação antes de enviar o próximo.

**Agora** — Depois do primeiro bloco, o cliente pode enviar dois blocos de 4 MiB em paralelo por arquivo. A fila respeita a reprodução de vídeo, a pausa e os blocos já confirmados.

**Na prática** — Um arquivo preparado de 64 MiB levou **1,38 s**, antes **2,09 s**. Redução de 34,1% com banda e latência simuladas. O Google Drive usa outro protocolo.

### 6. Abrir um cofre Kasumi e assistir a um vídeo

**Antes** — Para localizar poucos objetos, o servidor podia listar a raiz inteira. Um índice de vídeo dividido exigia leituras extras.

**Agora** — O servidor antecipa os caminhos de até 48 objetos relevantes. O player usa a posição indicada pelo MP4, mantém as seis leituras iniciais e reaproveita blocos cifrados verificados.

**Na prática** — Com 100 mil objetos simulados, as consultas de metadados caíram de **101 para 4** e as respostas de 15,39 MB para 7,3 kB. Em 34 reproduções comparativas não houve travamentos após o primeiro quadro. Disponível no perfil self-hosted.

### 7. Reabrir o Drive e entrar numa pasta

**Antes** — Ultrapassar 25 mil itens podia inutilizar o cache. Uma mudança pequena exigia regravar todo o catálogo.

**Agora** — O navegador guarda páginas de até 512 itens, regrava as alteradas e carrega primeiro a pasta atual. Busca global e operações recursivas ainda podem solicitar a conta inteira.

**Na prática** — Com 100 mil arquivos e cache válido, a reabertura caiu de **200 chamadas e 42,9 MB para uma chamada e 110 bytes** de resposta. A última pasta de uma conta de teste abriu com uma chamada de 4.151 bytes.

### 8. Sincronizar uma importação ou mover um lote

**Antes** — Mais de 500 mudanças podiam forçar a leitura da conta inteira. Mover 100 arquivos disparava 305 comandos SQL.

**Agora** — O cliente recebe páginas de alterações da mesma revisão e aplica o conjunto depois de validá-lo. O banco move os arquivos em lote e recusa conflitos entre pasta e arquivo.

**Na prática** — Em uma conta com 1 milhão de arquivos, sincronizar 10 mil mudanças caiu de **24,97 s para 538 ms** no servidor. Mover 100 arquivos caiu de **305 para 5 comandos**, com mediana de 330,8 para 16,8 ms em um cliente.

### 9. Gravar o mesmo bloco em servidores diferentes

**Antes** — Duas instâncias confirmavam versões diferentes do mesmo bloco. Em cinco de cinco disputas, o arquivo final continha os bytes do segundo escritor apesar da confirmação do primeiro.

**Agora** — A gravação protege o intervalo até a decisão do banco. Uma segunda instância confere o conteúdo confirmado. Blocos diferentes ainda podem avançar em paralelo no Linux.

**Na prática** — A segunda escrita divergente foi recusada. Passaram os testes de processo interrompido, resposta perdida, disco cheio e arquivo truncado. Com dois escritores, a proteção acrescentou cerca de 1,5 ms por 64 MiB na medição local padrão.

### 10. Buscar, navegar e abrir links

**Antes** — A busca recalculava a ordem de milhares de itens. As telas carregavam código antes de precisar dele. A seleção e as transferências podiam continuar após trocar de contexto.

**Agora** — A busca reutiliza a ordenação válida. Sessão, fila, seleção e miniaturas têm ciclos de vida separados. A tela de senha adia parte do código do visualizador.

**Na prática** — Buscar novamente 100 mil resultados caiu de **81,4 para 14,0 ms**. A tela de senha recebeu 84 kB de JavaScript comprimido, antes 359 kB, e apareceu 90 ms antes.

### 11. Publicar imagens Docker

**Antes** — A construção para duas arquiteturas era demorada e exigia conferir se as imagens publicadas correspondiam às testadas.

**Agora** — O processo compila e inicia backend e os dois perfis de frontend em AMD64 e ARM64. Confere a revisão e os identificadores das seis imagens antes de atualizar as tags. Registra os destinos anteriores para reversão.

**Na prática** — Em ARM64, configurar e compilar o backend caiu de **776,2 para 499,8 s** no mesmo construtor. Essa medição cobre duas fases locais. A duração do fluxo completo varia com os executores do GitHub.

### 12. Detectar regressões durante o uso

**Antes** — O teste anterior exercitava transferências durante 180 s. Faltava combinar isso com vídeo, cancelamento, expiração e indisponibilidade do banco.

**Agora** — O novo teste usa PostgreSQL, API, Nginx e Chromium isolados. Confere os bytes lidos, os quadros após saltos e a correspondência entre banco, arquivos e cota.

**Na prática** — Em **5 minutos**, 61 ciclos concluíram 143 envios, cancelaram 40 e verificaram 145 intervalos. Houve 21 reproduções sem travar. Depois da falha simulada, seis consultas consecutivas passaram em 48,77 ms. Ao fim, zero arquivos órfãos ou ausentes e nenhuma reserva pendente.

## Correções adicionais no Firefox

- **Envio de vídeos ao Google Drive.** A leitura e a cifragem do arquivo já tinham terminado quando o Firefox tratava a confirmação intermediária HTTP 308 como erro de rede. O cliente passou a solicitar a confirmação de progresso sem redirecionamento e a validar o intervalo recebido. Com um receptor local, os testes de 44 MB e 117 MB falharam no caminho anterior e passaram após a correção, inclusive com interrupção e retomada. O conteúdo recuperado conferiu. A gravação original do Win+G e a conta Google do relato ficaram fora desse ensaio.
- **Espaço insuficiente no navegador.** Uma gravação incompleta no IndexedDB podia invalidar o catálogo anterior. O cliente passou a preservar a revisão válida quando falta espaço. A recuperação foi verificada com cotas de 1, 2 e 4 MiB.

## O que ainda custa tempo

- A primeira abertura de um catálogo grande continua cara. Com 100 mil arquivos e rede sem latência, validar o cache local levou **720,5 ms** contra **597,3 ms** antes, mesmo economizando quase 43 MB de tráfego. Quem abre uma pasta pequena pode evitar esse processamento integral.
- A rede ainda determina a espera por um vídeo sem cache. No cenário limitado, com uma interrupção simulada de 10 s, o primeiro quadro levou **20,38 s**. No cenário local com índice dividido e upload, a busca no vídeo passou de 175 para 222 ms.
- O código adiado no link protegido precisa carregar ao abrir o conteúdo. Colar a senha e enviar imediatamente aumentou a espera após o clique de 61,5 para 120,4 ms. O link direto levou mais 8,1 ms na mediana.
- Os cinco minutos usaram uma reserva com horário retrodatado e três erros HTTP intencionais durante a interrupção do banco. O [perfil de oito horas](../../tools/performance/README.md#mixed-transfer-and-playback-soak) ficou preparado. A estabilidade por esse período continua sem medição.

## Como ler e reproduzir

Os valores comparam cada etapa com o estado anterior àquela mudança. A maior parte dos tempos usa medianas. O p95 indica o tempo que inclui 95% das amostras. As medições de SQL, navegador e transferências simuladas isolam custos diferentes. Somá-las não prevê o tempo de uma operação em produção.

- [Auditoria inicial](optimization-review-0.1.0.md) e [métodos, amostras e resultados por etapa](catalog-remediation.md)
- [Resultado completo do teste de cinco minutos](mixed-soak-5m.json)
- [Atualização do catálogo das instalações existentes](../operations/catalog-update.md). A versão permanece 0.1.0 e o esquema continua em v1. A assinatura mudou e exige uma migração offline para quem usava a compilação anterior.

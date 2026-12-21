# Auditoria de Heurísticas de Usabilidade (Nielsen) — Nanika 0.1.0

21 de dezembro de 2026 · Auditoria prática das telas do `frontend/` (`v0.1.0`) baseada nas 10 Heurísticas de Usabilidade de Jakob Nielsen.

Este documento registra o que já está coberto no código atual, lacunas concretas encontradas para evolução contínua de UX e um checklist reutilizável antes de novas telas ou releases.

---

## 1. Visibilidade do status do sistema

- **Já coberto:**
  - `TransferPanel.vue` exibe contagem de transferências ativas, barra de progresso por item e estado detalhado das movimentações (`Preparando`, `Transferindo`, `Pausado`, `Validando destino`, `Finalizando`, `Limpeza pendente`, `Concluído`, `Cancelado`, `Falhou`).
  - `PubsharePage.vue` sinaliza carregamento progressivo de pastas profundas (`Carregando item compartilhado…`, `Carregando outras pastas…` em `.catalog-progress`) antes mesmo de terminar a árvore completa.
  - `SharedFilePage.vue` e `LoginPage.vue` usam `role="status"` / `aria-busy="true"` e desabilitam botões com rótulo ativo (`Entrando...`, `Processando...`, `Verificando...`).
- **Oportunidades (P1/P2):**
  - **P2 · `VaultHomePage.vue`:** manter coerência entre feedback de carregamento incremental e estados vazios quando operações longas de sincronização de catálogo estiverem em andamento.
  - **P2 · `SharedFilePage.vue`:** exibir estimativa de progresso consistente durante downloads grandes descriptografados no navegador (`downloadProgress`), evitando sensação de travamento em arquivos acima de dezenas de MiB.

## 2. Correspondência entre o sistema e o mundo real

- **Já coberto:**
  - Toda a interface usa termos diretos de gerenciador de arquivos (`Meu Drive`, `Este computador`, `Lixeira`, `Compartilhados`, `Pubshare`) e formatos legíveis (`formatBytes`).
  - Mensagens de falha em upload de pasta (`VaultHomePage.vue` e `PubsharePage.vue`) explicam em português claro por que o navegador bloqueia pastas vazias ou links simbólicos (symlinks).
- **Oportunidades (P3):**
  - **P3 · `NotFoundPage.vue`:** a variante `Fail-Closed • R1` ainda exibe terminologia interna técnica (`Rodada R1`, `Auth/Cofre/Drive`); quando acessada por usuário final (por exemplo, rota de módulo desativado como `Pubshare`), simplificar a cópia para linguagem voltada ao usuário (`Funcionalidade desativada ou indisponível`).

## 3. Controle e liberdade do usuário

- **Já coberto:**
  - `VaultHomePage.vue` oferece toast com desfazer após mover para a lixeira (`.trash-undo-toast` com atalho `Ctrl+Z` / `Cmd+Z`).
  - `TransferPanel.vue` permite pausar, retomar e cancelar transferências/movimentações individuais ou em grupo, com proteção contra fechar o painel enquanto há jobs em execução.
  - Modais utilizam `useDialogFocus` com retorno de foco para o elemento de origem e fechamento via `Escape`.
- **Oportunidades (P1):**
  - **P1 · Proteção ao fechar aba com transferências ativas:** garantir alerta/confirmação consistente de saída (`beforeunload`) sempre que houver uploads ou movimentações em andamento no Drive ou Pubshare, evitando perda silenciosa de progresso em fechamento acidental de aba.

## 4. Consistência e padrões

- **Já coberto:**
  - Padrão desktop consistente em `DriveShell.vue` (toolbar, Command Palette, seleção múltipla com teclado, `Shift + F10` para menu de contexto, atalhos globais).
  - Regras `role="dialog"`, `aria-modal="true"` e botões de fechamento consistentes nos diálogos do Drive e Pubshare.
- **Oportunidades (P1/P2):**
  - **P1 · Paridade de menu de contexto e ações entre modos:** garantir que visualizações irmãs (`Este computador`, discos conectados, `Pubshare`, `Kasumi`) sigam exatamente as mesmas convenções de botão direito/vazio de pasta e atalhos já existentes no `Meu Drive`.
  - **P2 · `LoginPage.vue` e `SharedFilePage.vue`:** enquanto `LoginPage` usa `<form>` com ícones e feedback visual no botão, `SharedFilePage.vue` ainda usa placeholder sem `<label>` visível; padronizar rótulos visíveis nos formulários de entrada.

## 5. Prevenção de erros

- **Já coberto:**
  - `VaultSetupPage.vue` e `VaultHomePage.vue` validam igualdade e tamanho mínimo da Frase de Segurança antes de submeter e avisam explicitamente que a frase não é recuperável pelo servidor, gerando o download automático de `nanika-recovery.txt` com fallback de nova tentativa (`retryRecovery`) caso o download falhe.
  - Ações destrutivas (esvaziar lixeira, exclusão permanente em lote, desvincular conta Google Drive) exigem modal explícito de confirmação.
  - `SharedFilePage.vue` limpa o fragmento `#chave` da URL (`window.history.replaceState`) logo após capturar a FDK na sessão, reduzindo risco de vazamento ao copiar a URL da barra.
- **Oportunidades (P2):**
  - **P2 · `LoginPage.vue`:** no cadastro (`view === 'register'`), exibir critérios de senha/usuário antes do envio para evitar ida desnecessária ao backend.

## 6. Reconhecimento em vez de memorização

- **Já coberto:**
  - `DriveShell.vue` traz diálogo dedicado de atalhos (`Atalhos de teclado`) e `CommandPalette.vue` lista ações com o respectivo atalho ao lado (`Ctrl+Shift+N`, `Ctrl+U`, `Ctrl+Shift+U`).
  - Breadcrumbs preservam o contexto de pasta atual mesmo em subpastas profundas.
- **Oportunidades (P2):**
  - **P2 · Formulários (`LoginPage.vue`, `SharedFilePage.vue`):** substituir campos que dependem apenas de `placeholder` por `<label>` persistente ou *floating label*, para que o usuário não perca o contexto do campo depois de começar a digitar (ou usar autofill).

## 7. Flexibilidade e eficiência de uso

- **Já coberto:**
  - Navegação completa para usuários avançados via teclado e Command Palette (`Ctrl+Z` desfazer lixeira, `Shift+F10` menu de contexto, atalhos de mídia `Space`, `ArrowLeft`/`ArrowRight`, `M` no `MediaViewer` e `AudioViewerPane`).
  - Upload concorrente otimizado e carregamento progressivo do Pubshare com preservação da seleção em tempo real.
- **Oportunidades (P3):**
  - **P3 · `CommandPalette.vue` e busca:** manter histórico recente de pastas ou ações frequentes em memória de sessão para acelerar alternância entre cofres/pastas grandes.

## 8. Estética e design minimalista

- **Já coberto:**
  - Tela de login (`LoginPage.vue`), senha de compartilhamento (`SharedFilePage.vue`) e setup do cofre (`VaultSetupPage.vue`) mantêm foco direto na tarefa primária sem ruído visual.
  - Code-splitting isola visualizadores pesados (`MediaViewer`, PDF, ZIP, FFmpeg) da carga inicial.
- **Oportunidades (P3):**
  - **P3 · Modais de erro/alerta:** revisar textos técnicos eventuais (como códigos internos ou rótulos de fase) para manter apenas a informação acionável visível por padrão.

## 9. Ajudar usuários a reconhecer, diagnosticar e recuperar-se de erros

- **Já coberto:**
  - `LoginPage.vue`, `VaultSetupPage.vue`, `PubsharePage.vue`, `SharedFilePage.vue` e `TransferPanel.vue` expõem banners com `role="alert"` em falhas de credencial, senha incorreta de link, falha de rede/download e erro ao limpar transferências.
  - `SharedFilePage.vue` inclui botão `Tentar Novamente` (`fetchMetadata`) quando a carga inicial falha.
  - `VaultHomePage.vue` informa claramente quando o logout local ocorre sem confirmação remota do servidor.
- **Oportunidades (P2):**
  - **P2 · Ação de recuperação uniforme:** garantir que erros transientes em listagens/download ofereçam botão de tentativa direta no próprio banner em vez de exigir `F5` manual.

## 10. Ajuda e documentação

- **Já coberto:**
  - Diálogo `Atalhos de teclado` dentro do `DriveShell.vue` acessível via menu e comando `ajuda` na `CommandPalette`.
  - Explicação clara sobre a arquitetura Zero-Knowledge e o papel da Frase de Segurança em `VaultSetupPage.vue`.
- **Oportunidades (P2):**
  - **P2 · Recuperação offline e links protegidos:** incluir um breve resumo ou link direto dentro das configurações do cofre explicando como usar o arquivo de recuperação (`nanika-recovery.txt`) sem depender do servidor.

---

## Checklist rápido pré-release (telas novas ou alteradas)

1. Toda ação assíncrona exibe indicador visual e evita duplo envio enquanto `loading === true`?
2. Estados vazios e falhas de rede têm mensagem em português claro para o usuário final e botão de recuperação quando aplicável?
3. Ações destrutivas exigem confirmação ou oferecem desfazer (`Ctrl+Z`/toast)?
4. Inputs têm `<label>` acessível (ou `aria-label` quando inevitável), mensagens de erro usam `role="alert"` e modais usam `useDialogFocus`?
5. A rota passou sem violações `critical`/`serious` em `npx playwright test e2e/a11y-smoke.spec.ts` e manteve `npm run verify:bundle-budget` e `npm run lint:fsd` verdes?

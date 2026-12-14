# Seal Print Hub | Plano de trabalho até a bancada

**Passagem para a sessão coordenadora • 14 de dezembro de 2026**

**Situação.** O Neon entregou os cinco ajustes. Na cópia local, a conferência de código e a execução independente de `npm run check` confirmaram 323 testes aprovados. A [tabela de evidências](#resultado-neon) separa o que foi repetido no PC do que consta no relatório do navegador. A revisão do diff ainda tem limites. A bancada continua pendente.

Há mais de um mês de trabalho no PC antes de Thiago ter acesso ao Raspberry Pi e às impressoras. A prioridade para esse período é colocar a interface escolhida em uso cedo, com simuladores, e aproveitar as semanas seguintes para corrigir dificuldades reais de operação, reduzir o custo de mudar o código e testar falhas que hoje exigem uma investigação manual.

**Decisão recomendada.** Preservar a estrutura que já funciona. Antes dos perfis de instalação, mapear as três decisões da [seção 5](#base) e os cenários que dependem delas. Antecipar o redesign real após a aprovação dos mocks. Usar as dificuldades observadas para escolher as refatorações. Não há autorização de mudança no núcleo, instalação de dependências ou publicação neste roteiro.

## Como usar esta passagem

Antes de usar uma ficha, conferir a [rodada ativa](central-de-planejamento.md#rodada-ativa). A central abre [uma conversa por rodada](central-de-planejamento.md#uma-conversa-por-rodada) e mantém as decisões do produto. A sessão da rodada recebe os relatórios e conduz as verificações.

| Se a sessão precisa de… | Ler primeiro |
|---|---|
| Uma instrução curta para retomar | [Mensagem para a central](#inicio) |
| Ordem das próximas entregas e responsáveis | [Sequência combinada](#sequencia) |
| Conferir a entrega do Neon | [O que já foi verificado](#fila) e [aceite dos cinco ajustes](#cinco) |
| Decidir quanto refatorar | [Diagnóstico da base](#base) e [método de refatoração](#metodo) |
| Planejar perfis, mocks e implementação real | [Trabalho visual](#visual) |
| Avaliar confiança e preparação para o Pi | [Testes de regressão](#testes), [carga e duração](#carga) e [limites da simulação](#bancada) |
| Organizar o mês e o trabalho entre agentes | [Calendário indicativo](#calendario) e [forma de entrega](#trabalho) |
| Revisar as instruções sem perder decisões antigas | [Mapa dos documentos](#documentos) e [propostas para o AGENTS.md](#agentes) |
| Encaminhar uma tarefa ou registrar um retorno | [Fichas para as próximas sessões](#fichas) |

<a id="inicio"></a>

## 1. Mensagem para a central

```text
Retome a coordenação do Seal Print Hub. Leia AGENTS.md, o início de docs/STATUS.md, a seção ativa de docs/PHASES.md e docs/plans/roteiro-antes-da-bancada.md, seções 1 a 5. As prioridades originais estão em docs/plans/central-de-planejamento.md.

Q1 a Q4 existem localmente e os cinco ajustes do Neon passaram na suíte de 323 testes. Confira se a sua cópia inclui os arquivos novos. Leia a tabela de evidências na seção 4. Mantenha separados o teste automatizado, a verificação do Neon no Chrome e a validação física. Não peça outra implementação de Q1.

Proponha a próxima entrega curta. Primeiro mapeie a ordem da fila, o resultado de uma partida e a atualidade das leituras. Registre o que já funciona, a menor melhoria comprovável e o que pode esperar. Depois dos perfis Seal e LAPIN, quero avaliar dois mocks e usar a interface real ainda no PC. Evite reabrir a auditoria geral. Não altere o núcleo nem publique nada com esta passagem.
```

### Decisões e limites

- **Direção escolhida.** Preservar uma base de código para as duas instalações. Antecipar o trabalho visual, incluindo a implementação nas telas reais. Usar o período restante para observar o produto em uso e melhorar a engenharia.
- **Entrega recebida.** M02, A06, M06, A02 e A03 estão na cópia de trabalho. A verificação dos cenários automatizados passou. Para avançar, identificar se há alguma lacuna de comportamento que bloqueie os perfis. O aceite físico é posterior.
- **Aprovações em aberto.** Cor principal do Seal, composição dos dois mocks, desenho de cada mudança no núcleo, eventual dependência de navegador e convenções novas que ultrapassem as regras atuais.
- **Estimativas.** A distribuição por semanas, os tamanhos da simulação e o desenho dos contratos são propostas para avaliação. Não há prazo de compra do equipamento nem meta de desempenho do Pi confirmados aqui.
- **Canal de trabalho.** Preparar instruções curtas para Thiago encaminhar ao Neon manualmente. Despachar tarefas pela CLI do Antigravity ou controlar a tela exige novo pedido.

<a id="sequencia"></a>

## 2. Sequência combinada para o período sem equipamento

A ordem muda em relação à proposta inicial de deixar o design para o fim. O diagnóstico técnico vem cedo para identificar restrições que afetam as telas. A reforma ampla do frontend espera o desenho aprovado, evitando reorganizar componentes que podem desaparecer ou ganhar outra responsabilidade.

| Ordem | Responsável proposto | Entrega | Como decidir o avanço |
|---|---|---|---|
| 1 | Neon implementou. Astra conferiu os testes e os pontos centrais | Cinco ajustes de fila e telemetria | Consultar os resultados da seção 4. Para ampliar a prova, repetir apenas os fluxos que ainda dependem do relatório de navegador ou de equipamento. |
| 2 | Astra | Diagnóstico arquitetural dirigido | Mostrar os caminhos em que regras divergem, o custo de mudança e uma sequência curta de intervenções. Separar o que condiciona a interface do que pode esperar. |
| 3 | Neon | Perfis Seal e LAPIN por instalação | Comprovar os dois perfis, a identidade inicial, a ausência de material institucional no Seal e o crédito comum. |
| 4 | Astra e Thiago | Dois mocks navegáveis | Primeiro escolher a direção no painel. Depois avaliar as outras telas. Registrar cor, telas aprovadas e pendências antes da implementação. |
| 5 | Astra | Redesign no aplicativo real | Começar por barra e painel. Integrar as outras telas em entregas menores. Preservar a fila, as permissões e os estados de erro. |
| 6 | Neon | Verificação funcional e visual independente | Comparar os dois perfis com os mocks, repetir os fluxos e medir as telas no navegador. Thiago usa a versão no PC. |
| 7 | Astra e Neon, com um responsável por área | Refatoração de maior alcance | Cada mudança resolve uma dificuldade demonstrada. Registrar o teste que protege o comportamento anterior e conferir os demais consumidores. |
| 8 | Ambos, por tarefa | Automação ampliada das regressões | Os fluxos críticos passam a rodar de forma repetível. Medir o tempo de execução e decidir o que entra em cada verificação. |
| 9 | Ambos, por tarefa | Simulações de carga, falhas e duração | Produzir medições comparáveis, falhas reproduzíveis e limites claros do que foi demonstrado no PC. |
| 10 | Central e Thiago | Escolha de funcionalidades e preparação da bancada | Selecionar a próxima necessidade do laboratório. Levar as incertezas de hardware para as fases físicas. |

**Os testes acompanham cada entrega desde a primeira alteração.** A etapa 8 amplia a automação. Por exemplo, o teste que preserva a ordem de um disparo já pertence à etapa 1. A repetição automática desse fluxo nas quatro resoluções e nos dois perfis pode entrar depois.

A atualização documental de 14/12 já conecta o estado local, as fases, o plano da fila e a central. O inventário da seção 13 registra as demais áreas. Para manter um plano útil, conferir as instruções de retomada de cada área quando o trabalho correspondente mudar.

<a id="fila"></a>

## 3. O que já foi verificado na fila

### 3.1 Quatro momentos diferentes na mesma branch

| Momento | Evidência disponível | Leitura correta |
|---|---|---|
| Antes da entrega da fila | [Passagem do Astra](handoff-astra-2026-12-13.md) e commit `41b1330` | A especificação e o protótipo B já existiam. A avaliação daquele momento não abrangia uma fila funcional. |
| Primeira implementação local | `main` em `11314cf`, 57 arquivos rastreados modificados, 5.189 inserções e 615 remoções, mais 11 arquivos novos em `apps/` e `packages/`. A revisão registrou 296 testes aprovados. | O diff incluía dez arquivos já modificados antes dessa entrega. A revisão encontrou seis problemas de gravidade alta e sete de gravidade média. |
| Depois da primeira rodada de correções do Neon | Mesmo HEAD, 64 arquivos rastreados modificados, 6.504 inserções e 667 remoções. Continuavam os 11 arquivos novos de implementação e testes. | A revisão independente confirmou 310 testes aprovados. Oito dos 13 pontos foram aceitos em simulação e cinco tiveram reproduções adicionais. |
| Entrega dos cinco ajustes em 14/12 | Antes da atualização destes documentos, `main` em `11314cf` tinha 66 arquivos rastreados modificados, 9.460 inserções e 679 remoções. Continuavam os 11 novos arquivos de fila fora do índice. | O diff acumulado confere com o relatório recebido. A suíte passou com 323 testes. Esses números incluem trabalho de outras sessões. O commit sozinho não contém a entrega. |

O mesmo hash identificou várias cópias locais diferentes. A central precisa conferir o conteúdo da pasta, inclusive arquivos novos. Guardar o resultado destes comandos junto ao próximo relatório, sem incluir dados de configuração ou identificadores de sessão.

```powershell
git status --short --branch
git rev-parse --short HEAD
git diff --stat
git diff --cached --stat
git ls-files --others --exclude-standard -- apps packages docs/plans
git diff --check
```

Na conferência de 14/12, a cópia local tinha a [migração 005](../../apps/hub/src/db/migrations/005_print_queue.ts), o [repositório](../../apps/hub/src/db/queue.repo.ts), as [rotas](../../apps/hub/src/routes/queue.routes.ts), o [serviço](../../apps/hub/src/services/queue.service.ts), o [armazenamento de prévias](../../apps/hub/src/storage/staged-upload.store.ts), os testes de [API](../../apps/hub/test/api/print-queue.test.ts) e [política](../../apps/hub/test/core/queue-policy.test.ts), a [gaveta](../../apps/web/src/components/QueueDrawer.tsx), as [funções de apresentação](../../apps/web/src/core/queue-view-model.ts), o [CSS](../../apps/web/src/styles/queue.css) e o [contrato da fila](../../packages/shared/src/types/queue.ts) fora do índice do Git. Conferir se todos acompanham uma futura entrega. O catálogo e vários planos também existiam apenas na pasta local.

### 3.2 O que preservar

A fila usa itens persistentes em `print_queue` e registra a tentativa de impressão em `jobs`. Uma peça pode seguir para qualquer impressora compatível do modelo ou ficar presa a uma máquina específica. A fila respeita a ordem escolhida, aceita promoção e urgência, permite pular com motivo e pausar por impressora. Reordenar preserva a identidade das cópias e suas notas. O fluxo de mesa permite apenas confirmar ou confirmar e iniciar a próxima peça. Retomar a fila não inicia uma impressão por conta própria.

O envio começa pelo arquivo. Uma análise serve a vários destinos. Quando a prévia é aceita, a confirmação usa JSON. O servidor ainda confere o arquivo e o perfil atual para o disparo. A deduplicação por SHA-256 evita armazenar cópias permanentes iguais. Cada recebimento multipart continua escrevendo temporariamente em disco. Essa diferença importa para medir a atividade do microSD.

Os [valores padrão da configuração](../../apps/hub/src/config.ts) observados foram 900 segundos para a prévia, três prévias por usuário, 16 globais, 512 MiB de conteúdo único e 14 dias de expiração da fila. A cota opcional de armazenamento da fila vem desativada. O limite por usuário acomoda abas simultâneas. A quantidade e os bytes globais limitam o conjunto de prévias. O custo de escrita, a duração da análise e a concorrência suportada pelo Pi ainda precisam de medição.

### 3.3 Oito pontos aceitos na segunda conferência

| ID | Evidência da revisão independente | O que um trabalho futuro deve preservar |
|---|---|---|
| A01 | Telemetria recebida 9 e 15 ms depois do vencimento levou o painel a zero prontas e retirou a partida. | A tela vence sozinha, inclusive quando uma atualização substitui o temporizador. |
| A04 | Uma K1 com mesa de 100 × 100 mm deixou de receber a peça de 140 mm. A peça de 80 mm seguinte apareceu como próxima. | A escolha usa limites do perfil, inclusive quando o nome do modelo coincide. A verificação final do arquivo continua necessária. |
| A05 | Em 320 × 568, A+ de 110%, duas K1, avisos e seleção ativa, o gesto de rolagem trouxe o botão e o primeiro item para a área útil. | Cabeçalho compacto, seleção alcançável e acesso ao final da lista. A posição inicial varia com nomes e quantidade de avisos. |
| M01 | Quatro rodadas com cota de 1 MiB aceitaram um envio e recusaram o outro com `409 QUEUE_STORAGE_LIMIT_EXCEEDED`. | Corrigir a menção a 413 no relatório anterior. Manter a verificação de bytes únicos junto com a inclusão, sem varredura síncrona de disco dentro da transação. |
| M03 | Com SQLite persistido em diretório temporário, o reinício preservou o item ativo e o arquivo do trabalho recente. A prévia órfã sumiu e o identificador expirou. | Diferenciar retenção do histórico e retenção do arquivo. Um trabalho antigo fora da proteção manteve seu registro após limpeza agressiva, com `409 QUEUE_FILE_MISSING` ao tentar reenviar. |
| M04 | Com relógio do cliente adiantado em uma hora, às 23h19 uma peça de 45 minutos indicou término no dia seguinte às 00h04. | Usar o instante de recebimento da estimativa e o fuso do cliente. |
| M05 | O Chrome mostrou “Sem previsão de término” no topo e “Agora” no início de uma peça sem duração em máquina ociosa. | Distinguir duração ausente, espera por peça sem previsão e pausa real. |
| M07 | Com cota temporária de 1 MiB, um arquivo de cerca de 1,1 MB exibiu o aviso antes do segundo multipart. O pequeno seguiu por JSON. | Distinguir falta de capacidade já na análise e expiração posterior com `409 STAGED_UPLOAD_EXPIRED`. Uma falha ambígua de partida nunca justifica novo envio automático. |

O [histórico de testes da fila](../../apps/hub/test/api/print-queue.test.ts) e os [testes web](../../apps/web/test/web-core.test.ts) são pontos de partida para conferir os resultados. Na rodada dos 310, o total se dividiu em 10 de contratos, 54 de G-code, 64 do daemon, 159 do Hub e 23 da web. O comando completo terminou com código de saída zero e o npm audit informou zero vulnerabilidades. A execução completa exigiu acesso ao Git Bash dos testes de implantação e à rede para a consulta do npm.

Os 14 testes adicionais na passagem de 296 para 310 não correspondem a 14 provas independentes de interface. Um mesmo teste cobre vários IDs. A05 dependeu do navegador. A afirmação de que todos os casos falharam na versão anterior veio do Neon. O Astra reproduziu os sintomas e verificou a nova versão, sem reconstruir cada estado intermediário da árvore local.

<a id="cinco"></a>

## 4. Os cinco ajustes do Neon e como verificá-los

Os exemplos desta seção descrevem reproduções feitas **antes** da última rodada. A [tabela de resultados](#resultado-neon) registra a situação após as correções. Para repetir os cenários, conferir a mesma versão. Usar Hub temporário em loopback, contas fictícias, impressoras simuladas, arquivos sintéticos e um diretório próprio para cada execução. Para reinícios, manter o mesmo banco temporário entre as duas instâncias. Para os outros casos, SQLite em memória é suficiente.

### M02. Resposta inconclusiva do Moonraker após o envio

**Gravidade alta.** O servidor simulado recebeu o arquivo inteiro e devolveu HTTP 503. Com “Service Unavailable”, “upstream disconnect before response” ou corpo nulo, o adaptador interpretou o resultado como indisponibilidade anterior ao início. Nas duas respostas com texto genérico, a fila ofereceu a peça à segunda K1 e um novo clique iniciou o mesmo item. Com “Klippy request timed out”, a peça continuou fora da fila. O ensaio provou a possibilidade de despachar o mesmo item outra vez. Não houve duas impressões físicas observadas nem partida automática.

Outra reprodução recebeu `201` com apenas `print_queued: true`, `201` com objeto vazio e `204` sem corpo. Os três casos produziram um trabalho em `printing` sem confirmação positiva de início. São respostas simuladas incompletas. A [especificação de upload do Moonraker](https://moonraker.readthedocs.io/en/latest/external_api/file_manager/#file-upload) distingue início e inclusão na fila remota.

| Resultado comunicado | Comportamento a conferir |
|---|---|
| Início confirmado para o trabalho correto | Acompanhar o trabalho e preservar um eventual estado terminal que chegue antes da resposta HTTP. |
| Recusa comprovadamente anterior ao disparo | Devolver a peça à posição original. Preservar os casos válidos já cobertos pelos testes. |
| Trabalho aceito na fila remota | Informar o operador e manter o item fora da fila local. Não exibir impressão ativa sem confirmação. |
| Resposta incompleta, perda de conexão ou erro ambíguo depois do envio | Manter o item associado à tentativa, exigir conferência humana e impedir que outra máquina o receba como próximo. |

Testar com duas máquinas prontas e conferir a fila, o trabalho, o estado da mesa, a auditoria e a mensagem exibida. Repetir um caso determinístico para evitar que a correção passe a descartar peças recusadas antes do envio. O texto de um erro genérico, sozinho, não estabelece o que a impressora fez.

Referências na versão revisada • [adaptador Moonraker](../../apps/hub/src/adapters/moonraker.adapter.ts#L584), [transporte HTTP](../../apps/hub/src/adapters/moonraker-http.ts#L481), [disparo](../../apps/hub/src/services/print.service.ts#L734) e [teste de integração](../../apps/hub/test/api/print-queue.test.ts#L1304).

### A06. Ordem alterada enquanto o painel usa uma fila antiga

**Gravidade alta.** A gaveta já distinguia falha inicial, lista vazia e último estado conhecido. O cartão do painel continuava permitindo uma partida com informações antigas.

1. Confirmar a mesa e enfileirar `primeira.gcode` de 45 minutos e `prioritaria.gcode` de 12 minutos, com conteúdo diferente.
2. Abrir o painel como administrador. Fazer as atualizações de `GET /api/queue` retornarem 500, mantendo as ações e a conexão de eventos disponíveis.
3. Promover a segunda peça em outra aba. Conferir no servidor que ela é a próxima elegível.
4. Na versão anterior, o cartão ainda oferecia a primeira peça. Ao clicar em “Iniciar próximo”, o servidor iniciou a primeira e deixou a prioritária aguardando.

**Aceite.** A ação “Iniciar próximo” deve conferir dentro da transação se o identificador solicitado continua sendo o próximo elegível para aquela máquina. Isso vale para membro, administrador e administrador mestre. Se a ordem mudou, recusar a solicitação antiga, atualizar o painel e pedir nova escolha. Iniciar automaticamente a nova cabeça também contrariaria a confirmação dada para a peça anterior.

Preservar a promoção explícita do administrador, a exceção autorizada de envio direto e a opção de apenas confirmar a mesa. Conferir painel, detalhe, gaveta e modal. Repetir a mudança de ordem enquanto a preparação do arquivo está em andamento. Testar a recuperação após o 500 e uma partida normal depois da atualização.

Referências • [regra de ordem no serviço](../../apps/hub/src/services/print.service.ts#L1329), [cartão](../../apps/web/src/components/PrinterCard.tsx#L58), [gaveta](../../apps/web/src/components/QueueDrawer.tsx), [detalhe](../../apps/web/src/pages/PrinterDetailPage.tsx) e [modal de mesa](../../apps/web/src/components/BedConfirmModal.tsx).

### M06. Uma fila antiga prevalece sobre análise mais recente

**Gravidade média.** Com a lista inicialmente vazia e as atualizações seguintes em 500, a análise de uma nova cópia informou um item à frente e duplicata na posição 1. A tela mostrou “Pronta” e omitiu o aviso. No sentido inverso, após remover uma peça pulada, a análise deixou de indicar duplicata e a tela manteve o aviso antigo.

**Aceite.** Verificar os dois sentidos. Conferir o contador, a disponibilidade no seletor, o modo de envio e o texto da duplicata. Um resultado recente da análise deve prevalecer sobre uma lista comprovadamente antiga. Depois da recuperação, uma alteração mais nova da fila deve prevalecer sobre a análise. Repetir com item pulado, troca rápida de arquivo e reinício do Hub. Comparar sequências somente quando pertencem à mesma inicialização. Uma resposta recebida por último pode ter sido calculada antes.

Referências • [contexto do Hub](../../apps/web/src/context/HubContext.tsx), [análise na tela Enviar](../../apps/web/src/pages/UploadPage.tsx), [duplicidade](../../apps/web/src/core/queue-view-model.ts), [seletor](../../apps/web/src/pages/upload/upload-view-model.ts) e [relatório do arquivo](../../apps/web/src/pages/upload/ValidationReportCard.tsx).

### A02. Uma conexão Marlin nova herda leituras da anterior

**Gravidade média.** O primeiro contato sem amostra já deixava os sensores indisponíveis. A falha apareceu com uma sessão anterior. Um transporte fictício entregou bico a 29 °C e mesa a 27 °C. Depois da desconexão e reconexão na mesma porta, o novo contato respondeu apenas `ok`. O estado voltou a ocioso com as temperaturas anteriores ainda marcadas como disponíveis.

Em um segundo ensaio no gerenciador do daemon, a conexão A tinha 31 °C e 28 °C. Após desconectar e mudar para B, uma amostra de 22 °C apenas no bico manteve a mesa anterior de 28 °C. O Hub tenta remover o cadastro antigo ao trocar a configuração. A reprodução da troca de porta isolou o comportamento do daemon quando a sessão é reaproveitada.

**Aceite.** Distinguir o último valor histórico durante a desconexão da primeira leitura válida na nova conexão. Conferir as duas portas simuladas, o retorno na mesma porta e o recebimento parcial. Consultar repetidamente o estado sem nova amostra não deve renovar o horário. Preservar os alertas persistentes existentes. Conferir a informação no daemon, no IPC e na interface.

Referências • [máquina de estados](../../apps/serial-daemon/src/state-machine.ts), [gerenciador](../../apps/serial-daemon/src/daemon-manager.ts), [adaptador IPC](../../apps/hub/src/adapters/marlin-ipc.adapter.ts) e [testes do daemon](../../apps/serial-daemon/test/state-machine.test.ts).

### A03. Consulta térmica sem resposta e idade individual dos sensores

**Gravidade média.** O Moonraker transmite mudanças. Uma temperatura estável pode passar bastante tempo sem alteração. A consulta periódica busca distinguir estabilidade de ausência de dados. No ensaio com intervalos acelerados, o controle obteve sete consultas e oito horários de amostra. Ao omitir apenas a primeira resposta térmica, a conexão continuou ociosa com 14 respostas de `server.info`, uma única consulta térmica e um único horário observado. O identificador pendente impediu as consultas seguintes.

No Chrome, o bico a 27 °C estava antigo e a mesa a 24 °C estava atual. O modal da câmera exibia os dois números com um aviso genérico. A pessoa não conseguia identificar a qual sensor o horário se referia.

**Aceite.** Expirar a consulta sem resposta, retomar o ciclo com frequência limitada e descartar respostas antigas. Conferir reconexão, descarte do adaptador e estabilidade com respostas normais. No cartão, detalhe e câmera, distinguir por sensor uma leitura válida de zero, uma amostra ausente e outra vencida. Verificar a passagem do tempo sem receber eventos. O limite de referência utilizado na revisão era 90 segundos. O teste acelerado verifica a recuperação do mecanismo, sem estimar a frequência de falhas em instalações reais.

Referências • [consulta periódica](../../apps/hub/src/adapters/moonraker.adapter.ts#L2003), [teste do adaptador](../../apps/hub/test/adapters/moonraker.test.ts), [regras térmicas](../../apps/web/src/core/printer-view-model.ts), [faixa térmica](../../apps/web/src/components/ThermalStrip.tsx) e [modal da câmera](../../apps/web/src/components/CameraModal.tsx).

<a id="resultado-neon"></a>

### Resultado da conferência de 14/12

Na cópia identificada na seção 3, rodei `npm run check` na raiz. O processo terminou com código 0. Passaram typecheck, build e os 323 testes, distribuídos entre shared (10), gcode (54), hub (166), serial-daemon (67) e web (26). O npm audit informou zero vulnerabilidades. O Vite manteve o aviso de tamanho do pacote. Conferi a presença e a execução das 13 novas verificações descritas pelo Neon. A falha inicial de cada teste consta do relato dele. Não reconstruí a árvore intermediária para reproduzir as 13 falhas.

| ID | Código e testes repetidos nesta cópia | Limite da evidência |
|---|---|---|
| M02 | O [adaptador](../../apps/hub/src/adapters/moonraker.adapter.ts#L584) diferencia recusa explícita, fila remota, 503 genérico e 2xx inconclusivo. Os [testes de API](../../apps/hub/test/api/print-queue.test.ts#L1725) impedem nova partida do item em outra K1 simulada. | Confirma o tratamento das respostas simuladas. Coletar em bancada as respostas do firmware instalado. |
| A06 | A [checagem da ordem](../../apps/hub/src/services/print.service.ts#L1329) vale para os três papéis e se repete dentro da transação. O [teste de promoção concorrente](../../apps/hub/test/api/print-queue.test.ts#L2064) e a [regra web](../../apps/web/test/web-core.test.ts#L2461) passaram. | O Neon relatou o bloqueio na aba antiga e a recuperação em navegador. O teste de função sozinho não exercita o clique nas quatro superfícies. |
| M06 | A análise expõe a versão observada. A [escolha da fonte](../../apps/web/src/core/queue-view-model.ts#L199) compara sequência quando a inicialização coincide. Os [testes de precedência](../../apps/web/test/web-core.test.ts#L2568) cobrem as duas direções e a recuperação. | O Neon relatou o aparecimento da duplicata, a peça pulada e a remoção em outra aba com falha de atualização. |
| A02 | O [daemon](../../apps/serial-daemon/test/state-machine.test.ts#L4120) e o [adaptador IPC](../../apps/hub/test/adapters/marlin-ipc.test.ts#L2632) distinguem leitura histórica offline de amostra após reconexão. Passaram os casos de mesma porta, mudança de porta, leitura parcial e preservação do alerta térmico. | Transporte e IPC simulados. A retomada com placa, cabo e firmware reais permanece aberta. |
| A03 | O [teste do Moonraker](../../apps/hub/test/adapters/moonraker.test.ts#L3245) cobre resposta perdida, identificador atrasado e reconexão. O [teste da interface](../../apps/web/test/web-core.test.ts#L2851) distingue idade por sensor, zero legítimo e ausência de amostra. | O Neon relatou bico antigo e mesa atual na faixa e no modal da câmera. A consulta perdida foi exercitada em WebSocket simulado. |

**Navegador.** O Neon registrou verificações em 1440 × 900, 1024 × 768, 390 × 844 e 320 × 568 com A+ de 110% na última resolução. Também relatou seleção, Esc, ordem, confirmação da mesa e ausência de erros de console e de CSP nessa execução. Nesta conferência não reabri o Chrome nem validei as capturas originais. A ocorrência anterior de CSP continua separada até haver explicação.

**Parecer.** Os cinco ajustes têm implementação e testes aprovados no PC. Pode avançar o diagnóstico técnico dirigido. Reservar para uma conferência independente de tela os cliques em duas abas, a recuperação de sincronização e a idade de cada sensor com a câmera aberta. Antes de encerrar formalmente a fila, concluir a revisão do diff e o que depende das fases físicas. Não reenviar os cinco IDs ao Neon sem uma falha nova e reproduzível.

<a id="base"></a>

## 5. O que os defeitos dizem sobre a base de código

### As diretrizes sobreviveram. Onde apareceu a lacuna?

O primeiro commit, `0e13940`, já continha a regra de separar responsabilidades e a divisão entre rotas, serviços, domínio, banco e adaptadores. Dá para conferir com `git show 0e13940:AGENTS.md` e `git show 0e13940:docs/ARCHITECTURE.md`. A existência de um serviço de impressão comum, um daemon independente e uma política de fila testável mostra que parte da intenção virou código.

O histórico permite distinguir três problemas. Não revela o que cada agente leu nem a motivação de cada escolha.

1. **Um lugar certo para decidir ainda pode tomar a decisão errada.** O serviço de impressão já validava a ordem. A antiga exceção para administradores juntava duas intenções distintas, iniciar o próximo item e escolher deliberadamente outra peça. Uma aba antiga podia iniciar a peça errada. Hoje o Hub checa a ordem na transação. Promover uma peça e ignorar a fila no envio direto são ações explícitas distintas. Mudar arquivos de pasta não teria resolvido A06.
2. **A informação necessária para a próxima camada pode ficar implícita.** O contrato [`startPrint`](../../packages/shared/src/adapter.ts#L24) devolve `Promise<void>`. No erro, o [serviço](../../apps/hub/src/services/print.service.ts#L1477) combina códigos e detalhes para decidir se pode devolver a peça. Antes de M02, uma resposta 503 ambígua entrava no mesmo caminho de uma recusa anterior à partida. O conserto já mudou a classificação no Moonraker. Resta avaliar se o tipo pode impedir que um futuro adaptador repita essa confusão.
3. **A informação de retomada envelheceu em lugares diferentes.** Em 14/12 o STATUS já descrevia 323 testes. A central ainda sugeria planejar Q1, o índice dizia que a fila estava pronta para implementar e o fluxo arquitetural descrevia só o upload direto. Esses fatos explicam por que uma sessão podia começar com orientações incompatíveis. Não provam que uma sessão específica tenha deixado de ler as regras.

A primeira melhoria é deixar claro onde uma decisão nasce, qual dado pode ficar antigo e que teste demonstra a consequência. A segunda é manter uma entrada curta que aponte para essa informação. Uma reescrita completa obrigaria a reconfirmar o mesmo comportamento em muitos caminhos ao mesmo tempo, antes mesmo de existir equipamento para comparar as versões.

A pergunta de engenharia é se a próxima mudança de produto exige alterar vários lugares que tomam a mesma decisão. O caso A06 oferece uma medida concreta. Um operador promove uma peça, a atualização do painel falha e o botão continua oferecendo o trabalho anterior. Para corrigir isso de forma duradoura, a equipe precisa saber quem decide a ordem, quando essa decisão é verificada e quais telas podem oferecer a ação.

O histórico recente inclui alterações de reconexão e sincronização em `480b151`, `7080f53`, `ee760b5` e `11314cf`. A frequência de mudanças justifica examinar esses caminhos. Para chamar um defeito de regressão, é preciso mostrar que o mesmo cenário funcionava antes. A revisão da fila também encontrou comportamentos de uma funcionalidade recém-criada e condições antigas que ainda não tinham sido testadas.

| Situação | Evidência necessária | Tratamento |
|---|---|---|
| Regressão de comportamento anterior | Mesma entrada e condições passando na versão anterior e falhando na nova | Proteger o comportamento original com teste e identificar a alteração que o afetou. |
| Defeito antigo descoberto agora | Reprodução também presente na base comparável | Registrar quando foi encontrado e tratar pela gravidade atual. |
| Defeito de função nova | Cenário só existe com a funcionalidade adicionada | Voltar ao critério de aceite da entrega e ampliar os casos negativos. |
| Risco levantado por leitura | Caminho possível sem reprodução ou condição real ainda desconhecida | Definir a prova que falta. Evitar registrá-lo como incidente ocorrido. |

**Frequência e impacto pedem evidências diferentes.** Os ensaios induziram falhas de rede e concorrência. Eles demonstram consequências sob condições específicas. Sem histórico de uso no laboratório, não há base para estimar porcentagens, tempo até falhar ou quantas pessoas seriam afetadas. Uma resposta ambígua merece prioridade pelo risco de uma segunda partida, mesmo que não se conheça sua frequência.

### 5.1 O que vale preservar

- A [separação entre Hub e daemon serial](../ARCHITECTURE.md) dá ao serviço USB uma vida própria durante a manutenção da aplicação web. Manter essa fronteira e as restrições de implantação.
- [Contratos compartilhados](../../packages/shared/src/adapter.ts), validação em [G-code](../../packages/gcode/src/validator.ts), [políticas puras de fila](../../apps/hub/src/core/queue-policy.ts) e gravação transacional no Hub já permitem testar regras sem o equipamento.
- O serviço já encaminha envio direto, envio com prévia e partida da fila para `dispatchPreparedGcode`. Preservar esse ponto comum. A checagem preliminar evita trabalho inútil. A checagem final dentro da transação reconfirma as condições depois de operações assíncronas.
- Os [testes comuns dos adaptadores](../../apps/hub/test/adapters/adapter-contract.test.ts), os transportes simulados, o SQLite em memória e os bancos temporários para reinício reduzem o custo de reproduzir problemas.
- Preservar os identificadores, os dados já gravados, os contratos consumidos por outras camadas e as instruções operacionais durante mudanças visuais. Cada alteração incompatível precisa de justificativa e caminho de recuperação próprios.

### Três decisões para acompanhar no código

| Pergunta para quem vai alterar o programa | Onde a decisão passa hoje | O que fazer primeiro |
|---|---|---|
| Uma aba pode iniciar o item que estava em primeiro lugar? | [Cartão](../../apps/web/src/components/PrinterCard.tsx#L65), [detalhe](../../apps/web/src/pages/PrinterDetailPage.tsx#L210), [gaveta](../../apps/web/src/components/QueueDrawer.tsx#L116) e [modal](../../apps/web/src/components/BedConfirmModal.tsx#L122) usam `isQueueSyncHealthy`. O [contexto](../../apps/web/src/context/HubContext.tsx#L1017) envia a ação e pede nova leitura. O Hub confere a ordem na transação. | Preservar as duas funções distintas, orientar o operador e garantir a ordem no servidor. Exercitar a mesma troca de posição nas quatro telas. Se os resultados coincidirem, conservar a regra compartilhada. |
| Uma falha permite tentar a mesma peça outra vez? | Arquivo direto, prévia e [fila](../../apps/hub/src/services/queue.service.ts#L541) convergem em [`dispatchPreparedGcode`](../../apps/hub/src/services/print.service.ts#L578). O adaptador interpreta o protocolo. O serviço decide se devolve o item. | Comparar os resultados de falha dos três adaptadores antes de alterar a assinatura. O ganho seria impedir uma interpretação ambígua em uma nova integração. |
| Uma tela deve trocar o dado que já mostra? | [UploadPage](../../apps/web/src/pages/UploadPage.tsx#L165) compara análise e fila por versão. [ThermalStrip](../../apps/web/src/components/ThermalStrip.tsx#L88) e [CameraModal](../../apps/web/src/components/CameraModal.tsx#L175) usam a mesma função por sensor. | Preservar os dois critérios. A sequência dos eventos da fila responde qual informação é mais nova. O horário da amostra responde há quanto tempo o sensor foi lido. Um relógio único para ambos confundiria as perguntas. |

**Medida de ganho.** Para o próximo comportamento que mudar, anotar quantos lugares precisam decidir a regra, quantos apenas mostram o resultado e qual teste falha se ela divergir. Quatro telas consumindo a mesma regra são esperadas. Quatro implementações da regra que precisam ser corrigidas separadamente justificariam reuni-la.

### 5.2 Onde concentrar o diagnóstico

| Área | Fato observado na versão anterior | Investigação e resultado desejado |
|---|---|---|
| [PrintService](../../apps/hub/src/services/print.service.ts) | Coordena recuperação na abertura, expiração, limpeza, validação, reserva, despacho, comandos e eventos terminais. | Traçar um início e uma falha até o histórico. Separar responsabilidades que têm ciclos de mudança próprios, preservando uma única reserva transacional. |
| [QueueService](../../apps/hub/src/services/queue.service.ts) e [repositório](../../apps/hub/src/db/queue.repo.ts) | Há três origens de inclusão, cópias, promoção, compatibilidade, cotas e referências compartilhadas. | Identificar onde nasce a decisão de elegibilidade e onde o banco a confirma. Manter a mesma regra para prévia, histórico e arquivo recebido diretamente. |
| [Adaptadores](../../packages/shared/src/adapter.ts) | `startPrint` continua como `Promise<void>`. As falhas classificadas pelo Moonraker são interpretadas pelo serviço por meio de códigos e campos adicionais. | Testar o contrato com respostas equivalentes nos adaptadores. Estudar um resultado explícito se houver decisões divergentes que o tipo possa impedir. |
| [HubContext](../../apps/web/src/context/HubContext.tsx) e [sincronização](../../apps/web/src/core/ws-sync.ts) | Sessão, eventos, consultas, relógios, reconciliação e ações convivem no mesmo contexto. | Definir quem guarda a versão dos dados, quando ela deixa de ser confiável e como a interface reage. Medir renderizações antes de dividir o contexto. |
| [Cartão](../../apps/web/src/components/PrinterCard.tsx), [detalhe](../../apps/web/src/pages/PrinterDetailPage.tsx), [modal](../../apps/web/src/components/BedConfirmModal.tsx) e [gaveta](../../apps/web/src/components/QueueDrawer.tsx) | Há funções comuns de disponibilidade e trechos locais para partida, bloqueio de clique, mensagens e recuperação. | Comparar entradas e saídas. Extrair o comportamento comum quando os testes mostrarem a mesma obrigação. Manter as diferenças reais de cada tela. |
| [Marlin](../../apps/serial-daemon/src/state-machine.ts) e [Moonraker](../../apps/hub/src/adapters/moonraker.adapter.ts) | Protocolo, estado, leitura, reconexão e identificação do trabalho têm efeitos uns sobre os outros. | Documentar transições e descarte de respostas antigas. Só extrair unidades que possam ser exercitadas sem enfraquecer a sequência do protocolo. |

Os tamanhos que motivaram a conversa incluíam cerca de 2.400 linhas no daemon, 1.950 no adaptador Moonraker, 1.566 na gaveta, 1.500 no serviço de impressão, 1.309 no serviço da fila e 1.250 no contexto web. São referências históricas para localizar áreas de leitura cara. O [princípio de coesão do projeto](../ARCHITECTURE.md#cohesion-principle-no-artificial-line-caps) recomenda separar por responsabilidade. Cortar um arquivo em partes sem reduzir quantos lugares tomam a decisão original aumenta o custo de navegação.

### 5.3 Uma proposta concreta para o contrato de início

Antes de mudar a assinatura, comparar as respostas reais disponíveis em cada transporte. A tabela apresenta uma proposta de vocabulário para o domínio. O diagnóstico precisa verificar se a correção de M02 já fornece informação equivalente.

| Resultado proposto | Evidência | Ação de domínio |
|---|---|---|
| `started` | Confirmação positiva ligada ao trabalho correto | Acompanhar a execução e respeitar eventos terminais já recebidos. |
| `rejected` | Prova de recusa antes de iniciar ou entrar em fila remota | Preservar a posição local e informar o motivo. |
| `queued_remotely` | O equipamento confirmou uma fila própria | Informar onde o trabalho ficou e impedir novo despacho local por engano. |
| `unknown` | Comunicação interrompida ou evidência insuficiente | Preservar a tentativa, exigir conferência e impedir repetição automática. |

O objetivo é separar o conhecimento do protocolo da decisão do produto. O adaptador determina o que a resposta permite afirmar. O serviço decide como registrar trabalho, mesa, item e auditoria. A interface traduz a decisão em uma ação compreensível. A classificação precisa considerar um evento de conclusão, falha ou cancelamento recebido antes da resposta HTTP. O simulador tem de conseguir devolver os resultados ambíguos que se pretende testar.

<a id="metodo"></a>

## 6. Como refatorar sem perder comportamento

O primeiro produto do diagnóstico deve ser um mapa de poucas decisões caras. Para cada uma, registrar o fluxo de entrada, os donos atuais, os consumidores, a falha observada, a mudança mínima e a prova de preservação. Comparar os mesmos critérios antes e depois.

| Pergunta | Medida possível |
|---|---|
| Quantos pontos precisam mudar para incluir um estado novo? | Listar os lugares que interpretam esse estado e identificar os que só o apresentam. |
| É possível reproduzir a falha isoladamente? | Registrar o comando mínimo e a duração do teste. |
| A alteração ficou mais fácil de verificar? | Demonstrar que o teste detecta o comportamento antigo e que os demais fluxos continuam passando. |
| A interface ficou mais previsível? | Diante da mesma sequência de eventos, comparar disponibilidade e mensagens em cartão, detalhe, gaveta e envio. |
| A mudança impõe custo no PC ou no Pi? | Comparar consultas, memória, escrita e duração no mesmo cenário. Repetir no Pi quando disponível. |

### Sequência de uma intervenção

1. Escolher uma fronteira com dificuldade demonstrada. Um candidato é a classificação de resultados de partida. Antes de mudar o tipo, procurar um caso que o contrato atual deixa passar.
2. Escrever um teste de regressão para a falha e testes de caracterização para os comportamentos válidos que a mudança precisa preservar.
3. Descrever a responsabilidade que muda de lugar, quem continua decidindo e como a alteração pode ser desfeita. Para mudanças no núcleo, apresentar o plano curto ao Thiago antes de editar.
4. Fazer uma mudança por vez. Separar mudança de comportamento, transferência de código e alteração visual sempre que puderem ser verificadas independentemente.
5. Rodar o teste dirigido, testar os consumidores reais e passar pela verificação completa exigida para a entrega. Documentar o resultado e a limitação.
6. Guardar uma referência estável antes do próximo lote. Quando não houver autorização de commit, usar um registro de estado que identifique os arquivos e o diff.

Uma regra compartilhada deve ter uma interpretação comum. A tela pode antecipar um impedimento para orientar o operador. O servidor continua responsável por verificar o estado real antes de gravar. Remover essa segunda verificação para eliminar uma aparente duplicação enfraqueceria a proteção contra mudanças concorrentes.

<a id="visual"></a>

## 7. Antecipar o redesign real

Thiago quer usar a aplicação reformulada durante o período sem impressoras. Isso permite observar se a pessoa encontra a ação necessária, se os avisos continuam visíveis e se o fluxo se torna cansativo depois de várias repetições. Um mock ajuda a escolher composição, cor e hierarquia. A experiência de esperar o envio, trocar de aba, perder conexão, retomar uma sessão e operar a fila precisa da aplicação integrada.

Refatorar todo o frontend antes de escolher a composição pode duplicar trabalho. Uma barra mais compacta, um cartão que cresce conforme o estado e uma nova organização de envio alteram quais componentes existem, quais dados consomem e onde o foco precisa voltar. O diagnóstico deve apontar antes os contratos que limitam essas telas. A reorganização interna mais ampla pode aproveitar o que se aprender com o design em uso.

### 7.1 Perfis de instalação

Seguir a [ficha de identidade](identidade-print-hub.md) e o [registro de decisões visuais](../design/mocks/decisoes.md). O trabalho de perfis permanece separado da criação de novas telas.

- Seal Print Hub é o produto independente. LAPIN Print Hub identifica a instalação do laboratório. Preservar o crédito [Developed by Thiago Uchoa Gomes](https://github.com/histuan) nas duas versões. Não sugerir endosso institucional ao produto independente.
- A ficha propõe `PRINT_HUB_BRAND` com Seal como padrão e `lapin` para o laboratório. Conferir a implementação existente antes de introduzir configuração. Verificar escolha ausente, válida e desconhecida, consistência entre desenvolvimento e instalação compilada, título inicial, favicon, login e textos acessíveis.
- O pacote Seal precisa funcionar sem os arquivos institucionais. Conferir a saída das duas compilações em sequência e na ordem inversa. Separar a identificação pública das questões de nomes técnicos internos. Renomear pacotes, cookies ou serviços do Pi seria uma tarefa distinta.
- Manter o [letreiro vetorial](../design/mocks/seal/nome.svg) e a [foca ciano com cubo amarelo](../design/mocks/seal/02-ciano/simbolo.svg) provisória. Nenhuma nova rodada de logo foi solicitada. LAPIN conserva o amarelo. A cor do Seal depende da comparação visual.

### 7.2 Dois mocks, duas decisões

| Entrega | Cenários e decisões |
|---|---|
| Mock 1, painel e barra | Usar K1 imprimindo e Ender com retirada pendente, ambas sem câmera. Incluir fila, filtros, busca, cartões e barra compacta. Comparar Seal em ciano `#71DFF5`, Seal em amarelo `#FFCC3D` e LAPIN em amarelo. Conservar os mesmos dados, tipografia, símbolo e composição nas duas versões Seal. Thiago escolhe a direção. |
| Mock 2, restante da experiência | Aplicar a direção escolhida a detalhe, diálogos, envio, validação, histórico, administração, login e perfil. Conferir o tratamento de falta de dados e recuperação. Thiago aprova as telas e registra as ressalvas. |

Os mocks ficam em `docs/design/mocks/`. O seletor de comparação pertence à prévia. Registrar o que foi aprovado em `docs/design/mocks/decisoes.md`. Usar o [roteiro V01 a V10 e T01/T02](melhorias-visuais.md) e a [referência da barra](../design/topbar-compacta-relato.png). Manter a gaveta B já existente, as cinco abas móveis e a confirmação humana. A seleção vermelha continua sendo a referência aprovada enquanto uma mudança não for escolhida.

### 7.3 O que medir na aplicação

As [medidas históricas da central](central-de-planejamento.md) registraram, em 390 × 844 com duas máquinas sem câmera, comandos começando em 851 px, segundo cartão em 1.037 px, borda do último filtro em 507 px e veredito do envio em 1.604 px. Usar essas posições apenas para comparação com o mesmo cenário. Medir novamente a versão que receberá o redesign, pois a fila já alterou o conteúdo.

| Fluxo | Resultado a observar |
|---|---|
| Painel no celular | Identificar a máquina, a pendência, o andamento e a próxima ação. Medir a posição do primeiro comando e do segundo cartão. Avaliar filtros 2 × 2, legibilidade e operação com A+. |
| Câmera e temperaturas | Diferenciar imagem ausente, antiga ou indisponível. Distinguir o horário da solicitação da idade real da imagem. Identificar qual sensor ficou antigo. Preservar alertas e permitir conferência presencial. |
| Envio | Apresentar cedo o veredito do arquivo. Mostrar separadamente se a máquina está disponível. Conferir o caminho até a confirmação com avisos, falhas e cota cheia. |
| Fila | Conferir filtros, cópias, notas, itens pulados, ordem, arraste pelo puxador, botões de reordenação, tecla Esc, remoção em outra aba, pausa, retomada e última ação alcançável. |
| Detalhe e histórico | Confirmar o trabalho correto, a possibilidade de reenvio, a ausência do arquivo já removido e o comportamento ao voltar da tela de detalhes. |
| Login, perfil e administração | Avaliar foco, navegação, escala, erros, mudança de conta e permissões com os dois perfis de instalação. |

A [digitação livre de quantidade e as notas individuais por cópia](print-queue.md#quantidade-e-notas-por-cópia) entraram no planejamento depois dos 13 achados. Reservar uma tarefa própria. A edição atual de nota em uma cópia já enfileirada não comprova a personalização durante o envio do lote.

<a id="testes"></a>

## 8. O que aumenta a confiança no programa

A confiança deve ser avaliada por operação e ambiente. No PC já há evidência para enfileirar, ordenar, pausar, confirmar e reenviar em situações simuladas. As incertezas mais importantes na segunda revisão estavam na recuperação após comunicação ambígua e no conflito entre o que a interface exibe e o que o servidor pode iniciar. A integração com equipamento real continua aberta.

Um exemplo da diferença entre cobertura e resultado ocorreu na versão dos 310 testes. Quatro testes selecionados sobre M02, M06, A03 e A06 passaram. Em seguida, a simulação de um 503 genérico voltou a oferecer o mesmo item para a segunda impressora. O teste anterior exercitava um caso de Klippy indisponível e um texto específico de timeout. A nova reprodução acrescentou uma condição diferente. O próximo teste precisa demonstrar o que uma segunda impressora consegue fazer depois da falha.

### 8.1 Cobertura em camadas

| Camada | Cenários que valem o custo | Prova esperada |
|---|---|---|
| Funções puras | Destino, limites do perfil, ordem, pausa, expiração, duração ausente e idade por sensor | Entradas determinísticas, inclusive imediatamente antes e depois dos limites. |
| Serviços e SQLite | Duas partidas concorrentes, troca de ordem durante leitura, reinício com reserva, arquivos compartilhados, cota e histórico | Estado das linhas, referências a arquivos, contagem de chamadas ao adaptador e eventos emitidos. Um banco temporário persistido para os casos de reinício. |
| Transportes simulados | Resposta parcial, queda antes/depois do envio, mensagens fora de ordem, reconexão e resposta perdida | Comparar a decisão de domínio entre os adaptadores. Conferir que uma amostra antiga não aparece como nova e que a perda de resposta não cria outra tentativa. |
| Interface integrada | Duas abas, sessão longa, falha inicial e posterior, reconciliação de eventos, confirmação e navegação | Texto, ação disponível, chamada de rede, efeito no servidor e recuperação sem recarregar. |
| Atualização de versão | Partir de banco de teste de versão anterior, aplicar migrações e reiniciar | Conferir trabalhos, referências, perfis, estados válidos e compatibilidade das consultas. Usar exclusivamente dados fictícios. |
| Bancada | Comportamento da versão instalada no Pi e das máquinas reais | Registro separado no checklist físico, com versões e evidência próprias. |

A [rotina de integração contínua](../../.github/workflows/ci.yml) observada usa `npm run check`. A verificação inclui TypeScript, build, testes e consulta de dependências. Os testes de lógica web em [web-core.test.ts](../../apps/web/test/web-core.test.ts) não exercitam o navegador completo. A equipe já tem um [plano T02](melhorias-visuais.md#t02-testes-visuais-automatizados). Primeiro conferir se surgiu uma infraestrutura equivalente. Se ainda faltar, propor a menor integração útil com Playwright, justificando manutenção, instalação, tempo de execução e coleta de evidências antes de adicionar a dependência.

### 8.2 Primeiras jornadas a automatizar no navegador

1. **Ordem e disponibilidade.** Duas abas com dados iguais. Promover em uma, falhar a atualização na outra, conferir o botão, tentar a ação antiga no servidor e recuperar. Verificar qual arquivo apareceu no histórico.
2. **Envio único.** Contar corpos de arquivo em análise, confirmação normal, prévia expirada, falta de capacidade e erro de rede. Alternar entre destinos. Confirmar que a troca de arquivo em uma aba preserva as prévias das demais.
3. **Mesa.** Observar vencimento com a tela parada, telemetria no instante da expiração, reconfirmação em outra aba, desconexão e retorno. Conferir a opção de apenas confirmar sem criar trabalho.
4. **Sensores.** Começar sem leitura, receber zero válido, receber apenas bico, envelhecer apenas a mesa e voltar a ter leitura. Repetir com modal aberto.
5. **Operação móvel.** Testar seleção múltipla, editor de nota, diálogo de remoção, mudança de modelo e alterações vindas de outra aba. Confirmar que Esc fecha primeiro o elemento esperado e que o toque consegue chegar ao último controle.
6. **Histórico e arquivo ausente.** Iniciar com simulador, induzir falha durante a execução, conferir que a peça não voltou sozinha e reenviar pelo histórico. Repetir com o arquivo fora da retenção.
7. **Perfis e papéis.** Exercitar Seal e LAPIN com membro, administrador e administrador mestre. Trocar de conta e conferir a limpeza do estado visual, inclusive seleção e dados de prévia.

A primeira automação pode começar com uma única jornada reproduzível. Apresentar o tempo medido antes de decidir a distribuição entre verificações por alteração e execuções prolongadas. Um teste que falha de forma intermitente deve conservar os dados necessários para investigar o erro. Repetir até obter uma execução verde não explica a falha.

#### Como medir a primeira jornada

Quando chegar a etapa 8, abrir uma sessão própria para medir **ordem e disponibilidade em duas abas** com simuladores. Antes disso, cada entrega continua responsável pelos testes das regras que alterar. A medição de carga e duração fica na [seção 9](#carga).

1. Registrar versão, mudanças sem commit, ambiente, navegador e dados de teste. Usar a mesma configuração para comparar a verificação atual com a que inclui a jornada. Separar o tempo de preparação, o da jornada e o total.
2. Promover outra peça na primeira aba e simular uma falha de atualização na segunda. Verificar o aviso e o bloqueio da ação antiga. Conferir que a tentativa obsoleta não cria trabalho nem aciona o simulador. Após recuperar a sincronização, conferir a nova ordem e provar que só a confirmação explícita inicia a peça correta uma vez.
3. Definir o número de execuções antes de começar. Informar acertos sobre o total, falhas na primeira tentativa, duração mediana, pior tempo e custo adicional sobre a verificação atual. Guardar a evidência de cada falha, inclusive se a repetição passar.
4. Recomendar a execução em cada PR ou numa bateria mais longa, com base no defeito que a jornada detecta, na repetibilidade e no tempo medido. Registrar limitações e pedir decisão antes de instalar dependências ou mudar o CI. A bateria funcional não substitui a matriz visual abaixo.

### 8.3 Matriz visual e pendência de CSP

| Área | Condições |
|---|---|
| Desktop | 1440 × 900 e 1024 × 768. Conferir a entrada lateral da gaveta, fechamento, foco e abas. |
| Celular | 390 × 844 e 320 × 568 com A+ de 110%. Testar toque, teclado, rolagem e controles próximos à navegação inferior. |
| Transições | 720 e 721 px, janela curta e espaço reservado à barra de rolagem. Conferir largura integral no celular e animação com movimento reduzido. |
| Evidência | Medir largura do documento e recortes internos, testar o centro das ações após rolar, conferir teclado, imagens, logs e violações de CSP. Separar falhas provocadas dos erros espontâneos. |

Na revisão da gaveta o Chrome mostrou deslizamento lateral em largura de 440 px nos dois tamanhos de desktop e ocupação integral sem deslocamento horizontal nos celulares. A seleção múltipla e a edição foram conferidas com eventos reais de teclado e ponteiro. Uma chamada programática a `.click()` não reproduziu de forma confiável a sequência de Esc. A automação deve repetir o gesto que a pessoa executa.

O evento `securitypolicyviolation` com `script-src` e `eval` apareceu nos quatro tamanhos e já constava da [comparação anterior à fila](handoff-astra-2026-12-13.md#resultado-13-12). Registrar separadamente o 401 inicial sem sessão, os 409 esperados e os 500 provocados. Isolar a origem do evento em tarefa própria e manter a política de conteúdo. Enquanto houver a ocorrência, o critério de zero violações do [AGENTS.md](../../AGENTS.md) continua aberto. Um teste funcional de gaveta pode passar enquanto esse requisito permanece pendente.

<a id="carga"></a>

## 9. Simulação de carga, estabilidade e duração

A proposta é descobrir se o processo mantém recursos e estados previsíveis durante horas de uso. O ensaio deve usar apenas a instalação isolada de desenvolvimento. Começar com o cenário pequeno e um roteiro determinístico. Só aumentar a carga depois de conferir que o próprio gerador entrega o volume previsto.

| Rodada proposta | Cenário | Comparação útil |
|---|---|---|
| Referência | Uma K1 e uma Ender simuladas, uma sessão, poucas peças conhecidas. Observar repouso, trabalho e volta ao repouso. | Duração de consultas, memória inicial, arquivos existentes e custo de uma impressão simulada. |
| Uso simultâneo | Começar com duas abas. Subir em passos até dez impressoras simuladas, 20 usuários fictícios e centenas de peças, se o PC permitir. | Latências, ordenação, sincronização, número de consultas e diferenças entre usuários e máquinas. |
| Arquivos | Misturar cópias do mesmo conteúdo, arquivos únicos, prévias substituídas, expiração e arquivos sintéticos grandes. | Bytes recebidos, temporários, conteúdo único retido, custo de análise e recuperação de espaço. |
| Falhas combinadas | Repetir eventos atrasados, desconexões, respostas ambíguas e reinício do Hub durante estados conhecidos. | A mesma sequência produz o mesmo resultado final? Algum item ressurgiu, ficou sem referência ou iniciou em duplicidade? |
| Duração | Após estabilizar os cenários curtos, propor 12 horas e depois até 24 horas com períodos de repouso. | Memória e recursos após cada período ocioso, estado após reinício e tempo até recuperar a sincronização. |

Essas quantidades são parâmetros sugeridos para um ensaio no PC. O laboratório ainda não declarou essa demanda e nenhuma capacidade do Pi foi medida. Não há monitoramento agendado por este documento.

### Medições e interpretação

- Registrar versão, sistema, Node, configuração de simulação, tempo do relógio, multiplicador de velocidade, tamanho dos arquivos e sequência de eventos. Reutilizar os mesmos dados para comparar versões.
- Medir CPU, memória residente, heap, atraso do ciclo de eventos, conexões, temporizadores e tamanho do banco e do WAL. Observar o comportamento depois de cessar a carga. Uma amostra isolada de memória não demonstra vazamento.
- Para cada operação, separar resultados esperados, recusas de negócio e falhas inesperadas. Anotar contagens, mediana, percentil 95 e pior amostra quando o número de observações permitir. Relacionar a pior amostra ao evento que ocorreu naquele momento.
- Conferir ao final a contagem de itens e trabalhos, referências ativas, arquivos órfãos e prévias expiradas. Distinguir tráfego de rede, bytes escritos temporariamente e espaço permanente. A ocupação final do disco não mede desgaste do cartão.
- Interromper o ensaio se houver risco de atingir dados reais, de esgotar o disco do PC ou de criar tentativas inesperadas. Preservar a menor reprodução com dados sintéticos. Evitar registrar cookies, tokens ou conteúdo pessoal.
- Definir metas de desempenho após a primeira medição. Um trabalho iniciado duas vezes ou uma peça errada iniciada são defeitos funcionais independentemente da velocidade do ensaio.

<a id="bancada"></a>

## 10. Quando avançar e de que se pode ter confiança

| Pergunta | O que a simulação demonstra | Limite da conclusão |
|---|---|---|
| A fila é utilizável? | Fluxos percorridos no Chrome, estados do banco e resposta dos simuladores ao comando. | A experiência de várias pessoas no laboratório ainda precisa de uso real. |
| A comunicação reage a uma falha conhecida? | O efeito de uma sequência de respostas que foi reproduzida. | Um simulador não determina todas as respostas do firmware instalado. |
| O armazenamento se recupera? | Retenção, deduplicação e limpeza nos diretórios temporários usados no ensaio. | Capacidade, latência, escrita e durabilidade do microSD continuam sem medição. |
| O Pi aguenta a carga? | O PC permite comparar versões com a mesma carga. | A resposta depende da execução no Pi, com os serviços, armazenamento e rede da instalação. |
| Uma versão antiga teria funcionado? | Só a reprodução na versão correspondente confirma um fluxo daquela versão. | Não atribuir uma falha da fila a uma versão que ainda não possuía essa função. |

**Critério proposto de priorização.** Um defeito com risco físico, perda de dados ou duplicação de partida bloqueia a operação afetada. Um erro que faz iniciar a peça errada bloqueia a aceitação desse fluxo. Uma falha recuperável pode entrar em uma entrega posterior se a central registrar impacto, condição, alternativa e responsável. Preferência visual vai para a rodada de design. Hipótese sem prova vira um ensaio delimitado. O critério não dispensa as verificações obrigatórias do projeto.

É possível avançar com decisões de identidade e trabalho simulado quando as dependências correspondentes estiverem resolvidas. A central deve dizer separadamente se a funcionalidade passou no PC, se os requisitos formais da fase passaram e se a instalação está pronta para uso real. A existência de uma pendência física não impede desenhar uma tela. A aprovação de uma tela não comprova comportamento da impressora.

Para a passagem ao equipamento, usar as [fases 5 a 8](../PHASES.md) e o [checklist de bancada](../ops/lab-bench-checklist.md). Registrar versões do Pi, do Hub, do daemon e das impressoras, resultados das integrações Moonraker e Marlin, câmera, rede, armazenamento e recuperação. Confirmar separadamente a continuidade do serviço USB durante a manutenção do Hub. Só considerar uso contínuo após observar a versão instalada durante o período de validação definido para o laboratório.

<a id="calendario"></a>

## 11. Distribuição indicativa de mais de um mês no PC

A sequência da seção 2 tem precedência sobre este calendário. A chegada de equipamento, o tempo de escolha de Thiago, o resultado dos testes e o tamanho das correções podem deslocar os blocos. O primeiro mês é uma oportunidade de aprendizado com o produto. A semana extra absorve incertezas.

| Período sugerido | Trabalho principal | Resultado para Thiago |
|---|---|---|
| Semana 1 | Usar a entrega dos cinco ajustes e o mapa documental de 14/12. Completar a conferência dirigida e identificar dependências do desenho das telas. | Decisões já compartilhadas, lacunas reproduzidas e proposta curta para os perfis. |
| Semana 2 | Separar perfis, verificar marca e preparar o primeiro mock. Após a escolha, desenhar o segundo. | Duas propostas navegáveis em sequência e decisões registradas. |
| Semana 3 | Implementar cedo o painel e a barra aprovados. Avançar pelas demais telas e iniciar a verificação independente dos dois perfis. | Versão integrada para usar no PC com dados fictícios. |
| Semana 4 | Repetir uma rotina de laboratório na interface, tratar regressões, refatorar uma fronteira por vez e ampliar testes de navegador. | Relato de dificuldades reais de uso e comparação técnica antes/depois. |
| Semana 5 ou tempo restante | Aumentar carga, executar ensaios prolongados quando autorizados, confirmar estabilidade e preparar a bancada. | Relatório de medições, lista de limites físicos e decisão sobre a próxima funcionalidade. |

Se a avaliação dos mocks precisar de mais tempo, ocupar o intervalo com testes independentes da escolha visual. Se a fila demandar correção adicional, corrigir a reprodução específica e retomar a sequência. Evitar abrir várias versões concorrentes da interface ou aproveitar a espera para fazer uma reescrita geral.

### Roteiro de uso repetido após o redesign

Alternar o papel de membro e administrador. Em um dia, enviar a primeira peça e acompanhar a retirada. Em outro, trabalhar com fila cheia, item pulado por falta de material, promoção e pausa. Repetir uma atividade no celular com A+ e outra no desktop com teclado. Em seguida, testar uma sessão longa, erro de atualização, falha de câmera e retorno de conexão. Anotar sempre qual era o objetivo, onde houve hesitação, qual informação faltava e o que a ação realmente fez.

Por exemplo, para saber se o novo painel resolveu a falta de espaço, registrar se a pessoa localizou a Ender com retirada pendente, identificou que não havia câmera e alcançou a orientação adequada. A posição do botão em pixels complementa a observação da tarefa.

<a id="trabalho"></a>

## 12. Entregas menores e economia de contexto

A primeira fila atravessou contratos, banco, adaptadores, serviços, cinco áreas da interface e documentação. A próxima mudança deve ter uma pergunta verificável. “A fila continua correta quando a ordem muda durante a validação?” é um lote que permite avaliar causa, teste e efeito. “Melhorar toda a qualidade da base” precisa ser decomposto antes de editar.

- **Central** mantém a ordem, o registro das decisões e o próximo pedido curto. **Thiago** define escopo, avaliações visuais e avanço. **Astra** conduz diagnóstico, mocks, implementação visual aprovada e conferência dirigida. **Neon** ficou com as correções atuais e é o responsável proposto pelos perfis e pela verificação técnica do redesign.
- Cada entrega começa com a versão, os arquivos próprios, a prova esperada e o que fica fora. Um responsável escreve por pasta de cada vez. Se uma edição alcança contratos compartilhados, acertar primeiro os campos e quem os modifica.
- O Neon relatou três frentes de trabalho para os cinco ajustes, com revisão integrada. M02 e A03 compartilham o mesmo adaptador. A06 e M06 passam pelo mesmo contexto web. Para repetir a divisão, agrupar pelo conjunto de arquivos que mudam juntos, combinando a ordem quando duas frentes dependem do mesmo contrato. Um responsável integra e testa a entrega.
- A divisão pode reduzir o contexto da sessão principal. O gasto total pode crescer quando várias sessões leem a mesma base. Devolver somente diagnóstico, arquivos, testes, falhas e dúvidas. Evitar compilações completas simultâneas na mesma cópia.
- Para um bug, primeiro demonstrar a falha. Depois corrigir, repetir o caso, conferir os consumidores e executar as verificações exigidas. Se duas tentativas da mesma correção falharem, registrar hipóteses e evidências antes de insistir.
- A revisão seguinte deve olhar o que mudou e o que ainda não foi demonstrado. Ampliar o escopo quando houver uma razão concreta, como a mesma falha reproduzida em outro transporte. Não transformar o número de achados de uma IA em nota de qualidade.
- Guardar o estado da tarefa antes da passagem. Sem autorização para Git, manter as mudanças locais, registrar o que pertence ao lote e deixar a publicação para uma decisão separada.
### O que delegar ao Neon

A entrega mais recente dá evidência de que ele consegue implementar alterações em várias camadas, reproduzir os casos descritos, escrever testes e conferir a integração no PC. Também houve uma primeira correção em que cinco situações escaparam. Isso recomenda uma divisão pelo resultado verificável de cada tarefa.

| Tarefa | Como delimitar a entrega | O que confere o resultado |
|---|---|---|
| Separar os perfis | Um perfil por instalação, mesma aplicação, mesmo histórico e mesmos identificadores técnicos. Inventariar primeiro o que muda. | Executar cada perfil em ambiente temporário. Conferir nome, ícones, cores, créditos e ausência da identidade institucional no Seal. |
| Proteger comportamentos da fila | Automatizar uma operação por vez com duas abas, erro de atualização e recuperação. | Conferir peça, usuário, máquina, ordem e quantidade de partidas persistidas, além do texto da tela. |
| Refatorar uma decisão | Entregar o mapa de quem decide e quem consome, teste anterior, proposta mínima e diferença observável. | Comparar o comportamento antes e depois, tentar uma nova condição e verificar quantos lugares passam a decidir a mesma regra. |
| Testar estabilidade | Repetir cenários com simuladores, guardar métricas e explicar desvios. | A central confere se os resultados são reprodutíveis e o que depende de USB, rede, cartão e firmware reais. |

A direção de produto e a aprovação visual continuam com Thiago. Quem implementa pode trazer as provas. Quem confere deve escolher ao menos uma variação que não esteja no roteiro original, como inverter a ordem entre a resposta HTTP e o evento de impressão. Se o próximo lote não reduzir uma ambiguidade, um erro observável ou a dificuldade de fazer uma mudança prevista, encerrar a refatoração naquela área.

<a id="documentos"></a>

## 13. Revisão dos documentos depois da entrega do Neon

**Atualização de 14/12.** Com a entrega do Neon concluída, foram alinhados os pontos de entrada, o fluxo arquitetural, o plano da fila e a ordem dos trabalhos. O catálogo e as notas da versão conservam a atualização do Neon. Os documentos de operação e os relatórios históricos mantêm as suas datas e limitações.

O quadro indica o lugar de cada informação. Nos itens ainda não conferidos por inteiro, registra o que verificar quando o assunto voltar ao escopo.

| Documento ou grupo | Onde procurar a informação | Situação ou próxima verificação |
|---|---|---|
| [AGENTS.md](../../AGENTS.md) | Regras, limites, comandos e caminho curto de leitura | O mapa aponta para as decisões vigentes. As regras físicas e os critérios de encerramento permanecem. A seção 14 distingue propostas de convenções em vigor. |
| [CLAUDE.md](../../CLAUDE.md) e [CONTEXTO.md](../../CONTEXTO.md) | Entrada por ferramenta e introdução ao projeto | O Claude importa o AGENTS. A introdução aponta para STATUS e PHASES. Evitar repetir resultados nestes arquivos. |
| [README da raiz](../../README.md) | Entrada pública, requisitos, instalação e limitações visíveis | Após os perfis, conferir o que aparece no pacote padrão, identidade do laboratório, instruções e crédito. Preservar a distinção entre suporte em código e ensaio físico. |
| [STATUS](../STATUS.md) | Estado, próxima ação, testes e limites | A abertura distingue a entrega local do que está no Git. O detalhe histórico continua disponível abaixo. |
| [PHASES](../PHASES.md) | Fases oficiais e critérios | O trabalho no PC aparece antes da fase 5. As fases físicas preservam a numeração original. |
| [ARCHITECTURE](../ARCHITECTURE.md) | Fluxos e responsabilidades em vigor | O fluxo inclui a prévia, a fila, a reserva transacional, a reconciliação e o tratamento de resultados inconclusivos. A proposta de tipo da seção 5 ainda é uma hipótese. |
| [FEATURES](../FEATURES.md) | O que uma pessoa consegue fazer e observar hoje | Conferir arquivo retido versus registro histórico, cota 409, fila desatualizada, telemetria, segunda transferência e estados do Moonraker depois da correção. Separar as propostas de quantidade e notas individuais. |
| [CHANGELOG](../../CHANGELOG.md) | Mudanças entregues e impacto por versão | Preservar a cronologia. Evitar prometer cobertura do painel inteiro com base em um teste de função ou generalizar a retenção de arquivos. |
| [Central](central-de-planejamento.md) e [índice dos planos](README.md) | Próxima decisão e referência por assunto | O pedido antigo para planejar Q1 virou histórico. As 15 prioridades originais permanecem. |
| [Plano da fila](print-queue.md) | Regras aprovadas, riscos e complementos | O cabeçalho diferencia a entrega de complementos como notas por cópia. A descrição da análise e das rotas agora inclui a prévia efêmera em disco. |
| [Melhorias visuais](melhorias-visuais.md), [identidade](identidade-print-hub.md) e [decisões dos mocks](../design/mocks/decisoes.md) | Critérios de tela, escolhas de instalação e registro das aprovações | Distinguir o que é protótipo histórico, tela implementada e proposta. Seguir a sequência dos dois mocks e conferir quais prompts continuam necessários. Pular a geração de outra logo. |
| [HANDOFF](../HANDOFF.md), [passagem pré-Pi](../ops/handoff-revisoes-2026-12-13.md) e [passagem do Astra](handoff-astra-2026-12-13.md) | Evidência datada e origem de decisões | Conferir base, data e abrangência. Preservar resultados antigos. Acrescentar ponteiros para o estado atual onde houver risco de repetir uma tarefa já feita. |
| [Prevenção](../ops/prevencao-de-falhas.md), [casos de borda](../EDGE_CASES.md) e [armadilhas](../GOTCHAS.md) | Padrões de falha, cenários concretos e lições de campo | Associar cada regra relevante ao código ou teste que a sustenta. Distinguir hipótese no PC de ocorrência observada no laboratório. |
| [Moonraker](../protocols/moonraker.md), [Marlin](../protocols/marlin-serial.md), [implantação](../ops/deploy.md) e [bancada](../ops/lab-bench-checklist.md) | Integrações, operação e verificações físicas | Conferir a interpretação das respostas, as versões usadas e as dependências reais. Manter as pendências do Pi, rede, USB e câmera até obter evidência. |

### Como repetir essa revisão em outra entrega

1. Confirmar que os documentos estão livres para edição. Registrar a base, identificar arquivos ainda sem commit e preservar os originais.
2. Listar as afirmações que mudam decisões de outra sessão. Priorizar o que manda implementar algo já existente, confunde simulação com bancada ou declara resultado sem prova.
3. Para cada divergência, apontar o arquivo que responde pelo fato e a evidência. Código e testes respondem pelo comportamento atual. O plano registra a intenção. Thiago decide preferências, marca e escopo.
4. Fazer primeiro a atualização curta de retomada. Depois alinhar catálogos e arquitetura por assunto. Tratar alterações de convenção no `AGENTS.md` em uma proposta explícita para Thiago.
5. Preservar a ordem, o motivo e a data das propostas antigas. Ao deslocar material, conferir referências de entrada, links relativos e âncoras. Não apagar relatórios nem reescrever o resultado histórico como se já conhecesse o código futuro.
6. Testar a retomada. Uma sessão nova deve conseguir explicar o que está pronto, o que aguarda prova, quem está editando o quê e qual é a próxima decisão lendo apenas os documentos de entrada e o trecho pertinente.

<a id="agentes"></a>

## 14. O que cabe no AGENTS.md

O projeto já prevê separação por responsabilidade, testes negativos, verificações completas e navegação por assunto. O primeiro passo é identificar onde a aplicação dessas regras falhou ou ficou difícil. Quando um teste, um tipo ou uma fronteira de código puder impedir a repetição de um defeito, priorizar essa mudança. Acrescentar uma regra escrita só quando ela orientar decisões que o código sozinho não consegue tomar.

O caminho de leitura, o rastreamento de decisões compartilhadas e a identificação do estado da entrega foram ajustados em 14/12. As demais linhas são sugestões para avaliar quando o trabalho correspondente ocorrer. Preferir testar uma regra antes de criar uma obrigação permanente.

| Local | Texto sugerido | Motivo |
|---|---|---|
| Roteiro de leitura aplicado | “Para trabalho antes da bancada, consulte o plano ativo indicado no início do STATUS. Para decisões visuais, confira a aprovação vigente em docs/design/mocks/decisoes.md.” | Evita reiniciar o projeto a partir de uma passagem anterior à fila. |
| Organização alinhada | “Identifique quem decide a regra, quem confirma a ação e quem apresenta o resultado. Preserve a validação definitiva depois de esperas assíncronas quando o estado puder mudar.” | Uma prévia da interface pode ficar antiga antes de uma ação. |
| Contratos de integração | “Modele resultados inconclusivos explicitamente. Em falhas de comunicação, teste o efeito persistido e a próxima ação oferecida ao operador.” | Uma mensagem de erro correta pode coexistir com uma decisão incorreta da fila. |
| Testes de interface | “Ao alterar uma ação compartilhada por várias telas, confira seus consumidores. Inclua uma mudança concorrente ou uma atualização interrompida quando a ação depender de estado remoto.” | Cartão, detalhe, modal e gaveta usam a mesma fila em fluxos diferentes. |
| Documentação alinhada | “Diferencie implementado localmente, verificado em simulação, integrado no Git e verificado em bancada. Associe o resultado à versão examinada.” | O mesmo HEAD identificou entregas locais diferentes. |
| Identidade, após implementar os perfis | “A marca da instalação vem da configuração compartilhada. Textos públicos, símbolos e cores de destaque devem seguir o perfil. Preserve as cores de estado e o crédito do autor.” | Evita duplicar a aplicação e misturar nome público com identificadores internos. |

Evitar colocar no arquivo contagens de testes, relatos de incidentes, limites de desempenho ainda não medidos, instruções específicas de uma conversa ou listas extensas de componentes que mudam a cada entrega. Avaliar se o mapa detalhado de módulos cabe melhor em `ARCHITECTURE.md`. Preservar no arquivo de entrada as regras indispensáveis para trabalhar sem comprometer dados, operação e testes.

### Itens que continuam reservados para outras decisões

A [lista original de 15 prioridades](central-de-planejamento.md#as-15-prioridades-originais) mantém sua numeração. Uma revisão de telemetria não encerra toda a proposta de alertas. Uma gaveta funcionando também não encerra o trabalho de experiência móvel.

- Preservar [estoque, projetos, histórico por trabalho, estatísticas, manutenção, perfis de fatiamento e custos](relatorio-de-melhorias.md). A [atenção e troca de filamento](filament-attention.md) tem plano próprio. A opção de sensor físico depende da bancada.
- Manter as propostas de prévia 3D, QR Code, modo TV, notificações, reservas e passagem de responsabilidade. WhatsApp continua adiado e o [portal público de visitantes](visitor-requests-discarded.md) permanece descartado.
- Preservar V11, V12 e V13 nos critérios visuais posteriores. Não antecipar o tema escuro nem duplicar a gaveta. Conferir a [proposta de arquivos de teste para desenvolvimento](dev-upload-fixtures.md) antes de tratar qualquer comando novo como disponível na cópia atual.

<a id="fichas"></a>

## 15. Fichas curtas para as próximas sessões

Usar uma ficha por vez. Para iniciar o diagnóstico, usar a segunda ficha. A primeira serve para completar a evidência de tela ou conferir uma mudança posterior na fila.

### Conferência independente da entrega do Neon

```text
Confira os cenários de navegador de A06, M06 e A03 registrados em docs/plans/roteiro-antes-da-bancada.md, seção 4. Use uma instalação temporária com simuladores e duas abas. Registre as ações permitidas, o item que efetivamente começou, a recuperação e o estado de cada sensor. Separe a ressalva de CSP anterior à fila de erros novos. Para M02 e A02, confira a suíte dirigida se houver mudança posterior no adaptador. Evite repetir a auditoria geral. Não edite o aplicativo nem use hardware.
```

### Diagnóstico arquitetural antes dos perfis

```text
Mapeie três decisões no código atual do Seal Print Hub. Quem pode iniciar a próxima peça, como o Hub distingue um disparo confirmado de um inconclusivo e como cada tela escolhe a informação de fila ou sensor mais recente. Siga o caminho da interface até o serviço, o adaptador e a persistência. Identifique o que já é compartilhado, onde há divergência comprovada e o que pode esperar o redesign. Para cada intervenção sugerida, traga o teste de preservação, os arquivos envolvidos, o custo e a menor mudança útil. Entregue um plano em leitura, sem reescrever módulos.
```

### Revisão dos documentos ao receber outro lote

```text
Confira a nova entrega diante das seções 13 e 14 de docs/plans/roteiro-antes-da-bancada.md. Registre o que mudou desde 14/12. Identifique qualquer instrução histórica que ainda pareça atual e corrija na fonte, preservando decisões, relatórios e pendências físicas. Proponha separadamente mudanças de convenção. Não altere a aplicação, apague documentos ou publique.
```

### Retomada do trabalho visual

```text
Confira a situação dos perfis Seal e LAPIN e leia a ficha de identidade, as decisões visuais e o roteiro V01 a V10. Quando os perfis estiverem prontos, prepare apenas o primeiro mock com dados simulados, painel, barra, cartões, filtros e gaveta B. Compare ciano e amarelo no Seal e preserve o LAPIN amarelo, o letreiro e o símbolo provisório. Mostre o resultado para a escolha de Thiago. Faça o segundo mock depois dessa decisão e aguarde aprovação antes de editar o aplicativo.
```

### Modelo de resposta para a central

| Campo | Preencher na próxima entrega |
|---|---|
| Base | Branch, HEAD, alterações locais relevantes, arquivos novos e intervalo analisado. |
| Objetivo e responsável | Qual tarefa foi pedida e quem trabalhou nela. |
| Antes e depois | Reprodução, resultado esperado, resultado observado e arquivos relacionados. |
| Provas | Testes dirigidos e completos, resoluções, configurações simuladas e falhas registradas. |
| Limitações | O que não foi exercitado, o que exige hardware e o que ficou fora do escopo. |
| Decisão | O que pode avançar, o que permanece aberto e a próxima ficha curta. |

**Retomada imediata.** O relatório do Neon foi recebido e os testes passaram. Usar a ficha de diagnóstico arquitetural. Registrar as lacunas de verificação da seção 4, preservar as 15 prioridades e preparar a primeira tarefa dos perfis apenas quando estiver claro o que a interface precisa receber.

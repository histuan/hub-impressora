# Central de planejamento do Seal Print Hub

**Atualização de 14 de dezembro de 2026.** A Seal 03 concluiu o plano dos perfis de instalação. As [quatro pendências da Seal 02](#pendências-da-seal-02) continuam abertas. Consulte a [rodada ativa](#rodada-ativa) antes de abrir outra conversa.

## Para iniciar a nova central

```text
Assuma a coordenação do Seal Print Hub. Leia AGENTS.md, o início de docs/STATUS.md, a fase atual em docs/PHASES.md e as seções iniciais de docs/plans/central-de-planejamento.md. Confira a rodada ativa, o último retorno e o Git local, inclusive arquivos sem commit. Consulte somente os trechos pertinentes do roteiro antes da bancada. Preserve as 15 prioridades e as ideias adiadas. Informe onde continuar e o que depende de decisão. Não duplique sessões nem implemente mudanças nesta retomada.
```

Para economizar contexto, leia os trechos necessários conforme a pergunta. O [relatório original de melhorias](relatorio-de-melhorias.md) contém as propostas, motivos, medições e exemplos. Os [seis prompts](melhorias-visuais.md) cobrem só uma parte desse material. A lista abaixo serve para encontrar as ideias, inclusive as que ficaram de fora dos prompts.

## Rodada ativa

**Próxima decisão.** Avaliar a [proposta da Seal 03](#proposta-da-seal-03-para-aprovação) e a [ficha dos perfis](identidade-print-hub.md). A implementação e a abertura de PR ainda aguardam autorização. Os links das conversas ficam em `docs/plans/rodadas.local.md` na máquina de planejamento, fora do Git. A revisão em outra máquina deve usar os registros deste documento e o código da versão examinada.

## Rodadas concluídas

- **Seal 01 | Commits da fila e testes de G-code.** Rodada tecnicamente concluída. A fila e `npm run dev:upload` estão juntas na branch local `feat/queue-and-dev-upload-fixtures`. O Neon registrou 332/332 testes. A revisão independente confirmou 71/71 testes, três impressões simuladas e quatro capturas comparativas do cabeçalho corrigido em `06b09fb`.
- **Seal 02 | Diagnóstico arquitetural.** Em `f8539e7`, passaram 71/71 testes dirigidos. A sessão reproduziu quatro divergências em simulação. Nenhuma exige refatoração prévia para planejar a identidade. Preservar a ordem transacional, o despacho comum, o isolamento USB e a idade individual dos sensores. A sessão não repetiu a suíte completa, o navegador ou a bancada.
- **Seal 03 | Plano dos perfis Seal e LAPIN.** A sessão conferiu a [ficha de identidade](identidade-print-hub.md) em `f8539e7` e devolveu o resumo à central. Fez o planejamento em leitura, sem compilar ou testar os perfis.

### Proposta da Seal 03 para aprovação

- Usar uma interface e selecionar a marca na compilação. O valor de `PRINT_HUB_BRAND` no processo prevalece sobre o arquivo de ambiente. Sem a variável, usar `seal`. Antes da primeira atualização no laboratório, configurar `PRINT_HUB_BRAND=lapin`. Rejeitar valor vazio ou desconhecido antes de substituir o pacote existente.
- Empacotar apenas os recursos do perfil escolhido, inclusive o favicon. Preservar crédito, letreiro, foca provisória, cores atuais, identificadores técnicos e cadastros existentes. Manter a fila, o despacho e a telemetria fora deste trabalho.
- Provar as duas ordens de compilação na mesma pasta de saída, a compilação do Seal sem os PNGs do LAPIN e a ausência de resíduos institucionais. Conferir Vite e Hub, instalações novas e existentes, implantação simulada com `--env-file` alternativo e preservação do pacote anterior em caso de configuração inválida.

## Pendências da Seal 02

Tratar em entregas técnicas próprias. Priorizar os dois primeiros itens antes da bancada. Ao revisar, distinguir reproduções destes casos de outros problemas.

| Achado | O que demonstrar na correção |
|---|---|
| 1. Uma falha antes do envio pode retirar a peça da fila. | Falhar na segunda consulta de espaço do Moonraker e no `/ensure` do Marlin. Com zero pedidos de impressão enviados, conservar a posição. Uma resposta inconclusiva após envio continua sem repetição automática. |
| 2. O histórico registra recusa e incerteza como a mesma falha. | Distinguir início confirmado, recusa, resultado inconclusivo e fila remota nos envios direto, com prévia e pela fila. Preservar registros antigos e indicar quando é preciso conferir a máquina. |
| 3. A versão atribuída à análise pode ser anterior à leitura dos itens. | Incluir e remover itens durante a análise, falhar a atualização seguinte e conferir se duplicidade e disponibilidade correspondem aos dados mais recentes. |
| 4. Uma resposta HTTP atrasada pode reabrir na tela um trabalho encerrado. | Entregar o evento terminal antes da resposta de início e verificar que o histórico e a mensagem preservam o estado final. Repetir no navegador a reprodução feita nas funções web. |

## Uma conversa por rodada

1. A central cuida do produto, prioridades, decisões e sequência. Quando Thiago disser “vamos para a próxima”, conferir o retorno anterior e abrir uma conversa nova no projeto `hub-impressora` com o título “Seal NN | Objetivo”. Enviar só a ficha da rodada, sem copiar o histórico inteiro.
2. Incluir na ficha o objetivo, a versão e a pasta certas, o que já foi feito, as referências mínimas, o escopo, as provas esperadas e o destino do resumo. Se o Neon já recebeu a tarefa, a sessão aguarda o material. Se a própria sessão vai executar a tarefa, indicar a primeira ação autorizada.
3. Confirmar que a conversa foi criada e entregar a Thiago o link, o que anexar e o prompt pronto para o Neon quando couber. Thiago encaminha o prompt ao Neon manualmente. Se a criação falhar, entregar a ficha para abrir a conversa manualmente.
4. Thiago envia os relatórios à sessão da rodada. Ela confere o diff e os testes, prepara os prompts de correção e recebe os retornos até concluir. Levar à central apenas decisões de produto, impedimentos relevantes e o [resumo final](roteiro-antes-da-bancada.md#modelo-de-resposta-para-a-central) em até oito linhas. Manter logs, capturas e revisões extensas na rodada.
5. Para devolver o resumo, a sessão precisa de autorização direta de Thiago na própria conversa. Junto do primeiro anexo, basta escrever “Autorizo o envio do resumo desta rodada para a central de planejamento.” Sem autorização ou ferramenta, deixar o resumo na rodada para a central consultar pelo link.
6. A central atualiza este registro ao receber o resultado, preservando o link anterior, a versão, a evidência e o que ficou pendente. Ao trocar de central, conferir o destino do retorno com Thiago se a rodada ainda estiver aberta. Consultar o último resultado pelo link mesmo que tenha sido enviado à central anterior.

## Ponto de retomada

1. **Versão.** A entrega da Seal 01 soma oito commits de `11314cf` até `f8539e7`. A revisão dirigida cobriu a integração e fluxos selecionados. As verificações físicas seguem nas fases de bancada.
2. **Fila.** Preservar a proposta B e as [correções verificadas antes da integração](roteiro-antes-da-bancada.md#resultado-neon). Permanecem planejados o [rodapé da confirmação da mesa](melhorias-visuais.md#v06-detalhes-e-diálogos), o [seletor pelo ícone central](melhorias-visuais.md#v07-envio-e-validação), a [digitação da quantidade e as notas individuais](print-queue.md#quantidade-e-notas-por-cópia) e o ajuste da gaveta com cinco cópias em [V12B](melhorias-visuais.md#ideias-para-depois). A correção do título do painel é uma entrega separada.
3. **Perfis.** Após aprovação e definição da base, encaminhar ao Neon a [proposta da Seal 03](#proposta-da-seal-03-para-aprovação) junto com a [ficha de identidade](identidade-print-hub.md). Conferir a entrega antes dos mocks.
4. **Visual no PC.** Seguir a [sequência de trabalho](roteiro-antes-da-bancada.md#sequencia). O Neon pode separar os perfis. Astra prepara primeiro painel e barra, depois as outras telas. Thiago aprova os mocks antes de implementar o desenho real. Usar o tempo restante para testar a interface, reduzir dificuldades de manutenção e exercitar falhas com simuladores. As [fases de bancada](../PHASES.md) permanecem abertas.

## O que deve orientar as decisões

- **Na primeira tela do celular**, identificar a máquina, a pendência, o andamento e a próxima ação. Em vez de encolher os controles, aproveitar a área de câmera ausente e recolher especificações secundárias. Manter alertas, confirmação da mesa e informações críticas visíveis.
- **Separar o estado do arquivo do estado da máquina.** Uma peça pode caber na mesa e continuar impedida de começar. Diferenciar leitura desconhecida de zero, fotografia antiga de imagem recente e confirmação vencida de mesa liberada.
- **Usar as medições como referência histórica.** Com duas máquinas sem câmera em 390 × 844, os comandos começavam em 851 px e o segundo cartão em 1.037 px. A borda do último filtro chegava a 507 px e o veredito do envio começava em 1.604 px. Repetir os mesmos cenários após mudanças. Conferir também 1440 × 900, 1024 × 768 e 320 × 568 com A+.
- **Valor para o laboratório.** Relacionar cada impressão a uma pessoa, projeto, material e resultado permite saber onde foram gastos tempo e filamento. O [catálogo de recursos](../FEATURES.md) mostra como demonstrar o que já funciona, incluindo detalhes fáceis de ignorar. Só acrescentar uma capacidade como entregue depois de comprová-la.

## As 15 prioridades originais

Esta é a ordem da [análise de 12 de dezembro](relatorio-de-melhorias.md#17-quinze-melhorias-prioritárias-da-análise-original). As posições preservam a origem das propostas e podem ter uma ordem de execução diferente.

| Nº | Ideia a preservar | Onde aprofundar |
|---|---|---|
| 1 | Informações confiáveis, alertas compreensíveis, validade da mesa e idade da imagem | [§3 e §12](relatorio-de-melhorias.md#3-problemas-prioritários) |
| 2 | Cartões conforme o estado, alternativa sem câmera, progresso e modo lista | [§5](relatorio-de-melhorias.md#5-painel-de-impressoras) |
| 3 | Celular, filtros 2 × 2, busca, retorno, temperaturas, diálogos e barra reduzida | [§6](relatorio-de-melhorias.md#6-responsividade-e-experiência-mobile) e [captura](../design/topbar-compacta-relato.png) |
| 4 | Fila com ordem, destino, cópias, previsão e confirmação humana | [Plano da fila](print-queue.md) |
| 5 | Estoque e consumo de material, separados dos alertas de troca ou falta | [§9.2](relatorio-de-melhorias.md#92-filamentos-e-estoque) e [plano de alertas](filament-attention.md) |
| 6 | Projetos acadêmicos vinculados às impressões | [§9.3](relatorio-de-melhorias.md#93-gestão-de-projetos-acadêmicos) |
| 7 | Histórico por trabalho, pesquisa, linha do tempo e qualidade da peça | [§8](relatorio-de-melhorias.md#8-histórico) |
| 8 | Uso do laboratório, resultados e estatísticas | [§9.4](relatorio-de-melhorias.md#94-estatísticas) |
| 9 | Central de notificações, com WhatsApp em estudo separado | [§9.8](relatorio-de-melhorias.md#98-central-de-notificações) e [§20](relatorio-de-melhorias.md#20-whatsapp-automático-e-integração-com-a-fila) |
| 10 | Prévia 3D do G-code, mantendo a planta 2D simples | [§7.3](relatorio-de-melhorias.md#73-prévia-tridimensional) |
| 11 | QR Code para abrir a impressora da bancada | [§9.10](relatorio-de-melhorias.md#910-qr-code-nas-bancadas) |
| 12 | Modo TV para acompanhar o conjunto de máquinas | [§9.11](relatorio-de-melhorias.md#911-modo-tv) |
| 13 | Manutenção preventiva | [§9.6](relatorio-de-melhorias.md#96-manutenção-preventiva) |
| 14 | Biblioteca de perfis de fatiamento | [§7.6](relatorio-de-melhorias.md#76-biblioteca-de-perfis-de-fatiamento) |
| 15 | Custos e materiais por impressão | [§9.5](relatorio-de-melhorias.md#95-calculadora-de-custos) |

## Ideias além das 15 prioridades

- [Envio e validação](relatorio-de-melhorias.md#7-envio-de-arquivos). Mostrar o resultado antes dos detalhes, indicar compatibilidade e andamento real e estudar o envio único do arquivo junto do contrato da fila.
- [Operação do laboratório](relatorio-de-melhorias.md#9-funcionalidades-para-o-laboratório). Reservas, retirada da peça e passagem de responsabilidade, aplicativo instalável, biblioteca de arquivos e versões, timelapse.
- [Administração](relatorio-de-melhorias.md#10-administração). Saúde do sistema, diagnóstico por impressora, cadastro assistido, usuários e auditoria centralizada.
- [Experiência por tela](relatorio-de-melhorias.md#11-melhorias-por-tela) e [front-end](relatorio-de-melhorias.md#12-melhorias-técnicas-no-front-end). Login, perfil, estados comuns, conexão instável, testes no navegador, desempenho de câmeras e React. Tema escuro depois da versão 1.0.
- [Infraestrutura](relatorio-de-melhorias.md#13-infraestrutura-e-confiabilidade) e [possibilidades futuras](relatorio-de-melhorias.md#14-possibilidades-futuras). Manter a lista completa de estudos, incluindo estimativas com histórico, consumo de energia, gráficos de temperatura, integração com fatiadores, relatórios de pesquisa e detecção assistida por imagem.

## Decisões que continuam valendo

- **Pull requests.** Após integrar os commits atuais e sincronizar a `main`, usar branches por entrega de código, CI ou versão, começando pelos perfis Seal e LAPIN. Abrir o PR em rascunho quando autorizado, revisar o diff e corrigir na mesma branch. Thiago testa e decide o merge. Pequenas mudanças exclusivamente documentais podem seguir direto na `main`.
- **Autoria e distribuição.** Projeto independente de Thiago Uchoa Gomes. Manter [Developed by Thiago Uchoa Gomes](https://github.com/histuan). O LAPIN é o destino da instalação principal, sem alegação de vínculo oficial. Uma base de código, com [identidade por instalação](identidade-print-hub.md). Preservar a possibilidade de distribuir o Seal sem referências institucionais.
- **Identidade.** O [letreiro](../design/mocks/seal/nome.svg) foi escolhido. A [foca ciano com cubo amarelo](../design/mocks/seal/02-ciano/horizontal.svg) é provisória. Não criar novas logos sem pedido. LAPIN permanece amarelo. No Seal, começar pelo amarelo nos controles e comparar ciano na mesma composição antes de decidir. O grafite é para textos e traços. Seguir as [decisões visuais](../design/mocks/decisoes.md).
- **Mocks primeiro.** Painel e barra antes das demais telas. A captura do avatar lembra o protótipo da fila. Conferir protótipo e aplicativo separadamente. Usar dados simulados e manter as prévias em `docs/design/mocks/`.
- **Fora da rodada atual.** WhatsApp adiado sem data. [Portal público de visitantes descartado](visitor-requests-discarded.md). Preservar a exigência de confirmação humana para iniciar trabalhos.

## Como receber uma entrega

1. Identificar a versão analisada e conferir o diff correspondente. Uma sessão que terminou pode ter entregue só uma especificação, um protótipo ou testes.
2. Relacionar cada mudança à seção original e registrar o que foi demonstrado, o que falta e a próxima decisão. Exemplo: o aviso sem câmera caber em 320 px resolve um recorte. A proposta de liberar altura para os controles continua aberta até medir o cartão.
3. Conservar o diagnóstico original. Para uma mudança parcial, registrar o novo resultado com data e evidência ao lado do histórico. Evitar substituir uma proposta detalhada por um resumo ou apagar uma ideia adiada.
4. Entregar uma recomendação e o prompt pronto para a próxima sessão. Só iniciar implementação quando Thiago pedir. Se o trabalho estiver em outra cópia, conferir a presença dos planos e dos arquivos locais antes de concluir que algo sumiu.

<a id="entrega-13-12"></a>

## Retorno da revisão dirigida de 13 de dezembro de 2026

**Registro histórico anterior à implementação.** A [ficha de 13/12](handoff-astra-2026-12-13.md#resultado-13-12) encontrou o plano e o protótipo B em uma cópia anterior. A ordem abaixo foi substituída pelo [roteiro de 14/12](roteiro-antes-da-bancada.md#sequencia). Manter as observações para comparar o resultado das próximas telas.

**O que muda no planejamento**

- **Dados antes de prometer disponibilidade.** A tela ofereceu iniciar com a mesa vencida e o Hub bloqueou com 409. Na reconexão, a confirmação foi invalidada. Sem leitura, o cartão ainda sugere aquecedores desligados. Neon pode planejar o banco da fila agora. Antes da ação “Iniciar próximo”, alinhar com o Astra como representar validade, ausência de dados e alertas.
- **Preservar os reparos do A4.** O aviso presencial cabe, a validação pode ser repetida, dois alertas térmicos aparecem em português e o histórico ganhou atalho, datas com ano e miniaturas sob demanda. A foto 4:3 cabe, mas há controles sobre os cantos. O retorno na mesma conta perde a busca. Sair e entrar com outra conta limpou o estado nas abas testadas.
- **Cobrar espaço recuperado.** Em 390 px, a barra começa em 785, as ações em 851, o segundo cartão em 1.037 e o veredito do envio em 1.604. Em 320 com A+, corrigir o recorte custou 36 px de altura. A nova composição deve mostrar a ação inteira e preservar a orientação. As medidas e os cenários estão no [roteiro atualizado](melhorias-visuais.md).
- **Verificação técnica pendente.** Build e 18 testes web passaram. A inspeção encontrou evento de CSP nos dois front-ends comparados, 401 inicial sem sessão, recortes e controles parcialmente cobertos pela navegação. A revisão não encerra uma fase.

### Ordem proposta em 13/12, preservada para consulta

| Ordem | Modelo | Entrega e condição de avanço |
|---|---|---|
| 1 | Neon | Planejar [Q1](print-queue.md#7-ordem-de-execução-e-gates) e aguardar avaliação. Após aprovação, entregar contratos, migração 005, regras e testes de banco. Sem gaveta nesta etapa. |
| 2 | Neon | Em tarefa própria, T01 para §§3.1 a 3.3. Distinguir leitura ausente, antiga e zero, informar a validade da mesa e tratar reconexão em HTTP e eventos. Planejar antes de editar o núcleo. Em Q2, avaliar §3.5 separadamente da análise de vários destinos. Confirmar com Thiago antes de mudar o transporte. |
| 3 | Neon | Completar Q2, Q3 e Q4 conforme os critérios de cada etapa. Entregar a gaveta B funcional uma vez, sem sexta aba ou início automático. Demonstrar ordenação, cópias, permissões, reenvio e confirmação humana. Depois conferir o [catálogo](../FEATURES.md) e separar [perfis de instalação](identidade-print-hub.md). |
| 4 | GPT-6.3 Astra | Pular a etapa 3 do roteiro. Na etapa 4, primeiro painel e barra V01 a V05, depois da escolha de Thiago as demais telas V06 a V09. Usar a fila entregue ou identificar explicitamente a simulação. Preservar letreiro, foca provisória e amarelo LAPIN. Comparar ciano e amarelo do Seal. |
| 5 | GPT-6.3 Astra | Só após aprovação da cor e das duas prévias, aplicar etapa 5, revisar V10 e comparar as medidas. Em V12B revisar a integração de Q3 sem duplicar a gaveta. |
| 6 | Neon | Etapa 6 e T02 nos dois perfis. Separar o diagnóstico técnico de CSP e console da avaliação de layout. Conferir regressões com testes, navegador e `npm run check`. Thiago valida no PC e decide o avanço. |

**Demais propostas em aberto.** Para as prioridades 5 a 15, sugerir Neon nos dados e regras de estoque, projetos, histórico por trabalho, estatísticas, notificações, manutenção, perfis de fatiamento e custos. Astra conduz a experiência dessas telas, a prévia 3D, QR e modo TV. Neon verifica os contratos e o custo no Pi quando cada tema for escolhido. Lista compacta V11 e tema escuro V13 ficam com Astra em rodadas futuras. Permanecem as ideias além das 15 e os adiamentos existentes. Nenhum desses trabalhos começou nesta revisão.

### Próxima instrução

O pedido antigo para planejar Q1 foi atendido. Retome pela [rodada ativa](#rodada-ativa).

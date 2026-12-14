# Retomada do Astra após as revisões da fila e da interface

**13 de dezembro de 2026 · Revisão dirigida, sem implementar.** O objetivo do próximo chat é atualizar os prompts a partir do que existe no aplicativo, preservar as correções anteriores e decidir quem deve tratar cada pendência do [relatório do Astra](relatorio-de-melhorias.md). A revisão técnica geral tem [registro próprio](../ops/handoff-revisoes-2026-12-13.md).

## Prompt para o chat de revisão com GPT-6.3 Astra

```text
Faça a revisão dirigida de docs/plans/handoff-astra-2026-12-13.md. Leia também o ponto de retomada de docs/plans/central-de-planejamento.md. Confira os commits, o diff local e quais partes da fila existem no aplicativo além do protótipo B.

As revisões gerais seguiram outra lista. Mantenha cada proposta original do Astra em aberto até verificar seu objetivo específico. Teste os fluxos afetados no navegador com dados simulados, nas quatro resoluções da ficha. Para cada sobreposição, registre o que a correção resolveu, a evidência e o que ainda falta. Diferencie regressões, melhorias e casos sem prova.

Preserve o relatório original e as 15 prioridades. Registre os resultados nesta ficha e atualize somente os prompts e o catálogo afetados. Não altere o aplicativo, implemente a fila, redesenhe a logo ou crie os mocks finais. Entregue à central uma ordem recomendada, o responsável sugerido por pendência e o próximo prompt pronto para copiar.
```

## 1. Onde a revisão começa

Leia [AGENTS.md](../../AGENTS.md), o início de [STATUS](../STATUS.md) e a fase atual em [PHASES](../PHASES.md). Confira `git status --short --branch`, `git log -8 --oneline`, `git diff HEAD --stat` e os arquivos novos em `docs/plans/` e `docs/design/mocks/`. Use a mesma pasta local. Alguns documentos, a captura da barra e os vetores ainda estavam fora do Git.

| Referência | Evidência na cópia examinada | Consequência para o próximo chat |
|---|---|---|
| `41b1330` | [Especificação](print-queue.md) e [protótipo aprovado](../design/queue-proposals-mock.html) da proposta B, gaveta à direita. | A sessão de desenho da fila terminou. Verificar implementação à parte. |
| `7080f53`, `7d8e758`, `ee760b5` | Lotes técnicos anteriores. A perda de conexão pode invalidar a confirmação da mesa no servidor. | Verificar o efeito na tela. A expiração por tempo é outro caso. |
| `aad33c7` | Lote A4. Última mudança observada em `apps/web/src`. Houve ajustes visuais e de sincronização entre abas. | Começar por `git show aad33c7 -- apps/web/src`, filtrando pelos arquivos da tabela abaixo. |
| `11314cf` | Lote A5 já em `main`. No front-end, o commit mudou testes. O handoff técnico ainda descrevia A5 como futuro. | Usar `git diff 41b1330..HEAD --stat -- apps/web` e conferir os commits posteriores. Evitar repetir a revisão geral. |
| Alterações locais após A5 | Nove arquivos modificados, envolvendo Marlin, estado da impressora, implantação e testes. Nenhum em `apps/web` neste levantamento. | Ler o diff atual de [PrinterService](../../apps/hub/src/services/printer.service.ts) se ainda existir. Reavaliar reconexão e mesa sem atribuir alterações locais a um modelo. |

**Fila na cópia examinada.** A última migração encontrada foi `004_user_avatars.ts`. A [política existente](../../apps/hub/src/core/queue-policy.ts) trata de reenvio duplicado. O estado `queued` já aparece no histórico. Não encontrei a tabela `print_queue`, o serviço, as rotas ou o componente `QueueDrawer` previstos por Q1 a Q3. Se surgirem em outro commit ou checkout, registrar a referência e revisar apenas o que restar. Se continuarem ausentes, usar a gaveta como proposta de design e manter a fila fora dos recursos entregues. Não bloquear o exame das telas existentes.

## 2. O que vale conferir de novo

As correções da outra frente estão descritas em [CHANGELOG](../../CHANGELOG.md) e no [relatório de revisão](../revisao-gpt-2026-12-12.md). Os identificadores U e S pertencem a essa revisão. Os números decimais e V pertencem ao roteiro visual do Astra. Uma coincidência de efeito na interface não significa que a proposta inteira foi aplicada.

| Caso | O que já existe no código | O que ainda precisa de evidência |
|---|---|---|
| U01, U02 e S01 · V05 | [CSS da câmera](../../apps/web/src/styles/camera.css) permite crescer o aviso. [Texto do cartão](../../apps/web/src/core/printer-view-model.ts) considera a ausência de câmera. | Em 320 × 568 com A+, verificar se toda a orientação presencial aparece. Em 390 × 844, medir a altura do cartão e a primeira ação. Compactar o espaço segue como proposta separada. |
| U03 · V07 | [Relatório de validação](../../apps/web/src/pages/upload/ValidationReportCard.tsx) ganhou “Tentar novamente”. | Simular falha temporária e repetição com o mesmo arquivo. Trocar o destino e verificar que o resultado antigo não prevalece. |
| U04 · V06 | [Diálogos](../../apps/web/src/styles/modals.css) usam `contain` para a câmera. | Com imagem sintética 4:3 marcada nos quatro cantos, verificar ampliação e confirmação de mesa. Testar perda da imagem entre passos. |
| U05 · 3.3 e V02 | [Aviso persistente](../../apps/web/src/components/PrinterStateCallout.tsx) e `resolvePrinterCallout` localizam dois alertas térmicos e recolhem os detalhes técnicos. | Preservar esse caso. Examinar outros erros e estados offline que ainda usam `status.message` diretamente. Classificar 3.3 por cenário. |
| S03 a S05 · V08 | [Miniaturas](../../apps/web/src/components/JobThumbnail.tsx) com carregamento sob demanda, [atalho de busca](../../apps/web/src/pages/HistoryPage.tsx) visível no desktop e [ano em datas antigas](../../apps/web/src/core/formatters.ts). | Conferir teclado, largura estreita e virada de ano. Remover pedidos duplicados dos prompts caso se confirmem. |
| A4 · V04 e V09 | [Sincronização](../../apps/web/src/context/HubContext.tsx), [perfil](../../apps/web/src/pages/ProfilePage.tsx) e [troca de conta](../../apps/web/src/App.tsx) foram alterados. | Distinguir voltar à tela na mesma conta de trocar de usuário. Não restaurar formulários, arquivos ou filtros da pessoa anterior. |

## 3. Pendências reservadas ao Astra

Estas são hipóteses para reproduzir. Não executar correções nesta passagem.

| Referência | Próximo teste | Encaminhamento sugerido se confirmado |
|---|---|---|
| 3.1 · leitura indisponível | Comparar máquina offline, zero válido e reconexão. `safeGetStatus` ainda preenche temperaturas com zero no erro. Ver [ThermalStrip](../../apps/web/src/components/ThermalStrip.tsx). | Astra define a mensagem. Neon trata eventual dado ausente no contrato T01, em tarefa separada. |
| 3.2 · validade da mesa | Com dados simulados, comparar 25 horas com prazo de 24, um prazo diferente, vencimento com a página aberta e reconfirmação. Conferir cartão, detalhe e envio contra a [regra do servidor](../../apps/hub/src/core/bed-state.ts). | T01 se faltar validade confiável. Astra harmoniza a apresentação em V02. |
| 3.4 · atualidade da imagem | Em [CameraView](../../apps/web/src/components/CameraView.tsx), distinguir o instante da solicitação `tick` do carregamento bem-sucedido. Simular atraso, falha e retorno à aba. | Astra em V02. Evitar prometer o horário da captura física. |
| 3.5 · envio repetido | [UploadPage](../../apps/web/src/pages/UploadPage.tsx) ainda passa o arquivo à validação e à partida. Contar as transferências com arquivo fictício e servidor simulado. | Neon avalia junto ao contrato Q2 antes de qualquer mudança de transporte. V07 cuida da tela. |
| 5.1, 6.1 a 6.8, S01 e S02 | Medir cartão, filtros, textos operacionais, ações e barra. Comparar a [captura](../design/topbar-compacta-relato.png) com a gaveta fechada no protótipo e com os menus reais do app. Conferir 720, 721, 768 e 820 px. | Astra nos mocks. O recorte do protótipo não prova o mesmo defeito no React. |

## 4. Entrega esperada

1. Abrir só os fluxos afetados com dados simulados em 1440 × 900, 1024 × 768, 390 × 844 e 320 × 568. Incluir A+, teclado e toque. Separar falhas de console, CSP, recorte e sobreposição. Se algo não puder ser reproduzido, indicar qual evidência falta.
2. Registrar por item a situação, o cenário, o arquivo, a evidência e o responsável recomendado. Distinguir confirmado na tela, presente só no código, parcial, regressão e pendente. Preservar as medições históricas com a data original.
3. Acrescentar os resultados em uma seção datada no fim desta ficha. Referenciar a seção do [relatório original](relatorio-de-melhorias.md) sem reescrevê-la. Atualizar o [roteiro de seis etapas](melhorias-visuais.md) e o [catálogo](../FEATURES.md) apenas onde os fatos mudaram. Exemplo: se o aviso sem câmera couber em 320 px, registrar U01 como verificado. Manter a proposta 5.1 aberta até medir o espaço recuperado e a posição dos controles. Separar fila planejada da disponível e preservar a gaveta B sem criar uma sexta aba.
4. Manter as [decisões de marca](../design/mocks/decisoes.md). A etapa 3 fica pulada. O letreiro foi escolhido e a foca ciano com cubo amarelo é provisória. O LAPIN mantém o amarelo. A comparação de cores do Seal ocorre nos mocks. Filamento, WhatsApp e outras propostas continuam fora da revisão.

5. Devolver à [central de planejamento](central-de-planejamento.md) o caminho da ficha atualizada, a ordem sugerida e um único próximo prompt. A central decide com Thiago o que executar. Não iniciar outra sessão automaticamente.

**Verificação deste levantamento.** Em `11314cf` com as alterações locais descritas, `npm test --workspace @lapin/web` passou em 18 de 18 testes. O levantamento não incluiu inspeção de navegador nem a suíte completa. As evidências de tela são o foco da próxima sessão.

<a id="resultado-13-12"></a>

## 5. Resultado da revisão dirigida de 13 de dezembro de 2026

**As 15 prioridades continuam abertas.** O caso mais importante para a fila é a diferença entre mesa confirmada e confirmação ainda válida. Com a confirmação vencida, o cartão e o detalhe indicaram “Pronta”, o envio ofereceu iniciar e o Hub recusou a partida. Antes de exibir “Iniciar próximo”, a gaveta precisa distinguir essas condições. A [central](central-de-planejamento.md#entrega-13-12) reúne a sequência recomendada e o próximo prompt.

### Base comparada e fila

- `main` em `11314cf`, seis commits locais à frente de `origin/main`, uma árvore de trabalho. O diff local inicial tinha dez arquivos rastreados, 314 inserções e 175 remoções, incluindo `docs/STATUS.md`. Nenhuma edição local em `apps/web`. O [relatório de 12/12](relatorio-de-melhorias.md) e os planos locais continuam fora do Git. Usar esta cópia.
- `git diff 41b1330..HEAD --stat -- apps/web` mostrou 26 arquivos. `7080f53` incluiu sincronização de estado. `7d8e758` tratou de protocolo e validação. `ee760b5` incluiu revogação da mesa ao perder conexão. `aad33c7` foi a última mudança em `apps/web/src`. Em `11314cf`, o único arquivo web alterado foi `test/web-core.test.ts`. O diff local de [PrinterService](../../apps/hub/src/services/printer.service.ts) antecipa a repetição de uma revogação pendente em estados não offline. A simulação de reconexão simples não isola o efeito dessa alteração nem cobre falha de gravação.
- **Q1 a Q4 pendentes nesta cópia.** `41b1330` trouxe [plano](print-queue.md) e [protótipo B](../design/queue-proposals-mock.html). A [última migração](../../apps/hub/src/db/migrations/004_user_avatars.ts) é 004. A [política de duplicatas](../../apps/hub/src/core/queue-policy.ts) e `queued` em [jobs](../../packages/shared/src/types/job.ts) já existiam. A busca em `apps` e `packages` não encontrou `print_queue`, repositório e serviço da fila, rotas de gestão, `QueueDrawer` ou testes do fluxo Q1 a Q3. Painel, envio, detalhe e histórico não ofereceram gestão da fila. Q4 depende das entregas anteriores. Nenhuma conclusão sobre trabalho não disponível nesta cópia.

### Painel e detalhes medidos no Chrome

Cenário dos [§§5 e 6](relatorio-de-melhorias.md#6-responsividade-e-experiência-mobile). K1 Max imprimindo, Ender-3 V2 com mesa ocupada, ambas sem câmera. Valores arredondados em pixels CSS, sem rolar. A posição é a borda superior de `.acts` a partir do topo. O segundo cartão fica ao lado do primeiro nas duas larguras maiores.

| Janela | Altura do cartão ativo | Área sem câmera | Comandos em 12/12 | Comandos agora | Comandos no detalhe agora | Topo da barra inferior |
|---|---:|---:|---:|---:|---:|---:|
| 1440 × 900 | 647 | 275 | 862 | 862 | 358 | ausente |
| 1024 × 768 | 618 | 225 | 832 | 832 | 370 | ausente |
| 390 × 844 | 715 | 172 | 851 | 851 | 772 | 785 |
| 320 × 568, A+ | 738 | 180 | 836 | 872 | 843 | 507 |

**Regressão de espaço confirmada em 320 px com A+.** Com a mesma aplicação de teste e o front-end de `41b1330`, o texto ultrapassava a área da câmera em 4 px. Em `11314cf`, [camera.css](../../apps/web/src/styles/camera.css) permite crescer de 144 para 180 px. A orientação cabe inteira e as ações descem 36 px. Preservar a legibilidade ao substituir o retângulo por uma faixa. Em 390 px os dois builds deram 302 px para o início do cartão e 1.037 px para o segundo. A primeira ação continua 66 px abaixo do início da barra. O detalhe deu 772 px em **ambos** os builds. A diferença em relação aos 793 px históricos não demonstra uma melhoria do A4.

| Caso e fonte | Evidência e classificação | Trabalho restante e modelo |
|---|---|---|
| U01, U02, S01 · [cartão](../../apps/web/src/components/PrinterCard.tsx) e [aviso](../../apps/web/src/core/printer-view-model.ts) | **Verificados os dois reparos.** Em 320 A+, a descrição inteira coube e o aviso da máquina sem câmera pediu conferência presencial. No front-end anterior o aviso ainda sugeria câmera. | **Astra V03/V05**, §§5.1 a 5.3, 6.1 e 6.4. S01 continua aberta. Destacar trabalho, previsão e ação. Bico e mesa mediram 13 px nos rótulos e 15 px nos valores a 100%, em colunas no desktop e tablet, empilhados nos celulares. Validar leitura com A+ e preservar alertas. |
| §§5.5, 5.6, 6.2 e 6.3 · [painel](../../apps/web/src/pages/DashboardPage.tsx) | **Persiste.** Em 390, Tab alcançou “Ação necessária” com a borda em 399 px e a faixa acabando em 380. “Prontas” terminou em 507. Em 320 A+ a faixa rolável mediu 530 px. Busca e ordem começam em linhas separadas, com 52 px de diferença no topo. | **Astra V04**. Testar grade 2 × 2, busca sempre acessível e ordem compacta. Reavaliar o bloco de cadastro com frota existente. |
| §§6.6 e 6.7 · [detalhe](../../apps/web/src/pages/PrinterDetailPage.tsx) e [diálogo](../../apps/web/src/components/BedConfirmModal.tsx) | **Persiste.** Em 390 a barra fixa cobre parte das ações no detalhe ativo. A rolagem permite alcançá-las. Em 320 A+ a área de inspeção presencial tinha 312 px em 202 px visíveis. A caixa exige rolagem interna. Avançar levou o foco à segunda caixa. No cancelamento, o foco inicial foi “Manter impressão”. | **Astra V06**. Dar prioridade aos comandos e sinalizar a continuação do diálogo. Preservar foco e as duas confirmações. |
| §6.8 · [protótipo](../design/queue-proposals-mock.html) e [barra real](../../apps/web/src/components/Topbar.tsx) | **Dois contextos.** B fechada em 390 reproduziu a [captura](../design/topbar-compacta-relato.png), com 29 × 21 e 45 × 38. Em 720 a conta coube. Em 721, 768 e 820 terminou em x=855 nesta execução, contra 838 no relato. No React com toque, status e conta mediram 44 × 44 em 320 e entre 721 e 1080. Em 390 e 720, “Hub online” ficou visível, com 99 × 44 e conta de 44 × 44. | **Astra V01**. Conservar os dois menus, operados por toque e teclado. Diferenciar os estados compactos sem depender da cor. Em janela de 320 com 15 px reservados à rolagem, os dois menus começaram em x=−3 nos dois builds. Na emulação móvel sem essa reserva, o menu do Hub começou em x=12. Verificar as duas modalidades. |

### Dados, imagens e ações

Os números abaixo remetem aos [problemas prioritários do Astra](relatorio-de-melhorias.md#3-problemas-prioritários). U e S identificam a [revisão geral](../revisao-gpt-2026-12-12.md). Cada resultado vale para o cenário descrito.

| Caso e fonte | O que o teste demonstrou | Pendência e responsável |
|---|---|---|
| 3.1 · [PrinterService](../../apps/hub/src/services/printer.service.ts), [ThermalStrip](../../apps/web/src/components/ThermalStrip.tsx) | **Alta, persiste.** Ao lançar erro em `getStatus` do simulador e recarregar, o retorno de contingência mostrou “0° Desligado” e “0° Fria”. Com zero válido em repouso, os mesmos textos. Com `setOffline(true)`, o simulador manteve 26° e 25° sem indicar a idade. | **Neon T01** deve distinguir ausência, medição antiga e zero válido em HTTP e eventos. **Astra V02** mostra “Sem leitura”, preserva zero real e identifica a última medição confiável. |
| 3.2 · [regra do Hub](../../apps/hub/src/core/bed-state.ts), [envio](../../apps/web/src/pages/UploadPage.tsx) | **Alta, parcial.** Duas confirmações com 25 h e prazo de 24 h deram “Prontas 2”, detalhe “Pronta” e botão de iniciar após aceitar os avisos. Repetido com prazo de 4,5 s, vencido com o envio aberto. Nas duas situações o Hub recusou com 409 `BED_CONFIRMATION_EXPIRED`. A tela então pediu nova confirmação. Reconfirmar em dois passos permitiu iniciar no simulador (201). Reconfirmar em outra aba também retirou o erro no envio. | **Neon T01** fornece validade calculada, sem fixar 24 h no cliente. **Astra V02/V07** atualiza contador, cartão, detalhe, envio e futura gaveta ao vencer. Manter a checagem na partida. |
| 3.2 · [eventos da mesa](../../apps/web/src/context/HubContext.tsx) | **Correção distinta.** Partindo de duas prontas, desconectar uma baixou o contador para uma. Ao reconectar, a máquina voltou “Não verificada”. | **Neon T02** preserva esse cenário. Ele não comprova a expiração por tempo. |
| U05 · 3.3 · [avisos](../../apps/web/src/core/printer-view-model.ts) | **Parcial.** Injetar separadamente `HEATERS_MAY_BE_ON` e `MARLIN_CANCEL_UNCONFIRMED` exibiu orientação em português, inclusive após recarregar. O original apareceu ao abrir “Detalhes técnicos”. Já `Disconnected` e `Connection timed out` apareceram diretamente no cartão. | **Astra V02** preserva os dois casos e trata erro comum, offline e motivo desconhecido. **Neon T01** verifica quais códigos são confiáveis. |
| U04 · [diálogos](../../apps/web/src/styles/modals.css) e [câmera](../../apps/web/src/components/CameraView.tsx) | **Parcial.** Em 390, foto sintética de 640 × 480 com marcas de 52 px nos quatro cantos. Ampliação e inspeção usaram `contain` em 346 × 194. As quatro marcas aparecem, mas o rótulo cobre parte da superior esquerda e, na inspeção, o botão também encobre parte da direita. | **Astra V06** mantém a proporção e deixa os cantos inteiros visíveis. Testar a área efetivamente coberta, além do valor de CSS. |
| U04 · [confirmação](../../apps/web/src/components/BedConfirmModal.tsx) | **Distinção confirmada.** No passo 2 a foto sai da tela. Induzir falha no próximo quadro por 2,8 s não gerou nova consulta nem retorno. Ao mudar `hasCamera` para falso e emitir `printer.changed`, a tela voltou ao passo 1 presencial, com a caixa vazia e avanço bloqueado. | **Neon** define se o passo final precisa de nova prova de atualidade. **Astra V02/V06** distingue perda de configuração de falha de imagem. Sem prova de detecção contínua. |
| 3.4 · [CameraView](../../apps/web/src/components/CameraView.tsx) | **Persiste.** Com relógio simulado, foto às 12h10, pedido às 12h11 e carga às 12h12, o rótulo mudou para 12h11 antes da carga e ficou assim. Um 503 mostrou erro e a repetição recuperou a foto. Em atividade, “Ao vivo” acompanhou pedidos espaçados em cerca de 2,5 s. Ao simular a volta da aba, nenhum pedido nos primeiros 500 ms. Houve um no intervalo seguinte. | **Astra V02** registra o último recebimento bem-sucedido, indica imagem antiga, solicita atualização ao voltar e revisa a frase “imagem ao vivo” na confirmação. Não inferir hora de captura. |
| U03 · [validação](../../apps/web/src/pages/upload/ValidationReportCard.tsx) | **Reparo verificado.** Após 503, “Tentar novamente” reenviou o mesmo arquivo de 150 B e obteve 200. Na mudança K1 → Ender → K1, a resposta Ender atrasada em 1,3 s chegou por último. A planta permaneceu em 300 × 300 da K1. | **Astra V07** preserva a repetição da validação e o vínculo com arquivo e destino. Não repetir uma partida de resultado incerto. |
| 3.5 · [cliente](../../apps/web/src/api/client.ts) e [serviço](../../apps/hub/src/services/print.service.ts) | **Persiste.** Com arquivo compatível de 210 B, uma parte `file` de 210 B no POST de validação e outra no de partida. O Hub recebeu dois corpos multipart de 397 B cada, com partida 201. | **Neon Q2** avalia separadamente validação multidestino e reuso temporário na partida, com integridade, autorização, validade e custo de disco. Sem decisão de armazenamento. |
| S02 · [§7](relatorio-de-melhorias.md#7-envio-de-arquivos) | **Persiste.** Em 390 com mesa liberada e arquivo aprovado sem avisos, `.verdict-foot` começou em 1.604 px. Ainda há “streaming”, memória e “Calculando SHA-256” durante o fluxo. | **Astra V07** mostra primeiro resultado, restrições e ação. Orientar sobre perfil do fatiador e destino, preservando a planta 2D e avisos. |

### Histórico, retorno e conta

- **S03 a S05 verificados no recorte.** Em [HistoryPage](../../apps/web/src/pages/HistoryPage.tsx), 100 trabalhos simulados geraram 100 imagens com `loading="lazy"`. Antes de rolar, a amostra inicial teve 36, 26, 8 e 6 pedidos nas quatro larguras, respectivamente. A quantidade varia com o navegador. Sem estimativa de ganho de desempenho. Ctrl+K focou a busca nas quatro, com dica visível em 1440. Em 01/01/2027, no fuso de Fortaleza, [formatters](../../apps/web/src/core/formatters.ts) apresentou “hoje”, “ontem” para 31/12 e “30/12/2026 16:23”. **Astra V08** preserva esses resultados. O [§8](relatorio-de-melhorias.md#8-histórico) continua aberto.
- **§6.5 continua aberto.** No [painel](../../apps/web/src/pages/DashboardPage.tsx), selecionar Imprimindo, pesquisar K1, ordenar por impressão, abrir detalhes e voltar restaurou Todas, consulta vazia e ordem de bancada. No histórico, “Peca9” também se perdeu. A posição vertical isolada não comprova a restauração do contexto. **Astra V04/V08** deve restaurá-lo apenas na mesma conta.
- **A4 verificado em um fluxo.** Com painel filtrado, arquivo selecionado e nome de perfil em edição em três abas, sair pela quarta mostrou login nas três. Entrar como membro retornou as quatro ao painel, sem filtro, arquivo ou rascunho anterior visível. **Astra V09 e Neon T02** devem preservar a limpeza de [App](../../apps/web/src/App.tsx) e [HubContext](../../apps/web/src/context/HubContext.tsx). Troca direta sem saída, concorrência de salvamento e sessão expirada durante edição ficaram sem prova.

### Como repetir e interpretar os limites

1. Rodar `npm run build` e `npm test --workspace @lapin/web`. Ambos passaram, com 18/18 testes web. Usar `createHubApp` em loopback, SQLite `:memory:`, diretório temporário, conta fictícia e dois simuladores padrão. Sem carregar o ambiente da instalação. Para a comparação, o Vite recebeu as fontes web anteriores via `git show 41b1330:<arquivo>` em uma compilação temporária, mantendo o Hub atual. Isso compara o front-end, sem reproduzir toda a instalação antiga.
2. Chrome 158 no Windows, teclado no desktop, toque emulado no tablet e nos celulares, A+ de 110% em 320. Usar o cenário da tabela para o painel. Para o envio sem avisos, confirmar a mesa e usar arquivo sintético com modelo Creality K1 Max identificado. Relógio, imagens, histórico e falhas vieram de simulação. A segunda aba do Chrome sem janela continuou visível para a API de visibilidade. A prova da retomada usou evento e estado de visibilidade simulados.
3. **O critério de navegador não passou.** Sem exceção JavaScript não tratada observada. Houve erro de recurso 401 na consulta inicial a `/api/auth/me` sem sessão. Separar dos 503 provocados e do 409 esperado. O evento `securitypolicyviolation` registrou `script-src` para `eval` na carga inicial nos quatro tamanhos e também no front-end de comparação. **Neon** deve isolar a origem em tarefa técnica, mantendo a política. Sem diagnóstico causal nesta revisão.
4. **Geometria.** Não houve rolagem horizontal do documento do app nas amostras. Houve recorte interno nos filtros e interseções com a navegação fixa na posição inicial do detalhe e histórico em 390 e do seletor de envio em 320. São áreas roláveis. Conferir o centro de cada ação com foco e após rolagem antes de declarar bloqueio permanente. O recorte da conta no protótipo tem reprodução própria.
5. Revisão dirigida, sem `npm run check` completo, impressoras físicas, bancada, Pi ou câmera real. Não houve teste funcional de Q1 a Q4, perfis de marca ou recursos só planejados. O app e os arquivos de design ficaram intactos. A referência integral permanece no [§17 e nas demais seções originais](relatorio-de-melhorias.md#17-quinze-melhorias-prioritárias-da-análise-original).

# Print Hub em seis etapas

**Retomada de 14/12.** Q1 a Q4 estão implementadas localmente. O [roteiro até a bancada](roteiro-antes-da-bancada.md#sequencia) organiza o diagnóstico curto, os perfis e o trabalho visual no PC. Use os [resultados de 13/12](handoff-astra-2026-12-13.md#resultado-13-12) como referência de medidas anteriores à fila. As 15 prioridades têm critérios próprios.

Envie um prompt por vez na mesma pasta do projeto. Confira o que o Neon já entregou e pule as etapas resolvidas. **A etapa 3 já tem uma escolha provisória.** Passe dos perfis para os mocks seguindo as [decisões visuais](../design/mocks/decisoes.md). As três rodadas técnicas no fim deste documento são critérios de verificação.

| Etapa | Modelo | Referência |
|---|---|---|
| 1. Fila já implementada | Conferência dirigida | [Evidências e limites](roteiro-antes-da-bancada.md#resultado-neon) |
| 2. Perfis por instalação | Neon | [Ficha de identidade](identidade-print-hub.md) |
| 3. Símbolo da foca | Pular | [Foca provisória e letreiro escolhido](../design/mocks/decisoes.md) |
| 4. Dois mocks | GPT-6.3 Astra | [Painel](#rodada-1) e [demais telas](#rodada-2) |
| 5. Implementação visual | GPT-6.3 Astra | Aplicar os dois mocks aprovados e conferir o [catálogo de recursos](../FEATURES.md) |
| 6. Testes e revisão | Neon | [Verificação técnica](#rodada-3) |

## Antes de implementar

**O LAPIN mantém o amarelo. A cor do Seal será decidida no mock.** Compare os dois destaques com a mesma foca, tipografia, tela, conteúdo e estados. Grafite é a cor do texto. Use fundo branco ou cinza claro e deixe a identidade aparecer no botão principal, no item selecionado e no símbolo.

| Opção | Destaque | Contraste com texto grafite `#141922` |
|---|---|---|
| Seal em ciano claro | `#71DFF5` | 11,39:1 |
| Seal em amarelo ou LAPIN atual | `#FFCC3D` | 11,71:1 |

Os cálculos usam cores sólidas. O ciano sobre branco tem contraste de 1,55:1 e o amarelo de 1,50:1. Para texto e ícones sobre branco, prefira grafite ou, na alternativa ciano, azul-petróleo `#00647A` com contraste de 6,77:1. Confira contornos, foco e estados interativos no navegador.

A decisão de cor não muda a regra de seleção da fila. Selecione a versão do Seal depois de comparar as mesmas situações de impressão ativa, pausa e alerta. A etapa 4 cria apenas protótipos. Os dois precisam de aprovação antes da etapa 5. Os testes de bancada seguem [PHASES](../PHASES.md).

## Prompts para copiar

### 1. Conferir a fila antes dos perfis

A entrega do Neon já inclui a gaveta B, T01 nos pontos de mesa e leituras térmicas, e a prévia com envio único quando disponível. Use a [ficha de conferência](roteiro-antes-da-bancada.md#fichas) apenas para os cenários pendentes. Preserve a confirmação humana, a promoção explícita, o bloqueio com dados antigos e a navegação sem sexta aba. Depois do diagnóstico técnico, retome pela etapa 2.

### 2. Separar Seal e LAPIN · Neon

```text
Implemente a separação por instalação descrita em docs/plans/identidade-print-hub.md. Confira AGENTS.md, docs/STATUS.md e as mudanças locais da fila. Use uma única interface. O padrão será Seal Print Hub sem referências institucionais visíveis. PRINT_HUB_BRAND=lapin mantém LAPIN Print Hub, seu símbolo e o amarelo #FFCC3D.

Deixe a cor de destaque configurável pelo perfil em tokens.css, separada das cores de alerta. Leia docs/design/mocks/decisoes.md. Preserve o letreiro do Seal, use o amarelo atual como referência provisória e mantenha o símbolo substituível. Preserve Developed by Thiago Uchoa Gomes com o link https://github.com/histuan nas duas versões.

Confira builds alternados e configuração inválida, favicon, login, menus e rodapé, com mocks nas quatro resoluções. Rode npm run check. Não duplique telas, renomeie identificadores internos, altere a operação das impressoras ou publique.
```

### 3. Símbolo provisório escolhido

```text
Etapa resolvida para os mocks. Reutilize docs/design/mocks/seal/02-ciano/ e preserve o letreiro em docs/design/mocks/seal/nome.svg. Não gere novas opções nem altere o aplicativo nesta etapa.
```

### 4. Comparar as cores e desenhar as telas · GPT-6.3 Astra

```text
Crie dois mocks HTML navegáveis com dados fictícios, somente em docs/design/mocks/. Leia docs/design/mocks/decisoes.md, docs/plans/melhorias-visuais.md, docs/FEATURES.md e a ficha de identidade. Confira o estado da fila no código. Se a gaveta ainda não estiver implementada, use a proposta B de docs/design/queue-proposals-mock.html como simulação. Preserve os ajustes da revisão A4 que continuarem válidos. Reutilize a foca provisória de docs/design/mocks/seal/02-ciano/ com o letreiro original. Não redesenhe a marca nem altere o aplicativo.

No primeiro mock, desenhe painel, fila, filtros, cartões e barra compacta. Veja docs/design/topbar-compacta-relato.png e a tabela de 13/12 em docs/plans/handoff-astra-2026-12-13.md. Mostre a K1 imprimindo e a Ender com retirada pendente, sem câmera. Compare a posição da ação com a barra e marque como simulados os dados que T01 ainda não fornecer. Inclua um seletor exclusivo da prévia para comparar Seal ciano #71DFF5, Seal amarelo #FFCC3D e LAPIN amarelo. Nas duas versões Seal, mantenha os mesmos dados, símbolo e layout. Use a cor em ações e seleção, grafite nos textos e ícones, fundo claro e alertas independentes. Mostre o resultado e aguarde minha escolha.

Depois, na mesma conversa, aplique a direção aprovada ao segundo mock com detalhes, diálogos, envio, validação, histórico, administração, login e perfil. Teste ambos no navegador em 1440×900, 1024×768, 390×844 e 320×568, inclusive A+. Registre em docs/design/mocks/decisoes.md o que aprovei e o que segue pendente.
```

### 5. Aplicar o design aprovado · GPT-6.3 Astra

```text
Implemente no front-end as duas rodadas visuais de docs/plans/melhorias-visuais.md com base nos mocks e em docs/design/mocks/decisoes.md. Confira AGENTS.md e as mudanças locais. Se faltarem as aprovações da cor ou das telas, indique a pendência antes de editar o aplicativo. A foca é provisória. Preserve o letreiro e mantenha o símbolo substituível.

Integre a foca e a cor escolhida no Seal. Preserve o amarelo #FFCC3D e o símbolo do LAPIN. Reutilize os componentes, textos e tokens. Não leve o seletor de comparação dos mocks para produção. Preserve o crédito, a fila, as permissões e todas as confirmações. Não invente leituras quando faltarem dados.

Comece pela barra e pelo painel. Depois aplique o padrão às demais telas. Confira os critérios de preservação da ficha de 13/12. Use o contrato T01 disponível e registre o que faltar. Compare as posições de comandos e veredito nos mesmos cenários e confira os cantos da imagem com os controles visíveis. Compare a implementação com os mocks em ambos os perfis nas quatro resoluções, com A+, teclado e toque. Confira contraste, erros, estados offline e perda de câmera. Rode npm run check, atualize docs/FEATURES.md e entregue evidências e pendências. Use só dados simulados e não publique.
```

### 6. Verificar os dois perfis · Neon

```text
Revise o resultado das etapas anteriores seguindo a rodada 3 de docs/plans/melhorias-visuais.md. Use AGENTS.md, os mocks aprovados e docs/design/mocks/decisoes.md. Limite as edições a testes e documentação. Trabalhe com simuladores e dados fictícios.

Compile Seal e LAPIN em sequência e em ordem inversa. Confira logo, cores, favicon, crédito e ausência de material institucional na versão Seal. Teste fila, filtros, confirmação da mesa, upload, câmera, histórico e perfis de acesso. Verifique contraste, foco, alvos de toque, sobreposição e recortes nas quatro resoluções com A+ e nas transições da barra, especialmente 720 e 721 px.

Automatize os casos reproduzíveis com a estrutura disponível. Rode npm run check. Compare com a ficha de 13/12. Separe o 401 inicial sem sessão, respostas negativas induzidas, exceções e eventos de CSP. Verifique o bloqueio de eval já observado nos dois builds. Teste 320 com e sem espaço reservado à barra de rolagem. Informe gravidade, reprodução, evidência, correção mínima sugerida e o que ficou sem prova. Não redesenhe a interface, afrouxe regras ou publique.
```

## Contrato comum a todos os prompts

- Leia [AGENTS.md](../../AGENTS.md), o início de [STATUS](../STATUS.md), a fase atual e somente as seções indicadas do [relatório](relatorio-de-melhorias.md). Confira `git status --short --untracked-files=all`. As decisões existentes estão em [VISUAL_IDENTITY](../design/VISUAL_IDENTITY.md). Quando uma proposta mudar uma decisão anterior, explicite a troca e registre o resultado aceito.
- Trabalhe somente na etapa selecionada. As etapas 4 e 5 usam os critérios das rodadas 1 e 2. Preserve edições locais anteriores e o crédito [Developed by Thiago Uchoa Gomes](https://github.com/histuan). Não publique, crie commit ou PR sem pedido. Não use impressoras, contas, contatos ou arquivos reais. Não mude a visibilidade do GitHub.
- Nas etapas visuais, use Impeccable para revisar e Taste quando houver criação de direção visual, se disponíveis. Reaproveite componentes, textos em `apps/web/src/strings/pt-br.ts` e tokens de `apps/web/src/styles/tokens.css`. Mantenha regras responsivas no CSS do domínio. Preserve o destaque aprovado por perfil, grafite nos textos, fundos claros, Plus Jakarta Sans e JetBrains Mono. Não introduza nova marca, telas promocionais ou dados fictícios no produto.
- Antes de corrigir um bug, reproduza e registre uma verificação que falhe antes e passe depois. Para uma funcionalidade, confira os modos de falha e inclua testes positivos e negativos. Não enfraqueça validação, autenticação, estados de carregamento, bloqueios físicos ou confirmações para economizar espaço.
- No navegador real, com equipamentos simulados, confira 1440 × 900, 1024 × 768, 390 × 844 e 320 × 568. Teste A+, teclado, toque, nomes longos e os estados previstos na rodada. Verifique foco, contraste, movimento reduzido, alvos de 44 × 44 px no toque, ausência de sobreposição e rolagem horizontal indevida. Teste ao menos uma largura imediatamente antes e outra depois de cada quebra alterada.
- Rode a verificação específica e, nas implementações, `npm run check`. Registre erros de console e de CSP separadamente. Uma revisão anterior observou bloqueio de avaliação dinâmica de script no login e no painel com API simulada. Compare com a situação anterior, mantenha a política e não declare a rodada aprovada enquanto o critério do projeto falhar.
- Mostre antes e depois no mesmo cenário, medidas, arquivos alterados, `git diff --stat`, falhas restantes e como reproduzir. Após duas tentativas sem resolver o mesmo problema, registre o estado e as hipóteses. Não avance automaticamente para outra etapa.

Ao encerrar cada etapa de implementação, deixe no projeto um registro das decisões, evidências, arquivos, resultados e pendências para o próximo chat. Confira se a cópia usada contém o plano, o [relatório](relatorio-de-melhorias.md) e a [captura original](../design/topbar-compacta-relato.png). Não deixe agentes editarem a mesma pasta ao mesmo tempo.

## Rodada 1

**Painel e barra superior.** Confira primeiro as fontes de dados. Defina a hierarquia em um cartão e aplique o padrão no painel. Use os critérios de estado também nas telas da rodada 2.

### T01 Disponibilidade dos dados

[Regra da mesa](../../apps/hub/src/core/bed-state.ts) · [Estado das impressoras](../../apps/hub/src/services/printer.service.ts) · [Alerta de filamento](filament-attention.md)

Consulte as seções 3.1 a 3.3 e 12.4 do relatório. Antes de exibir estados na rodada 1, confira a validade da mesa, disponibilidade e horário da leitura e o alerta térmico nos dados HTTP e WebSocket. Use a regra configurável do servidor. Se faltar dado, indique a incerteza na tela e registre a dependência para verificação na rodada 3. Continue o restante do desenho. Uma mudança em shared, Hub ou adaptadores exige plano de núcleo próprio. Preserve os bloqueios e evite reproduzir no cliente uma regra de validade fixa.

### V03 Hierarquia visual

Relatório, seção 4. [Tokens](../../apps/web/src/styles/tokens.css) · [Primitivos](../../apps/web/src/styles/primitives.css)

Refine a identidade existente. Primeiro explique quais elementos competem por atenção no painel e valide a direção em um cartão e um formulário. Depois aplique apenas ajustes comuns necessários.

Dê mais peso a estado, progresso e próxima ação. Diferencie texto técnico, títulos e metadados. Alinhe números e unidades, reduza bordas e sombras redundantes e preserve a identificação dos controles. Separe seleção e advertência por forma, ícone e texto. Reserve vermelho para falha e ação destrutiva. Verifique foco, hover, desabilitado, carregamento, contraste, cores forçadas e movimento reduzido. Confira efeitos colaterais nas sete telas. Preserve as fontes e a marca.

### V01 Barra superior compacta

Relatório, seção 6.8. [Relato e medições](relatorio-de-melhorias.md#68-status-e-avatar-desiguais-na-barra-superior) · [Protótipo](../design/queue-proposals-mock.html) · [Topbar](../../apps/web/src/components/Topbar.tsx) · [CSS](../../apps/web/src/styles/shell.css)

![Print recebido, com duas molduras de tamanhos diferentes para o status e a conta](../design/topbar-compacta-relato.png)

O print é a referência do problema. No protótipo reduzido, o indicador e o avatar são elementos de demonstração. Na aplicação eles abrem menus distintos. A correção visual deve respeitar essa diferença.

Reproduza primeiro no protótipo queue-proposals-mock.html com o painel lateral fechado e depois no app real com dados simulados. Compare as caixas e o centro visual dos dois controles.

Use o protótipo original como referência. Na etapa 4, corrija a composição apenas na prévia. Na etapa 5, aplique a direção aprovada ao app. O React já exibe o avatar sem segunda moldura no celular. Centralize iniciais e foto e evite o ponto de conexão isolado numa caixa desproporcional. Mostre “Hub online” onde couber. Quando faltar espaço, use um ícone de conexão reconhecível, diferente por estado mesmo sem cor, com nome acessível. Mantenha áreas de toque de pelo menos 44 × 44 px e iguale os alvos no modo só com ícones. Preserve o avatar circular, a navegação, os dois menus e o comportamento do desktop. Não implemente a fila nesta tarefa.

Verifique 320, 360, 361, 390, 720, 721, 768, 820, 860, 861, 1024, 1080 e 1081 px, além das resoluções do contrato. Em 721, 768 e 820 px o protótipo deixou parte da conta fora da tela. Garanta que o cabeçalho inteiro caiba sem recortar conteúdo. No app teste administrador e membro, foto e iniciais, conectado, reconectando e desconectado, zoom, Tab, Enter e Esc. Registre as medidas antes e depois e mostre as duas barras no celular e na largura de transição.

### V02 Estados e alertas

Relatório, seções 3.1 a 3.4, 12.4 e 12.5. [Estado visual](../../apps/web/src/core/printer-view-model.ts) · [Temperaturas](../../apps/web/src/components/ThermalStrip.tsx) · [Avisos](../../apps/web/src/components/PrinterStateCallout.tsx) · [Câmera](../../apps/web/src/components/CameraView.tsx)

Use a [matriz de 13/12](handoff-astra-2026-12-13.md#resultado-13-12). Em T01, Neon deve separar o horário do estado do horário da última medição válida e fornecer a validade da confirmação pelo Hub. Em V02, Astra deve diferenciar zero atual, leitura anterior e ausência, além de atualizar “Prontas” ao vencer o prazo. Preserve os dois alertas térmicos já localizados, a expansão da mensagem técnica e a reconfirmação em outra aba. Inclua erros comuns como “Disconnected”. Na inspeção, revise também o texto que chama a foto de imagem ao vivo.

Unifique disponibilidade e motivo de bloqueio no painel. Na rodada 2, reaproveite a mesma regra nos detalhes e no envio. Substitua temperaturas desconhecidas por “Sem leitura”. Mostre a última leitura válida quando houver. Indique confirmação vencida e ofereça reconfirmar. Apresente alertas persistentes em português, com detalhes técnicos expansíveis. Distinga Hub, máquina e câmera desconectados. Na câmera, indique a hora do último recebimento bem-sucedido, sinalize imagem antiga e atualize ao retornar à aba. Mantenha a proteção da confirmação remota.

Teste offline sem leituras, zero válido, confirmação que vence com a página aberta, reconexão, perda de imagem, alerta térmico e erro de rede. Nenhuma tela pode sugerir que a mesa está pronta ou os aquecedores desligados com dados insuficientes.

### V04 Filtros e navegação

Relatório, seções 5.5, 5.6, 6.2, 6.3 e 6.5. [Painel](../../apps/web/src/pages/DashboardPage.tsx) · [Busca](../../apps/web/src/components/PrinterSearchBox.tsx) · [Roteador](../../apps/web/src/lib/router.tsx)

Em 390 px, o último filtro terminou em 507 px e o terceiro recebeu foco até 399 px numa faixa que acaba em 380 px. Mostre os quatro contadores sem gesto horizontal no celular, começando pela grade 2 × 2. Use títulos curtos e deixe pausas e motivos de atenção identificáveis. Garanta que o filtro mostre exatamente o conjunto contado. Mantenha busca com sugestões e ordenação acessível em uma linha quando couber. Preserve a busca mesmo com uma máquina. Reserve a faixa grande de cadastro para o estado vazio do administrador.

Ao voltar dos detalhes, restaure filtros, consulta, ordem e rolagem sem carregar dados entre contas. Teste 0, 1, 2 e 6 impressoras, exclusão da máquina selecionada, lista vazia, pausa, nomes longos, teclado e A+. Confira todos os números e o foco sem recortes.

### V05 Cartões e progresso

Relatório, seções 5.1 a 5.3, 6.1 e 6.4. [Cartão](../../apps/web/src/components/PrinterCard.tsx) · [Progresso](../../apps/web/src/components/PrintProgressBlock.tsx) · [CSS](../../apps/web/src/styles/printers.css)

Use a K1 imprimindo e a Ender aguardando retirada, sem câmera. Em 320 com A+, o aviso passou a caber e a ação desceu de 836 para 872 px. Preserve a orientação presencial completa no cartão e no aviso. Registre antes e depois a altura do cartão, o topo e o fim da primeira ação e o espaço útil acima da barra.

Adapte o cartão ao estado. Sem câmera configurada, troque a área escura vazia por uma faixa de conferência presencial. Para câmera com falha, preserve a tentativa de reconexão. Dê mais destaque à miniatura real, porcentagem, tempo restante e previsão, incluindo amanhã e duração incerta. Diferencie aquecimento, pausa, conclusão, mesa ocupada, manutenção e erro. Agrupe bico e mesa lado a lado onde couber. Recolha especificações secundárias sem esconder bloqueios.

Em 390 × 844, busque deixar a primeira ação visível acima da barra inferior no cenário sem câmera. A referência anterior foi 851 px para os comandos e 1.037 px para o segundo cartão. Compare também o tablet. Não reduza alvos de toque, omita informações críticas ou invente leituras para atingir a meta.

## Rodada 2

**Demais telas e revisão visual.** Reutilize o padrão da rodada 1. Revise as sete telas em conjunto antes de entregar.

### V06 Detalhes e diálogos

**Confirmação da mesa com a fila aberta.** Na captura de 13/12, “Voltar” e “Apenas confirmar mesa livre” ficam na primeira linha e “Confirmar mesa livre e iniciar próximo” sobra à direita na segunda. Organizar o rodapé com a ação de iniciar em uma linha de largura inteira e as outras duas alinhadas entre si. Em telas estreitas, empilhar os botões sem cortar os rótulos. Separar o último trabalho da próxima peça e manter legíveis nome longo, número da cópia e nota. Preservar as duas etapas e a autorização explícita. Conferir o foco e a rolagem com a gaveta ao fundo.

Relatório, seções 6.6 e 6.7. [Detalhes](../../apps/web/src/pages/PrinterDetailPage.tsx) · [Diálogo](../../apps/web/src/components/ModalDialog.tsx) · [Mesa](../../apps/web/src/components/BedConfirmModal.tsx)

No detalhe móvel, priorize alerta crítico, identificação, progresso, controles, câmera, temperaturas e informações técnicas. Preserve os blocos de histórico, auditoria e próximo trabalho se já existir. Em 390 px, compare os 793 px históricos com a reprodução de 13/12, em que os controles ativos começaram aos 772 px e a barra aos 785. A ação inteira deve ficar acessível.

Preserve o ajuste proporcional da imagem. Repita com foto 4:3 marcada nos quatro cantos em ampliação e inspeção. Mantenha texto e botões fora das marcas. Diferencie falha ao carregar, foto antiga e remoção da câmera no passo 2. Preserve o retorno à inspeção presencial sem seleção quando a configuração some. Não suponha que o passo 2 monitore a imagem.

Em 320 × 568 com A+, torne os diálogos longos fáceis de percorrer. Garanta cabeçalho e ações acessíveis, rolagem interna clara e conteúdo final alcançável. Verifique todos os passos da confirmação de mesa e o foco inicial em manter a impressão no cancelamento. Teste Esc, retorno de foco, toque duplo, resposta lenta, erro e perda de câmera entre passos. Preserve a confirmação em duas etapas, os bloqueios e a ordem de foco. Não altere comandos das impressoras.

### V07 Envio e validação

**Cópias na fila.** Seguir o [plano de quantidade e notas por cópia](print-queue.md#quantidade-e-notas-por-cópia). Permitir trocar 1 por 7 diretamente pelo teclado e personalizar as notas antes de enfileirar. Mostrar os campos individuais sob demanda.

Relatório, seções 7.1, 7.2, 7.4 e 7.5. [Envio](../../apps/web/src/pages/UploadPage.tsx) · [Resultado](../../apps/web/src/pages/upload/ValidationReportCard.tsx) · [Ocupação da mesa](../../apps/web/src/components/BedFootprintSvg.tsx)

Na [área de seleção do G-code](../../apps/web/src/pages/upload/GcodeDropzone.tsx), clicar ou tocar no ícone central de envio (seta para cima) deve abrir o mesmo seletor de arquivos que o texto “Selecione um arquivo .gcode”. Teste diretamente sobre a seta no computador e no celular. O seletor deve abrir uma única vez por clique ou toque. Preserve o envio por arrastar e soltar.

Dê destaque à seleção de arquivo no estado inicial e reduza a área reservada ao relatório vazio. Substitua a explicação sobre memória, streaming e SHA-256 por orientação sobre o perfil do fatiador e as verificações em curso. Após selecionar, mostre arquivo, destino, dimensões, material, previsão, resultado e próxima ação antes dos detalhes expansíveis. Em 390 px, o veredito começou aos 1.604 px com mesa liberada e arquivo aprovado sem avisos. Repita esse cenário. Preserve “Tentar novamente” na validação após 503 e prove que uma resposta atrasada da Ender não substitui o resultado atual da K1.

Diferencie arquivo aprovado de impressora disponível. Preserve a prévia 2D, erros, avisos obrigatórios, duplicatas e nova validação ao trocar a máquina. Mostre apenas etapas reais e porcentagem mensurável. Se a fila ainda não estiver implementada, mantenha o seletor atual e reserve a comparação multi-impressora para Q3. Teste arquivo inválido, troca durante validação, mesa vencida, erro, envio interrompido e partida sem resposta conclusiva. Não altere o transporte, adicione 3D ou inicie duas requisições de partida.

### V08 Histórico e administração

Relatório, seções 6.5, 8, 10 e 11. [Histórico](../../apps/web/src/pages/HistoryPage.tsx) · [Administração](../../apps/web/src/pages/AdminPage.tsx) · [Tabelas](../../apps/web/src/styles/tables.css)

Preserve miniaturas sob demanda, Ctrl+K, a dica no desktop e o ano nas datas antigas, incluindo “ontem” na virada. Refine tabelas no desktop e cartões no celular. Dê prioridade a arquivo, estado, duração, máquina e ação. Permita ler o nome completo de arquivos longos sob demanda. Distinga duração real e estimada, deixe claro o limite dos registros carregados e nomeie o botão de acordo com seu destino atual. Restaure busca, filtros e posição ao voltar na mesma conta.

Na administração, facilite localizar máquinas e usuários. Agrupe campos de conexão, características e câmera nos formulários existentes. Separe visualmente editar e remover. Teste conta sem privilégio, nomes longos, máquina removida, 100 registros simulados, falhas, listas vazias e A+. Não acrescente permissões, dados do servidor, auditoria global nem página de trabalho nova. Registre essas dependências para o plano funcional.

### V09 Login e perfil

Relatório, seção 11. [Login](../../apps/web/src/pages/LoginPage.tsx) · [Perfil](../../apps/web/src/pages/ProfilePage.tsx) · [Plano de marca](identidade-print-hub.md)

Respeite a ficha de identidade por instalação. Dê hierarquia à marca, aos campos e à ação de entrar. Explique como obter acesso e diferencie credenciais recusadas de serviço indisponível conforme os erros já existentes. Mantenha o celular direto, sem fotografia decorativa ou marca inventada. Teste em abas separadas painel filtrado, arquivo selecionado e nome em edição. Ao sair ou trocar a conta, nenhuma restauração de V04 ou V08 pode exibir dados da pessoa anterior.

No perfil móvel, coloque preferências de leitura antes da troca de senha. Preserve o avatar com foto ou iniciais, a edição de nome e os estados de carregamento. Teste senha visível e oculta, erro de foto, teclado virtual emulado quando disponível, fonte ampliada e perda de sessão com mocks. Não altere autenticação, credenciais ou dados reais. Se ambos os perfis de marca existirem, confira os dois. Caso contrário, mantenha o atual.

### V10 Revisão visual integrada

Revisão após as mudanças da rodada 2. Confira o conjunto das duas rodadas, com foco no que mudou.

Confira o diff e os testes das rodadas visuais entregues. Use Impeccable, abra o app no navegador e compare com as capturas e medidas anteriores. Avalie identificação de máquina e estado, contraste, hierarquia, foco, toque, navegação de retorno, alertas e transições de largura.

Passe pelos fluxos de localizar uma pendência, selecionar um arquivo, entender a validação, consultar histórico e voltar. Use dados simulados. Dê atenção ao recorte de V01, ao ponto de quebra de 721 px e aos controles acima da navegação inferior. Para cada achado, informe gravidade, largura, estado, como reproduzir, arquivo responsável, correção mínima e teste. Separe regressões de problemas anteriores. Termine com os critérios que passaram, falharam ou ficaram sem prova.

## Rodada 3

**Verificação técnica.** Restrinja edições a testes e documentação. Inclua o caso de janela reduzida da seção V01 e as incertezas de dados registradas nas outras rodadas.

### T02 Testes visuais automatizados

Relatório, seção 12.1. [Testes existentes](../../apps/web/test/web-core.test.ts) · [CI](../../.github/workflows/ci.yml)

Procure primeiro um ambiente de testes de navegador já existente. Se faltar, documente a menor integração possível com Playwright antes de instalar dependências. Execute a matriz manualmente e use a infraestrutura de testes existente para o que ela cobrir. Use API e eventos simulados, dados determinísticos e arquivos de teste. Não altere o design para fazer os testes passarem.

Automatize as quatro resoluções e as transições de V01. Verifique se cada controle cabe, se pode receber foco, se o centro clicável está livre, se a última ação é alcançável e se as medidas de toque são suficientes. Cubra login, painel, envio, confirmação, histórico, perfis de acesso, erros, desconexão e fontes grandes. Faça um teste negativo que detecte o defeito original. Separe falhas de layout, console e CSP. Use capturas aprovadas para comparação, sem aceitar automaticamente novas imagens. Entregue comandos reproduzíveis, custos no CI e limites da automação.

Confira HTTP e WebSocket com confirmação de 25 horas e prazo de 24, prazo diferente do padrão, expiração com tela aberta, reconfirmação em outra aba, desconexão e reconexão. Registre os campos disponíveis, exemplos sintéticos e o dado que faltar em cada caso. Não altere o núcleo.

## Ideias para depois

Fora das três rodadas. A lista compacta é opcional. A fila e os alertas dependem dos planos funcionais. O tema escuro fica para depois da versão 1.0.

### V11 Lista compacta

Opção para depois da revisão. [Proposta de lista](relatorio-de-melhorias.md#54-modos-de-visualização)

Crie alternância acessível entre cartões e lista compacta no painel. Reutilize os mesmos estados, filtros, ordem e regras de ações. Mostre máquina, situação, progresso, término e responsável conforme disponibilidade e permissão. Preserve alertas e acesso aos detalhes. Em largura pequena, reorganize os campos sem exigir rolagem lateral.

Salve só a preferência de visualização pelo mecanismo já adotado para preferências locais, com fallback se o armazenamento falhar. Verifique 1, 2 e 8 máquinas, ausência de câmera, atualização em tempo real e retorno dos detalhes. Não duplique regras de disponibilidade nem monte câmeras invisíveis. Compare a quantidade de máquinas identificáveis antes de rolar nos dois modos.

### V12 Fila e atenção

Integrações futuras. Estas tarefas representam a parte visual de [F4](filament-attention.md) e [Q3](print-queue.md). Se a implementação correspondente já tiver sido entregue, faça revisão do que falta. A prévia HTML da fila é uma referência e contém alternativas que não foram escolhidas.

**V12A · depois de F1 a F3**

Consulte F4 e confirme que os estados anteriores existem. Se faltarem, identifique o bloqueio e não invente dados. Aplique as regras de F4 no painel, filtro, detalhes e diálogos. Identifique máquina, motivo, tempo de espera e ações disponíveis, com prioridade para alertas críticos. Reutilize os componentes de V02 e mantenha o comportamento físico definido no plano.

Teste troca e falta de filamento, pausa comum, alerta térmico, desconexão, motivo desconhecido e usuário sem permissão. Confira as quatro larguras e A+. Não implemente sensores, comandos de impressora ou alterações fora do front-end nesta etapa.

**V12B · depois de Q1 e Q2**

**Gaveta com cinco cópias do mesmo arquivo.** Na captura de 13/12, o nome longo da próxima peça disputa espaço com “Iniciar próximo” e os nomes truncados dificultam distinguir as cópias. Dar uma linha própria ao nome, permitir quebra e posicionar a ação abaixo se faltar espaço. Alinhar seletor, expansão e puxador das linhas. Manter “Cópia X/Y”, prioridade e previsão legíveis, com nome completo e nota acessíveis ao expandir. Conferir com a cópia 3/5 promovida, inclusive em 320 × 568 com A+ e duas máquinas do mesmo modelo. A lista e o botão precisam continuar acessíveis por toque.

V12B é o critério visual de Q3. Neon entrega o fluxo funcional uma vez. Astra revisa o que faltar nas etapas 4 e 5. Confira Q3, as decisões e a matriz de falhas em docs/plans/print-queue.md. Use o contrato implementado por Q1 e Q2. Se ele faltar, pare na identificação das dependências. Preserve o atalho visível do painel, a fila compacta vazia, o próximo item nos detalhes, o envio por compatibilidade e a opção prevista de reenvio pelo histórico.

Compare o protótipo com a barra corrigida em V01. Não copie a moldura dupla do avatar. Separe seleção e remoção por ícones e texto. A proposta de trocar a seleção vermelha pela cor de seleção diverge do plano da fila. Respeite a decisão vigente até aprovação de uma mudança. Teste arraste sem capturar a rolagem, alternativa por teclado, estado desatualizado, itens pulados, cópias, estimativa indisponível, permissões e ações simultâneas. Não acrescente uma sexta aba ou início automático.

### V13 Tema escuro

Relatório, seção 12.6. [Tema previsto](../design/VISUAL_IDENTITY.md#L85)

Acrescente claro, escuro e preferência do sistema ao perfil com tokens semânticos. Preserve a identidade e a cor de destaque aprovadas para a instalação. Teste a escolha persistida, a abertura inicial sem troca brusca, mudança do sistema em tempo real e armazenamento indisponível.

Compare formulários, tabelas, confirmação de mesa, temperatura, erros, câmeras, SVG de ocupação, foco, gráficos existentes e cores forçadas. Garanta contraste em ambos os temas e ausência de cores de componente espalhadas pelos arquivos. Manter os mesmos layouts e fluxos. Entregue capturas equivalentes claras e escuras.

## Limites e retomada

| Assunto do relatório | Destino |
|---|---|
| Identidade por instalação, nome e distribuição | [Ficha de marca](identidade-print-hub.md), separada do desenho das páginas |
| Leituras, validade e estados | Rodadas 1 e 3. A verificação final permanece no servidor |
| Reenvio de arquivo, desempenho das câmeras e renderização do React | Seções 3.5, 12.2 e 12.3. Medir antes de alterar armazenamento ou arquitetura |
| Prévia 3D, biblioteca de perfis e arquivos | Seções 7.3, 7.6 e 9.13. Funcionalidades futuras, fora da revisão do envio |
| Trabalho individual, paginação, cronologia e qualidade | Seção 8. Exigem plano de dados próprio antes de desenhar as novas telas |
| Inventário, projetos, indicadores, custos, manutenção, reservas, retirada, QR, modo TV, PWA e timelapse | Seções 9 e 14. Propostas de produto para detalhar quando escolhidas |
| Diagnóstico, cadastro assistido, gestão de usuários e auditoria | Seção 10. V08 cuida apenas da apresentação dos dados existentes |
| WhatsApp | Estudo adiado, seção 20. Sem implementação nesta sequência |

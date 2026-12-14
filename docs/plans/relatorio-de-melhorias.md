# LAPIN Print Hub | Análise do produto e propostas de melhoria

- **Data da análise** • 12 de dezembro de 2026
- **Escopo** • Versão local do repositório, incluindo alterações ainda sem commit.
- **Situação** • Diagnóstico e propostas. Nenhuma funcionalidade foi implementada nesta revisão.

A prioridade é corrigir o que a tela informa sobre a impressora. Uma máquina sem leitura apareceu como fria. Outra, com a confirmação de mesa vencida, apareceu como pronta. Depois dessas correções, o maior ganho visual está em colocar estado, previsão e próxima ação ao alcance de quem abre o Hub pelo celular.

A identidade do LAPIN orienta a instalação principal. A combinação de projetos, controle de materiais, histórico e estatísticas permitiria ao laboratório acompanhar tanto as impressões quanto os recursos consumidos em cada pesquisa.

**Índice de leitura**

Para seguir as seis etapas do projeto, use [Melhorias visuais e prompts](melhorias-visuais.md). O relato sobre a barra superior em janela reduzida está na [seção 6.8](#68-status-e-avatar-desiguais-na-barra-superior).

| Seções | Assunto |
|---|---|
| 1 a 3 | [Método](#1-escopo-e-método-da-análise), [avaliação](#2-avaliação-geral) e [problemas prioritários](#3-problemas-prioritários) |
| 4 a 6 | [Direção visual](#4-direção-visual), [painel](#5-painel-de-impressoras) e [responsividade](#6-responsividade-e-experiência-mobile) |
| 7 a 11 | [Envio](#7-envio-de-arquivos), [histórico](#8-histórico), [fila e novas funções](#9-funcionalidades-para-o-laboratório), [administração](#10-administração) e [telas](#11-melhorias-por-tela) |
| 12 a 15 | [Front-end](#12-melhorias-técnicas-no-front-end), [infraestrutura](#13-infraestrutura-e-confiabilidade), [possibilidades futuras](#14-possibilidades-futuras) e [o que adiar](#15-o-que-adiar-ou-evitar) |
| 16 a 18 | [Ordem de implementação](#16-ordem-sugerida-de-implementação), [prioridades](#17-quinze-melhorias-prioritárias-da-análise-original) e [limites da análise](#18-recomendação-e-limites-da-análise-original) |
| 19 | [Autoria e distribuição para outras instalações](#19-autoria-e-distribuição-para-outras-instalações) |
| 20 | [WhatsApp automático e integração com a fila](#20-whatsapp-automático-e-integração-com-a-fila) |
| 21 | [Como combinar as propostas](#21-como-combinar-as-propostas) |

## 1. Escopo e método da análise

A revisão cobriu a arquitetura, os componentes React, os estilos, as decisões de design, os planos de desenvolvimento e as regras do servidor que afetam a interface. As referências de design foram Impeccable, Taste e a [identidade visual do projeto](../design/VISUAL_IDENTITY.md).

O front-end foi compilado em memória e executado no Chrome com API e eventos simulados. O cenário principal tinha uma K1 Max em impressão e uma Ender-3 V2 aguardando retirada, ambas sem câmera. Os números abaixo descrevem esses cenários. Não representam medições no Raspberry Pi ou estatísticas de uso do laboratório.

| Verificação | Resultado |
|---|---|
| Desktop de 1440 × 900 | Inspecionado |
| Tablet de 1024 × 768 | Inspecionado |
| Celular de 390 × 844 | Inspecionado |
| Celular de 320 × 568 | Inspecionado com A+ a 110% |
| Login, painel, envio, histórico, detalhes, administração e perfil | Inspecionados |
| Modais de cancelamento e confirmação da mesa | Inspecionados |
| Nomes e arquivos compridos | Testados |
| Navegação por teclado | Testada parcialmente |
| TypeScript do front-end sem emissão de arquivos | 0 erros |
| Testes do núcleo do front-end em memória | 12 de 12 passaram |

As limitações e os cenários de reprodução estão na seção 18.

## 2. Avaliação geral

As notas expressam uma avaliação subjetiva da versão inspecionada. Não medem satisfação de usuários nem certificam acessibilidade ou segurança.

| Área | Nota | Avaliação |
|---|---:|---|
| Arquitetura | 9/10 | Boa separação de responsabilidades |
| Organização do código | 9/10 | Componentes e serviços bem distribuídos |
| Identidade visual | 8/10 | Consistente, reconhecível e adequada à universidade |
| Aparência geral | 7/10 | Profissional, com traços de painel administrativo genérico |
| Hierarquia visual | 6/10 | Muitas informações disputam atenção |
| Responsividade | 7/10 | A largura se adapta bem, a altura cresce demais |
| Experiência mobile | 6/10 | Operações frequentes exigem bastante rolagem |
| Acessibilidade | 7,5/10 | Boa base, com pontos de melhoria no foco e em telas pequenas |
| Experiência de impressão | 7/10 | Validação útil, fluxo demorado |
| Administração do laboratório | 5,5/10 | Gerenciamento concentrado em equipamentos e contas |
| Histórico e estatísticas | 5/10 | Pouco aproveitamento dos dados disponíveis |

A avaliação do funcionamento físico depende dos testes no laboratório previstos nas [fases 5 a 8](../PHASES.md) e no [roteiro de bancada](../ops/lab-bench-checklist.md).

## 3. Problemas prioritários

### 3.1. Uma impressora sem leitura aparece como fria

**Prioridade crítica.** Quando a consulta ao equipamento falha, o Hub pode devolver o estado offline com temperaturas e alvos zerados. Na simulação, o painel exibiu “0° Desligado” para o bico e “0° Fria” para a mesa. O zero de preenchimento não comprova que os aquecedores estão desligados.

Mostrar “Sem leitura”, ocultar as barras quando os valores forem desconhecidos e identificar a última medição válida com horário. Se o desligamento não foi confirmado, manter esse alerta visível mesmo após recarregar a tela. Uma leitura antiga precisa ser distinguível de uma leitura atual.

Fontes locais em [PrinterService](../../apps/hub/src/services/printer.service.ts#L706), [ThermalStrip](../../apps/web/src/components/ThermalStrip.tsx) e [formatTemperatureSubLabel](../../apps/web/src/core/printer-view-model.ts#L321).

### 3.2. A confirmação vencida ainda aparece como válida

**Prioridade alta.** Na reprodução, uma impressora ociosa, fora de manutenção, recebeu uma confirmação de mesa de 25 horas atrás. O prazo padrão do servidor é 24 horas.

| Verificação | Resultado |
|---|---|
| Estado visual do cartão | Pronta |
| Função de disponibilidade do front-end | Permite iniciar |
| Relatório de envio com validação simulada | Exibe o botão de iniciar |
| Regra real do servidor | Recusa com `BED_CONFIRMATION_EXPIRED` |

A trava do servidor funcionou. A tela precisa receber a validade calculada pelo Hub, avisar quando estiver perto de vencer, atualizar o contador de prontas e oferecer nova confirmação ao vencer. O servidor deve conferir outra vez no momento da partida. Não fixar 24 horas no navegador, pois o prazo é configurável.

Fontes em [configuração](../../apps/hub/src/config.ts#L24), [bed-state](../../apps/hub/src/core/bed-state.ts#L15), [estado dos cartões](../../apps/web/src/core/printer-view-model.ts#L235) e [envio](../../apps/web/src/pages/UploadPage.tsx#L245).

### 3.3. Erros técnicos chegam ao cartão em inglês

O cenário simulado com a mensagem real de cancelamento não confirmado exibiu `MARLIN_CANCEL_UNCONFIRMED` e a explicação em inglês. O fluxo de cancelamento já contempla um aviso temporário. O cartão persistente ainda mostra a mensagem recebida diretamente.

Identificar a impressora, explicar o ocorrido em português e indicar a verificação necessária. Deixar o código técnico em uma seção expansível. Exemplo de aviso persistente para quem acabou de abrir o painel:

> Ender-3 V2. O desligamento dos aquecedores não foi confirmado. É necessária uma verificação presencial.

Conferir [mensagem do daemon](../../apps/serial-daemon/src/state-machine.ts#L528), [aviso de cancelamento](../../apps/web/src/hooks/usePrinterJobControls.ts#L130) e [PrinterStateCallout](../../apps/web/src/components/PrinterStateCallout.tsx#L20).

### 3.4. A câmera indica “Ao vivo” com imagens periódicas

O cartão de uma impressora ativa solicita uma nova foto a cada 2,5 segundos. Uma conexão lenta pode manter a foto anterior visível. O relógio da interface usa o instante da solicitação, que pode diferir da hora de recebimento.

Exibir a hora da última imagem recebida com sucesso, distinguir conexão da câmera e conexão da impressora, atualizar ao retornar à aba e sinalizar imagem antiga, principalmente durante a confirmação remota da mesa. Se a origem fornecer horário de captura confiável, distingui-lo do horário de recebimento. Oferecer qualidade reduzida para redes móveis quando o equipamento permitir.

Ver [CameraView](../../apps/web/src/components/CameraView.tsx#L85), [PrinterCard](../../apps/web/src/components/PrinterCard.tsx#L110) e [confirmação da mesa](../../apps/web/src/components/BedConfirmModal.tsx#L244).

### 3.5. A validação e a partida enviam o arquivo separadamente

O [cliente HTTP](../../apps/web/src/api/client.ts#L362) inclui o arquivo em ambas as requisições. Para um arquivo de 150 MB, são cerca de 300 MB de conteúdo enviado, fora cabeçalhos e novas validações ao trocar o destino. O [serviço de impressão](../../apps/hub/src/services/print.service.ts#L283) distingue a análise sem persistência do armazenamento para impressão.

Estudar o reaproveitamento de um arquivo temporário no servidor, com identificação, prazo de expiração, limites de espaço e acesso restrito ao dono autorizado. Conferir integridade e revalidar o arquivo, o perfil e as condições atuais antes de imprimir. Medir o custo de gravação no microSD. A análise de várias impressoras em uma passagem, prevista para a fila, já reduz reenvios ao trocar de destino. Reutilizar o arquivo na partida é uma decisão adicional.

## 4. Direção visual

### 4.1. O que preservar

Na instalação do LAPIN, manter o amarelo, o fundo cinza azulado, as superfícies brancas, Plus Jakarta Sans para leitura e JetBrains Mono para valores técnicos. Preservar a identidade local, os números de bancada, a navegação inferior, estados com texto e ícone, controle de fonte e confirmações explícitas. O [sistema de cores e espaçamentos](../../apps/web/src/styles/tokens.css) já permite ajustar a aparência sem refazer a aplicação.

### 4.2. Hierarquia e densidade

No painel, cabeçalho, quatro indicadores, busca, seletor, cartões, câmera, temperaturas, avisos, botões e faixa administrativa competem por atenção. Reduzir bordas, sombras e divisões internas. Aproximar informações relacionadas e separar visualmente tarefas diferentes.

| Nível | Conteúdo | Tratamento |
|---|---|---|
| Principal | Estado, progresso, alertas e próxima ação | Maior contraste e destaque |
| Secundário | Arquivo, responsável, previsão e temperaturas | Texto organizado e alinhado |
| Terciário | Modelo, conexão, dimensões e especificações | Conteúdo discreto e expansível |

### 4.3. Aparência de instrumento de laboratório

| Elemento | Direção proposta |
|---|---|
| Fundo e cartões | Cinza azulado e branco, sombras discretas, menos caixas dentro de outras |
| Destaque do perfil | Amarelo no LAPIN. Comparar amarelo e ciano no Seal. Distinguir ações de advertências por forma, ícone e texto |
| Verde e vermelho | Disponibilidade e conclusão em verde, falhas e ações destrutivas em vermelho |
| Tipografia | Diferenciar título, informação operacional e metadado |
| Ícones e números | Espessuras consistentes, números tabulares e unidades alinhadas |
| Animações | Transições curtas de estado e progresso, respeitando movimento reduzido |
| Espaçamentos | Compactar informações relacionadas e manter alvos de toque adequados |

Usar ícone e texto para que o estado continue legível sem depender da cor. Uma mesa ocupada deve ter menos destaque que uma falha com desligamento incerto.

## 5. Painel de impressoras

### 5.1. Câmeras e espaço disponível

No cenário com duas impressoras sem câmera, os dois retângulos escuros dominam a página. Adaptar o espaço ao conteúdo disponível.

| Situação | Apresentação |
|---|---|
| Câmera funcionando | Imagem, identificação e horário |
| Câmera não configurada | Faixa compacta informando que a conferência é presencial |
| Câmera desconectada | Aviso e ação de tentar novamente |
| Impressora offline | Diagnóstico de conexão e indicação de dados indisponíveis |
| Impressão sem câmera | Miniatura da peça, progresso e previsão em destaque |

Uma fotografia autorizada do modelo pode identificar a máquina se estiver claramente marcada como referência estática. Evitar qualquer ilustração que pareça uma transmissão real.

### 5.2. Cartões adaptados à tarefa

Os três exemplos abaixo são ilustrativos. O estoque de filamento ainda é uma proposta.

**Impressão em andamento**

```text
01   K1 Max                         Imprimindo
     Creality · Bancada 01

     [Imagem da câmera, quando disponível]

     suporte_motor_v3.gcode
     Ana Torres · PLA · 38 g

     62%                         Faltam 45 min
     ███████████████░░░░░░░░     Termina 18:29

     Bico 209 / 210 °C       Mesa 60 / 60 °C

     [ Pausar ]   [ Cancelar ]   [ Detalhes ]
```

**Impressora disponível**

```text
02   Ender-3 V2                        Pronta

     Mesa livre confirmada
     Conferida por Ana às 14:35

     PLA branco · 420 g disponíveis

     [ Enviar arquivo ]          [ Detalhes ]
```

**Retirada pendente**

```text
02   Ender-3 V2                  Mesa ocupada

     Impressão concluída
     engrenagem.gcode · Ana Torres

     Retire a peça e confira a mesa.

     [ Confirmar mesa livre ]    [ Detalhes ]
```

### 5.3. Progresso e previsão

Ampliar a porcentagem e o horário de término. Identificar aquecimento, impressão e pausa. Indicar amanhã quando a previsão atravessar a meia-noite e sinalizar estimativa incerta. Mostrar camada atual e total apenas com dados confiáveis. Evitar apresentar tempo zero como conclusão quando a duração ultrapassar a estimativa.

### 5.4. Modos de visualização

Manter cartões para monitoramento por câmera e criar uma lista compacta para comparação. Salvar a preferência por usuário ou dispositivo. Exemplo de conteúdo:

| Impressora | Estado | Progresso | Término | Responsável |
|---|---|---:|---|---|
| K1 Max | Imprimindo | 62% | 18:29 | Ana |
| Ender-3 V2 | Mesa ocupada | Concluída | 16:15 | Bruno |
| Impressora 03 | Pronta | Livre | Disponível | |

### 5.5. Indicadores e filtros

A [regra atual](../../apps/web/src/core/printer-view-model.ts#L250) inclui pausadas em “Imprimindo”. Usar “Todas”, “Em operação”, “Precisam de atenção” e “Disponíveis”. Mostrar o motivo de cada pendência, incluindo peça na mesa, pausa, desconexão, falha, manutenção e confirmação vencida. Definir uma regra explícita para que os contadores sejam compreensíveis quando houver mais de uma condição.

### 5.6. Cadastro de impressoras

Exibir a faixa grande de cadastro apenas enquanto não houver equipamentos. Depois, manter o comando de cadastro na administração. O espaço liberado pode receber a próxima pendência ou o resumo da fila.

## 6. Responsividade e experiência mobile

### 6.1. Onde aparecem os comandos

Posição vertical em pixels CSS a partir do topo do documento, com duas máquinas simuladas e sem câmera.

| Resolução | Início dos comandos da primeira impressora | Altura da tela |
|---|---:|---:|
| 1440 × 900 | 862 px | 900 px |
| 1024 × 768 | 832 px | 768 px |
| 390 × 844 | 851 px | 844 px |
| 320 × 568 com A+ | 836 px | 568 px |

Em 390 px, o primeiro cartão começou aos 302 px e o segundo aos 1.037 px. A página chegou a 2.073 px de altura. Não houve rolagem horizontal do documento completo nesses cenários. A maior restrição foi o espaço vertical, agravado pela barra inferior fixa.

### 6.2. Filtros escondidos

Em 390 px, a borda direita de “Ação necessária” chegou aos 399 px e a de “Prontas” aos 507 px. Em 320 px com A+, a faixa mediu 530 px. A barra de rolagem fica oculta. Durante a navegação por Tab, o terceiro filtro recebeu foco ainda parcialmente fora da área visível.

Testar uma grade compacta 2 × 2 aproveitando regras já presentes no [CSS dos cartões](../../apps/web/src/styles/printers.css#L665). Isso revê a decisão anterior de manter uma única linha rolável no celular.

| | |
|---|---|
| Todas · 02 | Em operação · 01 |
| Atenção · 01 | Disponíveis · 00 |

### 6.3. Busca e ordenação

Preservar a pesquisa sempre acessível, inclusive com uma ou duas máquinas, conforme a [decisão de design](../design/VISUAL_IDENTITY.md#L53). Usar uma única linha com o campo e um botão de ordenação com nome acessível. Ao tocar, mostrar as opções e a ordenação atual.

```text
[ Buscar impressora ou arquivo... ] [ ⇅ ]
```

### 6.4. Temperaturas

Manter bico e mesa lado a lado quando os valores e unidades couberem com conforto. Permitir empilhamento com A+ quando necessário. Exemplo:

```text
Bico                  Mesa
209 / 210 °C          60 / 60 °C
██████████            ██████████
```

### 6.5. Retorno à página anterior

Ao filtrar por “Imprimindo”, abrir uma impressora e voltar no navegador, a seleção voltou para “Todas”. Preservar filtro, pesquisa, ordenação, posição de rolagem e modo de visualização no painel e no histórico. Limpar o estado privado ao trocar de conta. Ver [painel](../../apps/web/src/pages/DashboardPage.tsx) e [roteador](../../apps/web/src/lib/router.tsx).

### 6.6. Detalhes da impressora

Em 390 px, os comandos começaram aos 793 px, na região ocupada inicialmente pela barra inferior. Ordenar o conteúdo por identificação e estado, progresso e previsão, controles, câmera, temperaturas, fila, especificações, histórico e auditoria. Uma falha crítica deve aparecer no topo. Conferir a ordem no [componente de detalhes](../../apps/web/src/pages/PrinterDetailPage.tsx#L257).

### 6.7. Diálogos em telas pequenas

A confirmação de mesa em 320 × 568 com A+ precisou de rolagem interna. Usar quase toda a tela nos diálogos extensos, mantendo título e ações visíveis. Sinalizar a continuidade do conteúdo e evitar esconder a caixa de confirmação. Preservar as duas etapas e o foco inicial em “Manter impressão” no cancelamento, que funcionou no teste.

### 6.8. Status e avatar desiguais na barra superior

![Captura recebida com um ponto verde em uma moldura pequena e as iniciais AD em uma moldura maior](../design/topbar-compacta-relato.png)

Ao estreitar a janela, o status do Hub fica reduzido a um ponto verde numa caixa baixa. O avatar aparece dentro de um segundo contorno, alto e com mais espaço à direita. Mesmo com os centros alinhados, o conjunto parece desalinhado e perde a identificação da conexão. A captura é um recorte e não informa a largura original.

**Reprodução em 12 de dezembro de 2026.** Medições no Chrome em pixels CSS, com dados simulados. Os dois contextos têm comportamentos diferentes.

| Onde | O que foi medido | Por que acontece |
|---|---|---|
| [Protótipo da fila](../design/queue-proposals-mock.html#L396), em 390 px | Status de 29 × 21 px e conta de 45 × 38 px com borda, compatíveis com o recorte | [Até 720 px](../design/queue-proposals-mock.html#L1550), a regra oculta os dois rótulos e mantém os espaçamentos de desktop, inclusive os 5 e 10 px laterais do avatar |
| Mesmo protótipo na transição para desktop | Em 721, 768 e 820 px a extremidade direita da conta chegou a 838 px, além da área visível | A navegação e os textos voltam juntos antes de haver espaço. Repetir com o painel da fila fechado |
| [Aplicação React](../../apps/web/src/styles/shell.css#L561) | Em 390 px ainda há “Hub online”. Em 320 px os dois botões medem 44 × 44 px e o avatar já não tem moldura. Em 1024 px com toque o rótulo também desaparece | O rótulo some até 360 px e entre 721 e 1080 px. O [botão de status](../../apps/web/src/components/Topbar.tsx#L316) conserva a borda e o ponto colorido |

**Direção proposta.** Usar o avatar circular sem segunda moldura e um indicador de conexão reconhecível, com texto quando couber. Na forma compacta, distinguir conectado, reconectando e desconectado também pela forma do ícone. Manter áreas de toque iguais de pelo menos 44 × 44 px no celular e em telas de toque, sem aumentar o desenho do avatar. Os dois menus continuam independentes e acessíveis. Veja os [critérios da barra](melhorias-visuais.md#v01-barra-superior-compacta) e o [prompt de mocks na etapa 4](melhorias-visuais.md#prompts-para-copiar).

## 7. Envio de arquivos

### 7.1. Estado inicial

O desktop reserva uma grande superfície branca ao relatório antes da seleção. Ampliar a área de arrastar ou selecionar arquivo e informar formatos, limite de tamanho, perfis de fatiamento compatíveis e últimos arquivos autorizados ainda disponíveis. Reorganizar a tela quando houver conteúdo para validar.

### 7.2. Resultado antes dos detalhes

Em 390 × 844, com um relatório simulado de aprovação, o bloco final com a ação de iniciar começou a 1.604 px do topo. Colocar um resumo logo depois do arquivo. Manter erros e avisos obrigatórios visíveis e agrupar verificações aprovadas em detalhes expansíveis. Exemplo:

```text
suporte_motor_v3.gcode

Compatível com Ender-3 V2

2 h 00 min       38 g de PLA
100 × 130 × 90 mm

Mesa livre confirmada

[ Revisar e iniciar impressão ]

Ver verificações técnicas
```

Separar aprovação do arquivo e disponibilidade da impressora. Um arquivo compatível ainda pode encontrar uma impressora ocupada, sem conexão ou em manutenção. Ver [relatório de validação](../../apps/web/src/pages/upload/ValidationReportCard.tsx) e [lista de verificações](../../apps/web/src/pages/upload/ValidationChecksList.tsx).

### 7.3. Prévia tridimensional

Evoluir a [representação 2D da mesa](../../apps/web/src/components/BedFootprintSvg.tsx) com visualização 3D, rotação, aproximação, seletor de camada, dimensões calculadas, mesa do equipamento selecionado e diferenciação entre deslocamento e extrusão. Destacar regiões fora dos limites.

Processar no navegador em segundo plano, com amostragem, limites de memória e alternativa 2D para celulares e arquivos grandes. A prévia da peça usa o volume extrudado. A validação obrigatória do servidor continua considerando todo o percurso da máquina.

### 7.4. Escolha da impressora

O [plano da fila](print-queue.md) propõe analisar o arquivo primeiro e comparar todas as máquinas. Complementar o resultado com tempo, disponibilidade e material carregado. Exemplo ilustrativo:

| Impressora | Compatibilidade | Disponibilidade | Material | Fim previsto |
|---|---|---|---|---|
| K1 Max | Compatível | Ocupada | PLA preto | 19:20 |
| Ender-3 V2 | Compatível | Pronta | PLA branco | 18:40 |

Manter o destino inicialmente escolhido em destaque, explicar incompatibilidades e indicar quando a duração não puder ser estimada.

### 7.5. Andamento do envio

```text
✓ Arquivo selecionado
✓ Transferência concluída
● Validando arquivo
○ Preparando impressão
○ Aguardando confirmação da impressora
```

Informar bytes enviados e porcentagem quando mensuráveis. Oferecer cancelamento da transferência, aviso de saída acidental e recuperação após perda de rede. Se o resultado de uma partida for incerto, consultar o estado antes de oferecer nova tentativa. Interromper o envio de um arquivo e cancelar uma impressão já iniciada são operações diferentes.

### 7.6. Biblioteca de perfis de fatiamento

Oferecer perfis aprovados para OrcaSlicer, Cura e Creality Print, organizados por impressora, material e diâmetro de bico. Publicar versão, histórico de mudanças e instruções de importação. Um perfil reconhecido continua sujeito à validação do G-code.

## 8. Histórico

### 8.1. Página individual de cada trabalho

Atualmente [Detalhes abre a impressora](../../apps/web/src/pages/HistoryPage.tsx#L378). Criar uma página por trabalho com miniatura, arquivo, impressora utilizada, responsável, horários, duração estimada e real, material, peso estimado, dimensões, resultado, causa de falha, eventos, observações e fotografias. Manter a consulta após remoção da impressora. Permitir nova impressão somente com arquivo ainda disponível, autorização e nova validação.

### 8.2. Histórico completo e pesquisável

O [HubContext](../../apps/web/src/context/HubContext.tsx#L209) pede inicialmente os 100 trabalhos mais recentes. A [página de histórico](../../apps/web/src/pages/HistoryPage.tsx#L56) filtra os dados carregados. O detalhe da máquina seleciona até 12 trabalhos dessa coleção. Uma máquina pouco usada pode ter histórico mais antigo fora da amostra.

Paginar no servidor e permitir filtros por intervalo, autor, impressora, projeto, material, resultado, duração, faixa de peso e fatiador. Incluir “Minhas impressões” e distinguir a contagem carregada da contagem total.

### 8.3. Linha do tempo

Exemplo para diagnóstico e prestação de contas:

```text
14:20   Arquivo recebido
14:21   Validação concluída
14:22   Impressão iniciada
14:25   Aquecimento concluído
15:10   Impressão pausada
15:18   Impressão retomada
16:42   Impressão concluída
16:55   Peça retirada
```

### 8.4. Qualidade da peça

Uma máquina pode terminar o arquivo e produzir uma peça inutilizável. Registrar a avaliação de quem retirou a peça, separada do resultado do firmware. Opções sugeridas incluem sucesso, defeito, falta de aderência, falta de material, problema mecânico, fatiamento e outro motivo. Permitir fotografia e observação. Mostrar a proporção de peças avaliadas para interpretar a taxa de sucesso.

## 9. Funcionalidades para o laboratório

### 9.1. Fila de impressão

**Prioridade muito alta.** O [plano detalhado](print-queue.md) e o [protótipo](../design/queue-proposals-mock.html) já cobrem ordenação, prioridade, compatibilidade por modelo ou máquina, cópias, estimativas de início e término, ações administrativas e reenvio após falha. O plano prevê uma seção no painel e o próximo item na máquina, mantendo até cinco opções na navegação inferior.

Duas revisões visuais merecem avaliação. Usar a cor de seleção para itens marcados, reservando o vermelho para remoção. Oferecer acesso direto e visível à fila no topo do painel móvel, conforme o atalho previsto. Manter comandos de teclado para reordenar sem depender de arraste.

Acrescentar prazo desejado, projeto, risco de atraso, motivo de bloqueio de cada item, histórico de mudanças de ordem e horário de funcionamento do laboratório. Distinguir previsão, posição e urgência. Manter a confirmação explícita de mesa livre e o comando de início a cada partida. Falha ambígua exige conferência antes de tentar de novo.

### 9.2. Filamentos e estoque

**Prioridade muito alta.** Identificar cada bobina individualmente. Exemplo de inventário:

| Campo | Valor ilustrativo |
|---|---|
| Material e cor | PLA branco |
| Fabricante | Fabricante cadastrado |
| Peso inicial | 1.000 g |
| Saldo estimado | 420 g |
| Localização | Armário 02 |
| Impressora atual | Ender-3 V2 |
| Situação | Em uso |

Cadastrar por QR Code, registrar abertura e troca, permitir correção por pesagem e manter histórico de consumo. Incluir preço por quilograma, alerta de estoque baixo, incompatibilidade de material e previsão de saldo após os itens da fila. Identificar como estimativa o consumo derivado do G-code, especialmente após interrupções.

### 9.3. Gestão de projetos acadêmicos

Associar impressões a projetos de pesquisa, disciplinas ou atividades. Exemplos fictícios incluem robótica móvel, protótipo de prótese, extensão, engenharia mecânica e iniciação científica. Cada projeto reuniria integrantes, responsável, impressões, consumo, tempo de máquina, custo estimado, arquivos, fotos e observações. Permitir relatórios por projeto e período.

### 9.4. Estatísticas

| Indicador | Decisão que ajuda a tomar |
|---|---|
| Total de impressões | Acompanhar volume de uso |
| Horas de máquina | Medir demanda por equipamento |
| Taxa de sucesso | Identificar problemas recorrentes |
| Consumo por material | Planejar compras |
| Custo estimado | Acompanhar recursos |
| Espera média na fila | Rever a organização dos trabalhos |
| Taxa de ocupação | Avaliar necessidade de novas máquinas |
| Tempo de manutenção | Acompanhar disponibilidade |

Filtrar por período. Mostrar impressões diárias e mensais, utilização por máquina, consumo por material e projeto, horários de maior demanda, causas de falha, evolução do sucesso e desvio entre tempo previsto e real. Permitir exportação CSV e relatórios periódicos.

### 9.5. Calculadora de custos

Os administradores configurariam preço do filamento, energia e custo de máquina. Exemplo hipotético, sem correspondência com tarifas ou preços do laboratório:

| Componente | Valor |
|---|---:|
| Filamento | R$ 4,20 |
| Energia estimada | R$ 0,65 |
| Máquina | R$ 1,50 |
| Total estimado | R$ 6,35 |

Mostrar a estimativa na seleção do arquivo e preservar a base de cálculo para consulta posterior. O relatório de custos continua útil mesmo sem cobrança dos usuários.

### 9.6. Manutenção preventiva

Ampliar o modo de manutenção existente com horas acumuladas, última intervenção, próxima revisão, problemas, trocas de componentes, responsável, fotos, observações, períodos de indisponibilidade e lista de verificações definida pelo laboratório.

### 9.7. Reservas

Calendário compartilhado para aulas, projetos e manutenção. Mostrar horários de funcionamento, conflitos e previsão de disponibilidade. A reserva organiza períodos de uso. A fila ordena arquivos aguardando execução. Definir o que acontece quando uma impressão ultrapassa a janela reservada.

### 9.8. Central de notificações

Criar caixa interna com itens não lidos e preferências por evento e canal. Informar conclusão, interrupção, perda de conexão, retirada pendente, proximidade da vez, material insuficiente, manutenção, alterações de fila e falhas de comunicação. Prever notificações de navegador e Telegram. A extensão para WhatsApp está detalhada no estudo ao final deste relatório.

### 9.9. Retirada de peças e passagem de responsabilidade

```text
Imprimindo
    ↓
Impressão concluída
    ↓
Aguardando retirada
    ↓
Peça retirada
    ↓
Mesa conferida e liberada
```

Registrar quem imprimiu, quem retirou e quem conferiu a mesa. Permitir observação para o próximo operador. A retirada registrada e a conclusão do arquivo não substituem a confirmação física de mesa livre.

### 9.10. QR Code nas bancadas

A etiqueta levaria o usuário autenticado à máquina, com estado, fila, material, trabalho atual, histórico, manutenção e pendências. Usar identificador permanente. Hoje a [numeração do painel](../../apps/web/src/pages/DashboardPage.tsx#L117) depende da posição na [lista ordenada por criação](../../apps/hub/src/db/printers.repo.ts#L36) e pode mudar quando outra impressora é excluída.

### 9.11. Modo TV

Exemplo de painel para leitura a distância:

```text
LAPIN                                      14:35

     K1 MAX                    ENDER-3 V2

     [ Câmera ]                [ Câmera ]

        62%                       PRONTA
     45 min restantes          Mesa liberada

     3 impressões aguardando na fila
```

Tela cheia, atualização automática, informações grandes e pendências claras. Usar acesso autenticado de leitura, sem comandos administrativos, reduzindo dados pessoais visíveis durante visitas e apresentações.

### 9.12. Aplicativo instalável

Estudar uma PWA com ícone configurável, janela própria, atalhos para painel, envio e histórico, além de notificações nos navegadores compatíveis. Em perda de conexão, sinalizar indisponibilidade, distinguir dados antigos e evitar qualquer armazenamento de comandos para execução automática posterior.

### 9.13. Biblioteca de arquivos e versões

Organizar peças de demonstração, modelos aprovados, arquivos de calibração autorizados, versões de protótipos e favoritos por projeto. Identificar duplicatas e manter histórico de alterações. Definir limites, retenção e indicação dos arquivos ainda disponíveis no Raspberry Pi.

### 9.14. Timelapse

Capturar imagens periódicas, vinculá-las à impressão e permitir baixar o vídeo. Configurar por máquina, limitar retenção e medir impacto no Raspberry Pi antes de habilitar. Avaliar uso em documentação de pesquisa, divulgação autorizada e apresentação de projetos.

## 10. Administração

### 10.1. Saúde do sistema

| Componente | Informação para administradores |
|---|---|
| Raspberry Pi | Disponibilidade e tempo ligado |
| CPU e memória | Utilização atual |
| Armazenamento | Espaço livre |
| Hub | Estado e versão |
| Serviço serial | Comunicação |
| Impressoras e câmeras | Última resposta e última imagem recebida |
| Banco de dados | Tamanho e último backup |
| Atualizações | Versão instalada |

### 10.2. Diagnóstico das impressoras

Reunir comunicação, disponibilidade da câmera, serviço serial, última resposta, espaço disponível, perfil e erros recentes. O administrador deve conseguir identificar qual componente merece atenção antes de recorrer ao terminal.

### 10.3. Cadastro de equipamentos

Dividir o formulário em modelo, tipo de conexão, configuração física, câmera, teste de comunicação e revisão. Sugerir valores de modelos conhecidos para conferência pelo administrador.

### 10.4. Usuários

Incluir busca, filtros por perfil e situação, último acesso, trabalhos realizados, projetos, histórico de utilização, gestão de sessões ativas, desativação temporária, redefinição administrativa de acesso e vencimento de contas temporárias. Avaliar um perfil de monitor ou técnico apenas se houver tarefas concretas a delegar.

### 10.5. Auditoria centralizada

Aproveitar os registros existentes e oferecer consulta administrativa por período, usuário, equipamento e ação. Cobrir mudanças em contas e máquinas, confirmação de mesa, cancelamentos, alterações de configuração, ordem da fila e manutenção.

## 11. Melhorias por tela

| Tela | Mudança sugerida |
|---|---|
| Login | Dar mais presença à marca configurada, explicar acesso e distinguir indisponibilidade |
| Painel | Cartões adaptativos, indicadores compactos e prioridade para pendências |
| Envio | Arquivo primeiro, comparação de máquinas e resumo imediato |
| Histórico | Paginação, filtros avançados e página por trabalho |
| Detalhes | Controles acessíveis, histórico de leituras e câmera adaptativa |
| Administração | Separar equipamentos, usuários, sistema e auditoria |
| Perfil | No celular, colocar preferências antes da alteração de senha e incluir notificações |
| Modais | Aproveitar telas pequenas e destacar a próxima ação |

No desktop, avaliar uma fotografia real e autorizada do ambiente no login. No celular, manter o acesso direto. O logotipo, a identificação institucional e qualquer fotografia dependem da instalação.

## 12. Melhorias técnicas no front-end

### 12.1. Testes visuais automatizados

O [CI](../../.github/workflows/ci.yml) executa verificações de código e testes, mas ainda falta uma suíte completa da interface renderizada. Adicionar Playwright com cenários de login, impressão ativa, impressora offline, mesa ocupada ou vencida, perda de câmera, incompatibilidade, envio interrompido, perfil sem permissões administrativas, nomes grandes, A+, teclado e falhas de conexão.

Comparar capturas nas quatro resoluções do projeto. Testar navegação por toque e teclado, foco visível, alvos de toque, sobreposição de controles, erros de console e violações de CSP servindo a aplicação pelo Hub. Incluir testes negativos para o estado desconhecido de temperatura e a expiração enquanto a tela permanece aberta.

### 12.2. Desempenho das câmeras

A interface já considera a visibilidade da aba. Considerar também quais cartões estão à vista. Suspender atualizações fora da tela, evitar requisições sobrepostas ou duplicadas entre cartão e câmera ampliada, reduzir a frequência em equipamentos inativos e adaptar a qualidade à conexão. Ao voltar, pedir uma imagem nova e marcar a anterior como antiga até a chegada da próxima.

### 12.3. Renderizações do React

O [HubContext](../../apps/web/src/context/HubContext.tsx) reúne autenticação, máquinas, trabalhos, conexão e operações. Medir com React Profiler enquanto chegam eventos frequentes. Se dados de uma impressora causarem atualizações caras em componentes alheios, separar as assinaturas por responsabilidade. Só considerar outra biblioteca de estado se a medição justificar.

### 12.4. Interpretação comum dos estados

Compartilhar entre cartões, seletor e relatório um modelo com estado operacional, disponibilidade, motivo do bloqueio, validade da confirmação, qualidade da leitura e próxima ação. Manter a decisão final no servidor.

### 12.5. Conexão instável

Sobre a reconexão WebSocket existente, mostrar última sincronização, dados antigos, reconexão em andamento, atualização manual e confirmação de recebimento de ações. Distinguir perda de conexão com o Hub de falha em uma máquina. Sinalizar quando o resultado de uma operação permanecer desconhecido.

### 12.6. Tema escuro

Já previsto para depois da versão 1.0. Oferecer claro, escuro e preferência do sistema. Preservar o destaque de cada perfil, rever contrastes, sombras e estados. Resolver primeiro a densidade das telas.

## 13. Infraestrutura e confiabilidade

Manter a separação entre o Hub e o serviço serial. O [processo de implantação](../ops/deploy.md) já prevê cópia do SQLite em migrações. Ampliar a capacidade de recuperação e medir o comportamento real.

| Melhoria | Benefício |
|---|---|
| Backup periódico do banco | Recuperar dados entre migrações |
| Ensaio de restauração | Verificar se a cópia é utilizável |
| Acompanhamento do microSD | Antecipar falta de espaço e problemas de armazenamento |
| Relatório de diagnóstico | Facilitar atendimento remoto |
| Histórico de indisponibilidade | Identificar falhas recorrentes |
| Monitoramento de serviços | Detectar interrupções antes da reclamação do usuário |
| Política de retenção | Controlar crescimento de arquivos |
| Identificação permanente | Manter etiquetas físicas e histórico consistentes |
| Testes prolongados no Pi | Avaliar estabilidade em uso contínuo |

Executar as 24 horas de teste previstas na fase 5 antes de tratar a instalação em hardware como validada.

## 14. Possibilidades futuras

A complexidade é uma estimativa relativa desta análise.

| Funcionalidade | Interesse | Complexidade |
|---|---|---|
| Detecção assistida de falhas por imagem | Alto | Muito alta |
| Comparação entre tempo previsto e real | Alto | Média |
| Previsão ajustada pelo histórico | Alto | Média |
| Identificação de impressões recorrentes | Médio | Baixa |
| Relatórios acadêmicos automáticos | Alto | Média |
| Integração com balança de filamento | Médio | Alta |
| Biblioteca de modelos 3D | Alto | Alta |
| Visualizador de STL e 3MF | Alto | Média |
| Comunicação interna por trabalho | Médio | Média |
| Integração direta com fatiadores | Alto | Alta |
| Painel de consumo energético | Médio | Alta |
| Histórico gráfico de temperaturas | Alto | Média |
| Comparação de desempenho entre impressoras | Alto | Média |
| Calendário de disponibilidade | Alto | Média |
| Exportação de dados para pesquisa | Alto | Baixa |

Começar a análise de imagens com avisos para avaliação humana. Não delegar decisões físicas automáticas a um modelo.

## 15. O que adiar ou evitar

- Reescrever o produto em outro framework, substituir SQLite ou criar vários microsserviços sem uma limitação comprovada.
- Manter aplicativos Android e iOS separados antes de avaliar a experiência instalável pelo navegador.
- Fazer fatiamento completo no Raspberry Pi antes de medir os recursos disponíveis.
- Adicionar animações 3D decorativas, visual neon ou gráficos de administração na tela de operação.
- Implementar reconhecimento de imagens antes dos testes de câmera.
- Iniciar trabalhos automaticamente sem as confirmações previstas.

Manter por enquanto a [decisão de descartar o portal de visitantes](visitor-requests-discarded.md). Uma distribuição instalável para terceiros, estudada adiante, atende outra necessidade.

## 16. Ordem sugerida de implementação

Pacotes independentes de trabalho. A sequência não substitui as [fases do projeto](../PHASES.md).

| Ordem | Pacote | Entregas | Impacto |
|---:|---|---|---|
| 1 | Confiabilidade visual | Temperaturas desconhecidas, validade de mesa, alertas e idade das imagens | Crítico |
| 2 | Redesign responsivo | Painel, cartões, filtros, controles, envio e detalhes | Muito alto |
| 3 | Fila e impressão | Plano de fila, envio otimizado e previsão | Muito alto |
| 4 | Gestão do laboratório | Filamentos, projetos, retirada de peças e manutenção | Muito alto |
| 5 | Dados e acompanhamento | Histórico, estatísticas, custos e relatórios | Alto |
| 6 | Recursos avançados | PWA, modo TV, visualização 3D, timelapse e integrações | Alto |

Preservar a prioridade dos testes físicos das fases 5 a 8. A validação no Raspberry Pi pode avançar antes de concluir esses pacotes.

## 17. Quinze melhorias prioritárias da análise original

| Posição | Melhoria | Esforço relativo |
|---:|---|---|
| 1 | Corrigir informações operacionais inconsistentes | Médio |
| 2 | Redesenhar cartões de impressoras | Médio |
| 3 | Melhorar a experiência mobile | Médio |
| 4 | Fila inteligente de impressão | Alto |
| 5 | Controle de filamentos | Médio |
| 6 | Gestão por projetos acadêmicos | Médio |
| 7 | Histórico individual por impressão | Médio |
| 8 | Estatísticas do laboratório | Médio |
| 9 | Central de notificações | Médio |
| 10 | Visualização 3D do G-code | Alto |
| 11 | QR Code nas bancadas | Baixo |
| 12 | Modo TV | Médio |
| 13 | Manutenção preventiva | Médio |
| 14 | Biblioteca de perfis de fatiamento | Baixo |
| 15 | Controle de custos e materiais | Médio |

## 18. Recomendação e limites da análise original

A primeira tela do celular deve permitir localizar as máquinas disponíveis, as que estão imprimindo, a previsão de término, as pendências, a posição do próprio trabalho na fila e a próxima ação. Para validar a mudança, repetir as medidas da seção 6 com as mesmas máquinas simuladas e verificar se os comandos e alertas aparecem antes, inclusive com A+.

O diferencial acadêmico viria da ligação entre impressão, projeto de pesquisa, material, manutenção e estatísticas. Para acompanhar o benefício, medir o tempo para localizar uma pendência, escolher uma máquina e chegar ao resultado de validação.

**Registro da verificação original.** O Chrome foi inicialmente bloqueado pelo ambiente restrito e executado depois com autorização da ferramenta. A análise original não alterou código, documentação ou configurações. Naquele momento, o Git já indicava 39 arquivos modificados, 3.922 inserções, 258 remoções e quatro arquivos não rastreados. O relatório foi salvo posteriormente.

A verificação em memória não substitui `npm run check`. O comando completo gera arquivos e ficou fora da revisão inicial em leitura. Não foram validados hardware, câmeras reais, rede da universidade, desempenho no Pi, políticas de conteúdo do servidor de produção ou navegadores em aparelhos físicos. Os testes de interface usaram dados simulados e não iniciaram impressões.

## 19. Autoria e distribuição para outras instalações

### 19.1. Autoria do projeto

Thiago Uchoa Gomes concebeu o projeto e desenvolveu o código e o design de forma independente, a partir de uma solicitação de um professor. O LAPIN e a Universidade de Fortaleza não participaram do desenvolvimento nem deram apoio institucional. A instalação prevista para o laboratório não representa um produto oficial dessas instituições.

A [licença MIT](../../LICENSE#L3) identifica Thiago Uchoa Gomes como titular do copyright do projeto. A atribuição ao LAPIN fica restrita à identidade institucional da edição local. O código compartilhado e o design próprio mantêm a autoria de Thiago em ambos os perfis. A distribuição pública deve omitir os ativos institucionais.

Texto sugerido para a apresentação pública:

> Projeto independente criado e desenvolvido por Thiago para gerenciar impressoras 3D em rede e por USB. Cada instalação administra suas próprias máquinas, usuários e dados.

### 19.2. Dificuldade e escolha de arquitetura

**Recomendação de implantação.** Manter um único código, uma instalação independente por local e um perfil visual escolhido na compilação. A instalação principal continua com o perfil LAPIN. O nome escolhido para o perfil público é Seal Print Hub, com uma foca como proposta de símbolo. A [ficha de identidade](identidade-print-hub.md) detalha a mudança planejada. A tipografia e os componentes permanecem iguais. Comparar o ciano claro e o amarelo para o Seal antes de escolher o destaque.

| Escopo | Esforço relativo | Motivo |
|---|---|---|
| Trocar identidade visível por instalação | Baixo a médio | A maior parte dos textos está centralizada. Há imagens, textos e valores iniciais fora desse arquivo |
| Publicar um pacote independente sem os ativos locais | Médio | É necessário separar conteúdo institucional, instalação, documentação, exemplos e empacotamento |
| Remover todas as referências internas ao nome antigo | Médio a alto | Envolve contratos entre processos, configuração, caminhos, serviços, persistência e atualização |
| Oferecer vários laboratórios em um único servidor compartilhado | Alto | Exigiria separar dados, usuários, impressoras, administração e operação por organização |

O primeiro objetivo é permitir que outra pessoa instale o produto no próprio servidor. Cada local mantém banco, arquivos, usuários, configuração, imagens e integrações próprios. Não há motivo para compartilhar o servidor do laboratório. A instalação padrão preserva autenticação, permissões, validação de G-code, confirmação de mesa e isolamento do serviço serial. Tradução para outros idiomas é uma evolução independente da troca de identidade.

#### Como escolher a identidade da instalação

Proposta de configuração no arquivo `.env` da raiz, ao lado das demais preferências da instalação. A variável abaixo ainda não é lida pelo projeto.

| Uso | Configuração proposta | Resultado |
|---|---|---|
| Laboratório | `PRINT_HUB_BRAND=lapin` | Nome LAPIN, logotipo, favicon e identificação da instituição |
| Uso próprio ou em outro local | `PRINT_HUB_BRAND=seal` ou variável ausente | Seal Print Hub, símbolo próprio e destaque aprovado, sem menção institucional na interface |

O responsável escolhe uma vez por instalação. Todos os usuários, inclusive na tela de entrada, veem a mesma identidade. Para trocar, o responsável muda a linha, recompila a interface e atualiza o Hub. Antes da primeira atualização do laboratório, definir `lapin` explicitamente para preservar sua aparência. Um valor desconhecido deve interromper a compilação com instrução de correção.

Hoje o [comando de início](../../package.json#L17) lê o arquivo da raiz e o [deploy no Pi](../../scripts/deploy-pi.sh#L452) compila a interface em uma etapa separada. A implementação precisa fazer a compilação ler a mesma escolha e enviar ao navegador somente o conteúdo visual selecionado. Manter a configuração local entre atualizações. Testar também a compilação de desenvolvimento, o pacote público sem marca local e uma troca de perfil com banco simulado já preenchido.

### 19.3. Onde a marca aparece hoje

| Local | O que foi observado | Proposta |
|---|---|---|
| [Textos em português](../../apps/web/src/strings/pt-br.ts#L12) | Nome, instituição, títulos, textos acessíveis, login, administração e dica de caminho USB | Gerar frases a partir do perfil e usar o nome do produto quando não houver instituição |
| [Login](../../apps/web/src/pages/LoginPage.tsx#L2) e [barra superior](../../apps/web/src/components/Topbar.tsx#L4) | Importação direta do PNG local | Usar o ícone do perfil escolhido e texto alternativo correspondente |
| [HTML inicial](../../apps/web/index.html#L9) e [rodapé](../../apps/web/src/App.tsx#L183) | Título, descrição, favicon e identificação institucional antes e depois de abrir a aplicação | Gerar o HTML com o mesmo perfil. Omitir linhas e separadores quando os campos estiverem vazios |
| [Favicon](../../apps/web/public/favicon.png), [logo da interface](../../apps/web/src/assets/lapin-logo.png) e [logo dos documentos](../design/lapin-logo.png) | Os três arquivos produziram o mesmo SHA-256 | Tirar os três da distribuição pública. Usar símbolo próprio de impressora ou monograma sem associação institucional |
| [Configuração do Hub](../../apps/hub/src/config.ts#L34), [exemplo de ambiente](../../.env.example) e [simuladores](../../apps/hub/src/services/printer.service.ts#L111) | Nome inicial do administrador e nomes das máquinas de demonstração contêm LAPIN | Usar valores iniciais do produto em instalações novas. Preservar cadastros existentes |
| [Tema](../../apps/web/src/styles/tokens.css) | Amarelo e cinzas são reutilizáveis. O laranja do logotipo é específico da marca | Compartilhar as cores de estado e configurar o destaque por perfil. Manter o amarelo no LAPIN |
| [Metadados](../../package.json), [documentação](../STATUS.md), protótipos e instruções de implantação | Contexto do laboratório, rede, inventário e procedimentos locais | Escrever guia genérico, usar exemplos fictícios e manter o material local fora da publicação pública |

Os ícones funcionais de busca, pausa, impressão e navegação continuam necessários. Trocar os símbolos de identidade. Em uma futura PWA, aplicar o mesmo perfil ao nome instalado, ícones, atalhos e notificações.

### 19.4. Como separar as duas edições

1. **Identidade própria incluída no produto.** Fornecer nome, título curto, descrição, organização opcional, logotipo, favicon, textos acessíveis e rodapé. Não exigir marca própria para começar.
2. **Perfil LAPIN mantido localmente.** Configurar a implantação principal para selecionar esse perfil explicitamente. Manter o material institucional separado da árvore pública e fora do pacote público. Se a implantação pedir uma identidade inexistente, informar a configuração ausente antes de publicar.
3. **Uma compilação por perfil.** Resolver a escolha antes de o [Vite](../../apps/web/vite.config.ts) montar os arquivos. Carregar somente os ativos selecionados. Esconder a logo com CSS ou trocar apenas o nome depois de carregar o JavaScript ainda deixaria arquivos e metadados locais no pacote.
4. **Uma instalação por organização.** Iniciar outras instalações vazias, com administrador próprio e simuladores opcionais. Distribuir exemplos de configuração sem copiar banco, contatos, credenciais, rede, histórico, arquivos de impressão ou dados do laboratório.
5. **Separar pacote e repositório.** A distribuição pública e o repositório de origem têm conteúdos diferentes. O histórico do Git, os protótipos e este relatório ainda identificam o laboratório. Para publicar o fonte sem esse material, preparar uma exportação revisada dos arquivos comuns e do perfil padrão, preservando os avisos aplicáveis e o repositório original. Evitar manter duas cópias divergentes da lógica.

### 19.5. O que exige migração separada

A busca por LAPIN ou UNIFOR encontrou 112 arquivos versionados em `apps`, `packages`, `deploy` e `scripts` na revisão. A contagem inclui importações internas e testes. Não são 112 telas para redesenhar.

Os pacotes `@lapin/*`, variáveis `LAPIN_*`, serviços systemd, caminhos de banco e socket, cookie, cabeçalhos de sincronização e preferência de fonte usam nomes históricos. A [pasta remota no Moonraker](../../apps/hub/src/adapters/moonraker-protocol.ts#L135) também participa da [identificação do arquivo ativo após reinício](../../apps/hub/src/services/print.service.ts#L148). Uma substituição global arriscaria incompatibilidades e perda de associação com trabalhos em andamento.

Primeiro separar a apresentação. Para adotar o nome do projeto também no terminal, na configuração e na tela da própria impressora, introduzir os novos identificadores com compatibilidade temporária, migração testada e reconhecimento dos caminhos antigos. Fazer a mudança sem impressão ativa e com possibilidade de voltar à versão anterior. Não alterar dados de instalações existentes ao trocar a marca.

### 19.6. Critérios de aceite da distribuição

- Abrir os dois perfis nas quatro resoluções, incluindo login, títulos das abas, favicon, rodapé, perfil, administração, simuladores, textos acessíveis e telas de erro.
- Conferir que o pacote público não contém os PNGs locais, textos institucionais visíveis, contatos, perfis de máquina reais, configurações de rede ou documentos internos. Verificar também o HTML antes do JavaScript.
- Criar duas instalações de teste com dados fictícios distintos. Uma não deve acessar impressoras, usuários, trabalhos nem preferências da outra.
- Rodar os mesmos testes de permissões, validação, mesa e reconciliação nos dois perfis. Verificar atualização de uma instalação antiga antes de trocar qualquer nome técnico.
- Revisar autoria, licença, imagens, documentação e fonte publicável antes de distribuir. O perfil local continua sendo o principal para a bancada.

## 20. WhatsApp automático e integração com a fila

**Adiado, sem data prevista.** Esta seção preserva o estudo para consulta futura. A fila e os perfis de marca podem avançar independentemente do WhatsApp. Quando o estudo for retomado, conferir novamente as condições e os preços da plataforma.

### 20.1. Primeira entrega proposta

**Enviar ao responsável um aviso individual quando o Hub confirmar que o trabalho terminou.** Funcionar com o navegador fechado. A fila de impressão completa pode chegar depois. O serviço já conhece o responsável pelo trabalho e registra a conclusão.

Exemplo de mensagem para avaliação e submissão à plataforma:

> Sua impressão nº 184 terminou na Ender-3 V2 às 16:42. A peça aguarda retirada. Confira a mesa presencialmente antes de liberá-la no Hub.

O texto não revela nome do arquivo, projeto, foto, endereço da rede ou nome de outro usuário. O número do trabalho é ilustrativo. Usar a identidade real do remetente, sem se apresentar como canal oficial do laboratório ou da universidade. A mensagem não libera a mesa nem inicia a próxima impressão.

| Evento | Destinatário sugerido | Momento |
|---|---|---|
| Conclusão confirmada | Dono do trabalho que optou pelo canal | Primeira entrega |
| Falha ou cancelamento | Dono do trabalho | Depois de distinguir as causas |
| Retirada pendente | Responsável pela retirada | Com limite de lembretes e interrupção após retirada |
| Próximo da fila | Dono do próximo item elegível | Quando a fila existir e a previsão for confiável |
| Mudança de ordem, pausa ou item pulado | Usuário afetado | Quando a mudança exigir ação |
| Problema de equipamento | Administrador inscrito | Com agrupamento de eventos repetidos |

O aviso “você é o próximo” não significa “pode iniciar”. A máquina pode continuar ocupada, em manutenção ou aguardando inspeção. Para várias cópias, oferecer um resumo de lote e avisar separadamente quando uma cópia falhar.

### 20.2. Canal oficial e custo

Usar a WhatsApp Business Platform, via Cloud API da Meta. O [guia de início](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started) descreve aplicativo, portfólio empresarial, conta de mensagens, número de envio e ambiente de teste. Cada instalação configura seu próprio remetente. A integração fica desligada por padrão e o projeto distribuído não carrega a conta de outra pessoa.

A [política de mensagens do WhatsApp](https://business.whatsapp.com/policy) exige autorização do destinatário e respeito a pedidos de cancelamento. Para iniciar contato ou enviar fora da janela de 24 horas após a última mensagem do usuário no WhatsApp, usar modelo aprovado. Fazer upload pelo Hub não abre essa janela. Propor o aviso como mensagem de utilidade vinculada a um trabalho solicitado, sujeito à classificação e aprovação da Meta. Consultar a [documentação de modelos](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview).

O [preço oficial](https://business.whatsapp.com/products/platform-pricing) depende da categoria e do mercado do destinatário. A cobrança se refere a mensagens entregues e há condições de gratuidade, inclusive para certas respostas de utilidade. Para planejar o orçamento, multiplicar a quantidade prevista de avisos tarifáveis entregues pela tarifa vigente do mercado e somar eventual custo do provedor. Não presumir gratuidade nem fixar um preço sem conhecer a conta e a tarifa aplicável.

Para produção, a [documentação de webhooks](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint) prevê um receptor público com certificado válido. Manter o painel do Raspberry Pi privado. Publicar apenas um receptor isolado para os retornos da Meta ou usar um provedor que administre essa parte. Os [retornos de status](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/overview) permitem distinguir aceitação pela API e entrega. O plano ainda depende de configuração e teste externo.

### 20.3. Como encaixar no código atual

O [desenho da arquitetura](../ARCHITECTURE.md#L105) cita `job.finished` como exemplo. O [contrato real](../../packages/shared/src/types/events.ts) publica `job.updated`. Na [conclusão normal](../../apps/hub/src/services/print.service.ts#L796), o Hub registra o trabalho como concluído, marca a mesa ocupada e grava `print.completed` na auditoria. O evento é emitido depois da transação. Na [reconciliação após reinício](../../apps/hub/src/services/print.service.ts#L203), há outro caminho que registra o resultado. O [barramento interno](../../apps/hub/src/events/event-bus.ts) mantém ouvintes em memória.

Uma notificação confiável precisa sobreviver a uma queda entre a conclusão e o envio. A proposta é manter uma pequena lista persistente de avisos no SQLite, separada da fila de peças.

1. Ao confirmar a transição para concluído, registrar o aviso pendente junto com a mudança do trabalho. Cobrir também a reconciliação. Não inferir conclusão por 100% de progresso, máquina ociosa ou mesa ocupada.
2. Identificar cada aviso por trabalho, evento, destinatário e canal. Isso evita criar dois avisos locais para a mesma conclusão. Distinguir cópias legítimas do mesmo arquivo pelo identificador de trabalho.
3. Processar os pendentes em segundo plano no Hub, fora do serviço serial. Conferir autorização e preferência atuais antes de enviar. Se não houver dono identificado, não adivinhar o contato.
4. Manter estados de pendente, aceito, entregue, falhou e resultado incerto. Tratar retornos duplicados e fora de ordem. Limitar novas tentativas e expirar avisos que perderam utilidade. Uma resposta perdida depois de o provedor aceitar a mensagem exige conciliação antes de reenviar.
5. Se o WhatsApp falhar, manter a conclusão e a mesa ocupada. Mostrar o aviso dentro do Hub. A operação das impressoras não deve depender da disponibilidade da Meta.

### 20.4. Preferências, privacidade e validação

No perfil, oferecer “Avisar pelo WhatsApp quando minha impressão terminar”, com número confirmado, identificação do remetente, consentimento registrado, opção de desativar e indicação do último resultado. Permitir outras categorias separadamente. Respeitar saída também pelo WhatsApp. Usar apenas os dados necessários e evitar telefones completos em logs, capturas ou relatórios.

Testar com destinatários fictícios antes de um piloto autorizado. Cobrir conclusão única e duplicada, reinício durante o trabalho e após a gravação, ausência de internet, rejeição de modelo, atraso e duplicação de retorno, troca de número, conta desativada, consentimento revogado, lote de cópias, cancelamento e trabalho externo sem dono. Conferir que nenhum aviso inicia, retoma, cancela ou libera uma máquina.

As regras da [fase 9](../PHASES.md#L156) exigem revisão própria das integrações externas antes de implementar. As fontes da Meta foram consultadas para este estudo. Nenhuma conta foi criada, nenhum número foi vinculado e nenhuma mensagem foi enviada.

## 21. Como combinar as propostas

| Momento | Entrega recomendada | Critério de conclusão |
|---|---|---|
| Agora | Manter o relatório e o plano de fila como referências distintas | Equipe consegue distinguir diagnóstico, proposta e funcionalidade entregue |
| Próxima revisão de interface | Corrigir leituras e validade de mesa, separar a marca e compactar o painel | Estados coerentes nas duas identidades e nos quatro tamanhos |
| Com a fila | Previsões, posição, retirada e resumo de lote no Hub | Nenhuma partida automática nem indicação de disponibilidade sem confirmação |
| Futuro, sem data | Retomar o estudo de WhatsApp somente quando priorizado | Rever regras e custos antes de planejar um piloto |
| Antes de distribuir | Revisar atribuição, pacote, documentação e instalação padrão | Outra pessoa consegue instalar sem receber dados ou identidade institucional |

O estudo complementa as prioridades originais. A instalação principal continua sendo a do LAPIN, o produto geral tem autoria independente e a adoção por terceiros não requer acesso à infraestrutura do laboratório.

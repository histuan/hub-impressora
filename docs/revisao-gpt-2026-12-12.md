# GPT | Revisão consolidada do LAPIN Print Hub

- **Autoria:** GPT, com revisão da sessão principal e subagentes.
- **Auditoria:** rodadas de 11 e 12 de dezembro de 2026.
- **Consolidação:** 12 de dezembro de 2026. Reunião dos relatórios existentes, sem nova rodada de auditoria.
- **Repositório:** `<repo-root>/hub-impressora`.
- **HEAD examinado:** `346bdb8b7461910cc88768cc3f8bbf4418192a5f`.
- **Snapshot auditado:** HEAD mais alterações locais preexistentes, incluindo arquivos não rastreados. As linhas citadas referem-se a esse snapshot.
- **Modo:** somente leitura no repositório. Nenhuma correção foi aplicada por esta auditoria.
- **Documento principal:** este Markdown reúne achados, evidências, correções propostas, testes recomendados, método, cobertura e limitações. Os PDFs anteriores ficam como registro das rodadas.

## Resumo e leitura por outra IA

Foram confirmadas duas regressões no diff auditado, D01 e D02. Os 11 achados da rodada inicial recebem os IDs I01 a I11. R01 a R08 registram a ampliação, com R07 explicitamente condicionado à configuração de firmware. U01 a U05 separam observações de interface e problemas confirmados por código. S01 a S05 são sugestões.

As prioridades físicas mais altas são I01 a I04, R01 e R02. Em R02, a associação incorreta foi reproduzida; a consequência física depende do cenário descrito. A configuração exata do firmware do laboratório não foi verificada. Cada item mantém seus limites de evidência.

A equipe leu integralmente 132 arquivos de produção TS/TSX/CSS, com 35.457 linhas, e 21 arquivos de teste, com 23.119 linhas, totalizando 58.576 linhas. A leitura foi distribuída entre revisores; a sessão principal não afirma ter lido pessoalmente cada linha. Documentação e fixtures tiveram leitura seletiva. Leitura integral não prova ausência de defeitos.

Antes de corrigir um item, conferir o código atual e se ele já foi resolvido. As propostas de correção ainda não são implementações. Sugestões e casos condicionais não têm o mesmo grau de evidência de um bug reproduzido. Os testes novos mencionados são recomendações e não foram adicionados ao projeto.

## Atualidade do snapshot

A comparação feita durante a consolidação encontrou arquivos diferentes do inventário da auditoria. As afirmações históricas de integridade abaixo descrevem o encerramento das rodadas anteriores; não certificam o estado atual. Nenhuma dessas mudanças foi feita por esta consolidação. Não houve nova auditoria dessas diferenças.

- `LICENSE`
- `README.md`
- `apps/web/src/App.tsx`
- `apps/web/src/strings/pt-br.ts`
- `apps/web/src/styles/shell.css`
- `docs/STATUS.md`

HEAD na consolidação: `346bdb8b7461910cc88768cc3f8bbf4418192a5f`. `git diff --stat` resumido na consolidação: `44 files changed, 3956 insertions(+), 261 deletions(-)`. Novos arquivos fora do inventário também podem existir; o inventário não é uma lista dinâmica de todo o checkout.

## Índice

- [Mapa dos achados](#mapa)
- [Regressões do diff e últimos commits](#diff)
- [Achados da rodada inicial](#iniciais)
- [Problemas encontrados na ampliação](#ampliacao)
- [Browser, visual e fluxos](#browser)
- [Sugestões de usabilidade](#sugestoes)
- [Sequência de correção](#correcao)
- [Verificações e integridade](#verificacoes)
- [Método, rodadas e limitações](#metodo)
- [Cobertura por arquivo](#cobertura)
- [Fontes e evidências auxiliares](#fontes)

<a id="mapa"></a>

## Mapa dos achados

I01 a I11 correspondem aos números 01 a 11 do relatório inicial. P1 indica prioridade alta e P2, média. O resumo não substitui as condições e limites de cada item.

| ID | Origem / evidência | Prioridade | Problema |
| --- | --- | --- | --- |
| [D01](#d01) | Diff auditado / reprodução | P2 | Poll antigo passa a transmitir estado obsoleto para todos |
| [D02](#d02) | Diff auditado / reprodução | P2 | Overlay pode substituir leitura nova por telemetria anterior |
| [I01](#i01) | Rodada inicial / ver detalhes | P1 | Número de comando pode ultrapassar a representação do firmware |
| [I02](#i02) | Rodada inicial / ver detalhes | P1 | Parâmetros sem espaços geram retomada com coordenadas incorretas |
| [I03](#i03) | Rodada inicial / ver detalhes | P1 | G28 O apaga uma posição que o firmware pode manter |
| [I04](#i04) | Rodada inicial / ver detalhes | P1 | Confirmação de mesa sobrevive a uma lacuna de observação |
| [I05](#i05) | Rodada inicial / ver detalhes | P2 | Operação administrativa pode terminar após a revogação da sessão |
| [I06](#i06) | Rodada inicial / ver detalhes | P2 | Outra aba muda o usuário efetivo sem atualizar a identidade exibida |
| [I07](#i07) | Rodada inicial / ver detalhes | P2 | Senhas e rascunhos continuam montados depois da troca de conta |
| [I08](#i08) | Rodada inicial / ver detalhes | P2 | Resposta 401 atrasada encerra a sessão nova na interface |
| [I09](#i09) | Rodada inicial / ver detalhes | P2 | Dois deploys podem cruzar a promoção do frontend |
| [I10](#i10) | Rodada inicial / ver detalhes | P2 | Falhas sucessivas perdem o último rollback comprovadamente saudável |
| [I11](#i11) | Rodada inicial / ver detalhes | P2 | Uploads de validação não têm limite de concorrência ou duração |
| [R01](#r01) | Preexistente / ver prova | P1 | EOF não prova que os movimentos terminaram |
| [R02](#r02) | Preexistente / ver prova | P1 | Reprint após cancelamento pode concluir o job seguinte |
| [R03](#r03) | Preexistente / ver prova | P2 | O WebSocket Moonraker resolve o host novamente depois da validação |
| [R04](#r04) | Preexistente / ver prova | P2 | G92 em XYZ quebra o retorno após pausa |
| [R05](#r05) | Preexistente / ver prova | P2 | Paths diferentes por caixa são associados ao mesmo arquivo |
| [R06](#r06) | Preexistente / ver prova | P2 | Respostas de seções diferentes do perfil fazem campos recuarem |
| [R07](#r07) | Condicional ao firmware | Condicional | Caso condicionado à configuração do parser Marlin |
| [R08](#r08) | Preexistente / ver prova | P2 | Um teste pode consultar uma impressora real da LAN |
| [U01](#u01) | Browser | P2 | A instrução sem câmera é cortada na tela estreita |
| [U02](#u02) | Browser | P2 | O painel oferece uma câmera que ele acabou de declarar ausente |
| [U03](#u03) | Browser | P2 | A falha transitória de validação não oferece repetir |
| [U04](#u04) | Código / teste visual pendente | P2 | O recorte da câmera interfere na inspeção de segurança |
| [U05](#u05) | Código / teste visual pendente | P2 | O alerta térmico persistente perde a orientação em português |
| [S01](#s01) | Sugestão | Melhoria | Compactar o estado sem câmera |
| [S02](#s02) | Sugestão | Melhoria | Trocar explicações internas por orientação operacional |
| [S03](#s03) | Sugestão | Melhoria | Carregar miniaturas do histórico quando se aproximarem da tela |
| [S04](#s04) | Sugestão | Melhoria | Mostrar o atalho de busca que já existe |
| [S05](#s05) | Sugestão | Melhoria | Incluir o ano em datas de anos anteriores |

<a id="diff"></a>

## Regressões do diff e últimos commits

Escopo: `git diff` local da consolidação dos Lotes 1, 2 e 3, incluindo o arquivo não rastreado `apps/web/src/core/ws-sync.ts`. Foram examinados também os oito commits em `HEAD~8..HEAD`: `346bdb8`, `1972e33`, `676c5ee`, `f812e7f`, `480b151`, `7e936e8`, `f3d6117` e `0aa1534`. A sessão principal escolheu esse intervalo para delimitar o pedido de últimos commits.

<a id="d01"></a>

### D01. Poll antigo passa a transmitir estado obsoleto para todos

**Fonte:** apps/hub/src/adapters/marlin-ipc.adapter.ts:249. Classificação: medio. Introduzido no diff não commitado.

Um GET de status começa em printing. Antes da resposta, chega SSE paused. A geração de controle continua igual, pois esse evento não a incrementa. Quando o GET antigo termina, getStatus substitui o cache por printing e o callback novo publica essa regressão para os demais clientes.

**Prova executada duas vezes, por contextos independentes:** usando o método de HEAD, os broadcasts foram [paused]; usando a árvore atual, foram [paused, printing]. O GET já devolvia o estado velho em HEAD. A novidade que justifica o achado do diff é a propagação do estado obsoleto a todos os clientes.

**Consequência:** outras telas voltam a apresentar a máquina como imprimindo depois de receber pausa. Avisos, botões e acompanhamento deixam de refletir o último estado observado. Não foi demonstrado comando físico disparado por essa regressão.

**Correção objetiva:** manter uma revisão de observação de status separada da geração de controle. Capturá-la antes do await e recusar o snapshot se SSE, controle ou desconexão atualizaram o estado no intervalo. Evitar reutilizar indiscriminadamente controlGeneration, que também invalida respostas de pausa/retomada após cancelamento.

**Regressão necessária:** GET suspenso, SSE paused aceito, liberação do GET printing. O cache e o último broadcast devem continuar paused. Repetir com desconexão e controle de pausa em andamento.

<a id="d02"></a>

### D02. Overlay pode substituir leitura nova por telemetria anterior

**Fonte:** apps/web/src/core/ws-sync.ts:164-173; contrato em apps/hub/src/routes/printers.routes.ts:31. Classificação: medio. Introduzido no diff não commitado.

O cursor da resposta é capturado antes de consultar as impressoras. Um evento com seq maior prova que ocorreu após o início do probe, mas não que é mais recente que cada item HTTP devolvido. Se o estado continua printing, getStatus atualiza progresso e temperaturas sem emitir outro evento.

**Prova executada:** cursor 10, WS seq 11 com progresso 40% e updatedAt 12:00:01; HTTP obtido depois com progresso 50% e updatedAt 12:00:02. mergePrintersWithOverlay devolve 40% e o horário anterior. Uma segunda prova integrada confirmou o mesmo problema com a rotina real do adapter e o merge real.

**Consequência:** a ação de atualizar pode fazer progresso, temperatura e mensagem recuarem até chegar outra telemetria. A correção anterior era orientada ao caso inverso, HTTP antigo sobrescrevendo WS novo, sem cobrir esta ordenação.

**Correção objetiva:** associar cada observação de status HTTP e WS à mesma revisão monotônica por impressora e comparar essa revisão no merge. Comparar updatedAt corrige o caso reproduzido, mas depende do relógio de parede. Mover somente o cursor global para depois do probe pode esconder um evento novo de uma impressora enquanto outra ainda estava sendo consultada.

**Regressão necessária:** cobrir as duas ordens de frescor, múltiplas impressoras e reinício de boot. A observação mais recente deve prevalecer, independentemente da ordem de entrega.

### Escopo das conclusões sobre o diff

Não foi confirmado defeito novo nos hunks serial de splitter, cancelamento, alerta térmico, socket IPC ou framing. Os problemas gerais de G-code e os problemas novos encontrados na ampliação foram comparados com HEAD ou histórico e classificados como preexistentes. A resposta estrita pedida no prompt está em bloco de resposta estrita nesta seção, com duas linhas no formato arquivo | gravidade | problema | correção.

### Resposta no formato estrito solicitado

```text
apps/hub/src/adapters/marlin-ipc.adapter.ts:249 | [medio] | Um GET antigo termina depois de SSE paused e o novo callback publica printing para todos os clientes; controlGeneration não mudou. A reprodução comparou HEAD [paused] com diff [paused,printing]. | Capturar uma revisão de observação e descartar o snapshot se SSE, controle ou desconexão a alterou durante o GET.
apps/web/src/core/ws-sync.ts:164 | [medio] | Cursor capturado antes do probe faz overlay WS de 40% substituir status HTTP posterior de 50%, com mesmo state; o poll não publica novo evento nesse caso. | Associar cada status HTTP e WS à mesma revisão monotônica por impressora e mesclar por essa revisão; não mover apenas o cursor global para o fim.
```

<a id="iniciais"></a>

## Achados da rodada inicial

As prioridades consideram o laboratório, um Raspberry Pi 4 e arquivos de até 200 MB. Não há pontuação CVSS nem afirmação de exploração ocorrida. Os limites atuais da auditoria estão reunidos ao final.

<a id="i01"></a>

### I01. Número de comando pode ultrapassar a representação do firmware

P1 | Alta prioridade | confiança alta

Fonte: packages/gcode/src/metadata-parser.ts:529-535 e 638; apps/serial-daemon/src/protocol.ts:138 e 200.

Problema e disparador: O parser normaliza o opcode numérico sem impor o intervalo aceito pelo Marlin. Números acima de 65535 passam como comandos desconhecidos e seguem ao framing serial. O Marlin upstream usa uint16_t para codenum, de modo que há valores diferentes que representam o mesmo comando no firmware.

Evidência: Na reprodução local, G65537 X221 foi aprovado para uma mesa de 220 mm e foi formatado para envio. O cálculo de bounds considerou apenas o movimento seguro anterior, X10/Y10/Z1. No parser upstream consultado, 65537 é acumulado como 1. O subagente também confirmou que aliases de comandos térmicos e de configuração escapam da classificação do validador.

Impacto: Um arquivo aceito pelo Hub pode pedir movimento ou configuração que não foi validado como tal. Limites e proteções internas do firmware ainda podem bloquear a execução; não é correto presumir que eles eliminem o defeito da validação do Hub.

Correção mínima recomendada: Rejeitar opcodes fora do domínio numérico suportado antes de interpretar ou encaminhar a linha. Aplicar a mesma regra no pacote G-code e no protocolo serial, com rejeição de números não finitos ou inteiros inválidos.

Teste que deve fechar o item: Cobrir o limite 65535/65536, múltiplos desse intervalo, números longos e aliases de comandos de movimento, temperatura e controle serial. A validação e a preparação serial devem rejeitar a mesma entrada.

Limite da conclusão: A aceitação foi reproduzida com código real em memória. A reinterpretação foi conferida no código oficial do Marlin 2.0.x. O binário exato instalado na Ender-3 V2 não foi inspecionado nem testado.

Fonte externa: parser oficial do Marlin 2.0.x, declaração de codenum e acumulação do número. Consulta em 11/12/2026.

<a id="i02"></a>

### I02. Parâmetros sem espaços geram retomada com coordenadas incorretas

P1 | Alta prioridade | confiança alta

Fonte: apps/serial-daemon/src/state-machine.ts:91-93, 932 e 1846-1849; apps/serial-daemon/src/safety-macros.ts:243-254.

Problema e disparador: A entrada G1 X100Y100Z200 é aceita pelo parser e interpretada como X100/Y100/Z200. O rastreamento do daemon usa limites de palavra nas expressões regulares de Y e Z. Como um dígito precede essas letras, os parâmetros colados deixam de ser reconhecidos.

Evidência: Com G28 seguido dessa linha, o daemon guardou X100/Y0/Z0. A rotina real de pausa/retomada, com job ainda ativo e comandos posteriores no arquivo, enviou G1 X100 Y0 F3000 e G1 Z0 F600 ao retomar. O arquivo completo passou pelo validador.

Impacto: A retomada retorna a um ponto diferente do movimento executado. Mesmo dentro dos limites da máquina, o bico pode descer para a mesa ou atravessar a peça. A elevação de pausa/cancelamento também fica baseada em uma altura errada.

Correção mínima recomendada: Usar o mesmo leitor de parâmetros e a mesma gramática do pacote G-code no rastreamento serial. A solução deve reconhecer a sintaxe que o próprio upload aceita.

Teste que deve fechar o item: Pausar no meio de um job com parâmetros colados, G1X..., espaços entre letra e número e coordenadas com sinal. Conferir as coordenadas reais dos comandos de retorno, incluindo o limite superior de Z.

Limite da conclusão: Foram executados os métodos reais de atualização de movimento e fronteira de pausa. O transporte foi substituído por coletor em memória. Nenhum movimento físico foi realizado.

<a id="i03"></a>

### I03. G28 O apaga uma posição que o firmware pode manter

P1 | Alta prioridade | confiança alta

Fonte: apps/serial-daemon/src/state-machine.ts:1811-1826; packages/gcode/src/metadata-parser.ts:704-709; apps/serial-daemon/src/safety-macros.ts:243-254.

Problema e disparador: O validador conhece a semântica condicional de G28 O. O daemon o trata como homing incondicional, marca os eixos como homed e zera as posições. No Marlin, O permite pular o homing quando a posição já é confiável.

Evidência: G28; G1 X100 Y100 Z200; G28 O passou na validação. Antes da pausa, o daemon guardou X0/Y0/Z0. A retomada real em memória enviou retorno para X0/Y0 e descida para Z0, embora o firmware possa ter continuado em X100/Y100/Z200.

Impacto: Produz o mesmo tipo de colisão ou perda de impressão do item 02, por outra regra de rastreamento. Corrigir apenas as expressões regulares de parâmetros não resolve este caso.

Correção mínima recomendada: Respeitar o modificador O para eixos já conhecidos. Se o estado não permitir determinar a posição após o comando, invalidar essa posição e bloquear uma retomada que dependa dela.

Teste que deve fechar o item: Cobrir todos os eixos confiáveis, confiança parcial e pausa imediatamente após G28 O. Conferir também a simetria entre parser e daemon.

Limite da conclusão: Semântica conferida na documentação oficial; retomada reproduzida em memória. Continua pendente a confirmação do firmware e do comportamento físico da impressora do laboratório.

Fonte externa: documentação oficial de G28, parâmetro O. Consulta em 11/12/2026.

<a id="i04"></a>

### I04. Confirmação de mesa sobrevive a uma lacuna de observação

P1 | Alta prioridade | confiança alta

Fonte: apps/hub/src/services/printer.service.ts:89-111; apps/hub/src/core/bed-state.ts:15-37; apps/hub/src/adapters/moonraker.adapter.ts, caminhos markOffline/applyStatusPatch.

Problema e disparador: Ao receber offline, o serviço incrementa uma versão para proteger confirmações em andamento, mas não revoga uma confirmação anterior. Se uma impressão externa inteira ocorrer durante a queda, o snapshot de retorno pode não conter uma transição nova que denuncie essa impressão, por exemplo com o mesmo nome de arquivo.

Evidência: Na instância real do Hub com DB em memória, uma impressora em clear_confirmed recebeu eventos offline e idle. O banco permaneceu clear_confirmed nos dois momentos. A inspeção do adapter confirmou que a queda, por si, não emite detecção de impressão externa.

Impacto: Uma autorização física antiga pode permitir iniciar outra impressão quando já existe uma peça na mesa. A proteção por TTL não resolve uma impressão externa concluída dentro da validade da confirmação.

Correção mínima recomendada: Revogar clear_confirmed quando se perde a observação da impressora, passando a unknown e limpando autor/data. Preservar separadamente o estado de jobs ativos para não transformar uma queda de telemetria em interrupção da impressão.

Teste que deve fechar o item: Sequência composta: confirmar mesa, perder conexão, realizar impressão externa inteiramente durante a queda, reconectar idle/complete com mesmo filename e tentar iniciar. Deve exigir nova confirmação.

Limite da conclusão: A persistência da confirmação foi reproduzida. O ciclo de impressão externa na rede foi estabelecido por leitura dos estados do adapter, sem conexão à K1 Max.

<a id="i05"></a>

### I05. Operação administrativa pode terminar após a revogação da sessão

P2 | Média prioridade | confiança alta

Fonte: apps/hub/src/routes/auth.routes.ts:202-226; apps/hub/src/services/auth.service.ts:391-439 e 457-508.

Problema e disparador: createUser e updateUser podem aguardar o hash de senha e depois revalidam apenas a conta, atividade e papel do ator. A rota não passa a identidade da sessão para a operação. Trocar a senha revoga a sessão antiga, mas mantém o usuário ativo e com o mesmo papel.

Evidência: Reprodução pela rota real POST /api/users, com SQLite em memória: a requisição de criação ficou suspensa após o hash; changeMyPassword real invalidou a sessão; a requisição foi liberada. A sessão antiga já era inválida e, ainda assim, a resposta foi 201 com o usuário criado.

Impacto: Logout ou troca de senha não interrompe essa mutação já iniciada. Uma sessão administrativa válida no início pode concluir alterações de contas depois de revogada. Não é um bypass de login: exige uma sessão com privilégio no começo da requisição.

Correção mínima recomendada: Passar sessionTokenHash para as mutações assíncronas e conferir sua validade e vínculo com o ator dentro da transação, depois do await. O projeto já aplica uma verificação equivalente na troca da própria senha e no início de impressão.

Teste que deve fechar o item: Suspender hash, revogar a sessão por logout e por troca de senha, liberar o hash e exigir UNAUTHORIZED sem mudança no banco ou evento de sucesso. Repetir no reset de senha administrativa.

Limite da conclusão: A criação de um membro após rotação foi reproduzida pela API. O mesmo ponto de rechecagem ausente em updateUser foi confirmado por leitura; não foi necessário criar uma conta de alto privilégio para demonstrar a falha.

<a id="i06"></a>

### I06. Outra aba muda o usuário efetivo sem atualizar a identidade exibida

P2 | Média prioridade | confiança alta

Fonte: apps/web/src/context/HubContext.tsx:425-445 e 467-475; apps/web/src/api/client.ts:59-65; apps/hub/src/services/auth.service.ts:140-161.

Problema e disparador: Duas abas abertas na tela de login podem entrar em contas diferentes. O cookie é compartilhado pelo navegador, mas o WebSocket e o estado da primeira aba continuam vinculados ao usuário anterior. Não há aviso imediato entre abas sobre a troca de login.

Evidência: No Chrome isolado, a primeira aba exibia @audit-a enquanto /api/auth/me já retornava audit-b. Ao salvar o nome pelo perfil daquela aba, o servidor alterou audit-b. O caso foi reproduzido com contas e banco descartáveis.

Impacto: O operador executa ações e gera registros de auditoria sob uma conta diferente da apresentada. O efeito foi confirmado na edição do perfil; a mesma fonte de cookie é usada nas demais mutações.

Correção mínima recomendada: Sincronizar login/logout entre abas e revalidar a identidade ao recuperar foco. Para fechar a corrida antes de uma mutação, enviar a identidade esperada pela tela e compará-la com a sessão autenticada no servidor, rejeitando divergência.

Teste que deve fechar o item: Abrir duas abas deslogadas, entrar como A e B sem logout intermediário e tentar editar o perfil pela aba A. A operação deve ser bloqueada antes de alterar B.

Limite da conclusão: Reproduzido na interface real em Chrome. Não implica que A obtenha privilégios que B não possui; o problema é agir sob a identidade errada.

<a id="i07"></a>

### I07. Senhas e rascunhos continuam montados depois da troca de conta

P2 | Média prioridade | confiança alta

Fonte: apps/web/src/context/HubContext.tsx:177-190; apps/web/src/App.tsx:168-178; apps/web/src/pages/ProfilePage.tsx:23-64; apps/web/src/pages/AdminPage.tsx:64-105.

Problema e disparador: Mesmo quando refresh detecta a conta nova, switchAuthenticatedUser mantém a rota e a instância da página. O estado local do perfil contém a senha atual, nova senha, confirmação e nome editado da conta anterior. O conteúdo autenticado não tem chave por user.id.

Evidência: No Chrome, após o perfil passar a mostrar @audit-b, os campos ainda continham os três valores fictícios preenchidos por A e o nome Unsaved A draft. A presença foi conferida por inputValue, sem imprimir senhas. A captura identity-switch.png registra a tela com a identidade B e os campos preenchidos.

Impacto: Em um navegador compartilhado, o próximo usuário pode revelar a senha anterior pelo botão de mostrar senha. Rascunhos, arquivos escolhidos e modais também exigem isolamento por identidade; a persistência desses outros componentes foi identificada por leitura, sem reprodução individual.

Correção mínima recomendada: Desmontar a árvore de páginas e formulários quando user.id mudar, usando uma chave de identidade no conteúdo autenticado. Isso também executa os cleanups e aborts locais já existentes nas páginas.

Teste que deve fechar o item: Preencher o perfil de A e trocar para B pela rotina real de refresh. Senhas, nome editado, arquivo selecionado e modais anteriores devem desaparecer; respostas pendentes não podem repovoar o estado novo.

Limite da conclusão: O perfil foi reproduzido na interface real. Não houve leitura de senha real nem armazenamento de credenciais do laboratório.

<a id="i08"></a>

### I08. Resposta 401 atrasada encerra a sessão nova na interface

P2 | Média prioridade | confiança alta

Fonte: apps/web/src/api/client.ts:96-99; apps/web/src/context/HubContext.tsx:353-358.

Problema e disparador: Uma requisição da sessão antiga pode receber 401 depois de um novo login ou de uma rotação de senha. requestJsonWithCursor chama o handler global atual sem comparar a geração da sessão que iniciou a requisição. As checagens de epoch dos chamadores acontecem depois dessa invalidação.

Evidência: Foi executado o corpo real de api/client.ts com fetch controlado e imports auxiliares substituídos por stubs. Uma resposta 401 diferida, iniciada antes da mudança de sessão, acionou o handler da sessão nova. Resultado: oldRequestStatus=401 e evento new-session-cleared.

Impacto: O usuário autenticado volta à tela de login e perde o estado local, apesar de possuir cookie válido. Respostas de uma sessão antiga passam a controlar o estado da seguinte.

Correção mínima recomendada: Capturar a geração da sessão no início da requisição e invalidar somente se ela ainda for a atual. Renovar a geração em login, logout e rotação de senha.

Teste que deve fechar o item: Usar uma resposta diferida de 401 da sessão A, autenticar B e liberar a resposta. B deve continuar autenticado, com seus dados e formulários preservados.

Limite da conclusão: O despacho incorreto do handler foi reproduzido de forma determinística. Não foi necessário provocar esse atraso no navegador ou na rede real.

<a id="i09"></a>

### I09. Dois deploys podem cruzar a promoção do frontend

P2 | Média prioridade | confiança alta

Fonte: scripts/deploy-pi.sh:439-483, especialmente 472-476, e main:629-735.

Problema e disparador: O deploy não adquire um lock exclusivo por repositório. Na promoção, a existência de dist é verificada antes de mover o staging. Há uma intercalação válida em que duas execuções observam estados diferentes do mesmo diretório.

Evidência: Sequência por leitura: A move dist para backup; B observa dist ausente; A promove stagingA para dist; B executa mv stagingB dist. Como dist voltou a existir como diretório, o último comando pode mover stagingB para dentro de dist e retornar sucesso. B prossegue para o restart sem ter promovido o frontend esperado.

Impacto: Pode haver frontend diferente do backend compilado e sucesso de deploy enganoso. Duas execuções também compartilham checkout, node_modules e arquivos de rollback.

Correção mínima recomendada: Adquirir um flock exclusivo no início da operação, antes de fetch/pull, instalação ou promoção, e mantê-lo até o health check. Uma segunda execução deve aguardar ou sair com mensagem explícita.

Teste que deve fechar o item: Executar dois deploys simulados com barreiras entre backup e promoção. Apenas uma execução pode entrar na região de alteração; não pode surgir staging aninhado em dist.

Limite da conclusão: Intercalação demonstrada por inspeção do script e semântica de mv. Não foram executados deploys reais ou uma corrida de filesystem no Raspberry Pi.

<a id="i10"></a>

### I10. Falhas sucessivas perdem o último rollback comprovadamente saudável

P2 | Média prioridade | confiança alta

Fonte: scripts/deploy-pi.sh:673-698 e 730-735; record_last_good_commit:373-382.

Problema e disparador: O script grava o HEAD anterior em .deploy-last-good antes da instalação, build e health check. Ele não distingue um HEAD que foi apenas baixado de um commit que realmente terminou um deploy saudável.

Evidência: Cenário concreto por leitura: v1 está funcionando; o deploy de v2 grava v1 e falha no build; chega v3; a nova execução grava v2 como last-good. Se v3 falhar, --rollback escolhe v2, que nunca passou no deploy, e o alvo v1 deixa de estar registrado ali.

Impacto: A opção de recuperação recomendada pode selecionar outra versão quebrada justamente depois de falhas em sequência.

Correção mínima recomendada: Registrar separadamente o commit que passou no health check e usar esse registro como origem do próximo rollback. Não promover um HEAD apenas por ele ser o checkout atual.

Teste que deve fechar o item: Simular v2 falhando antes do restart, depois v3 falhando, e verificar que o alvo de rollback continua sendo v1. Repetir falha de health check após o build.

Limite da conclusão: Confirmado pelo fluxo do script. Os testes existentes validam um rollback bem sucedido, mas não essa sequência de dois deploys malsucedidos.

<a id="i11"></a>

### I11. Uploads de validação não têm limite de concorrência ou duração

P2 | Média prioridade | confiança alta

Fonte: apps/hub/src/services/print.service.ts:279-299; apps/hub/src/storage/gcode-store.ts:151-175; apps/hub/src/routes/jobs.routes.ts:54-87; apps/hub/src/app.ts:156-164.

Problema e disparador: A rota de validação limita requisições por minuto e bytes por arquivo, mas validateUpload entra diretamente no parser com persist:false. Os semáforos de uploads persistidos não abrangem esse caminho, e a instância HTTP mantém requestTimeout e connectionTimeout em zero.

Evidência: Seis validações com streams abertos entraram simultaneamente no serviço real e permaneceram pendentes, sem rejeição por limite. Após concluir os streams, as seis foram aprovadas. A configuração em execução informou requestTimeoutMs=0 e connectionTimeoutMs=0.

Impacto: Um usuário autenticado pode acumular operações lentas ou custosas além da janela de rate limit e consumir sockets, estado do parser e CPU do Pi. O streaming limita o tamanho residente de cada arquivo, mas não o número de operações em voo.

Correção mínima recomendada: Reservar uma vaga global antes de consumir o upload e liberar em finally. Definir deadline e tempo máximo sem progresso para leitura do corpo, encerrando a operação e o stream ao exceder o limite.

Teste que deve fechar o item: Abrir mais validações do que o teto configurado e verificar rejeição rápida, depois confirmar liberação das vagas em sucesso, erro, timeout e desconexão.

Limite da conclusão: A ausência de limite foi reproduzida com seis streams pequenos. Não foi feito teste de exaustão, benchmark de degradação ou ataque de carga ao Pi.

<a id="ampliacao"></a>

## Problemas encontrados na ampliação

Os itens desta seção foram classificados como preexistentes conforme comparação com HEAD ou histórico descrita em cada caso. R07 permanece condicional. Eles não foram apresentados como defeitos introduzidos pelo diff auditado.

<a id="r01"></a>

### R01. EOF não prova que os movimentos terminaram

**Prioridade:** alta, segurança física. **Fonte:** apps/serial-daemon/src/state-machine.ts:804 e 874. Preexistente, fora dos oito commits examinados.

Depois do último ok, runPrintLoop encontra EOF e chama finalizeTerminalJob como completed. Não envia M400. Um firmware pode confirmar que recebeu/enfileirou o movimento e continuar executando o planner por bastante tempo.

**Caso reproduzido pelo revisor:** um arquivo validado encerra com deslocamento de X10 para X200 a F60, após desligar os alvos térmicos. O movimento leva aproximadamente 190 s. Com o fake confirmando recebimento e preservando uma fila de movimento, o daemon registrou completed e hasActiveJob=false enquanto queuedMotion continuava true. Não enviou M400.

**Impacto:** interface, histórico e proteção de shutdown passam a tratar a sessão como concluída antes da conclusão física. Arquivos comuns com comandos finais bloqueantes podem esconder esse caso, mas o validador aceita a entrada que o reproduz.

**Correção mínima:** enviar e aguardar M400 antes de finalizar, com deadline compatível e com os mesmos guards de cancelamento, desconexão e fatal error. **Teste:** manter movimento pendente após o último ok e exigir job ativo até a confirmação do M400. Sem teste em hardware real.

Fonte primária: https://marlinfw.org/docs/gcode/M400.html . A documentação define a espera pelo fim dos movimentos no planner. Não foram inspecionados binários de firmware do laboratório.

<a id="r02"></a>

### R02. Reprint após cancelamento pode concluir o job seguinte

**Prioridade:** alta, segurança física. **Fonte:** apps/hub/src/adapters/moonraker.adapter.ts:642, 1332 e 1364. Reproduz também em HEAD; não é regressão nova do diff.

cancel apaga lastObservedFilename, mas o Klipper conserva print_stats.filename ao cancelar. Se o usuário repetir o arquivo anterior pelo LCD enquanto o Hub envia outro arquivo, os deltas printing e complete podem omitir filename. Sem o último nome observado, o adapter pode atribuí-los ao novo job Hub.

**Prova executada pelo revisor, com métodos reais e I/O fictício:** sinal de upload não abortado; nenhum evento de impressão externa; job next-sample-job concluído antes da resposta do upload. O mesmo probe em HEAD reproduziu o resultado. O teste novo T05-02 não cobre o caminho cancelamento seguido de reprint.

**Impacto demonstrado:** conclusão e associação de job incorretas. **Risco físico condicionado:** se o reprint terminar e deixar uma peça antes do upload com print=true terminar, a partida automática ainda pode acontecer. Essa colisão não foi testada fisicamente.

**Correção mínima:** preservar o último filename efetivamente observado no cancelamento até telemetria autoritativa substituí-lo. **Teste:** cancel, upload de outro arquivo, deltas printing/complete sem filename. Exigir detecção externa e aborto, sem concluir o job novo.

Fonte primária: https://raw.githubusercontent.com/Klipper3d/klipper/master/klippy/extras/print_stats.py . note_cancel chama _note_finish e não limpa filename.

<a id="r03"></a>

### R03. O WebSocket Moonraker resolve o host novamente depois da validação

**Prioridade:** média, SSRF e destino da conexão. **Fonte:** apps/hub/src/adapters/moonraker.adapter.ts:940 e 970. Preexistente em HEAD~8.

validateUpstreamUrlWithDnsPinning retorna o destino aprovado, mas o caminho WebSocket descarta esse retorno e constrói o socket com o hostname. A implementação nativa pode fazer uma segunda consulta DNS e conectar a outro endereço.

**Prova executada pelo revisor:** usando o adapter real, WebSocket nativo e apenas servidores de loopback, a validação resolveu printer.test para 127.0.0.1; o transporte resolveu para 127.0.0.2; o HTTP Upgrade chegou ao segundo endereço. A conexão usou IP diferente do validado. Não houve contato com destino de metadados ou serviço externo.

**Impacto:** o bloqueio de faixas proibidas pode ser contornado por resolução divergente. A configuração de impressora requer privilégio e o domínio precisa poder mudar de resolução; não é acesso anônimo direto.

**Correção objetiva:** abrir o transporte WS nos endereços validados, preservando Host e SNI, sem segunda resolução livre. **Teste:** DNS divergente entre validação e abertura; apenas o endereço aprovado pode receber o Upgrade.

<a id="r04"></a>

### R04. G92 em XYZ quebra o retorno após pausa

**Prioridade:** média, com consequência física. **Fonte:** apps/serial-daemon/src/safety-macros.ts:244-252; state-machine.ts:1830. Preexistente.

G92 altera a coordenada lógica sem mover fisicamente a cabeça. O daemon guarda essa coordenada lógica, mas a macro de retomada a limita a 0..bed como se fosse uma posição física sem offset.

**Caso validado e reproduzido pelo revisor:** mover fisicamente para X100/Y100 e executar G92 X-50 Y-50. A pausa envia X0/Y0, que sob esse offset corresponde fisicamente a X150/Y150. A retomada clampa o valor salvo -50 para 0, não retorna ao ponto original e desce Z no lugar errado.

**Correção mínima conservadora:** rejeitar G92 em XYZ enquanto não houver rastreamento de offsets físicos, preservando o uso comum de G92 E. **Teste:** pausa e retomada com offsets positivos e negativos. Nenhum movimento real foi executado.

Fonte primária: https://marlinfw.org/docs/gcode/G092.html . O Marlin altera a posição lógica preservando os limites físicos nas versões atuais documentadas.

<a id="r05"></a>

### R05. Paths diferentes por caixa são associados ao mesmo arquivo

**Prioridade:** média. **Fonte:** apps/hub/src/adapters/moonraker-protocol.ts:145-150. Consumidores: moonraker.adapter.ts:1309/1318 e print.service.ts:123/156. Preexistente.

matchesMoonrakerLapinFilename converte os dois caminhos para minúsculas. Em filesystem Linux com distinção de caixa, lapin/PART.gcode e lapin/part.gcode podem ser arquivos diferentes.

**Prova executada pelo revisor:** attachActiveJob para part.gcode, seguido de patches printing e complete referentes a lapin/PART.gcode, acionou onJobCompleted do job Hub. Um nome totalmente diferente não acionou. Isso confirmou associação indevida, sem rede.

**Correção mínima:** comparar caminhos com a caixa preservada. **Teste:** arquivo irmão que difere somente por maiúsculas deve ser rejeitado no startup e nos eventos terminais. O alcance físico além da associação incorreta não foi testado.

<a id="r06"></a>

### R06. Respostas de seções diferentes do perfil fazem campos recuarem

**Prioridade:** média. **Fonte:** apps/web/src/pages/ProfilePage.tsx:27, 32 e 41; context/HubContext.tsx:505. Preexistente e diferente da troca de conta já relatada.

Nome, avatar e senha têm locks separados. As respostas devolvem SessionUser inteiro. updateCurrentUser substitui o objeto todo. Uma resposta antiga de nome pode chegar depois da resposta nova de avatar e apagar o avatar apenas no estado da interface.

**Prova executada na sessão principal:** respostas reais de AuthService em banco em memória e o corpo real do updater de HubContext. Aplicar a resposta do avatar e depois a resposta anterior do nome produziu avatarAfterNewerResponse=true, avatarAfterOlderResponse=false, avatarStillInDatabase=true.

**Correção mínima:** aplicar somente os campos que pertencem à operação concluída, ou uma revisão de usuário que rejeite snapshots antigos. **Teste:** respostas diferidas com ordens invertidas em nome/avatar, inclusive exclusão do avatar. A ordenação não foi provocada na sessão visual do browser; foi controlada no probe.

<a id="r07"></a>

### R07. Caso condicionado à configuração do parser Marlin

**Não tratado como vulnerabilidade confirmada da Ender do laboratório.** Fonte: packages/gcode/src/metadata-parser.ts:788, 806 e 827.

O validador considera a última ocorrência de eixo duplicado. No Marlin compilado sem FASTER_GCODE_PARSER, o parser procura a primeira ocorrência. Uma sequência relativa com X100 X-100 pode deixar o estado calculado diferente do físico no movimento seguinte. O revisor reproduziu aceitação com maxX=200, enquanto a interpretação da primeira ocorrência levaria a X300.

**Correção conservadora:** rejeitar eixos XYZ duplicados nos comandos de movimento. **Verificação pendente:** identificar a configuração real do firmware suportado. O parser upstream consultado está em https://github.com/MarlinFirmware/Marlin/blob/2.0.x/Marlin/src/gcode/parser.h . Não atribuir alcance local sem essa confirmação.

<a id="r08"></a>

### R08. Um teste pode consultar uma impressora real da LAN

**Prioridade:** média, violação do isolamento exigido em AGENTS.md. **Fonte:** apps/hub/test/api/hub-integration.test.ts:630 e 639-643. Preexistente; não é regressão do diff atual.

O caso de redação de segredo cadastra Moonraker em `http://<private-lan-ip>:7125` e lista impressoras. Isso instancia o adapter real, que pode alcançar uma impressora nesse endereço. O requisito do projeto é que os testes automatizados usem mocks e nunca toquem hardware real.

**Prova executada pelo revisor sem conectar à LAN:** http.request foi interceptado e registrou tentativas de GET /access/oneshot_token e GET /printer/objects/query nesse destino. Não foi demonstrada impressão real ou mutação física, mas as tentativas de consulta já quebram o requisito de isolamento.

**Correção mínima:** substituir o IP por servidor Moonraker fictício em loopback com porta efêmera ou injetar o adapter falso. **Teste:** falhar caso a suíte tente transporte para qualquer endereço fora dos servidores fictícios permitidos. A afirmação inicial de que toda a suíte usa somente mocks precisa dessa ressalva.

### Relação entre os achados

A leitura das rotas de avatar ampliou a classe de mutação após revogação: o upload aguarda bytes, mas o serviço revalida a conta sem revalidar a sessão. Essa extensão pertence a [I05](#i05) e não recebe outro número.

<a id="browser"></a>

## Browser, visual e fluxos

Esta avaliação separa defeito observado no browser, comportamento confirmado por código e sugestão. A identidade visual LAPIN existente foi mantida como referência. Não foi proposto redesign ou alteração de código.

### Como o site foi usado

O comando npm run dev foi executado em audit-workspace, fora do repositório original. A instância usou 127.0.0.1:3017, SQLite :memory:, conta fictícia e somente impressoras simuladas. Não carregou o .env real. A velocidade de um mock foi alterada de 60x para 1x no formulário de teste para permitir observar os controles; essa mudança existiu só no banco descartável.

Na sessão principal, o navegador integrado percorreu login; dashboard; busca com setas e Enter; busca sem resultado; confirmação de mesa em duas etapas; upload de fixture pelo seletor real; erro de compatibilidade na Ender; recuperação pela ação Trocar para K1 Max; início, pausa, retomada, cancelamento e conclusão no simulador; histórico; filtros; Ctrl+K; administração; modais; perfil e escala A+.

Foram conferidas seis páginas em 1440x900, 1024x768, 390x844 e 320x568, com escala de texto de 110%: dashboard, upload, histórico, administração, perfil e detalhe. As 24 combinações tiveram largura efetiva verificada e não apresentaram overflow horizontal global. Uma primeira automação de resize oscilou entre dimensões, por isso as combinações 1024 e 1440 foram refeitas com confirmação da dimensão antes de navegar. Só os tamanhos efetivamente medidos foram contados.

Não se deve confundir esse resultado com ausência de corte interno. O quadro de câmera sem feed, por exemplo, corta seu próprio conteúdo, mesmo sem overflow da página inteira.

<a id="u01"></a>

### U01. A instrução sem câmera é cortada na tela estreita

**Defeito observado, prioridade média.** Fonte: apps/web/src/styles/camera.css:7-40. Na largura 320 e texto a 110%, o quadro media cerca de 136 px de altura; o conteúdo interno media cerca de 153 px, além das margens. O fundo do conteúdo ultrapassava o fundo do quadro em aproximadamente 30 px, escondidos por overflow:hidden.

**Impacto:** parte da explicação de conferência presencial desaparece. **Correção recomendada:** deixar o estado sem câmera crescer conforme o conteúdo ou definir altura mínima suficiente, mantendo a proporção fixa somente quando houver feed. Conferir 320 px com A e A+.

<a id="u02"></a>

### U02. O painel oferece uma câmera que ele acabou de declarar ausente

**Conteúdo contraditório observado, prioridade média.** Os cards exibem Sem câmera conectada e Conferência de mesa apenas presencial. Logo abaixo, o callout manda conferir pela câmera ou na bancada. Fonte: strings/pt-br.ts:218 e components/PrinterStateCallout.tsx, que não recebe hasCamera.

**Correção recomendada:** usar mensagem conforme a câmera disponível. Sem câmera, orientar somente a inspeção presencial. No modal de confirmação, essa distinção já funciona: a opção remota fica desabilitada e a explicação é clara. A melhoria deve alinhar o card ao comportamento correto do modal.

<a id="u03"></a>

### U03. A falha transitória de validação não oferece repetir

**Lacuna de recuperação reproduzida, prioridade média.** Com a página já carregada, o servidor de teste foi encerrado de forma controlada. Ao selecionar o arquivo, o upload preservou arquivo e impressora e mostrou Não foi possível conectar ao servidor do Hub, sem simular sucesso. Porém não surgiu ação para repetir a validação. Fonte: pages/upload/ValidationReportCard.tsx:119.

O operador precisa descobrir que remover/reselecionar o arquivo ou alterar o destino faz outra tentativa. **Correção recomendada:** botão Tentar validar novamente no estado de falha, preservando arquivo e destino. A indisponibilidade foi real na instância descartável, não uma resposta de sucesso falsa ou um erro inventado pelo cliente.

<a id="u04"></a>

### U04. O recorte da câmera interfere na inspeção de segurança

**Problema confirmado por regras CSS e geometria; fixture visual ainda pendente.** Fonte: styles/camera.css:74, styles/modals.css:179 e components/BedConfirmModal.tsx:248. A imagem usa object-fit:cover em quadro 16:9. Uma imagem 4:3 perde 25% da sua altura nessa combinação.

Essa perda pode ocultar uma parte da mesa na confirmação remota. **Correção recomendada:** object-fit:contain na confirmação e no modo ampliado. **Teste necessário:** imagem de câmera 4:3 com marcadores nos quatro cantos, conferindo que todos continuam visíveis antes de liberar a mesa. Não houve câmera física nem teste renderizado dessa fixture nesta rodada; não classificar como reprodução visual já feita.

<a id="u05"></a>

### U05. O alerta térmico persistente perde a orientação em português

**Problema de apresentação confirmado por código; não simulado com hardware.** Fonte: components/PrinterStateCallout.tsx:29/40, hooks/usePrinterJobControls.ts:143 e strings/pt-br.ts:796.

O daemon conserva thermalAlert, mas o callout renderiza status.message técnico, em inglês. A instrução em português para verificar/desligar fisicamente aparece no toast da resposta HTTP, que a outra aba ou uma página recarregada não recebeu. **Correção recomendada:** traduzir os marcadores térmicos reconhecidos no banner persistente e deixar os detalhes técnicos como informação secundária. O teste deve abrir uma nova página depois do cancelamento não confirmado.

### Comportamentos que funcionaram

O arquivo incompatível foi bloqueado com o motivo físico e o perfil incorreto, e havia ação direta para selecionar a impressora compatível. A confirmação de mesa exigiu duas etapas e registrou responsável. Escape fechou o modal e devolveu foco ao acionador. A busca aceitou setas e Enter. O histórico distinguiu vazio por filtro de vazio de registros. O simulador refletiu pausa, retomada e cancelamento, marcou a mesa ocupada e manteve auditoria.

Depois de desligar o servidor de teste, a UI passou a Reconectando e exibiu falha de conexão. Não houve sucesso fictício. Antes dessa interrupção, a captura de logs do navegador integrado retornou lista vazia para erros e warnings nos fluxos exercitados. Isso não certifica console/CSP de páginas e estados que não foram executados.

### Avaliações independentes e limites

A avaliação A analisou capturas reais do mesmo código nas quatro dimensões e fonte da UI. A avaliação B executou detector estático sobre 71 arquivos e calculou 28 pares de contraste de tokens. O único sinal do detector era o indicador inferior dos KPIs; foi descartado como falso positivo estético. Os 28 pares selecionados passaram nos limiares aplicados, mas isso não certifica a composição de toda imagem ou estado.

Os subagentes não tinham browser habilitado nas suas sub-sessões. A execução interativa foi feita pela sessão principal. Não foram feitos leitor de tela, teclado virtual físico, touch sintetizado, Safari/Firefox, zoom 200%, imagem 4:3 renderizada ou câmera real. O viewport emulado não prova gesto em dispositivo físico. Um Tab após o último controle do modal deixou activeElement no body; isso não foi reportado como fuga de foco, pois nenhum controle do fundo foi demonstrado como interativo.

O simulador terminou a primeira impressão antes de se conseguir testar seus controles. Esse resultado não foi contado como teste de pausa. A velocidade foi reduzida e a sequência início/pausa/retomada/cancelamento foi refeita com estado observado em cada etapa. Fonte de evidência e tentativas de ferramenta não foram confundidas com comportamento do produto.

O servidor iniciado para a avaliação foi encerrado por SIGINT, a escala voltou a 100%, o override de viewport foi removido e a aba temporária foi fechada. Nenhum arquivo do repositório foi alterado.

<a id="sugestoes"></a>

## Sugestões de usabilidade

<a id="s01"></a>

### S01. Compactar o estado sem câmera

Julgamento de layout. O grande retângulo vazio empurra controles de mesa para baixo, especialmente no celular. Reduzir esse estado ajudaria a triagem sem mudar o tamanho dos feeds reais ou reintroduzir a câmera de borda a borda já descartada no projeto.

<a id="s02"></a>

### S02. Trocar explicações internas por orientação operacional

O upload fala em streaming, memória e SHA-256. Para o operador, é mais útil orientar a exportação no fatiador com o perfil exato da impressora e explicar a checagem de dimensões/temperaturas. É melhoria de clareza, não defeito do parser.

<a id="s03"></a>

### S03. Carregar miniaturas do histórico quando se aproximarem da tela

O componente não usa loading=lazy, e a página monta até 100 trabalhos. A oportunidade foi confirmada por fonte; não houve medição de atraso em rede ou comparação de desempenho. Não atribuir ganho em segundos sem benchmark.

<a id="s04"></a>

### S04. Mostrar o atalho de busca que já existe

Ctrl+K no histórico foi testado e focou o campo correto. Uma dica discreta pode tornar esse recurso descobrível para quem usa o sistema diariamente.

<a id="s05"></a>

### S05. Incluir o ano em datas de anos anteriores

core/formatters.ts:30 mostra 01/01 12:00 tanto para janeiro de 2025 quanto de 2026 no probe do revisor. A dica evita ambiguidade em histórico, auditoria e data de conta; não muda armazenamento ou timezone.

<a id="correcao"></a>

## Sequência de correção

1. Fechar as divergências de interpretação e posição, a confirmação de mesa após perda de observação e a conclusão/associação incorreta de jobs: I01 a I04, R01, R02 e R04. Confirmar o firmware para resolver R07. Adicionar regressões aos testes de estado e ao corpus de G-code.
2. Fechar o destino de conexão WebSocket e a identificação exata de arquivos: R03 e R05. Revalidar sessões após operações assíncronas e isolar a identidade da interface: I05 a I08.
3. Tratar D01 e D02 como problemas de ordenação de observações, com testes nas duas ordens de entrega e múltiplas impressoras. Corrigir a concorrência das respostas de perfil em R06.
4. Serializar deploys, preservar o último commit realmente saudável e limitar validações em voo: I09 a I11. Corrigir o isolamento de R08 e as lacunas dos testes descritas em Método.
5. Corrigir U01 a U05 e avaliar S01 a S05 por benefício para o operador. Manter mudanças visuais separadas das correções físicas para facilitar revisão e rollback.

Melhoria estrutural justificada: compartilhar a interpretação cinemática já aceita pelo validador com o daemon. I02 e I03 mostram deriva entre duas implementações da mesma regra. Não há benefício demonstrado que justifique framework, serviço novo ou refatoração geral.

Para encerrar uma correção, o teste de regressão deve falhar no código anterior e passar depois dela. Executar `npm run check`, os checks pertinentes do CI, incluindo ShellCheck quando aplicável, e os fluxos reais de browser. Mudanças físicas e de autorização precisam da revisão cruzada exigida pelo projeto antes do merge. Ensaios de bancada continuam sujeitos aos guias operacionais e à confirmação da mesa. Nenhuma dessas correções foi aplicada nesta auditoria.

<a id="verificacoes"></a>

## Verificações e integridade

Resultados das rodadas auditadas, anteriores às diferenças de snapshot registradas no início:

| Verificação | Resultado | Limite |
| --- | --- | --- |
| Typecheck e build | Passaram na cópia isolada | Não certificam mudanças posteriores |
| Testes existentes | 235 testes únicos aprovados nas execuções combinadas | Primeira rodada: 230 aprovados, cinco falhas de acesso ao Bash; rodada operacional: 11/11 aprovados, incluindo os cinco |
| `npm run check` | Não concluído limpo como execução única | Exigiu repetição operacional e o audit não terminou |
| Browser | Seis páginas em quatro tamanhos, com fluxos reais sobre mocks | Sem hardware; detalhes e exceções na seção Browser |
| Integridade ao encerrar a auditoria | 225 hashes iguais ao início e `git status` idêntico | A consolidação posterior detectou diferenças, listadas no início |
| Diff no snapshot auditado | 39 arquivos rastreados, 3.922 inserções e 258 remoções preexistentes | Havia 43 entradas no status, contando não rastreados |
| Segredos | Nenhuma assinatura conhecida encontrada na busca em código próprio | `.env` e histórico Git completo não examinados |
| Dependências | `npm audit` pendente | DNS falhou; aprovação automática rejeitou envio de metadados ao registro público |
| Pi e firmware real | Não testados | Sem systemd real, câmera física, serial real ou impressão real |

**Ressalva de isolamento:** R08 demonstrou que um teste tenta consultar um endereço de LAN. A prova interceptou o transporte sem permitir essa conexão. Não se afirma que uma impressora real respondeu nas execuções anteriores. A suíte precisa corrigir esse caso antes de ser descrita como inteiramente isolada.

A cópia de teste ficou fora do repositório original, sem carregar `.env` ou `data/` reais. A instância usou banco em memória e simuladores. O servidor foi encerrado e a aba temporária fechada. Não houve commit, push, PR ou mudança de código por esta auditoria. Esta etapa de consolidação não executou novamente testes ou browser.

<a id="metodo"></a>

## Método, rodadas e limitações

### Pedidos que definiram as rodadas

O primeiro pedido foi uma auditoria ampla, com visão básica, áreas críticas, segurança, bugs, workflow e sugestões, sem alterar o projeto. Foram usados três subagentes gpt-6.1-sol com esforço high em domínios separados, e a sessão principal revisou operação e verificou candidatos. O relatório inicial não representava leitura integral de todas as linhas. Essa limitação foi esclarecida antes da ampliação.

O segundo pedido exigiu revisar o diff de hardening, lendo seu entorno, com saída curta no formato arquivo:linha | critico/medio | problema | correção. Para dar um limite explícito a últimos commits, a sessão principal escolheu os oito em HEAD~8..HEAD. A saída estrita ficou no seção de regressões do diff deste documento e no TXT de duas linhas. Nenhum problema preexistente foi apresentado como introduzido no diff.

Depois, o escopo incluiu uso real do browser, visual, fluxos e leitura aprofundada da base, com documentos separados por método. A equipe voltou aos arquivos sem diff e concluiu leitura integral de produção. O pedido seguinte acrescentou GPT à autoria dos arquivos novos e do relatório anterior. Os links antigos do primeiro relatório foram atualizados com autoria GPT, mantendo cópias datadas da versão anterior fora do repositório.

### Como os subagentes receberam as tarefas

Os briefings delimitaram pasta, responsabilidade, modo leitura, proibição de .env/data/dependências/gerados, leitura do código ao redor, cenário concreto, arquivo/linha, impacto, correção mínima, teste faltante e hipóteses descartadas. A implementação continuou proibida. Uma segunda rodada exigiu ledger por arquivo e separação entre regressão atual e defeito preexistente.

Serial/G-code/shared cobriu 22 fontes integralmente. O frontend cobriu 58 TS/TSX e 12 CSS integralmente. O Hub foi dividido em sete fontes de rede/auth/Moonraker, 30 fontes restantes e três de controle/printer/print. Isso totaliza 132 arquivos de texto sob src, 35.457 linhas. A imagem de marca não tem linhas de código e foi observada na UI. O ledger detalha o responsável por domínio; a sessão principal não afirma ter lido pessoalmente cada uma dessas linhas.

### Verificação independente da sessão principal

A sessão principal reproduziu os casos iniciais com funções reais e banco em memória; comparou o callback de status de HEAD com o da árvore atual; refez a corrida de perfil usando respostas reais e o updater real; verificou integridade da árvore; executou build/testes em cópia; e conduziu o browser integrado com o comando npm run dev solicitado.

O método do callback usou uma resposta de GET suspensa e um evento paused no intervalo. A mudança de broadcast foi medida em HEAD e na árvore atual. O método do perfil capturou resposta de nome sem avatar, concluiu o avatar no serviço e inverteu a ordem de entrega no updater. Nenhuma exploração foi executada em máquina real.

O código que depende de firmware foi confrontado com documentação oficial de Marlin e Klipper. Casos cuja aplicação ao firmware do laboratório depende de configuração foram marcados como condicionais. A comparação de nomes de arquivo teve controles positivos e negativos. A troca de endereço no WS usou exclusivamente loopback.

### Browser e avaliação visual independente

A avaliação A analisou capturas renderizadas do mesmo código e fonte, sem ver o detector. A B executou detector e cálculo de contraste em contexto separado; a sessão principal leu o resultado B depois da conclusão A. Os subagentes não tiveram browser disponível nas suas sub-sessões, por isso não alegaram navegação própria. A sessão principal navegou a UI real na cópia isolada.

Foram testados erro de compatibilidade, recuperação, confirmação presencial, cancelamento do modal e retorno do foco, busca e atalho, impressão simulada completa, pausa/retomada/cancelamento e servidor indisponível. As 24 combinações de layout são listadas no seção de browser deste documento. Os logs capturados antes da interrupção intencional não mostraram erros ou warnings. Não houve auditoria WCAG completa.

### Testes, build e segurança de dependências

Na cópia isolada, typecheck e build passaram. A primeira execução cobriu 235 testes, com 230 aprovados e cinco falhas ambientais de acesso ao Bash. Os 11 testes operacionais foram repetidos com acesso ao Bash e passaram, incluindo os cinco. Portanto os 235 testes únicos ficaram aprovados nos runs combinados. npm run check não foi declarado limpo como execução única.

O npm audit não foi concluído: primeiro houve falha de DNS; a tentativa com rede foi rejeitada pela aprovação automática por envolver envio da árvore de dependências ao registro público. A autorização específica foi solicitada e não foi inferida de um continue genérico. Não foi alegado zero vulnerabilidades nesta entrega. ShellCheck e systemd real no Pi também não foram executados.

Na leitura dos testes, a equipe examinou se os fakes tinham oráculos independentes, se os gates impunham a ordem prometida e se os casos faziam as chamadas que seus nomes afirmavam. O revisor de serial executou uma mutação somente em memória: checksum por caracteres em vez de bytes. Os testes UTF-8 continuaram verdes, mostrando uma lacuna, embora o checksum atual esteja correto. Para N9 M117 Peça, o valor correto independente é 61; a mutação produziu 190. Foi recomendado um vetor UTF-8 com resultado fixo. Isso não é um bug atual de produção.

O teste de SSE em shutdown, ipc-server.test.ts:515, fecha uma conexão já aberta, mas não faz GET tardio ou exige 503. Foi recomendado manter o fechamento pendente por barreira e então testar a requisição nova. A produção não foi declarada vulnerável a esse caso sem prova.

Em security-hardening.test.ts:1498, receivedKeysA.includes procura a chave em todo o histórico. O probe anterior ao PATCH já a registra. Remover a preservação apenas no módulo em memória deixou a configuração sem chave, mas a asserção ainda passou com registros [sample-key, null]. A correção do teste é separar as requisições anteriores e exigir autenticação posterior ao PATCH, além de conferir a configuração persistida.

Em security-hardening.test.ts:918-942, os dois uploads com mesa desconhecida saem antes de ingestStream. A execução instrumentada produziu dois BED_NOT_CONFIRMED e ingestCalls=0. A ausência de órfãos nesse cenário não prova limpeza concorrente. Manter o teste de rejeição antecipada e acrescentar outro que alcance a persistência antes da falha.

O teste que tenta IP de LAN, hub-integration.test.ts:630, foi identificado como quebra do requisito de mocks no seção de problemas da ampliação deste documento. A constatação veio de transporte interceptado, sem permitir conexão à LAN. Não foi afirmado que uma impressora real chegou a responder nos runs anteriores.

A suspeita de que a liberação dos gates cancel/resume não exercitava a ordem tardia foi descartada como achado: 30 execuções de loopback com HTTP e adapter real concluíram cancel antes de resume. Isso é evidência contra aquela hipótese no teste examinado, não prova de qualquer escalonamento possível.

### Nota de testes e interrupções

A leitura integral dos 21 arquivos de teste foi concluída e declarada pelos revisores. Dez arquivos fora do Hub somam 8.474 linhas. Quatro arquivos Hub foram concluídos antes da interrupção de cota; os sete restantes foram retomados e somam 10.245 linhas. O manifesto JSON lista os 21 arquivos e seus tamanhos. A leitura dos quatro anteriores foi registrada em mensagem de progresso antes do erro de cota; não foi repetida apenas para gastar contexto.

Uma entrega anterior do subagente de backend foi bloqueada pelo filtro da ferramenta. O caso de revogação administrativa foi reproduzido na sessão principal para não depender do texto bloqueado. Uma interrupção posterior de cota foi retomada após instrução do usuário. Resultados parciais foram preservados e não contados como revisão terminada antes da retomada.

### Preservação do projeto e limites

Registro do encerramento da auditoria, anterior às diferenças detectadas na consolidação e listadas no início:

Não houve commit, push, PR, mudança de código ou configuração real. Os 39 arquivos e o diff de 3.922 inserções/258 remoções já existiam antes da auditoria e permaneceram iguais. Relatórios, cópias, logs e probes ficam exclusivamente na pasta de visualizações autorizada. As únicas mutações do aplicativo foram em DB em memória e simuladores, descartados ao parar o servidor.

Não foram lidos .env real, data/, código de dependências instaladas, artefatos gerados para análise ou binários de apps/firmware. As dependências foram copiadas e executadas na cópia, sem atualização. O histórico foi consultado nos commits relevantes e em blame para classificar origem; não houve varredura de segredos em todo o histórico.

Documentação, protótipos históricos e fixtures tiveram leitura conforme o domínio, não uma certificação linha a linha de todo arquivo documental ou binário do repositório. Não foram feitos testes em hardware, porta serial real, câmera real, rede do laboratório, Tailscale ou instalação do Pi. A leitura integral de fontes não é prova de ausência de outros defeitos.

### Consolidação em Markdown

Os textos substantivos dos achados foram preservados, incluindo evidências, correções, testes e limites. I01 a I11 evitam conflito com os IDs D/R/U/S. Metadados e verificações refletem a última rodada concluída e separam a situação atual do snapshot. A consolidação substitui a divisão em vários documentos para leitura, preservando os PDFs como registro. Não houve nova execução dos cenários nesta etapa.

<a id="cobertura"></a>

## Cobertura por arquivo

### Produção: 132 arquivos, 35.457 linhas

| Arquivo | Linhas | Cobertura | Responsável GPT |
| --- | ---: | --- | --- |
| `apps/hub/src/adapters/marlin-ipc.adapter.ts` | 1262 | integral | GPT / controles + raiz |
| `apps/hub/src/adapters/mock.adapter.ts` | 251 | integral | GPT / Hub restante |
| `apps/hub/src/adapters/moonraker-http.ts` | 571 | integral | GPT / diferenças Hub |
| `apps/hub/src/adapters/moonraker-protocol.ts` | 477 | integral | GPT / Hub restante |
| `apps/hub/src/adapters/moonraker.adapter.ts` | 1749 | integral | GPT / diferenças Hub |
| `apps/hub/src/adapters/registry.ts` | 110 | integral | GPT / Hub restante |
| `apps/hub/src/app.ts` | 324 | integral | GPT / diferenças Hub |
| `apps/hub/src/auth/password.ts` | 40 | integral | GPT / Hub restante |
| `apps/hub/src/auth/security-guards.ts` | 175 | integral | GPT / Hub restante |
| `apps/hub/src/auth/session.ts` | 123 | integral | GPT / Hub restante |
| `apps/hub/src/config.ts` | 73 | integral | GPT / Hub restante |
| `apps/hub/src/core/avatar-image.ts` | 325 | integral | GPT / Hub restante |
| `apps/hub/src/core/bed-state.ts` | 75 | integral | GPT / Hub restante |
| `apps/hub/src/core/print-guard.ts` | 103 | integral | GPT / Hub restante |
| `apps/hub/src/core/queue-policy.ts` | 17 | integral | GPT / Hub restante |
| `apps/hub/src/core/upstream-network.ts` | 493 | integral | GPT / diferenças Hub |
| `apps/hub/src/db/audit.repo.ts` | 78 | integral | GPT / Hub restante |
| `apps/hub/src/db/database.ts` | 120 | integral | GPT / Hub restante |
| `apps/hub/src/db/jobs.repo.ts` | 361 | integral | GPT / Hub restante |
| `apps/hub/src/db/migrations/001_init.ts` | 84 | integral | GPT / Hub restante |
| `apps/hub/src/db/migrations/002_preserve_job_history.ts` | 47 | integral | GPT / Hub restante |
| `apps/hub/src/db/migrations/003_master_admin_and_user_delete.ts` | 74 | integral | GPT / Hub restante |
| `apps/hub/src/db/migrations/004_user_avatars.ts` | 18 | integral | GPT / Hub restante |
| `apps/hub/src/db/printers.repo.ts` | 189 | integral | GPT / Hub restante |
| `apps/hub/src/db/sessions.repo.ts` | 81 | integral | GPT / Hub restante |
| `apps/hub/src/db/users.repo.ts` | 232 | integral | GPT / Hub restante |
| `apps/hub/src/events/event-bus.ts` | 37 | integral | GPT / Hub restante |
| `apps/hub/src/index.ts` | 59 | integral | GPT / Hub restante |
| `apps/hub/src/routes/auth.routes.ts` | 264 | integral | GPT / Hub restante |
| `apps/hub/src/routes/cameras.routes.ts` | 50 | integral | GPT / diferenças Hub |
| `apps/hub/src/routes/health.routes.ts` | 10 | integral | GPT / Hub restante |
| `apps/hub/src/routes/jobs.routes.ts` | 167 | integral | GPT / Hub restante |
| `apps/hub/src/routes/printers.routes.ts` | 198 | integral | GPT / Hub restante |
| `apps/hub/src/routes/static.routes.ts` | 71 | integral | GPT / Hub restante |
| `apps/hub/src/routes/ws.routes.ts` | 249 | integral | GPT / Hub restante |
| `apps/hub/src/services/auth.service.ts` | 702 | integral | GPT / diferenças Hub |
| `apps/hub/src/services/camera-proxy.service.ts` | 301 | integral | GPT / diferenças Hub |
| `apps/hub/src/services/print.service.ts` | 1091 | integral | GPT / controles + raiz |
| `apps/hub/src/services/printer.service.ts` | 770 | integral | GPT / controles + raiz |
| `apps/hub/src/storage/gcode-store.ts` | 460 | integral | GPT / Hub restante |
| `apps/serial-daemon/src/config.ts` | 136 | integral | GPT / serial/G-code/shared |
| `apps/serial-daemon/src/daemon-manager.ts` | 362 | integral | GPT / serial/G-code/shared |
| `apps/serial-daemon/src/gcode-line-source.ts` | 249 | integral | GPT / serial/G-code/shared |
| `apps/serial-daemon/src/index.ts` | 180 | integral | GPT / serial/G-code/shared |
| `apps/serial-daemon/src/ipc-server.ts` | 545 | integral | GPT / serial/G-code/shared |
| `apps/serial-daemon/src/protocol.ts` | 425 | integral | GPT / serial/G-code/shared |
| `apps/serial-daemon/src/safety-macros.ts` | 279 | integral | GPT / serial/G-code/shared |
| `apps/serial-daemon/src/serial-transport.ts` | 479 | integral | GPT / serial/G-code/shared |
| `apps/serial-daemon/src/state-machine.ts` | 2212 | integral | GPT / serial/G-code/shared |
| `apps/web/src/App.tsx` | 204 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/api/client.ts` | 449 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/api/types.ts` | 79 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/api/ws.ts` | 140 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/BedConfirmModal.tsx` | 381 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/BedFootprintSvg.tsx` | 244 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/CameraModal.tsx` | 118 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/CameraView.tsx` | 250 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/CancelPrintModal.tsx` | 115 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/ConfirmDangerModal.tsx` | 107 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/ErrorBoundary.tsx` | 48 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/FontScaleControl.tsx` | 53 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/Icon.tsx` | 160 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/JobThumbnail.tsx` | 35 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/MobileNav.tsx` | 54 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/ModalDialog.tsx` | 127 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/PasswordInput.tsx` | 58 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/PrintProgressBlock.tsx` | 46 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/PrinterCard.tsx` | 249 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/PrinterSearchBox.tsx` | 266 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/PrinterStateCallout.tsx` | 88 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/PrinterStatusBadge.tsx` | 72 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/RoleBadge.tsx` | 18 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/StateFeedback.tsx` | 84 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/ThermalStrip.tsx` | 78 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/Toast.tsx` | 16 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/Topbar.tsx` | 455 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/components/UserAvatar.tsx` | 50 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/context/HubContext.tsx` | 695 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/core/font-scale.ts` | 59 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/core/formatters.ts` | 199 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/core/printer-view-model.ts` | 372 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/core/routes.ts` | 61 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/core/ws-sync.ts` | 235 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/hooks/usePrinterJobControls.ts` | 163 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/lib/avatar-upload.ts` | 149 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/lib/font-scale.ts` | 86 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/lib/router.tsx` | 104 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/main.tsx` | 34 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/AdminPage.tsx` | 287 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/DashboardPage.tsx` | 363 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/HistoryPage.tsx` | 418 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/LoginPage.tsx` | 114 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/PrinterDetailPage.tsx` | 468 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/ProfilePage.tsx` | 535 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/UploadPage.tsx` | 342 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/admin/PrinterFormModal.tsx` | 453 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/admin/PrintersAdminSection.tsx` | 145 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/admin/UserFormModal.tsx` | 311 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/admin/UsersAdminSection.tsx` | 162 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/admin/printer-form-model.ts` | 156 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/printer-detail/PrinterActivityPanels.tsx` | 113 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/upload/GcodeDropzone.tsx` | 89 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/upload/TargetPrinterPicker.tsx` | 107 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/upload/ValidationChecksList.tsx` | 309 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/upload/ValidationReportCard.tsx` | 438 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/pages/upload/upload-view-model.ts` | 161 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/strings/pt-br.ts` | 810 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/styles/admin.css` | 56 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/styles/camera.css` | 189 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/styles/detail.css` | 179 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/styles/login.css` | 94 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/styles/modals.css` | 288 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/styles/primitives.css` | 587 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/styles/printers.css` | 875 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/styles/profile.css` | 114 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/styles/shell.css` | 736 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/styles/tables.css` | 266 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/styles/tokens.css` | 279 | integral | GPT / web, rodadas 1 e 2 |
| `apps/web/src/styles/upload.css` | 562 | integral | GPT / web, rodadas 1 e 2 |
| `packages/gcode/src/index.ts` | 13 | integral | GPT / serial/G-code/shared |
| `packages/gcode/src/metadata-parser.ts` | 1492 | integral | GPT / serial/G-code/shared |
| `packages/gcode/src/stream-reader.ts` | 143 | integral | GPT / serial/G-code/shared |
| `packages/gcode/src/thumbnail-extractor.ts` | 124 | integral | GPT / serial/G-code/shared |
| `packages/gcode/src/validator.ts` | 149 | integral | GPT / serial/G-code/shared |
| `packages/shared/src/adapter.ts` | 32 | integral | GPT / serial/G-code/shared |
| `packages/shared/src/errors.ts` | 79 | integral | GPT / serial/G-code/shared |
| `packages/shared/src/index.ts` | 9 | integral | GPT / serial/G-code/shared |
| `packages/shared/src/printer-model.ts` | 41 | integral | GPT / serial/G-code/shared |
| `packages/shared/src/types/events.ts` | 46 | integral | GPT / serial/G-code/shared |
| `packages/shared/src/types/job.ts` | 95 | integral | GPT / serial/G-code/shared |
| `packages/shared/src/types/printer.ts` | 216 | integral | GPT / serial/G-code/shared |
| `packages/shared/src/types/user.ts` | 63 | integral | GPT / serial/G-code/shared |

### Testes: 21 arquivos, 23.119 linhas

| Arquivo | Linhas | Cobertura |
| --- | ---: | --- |
| `apps/hub/test/adapters/adapter-contract.test.ts` | 804 | integral / GPT |
| `apps/hub/test/adapters/bed-safety-chaos.test.ts` | 2568 | integral / GPT |
| `apps/hub/test/adapters/marlin-ipc.test.ts` | 1547 | integral / GPT |
| `apps/hub/test/adapters/marlin-real-daemon.e2e.test.ts` | 781 | integral / GPT |
| `apps/hub/test/adapters/moonraker.test.ts` | 2176 | integral / GPT |
| `apps/hub/test/api/hub-integration.test.ts` | 1092 | integral / GPT |
| `apps/hub/test/api/profile-and-avatar.test.ts` | 749 | integral / GPT |
| `apps/hub/test/api/proxy-csrf-storage-hardening.test.ts` | 1275 | integral / GPT |
| `apps/hub/test/api/security-hardening.test.ts` | 1929 | integral / GPT |
| `apps/hub/test/core/guards.test.ts` | 247 | integral / GPT |
| `apps/hub/test/ops/deploy-artifacts.test.ts` | 1477 | integral / GPT |
| `apps/serial-daemon/test/ipc-server.test.ts` | 811 | integral / GPT |
| `apps/serial-daemon/test/protocol.test.ts` | 889 | integral / GPT |
| `apps/serial-daemon/test/state-machine.test.ts` | 2616 | integral / GPT |
| `apps/serial-daemon/test/stress-fuzz.test.ts` | 707 | integral / GPT |
| `apps/web/test/web-core.test.ts` | 867 | integral / GPT |
| `packages/gcode/test/fuzz-grammar.test.ts` | 576 | integral / GPT |
| `packages/gcode/test/golden-corpus.test.ts` | 341 | integral / GPT |
| `packages/gcode/test/parser.test.ts` | 320 | integral / GPT |
| `packages/gcode/test/validator.test.ts` | 1009 | integral / GPT |
| `packages/shared/test/schemas.test.ts` | 338 | integral / GPT |

Documentação, protótipos históricos, fixtures e binários não estão certificados como lidos integralmente. A imagem de marca foi observada na UI. Dependências instaladas, gerados, `.env` real e `data/` ficaram fora da leitura de código. Os tamanhos do ledger correspondem ao snapshot auditado.

<a id="fontes"></a>

## Fontes e evidências auxiliares

Este arquivo contém o texto necessário para entender os achados. Os artefatos abaixo servem como evidência auxiliar e registro, sem exigir abrir os PDFs para ler as conclusões. Os caminhos auxiliares abaixo são relativos à pasta local de artefatos da auditoria, fora do repositório (`<pasta-local-de-artefatos-da-auditoria>`).

| Fonte da consolidação | Conteúdo incorporado |
| --- | --- |
| `GPT-revisao-completa-lapin-print-hub.txt` | Achados I01 a I11, recomendações e verificações |
| `GPT-auditoria-2026-12-12/GPT-01-diff-e-commits.txt` | D01/D02 e comparação com HEAD |
| `GPT-auditoria-2026-12-12/GPT-02-codigo-ampliado.txt` | R01 a R08 |
| `GPT-auditoria-2026-12-12/GPT-03-browser-visual-fluxos.txt` | U01 a U05, S01 a S05, fluxos e limites |
| `GPT-auditoria-2026-12-12/GPT-04-metodo-cobertura.txt` | Método, lacunas dos testes, cobertura e limites |

Evidências adicionais: `verification-results.json`, `browser-results.json`, `integrity-results.json`, `baseline-manifest.json`, `baseline-status.txt`, `check.log`, `ops-check.log`, `audit-workspace/`, `GPT-visual-b/` e `GPT-auditoria-2026-12-12/`. O último diretório contém os CSVs de cobertura, `GPT-integridade.json`, a resposta estrita e a validação dos PDFs. Os probes também ficam nessa área de visualizações, fora do projeto.

As capturas `dashboard-1440.png`, `dashboard-1024.png`, `dashboard-390.png`, `dashboard-320.png` e `identity-switch.png` vieram da primeira rodada em Chrome, no mesmo snapshot com hashes reconfirmados na época. A referência mostra perfil Membro; a navegação posterior nas 24 combinações usou Admin Mestre. Essas imagens não representam os novos cenários de erro. As novas interações e capturas do navegador integrado ficaram na transcrição da revisão.

Fontes externas consultadas durante a auditoria:

- [Parser oficial do Marlin 2.0.x](https://github.com/MarlinFirmware/Marlin/blob/2.0.x/Marlin/src/gcode/parser.h), para representação numérica e interpretação de parâmetros. A configuração instalada não foi verificada.
- [Marlin G28](https://marlinfw.org/docs/gcode/G028.html), relacionado a I03.
- [Marlin G92](https://marlinfw.org/docs/gcode/G092.html), relacionado a R04.
- [Marlin M400](https://marlinfw.org/docs/gcode/M400.html), relacionado a R01.
- [Klipper print_stats.py](https://raw.githubusercontent.com/Klipper3d/klipper/master/klippy/extras/print_stats.py), relacionado a R02.

Nenhuma fonte externa foi consultada novamente somente para esta consolidação. A ausência de outros achados neste documento não é garantia de ausência de defeitos.

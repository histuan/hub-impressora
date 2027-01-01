# O que o Print Hub faz

O Print Hub reúne impressoras 3D de rede e USB em um painel no navegador. Quem vai imprimir encontra uma máquina, confere o arquivo e acompanha o trabalho. Quem administra o espaço configura o limite de cada impressora e consegue consultar quem liberou a mesa e quando.

**Versão publicada e perfis.** O [STATUS](STATUS.md#current-snapshot) diz o que está na `main` e o que ainda espera equipamento. O produto é o **Seal Print Hub**, e o laboratório usa o perfil **LAPIN Print Hub**. O perfil muda a identidade visual, os textos da marca e alguns nomes iniciais. Os recursos são os mesmos. Veja o [guia dos perfis](ops/perfis-de-instalacao.md).

**Registro de 12 de dezembro de 2026.** Este catálogo começou pela implementação local daquele dia, com a identidade LAPIN Print Hub, e recebeu mudanças em entregas seguintes. O projeto é independente, de [Thiago Uchoa Gomes](https://github.com/histuan). A instalação no Raspberry Pi e as verificações com as máquinas e a rede do laboratório ainda dependem dos [testes físicos](STATUS.md#not-yet-verified-physically).

**Conferência de 13 de dezembro, como foi registrada naquele dia.** A [revisão dirigida anterior](plans/handoff-astra-2026-12-13.md#resultado-13-12) conferiu os fluxos anteriores à fila com o Hub local e impressoras simuladas. A fila de impressão persistente na [gaveta B](design/queue-proposals-mock.html), o envio único com prévia temporária, a telemetria térmica por sensor e as correções pós-revisão foram conferidos nos testes automatizados (parte agrupada em suítes combinadas) e no navegador local com impressoras simuladas (incluindo a checagem visual da gaveta em telas estreitas e curtas); a nova revisão independente dessas correções e os ensaios físicos no Raspberry Pi seguem pendentes.

[Demonstração](#como-demonstrar-o-hub) · [Telas](#o-que-aparece-na-interface) · [Permissões](#quem-pode-fazer-o-quê) · [Servidor](#o-que-o-servidor-faz) · [Personalização](#como-personalizar) · [Limites](#limites-atuais)

## Como demonstrar o Hub

Use uma instalação isolada, com uma conta de teste e as duas impressoras simuladas. Os exemplos abaixo mostram situações que passam despercebidas quando tudo dá certo. O roteiro não exige acesso a uma impressora física.

| Experimente | O que observar | Por que faz diferença |
|---|---|---|
| Selecione o [arquivo de exemplo da K1 Max](../packages/gcode/test/fixtures/real/k1-max-orcaslicer-pla.gcode) e escolha a Ender-3 V2. | O relatório aponta o conflito de modelo. Se houver outra máquina compatível com os dados analisados, aparece uma sugestão de troca. | Quem preparou a peça pode descobrir que escolheu a bancada errada antes de ocupar a máquina. |
| Troque o destino para a K1 Max e olhe a planta da mesa. | A validação é refeita. Compare dimensões, folga e o percurso dos movimentos com a área da peça, quando os dados estiverem disponíveis. | A linha de preparação do bico pode passar longe do objeto. Ela conta para o limite da máquina sem aumentar artificialmente a peça. |
| Com a mesa ainda sem confirmação, escolha um arquivo válido. | A interface distingue a aprovação do arquivo da liberação da mesa. | A máquina pode ter terminado há uma hora e ainda estar com a peça anterior no vidro. |
| Confirme a mesa da **simulação**, inicie o trabalho e abra o painel em outra aba. | Acompanhe progresso, temperaturas e mudanças de estado. Pause, retome e observe o histórico. | Duas pessoas podem acompanhar a mesma máquina sem atualizar a página a cada mudança. |
| Após a conclusão, libere novamente a mesa simulada e tente repetir o mesmo arquivo com outro nome dentro da janela de duplicidade. | O Hub pede confirmação adicional ao reconhecer o conteúdo na mesma impressora. | Uma nova cópia continua possível, mas um segundo envio acidental fica evidente. |
| No painel, procure o responsável pelo último trabalho e abra os detalhes da máquina. | Compare a impressão com o registro de liberação da mesa. | Quem retirou a peça pode ser uma pessoa diferente de quem enviou o arquivo. |

O [guia de teste local](STATUS.md#how-to-test) descreve o ambiente. Há [outros exemplos de fatiadores](../packages/gcode/test/fixtures/real/) para comparar metadados. Eles servem para testes com simuladores.

## O que aparece na interface

### Entrada, navegação e preferências

- **Acesso.** A pessoa entra com usuário e senha fornecidos pela administração. Pode mostrar ou ocultar a senha, tentar novamente quando o serviço está indisponível e sair pelo menu da conta. A tela avisa quando a sessão expira.
- **Navegação.** No computador, as áreas principais ficam na barra superior. No celular, a navegação inferior mantém os destinos principais ao alcance. A administração aparece conforme a permissão da conta.
- **Estado do Hub.** O menu de conexão mostra se o painel está conectado, reconectando ou desconectado, a versão do servidor, a quantidade de impressoras e um comando para atualizar os dados. Uma máquina pode estar offline enquanto o Hub continua acessível.
- **Meu perfil.** É possível mudar o nome de exibição, trocar a senha, enviar, substituir ou remover uma foto. O navegador prepara um recorte quadrado central de PNG, JPEG ou WebP. O arquivo enviado ao Hub tem limite de 512 KiB. Sem foto, aparecem as iniciais.
- **Leitura.** O menu da conta e o perfil oferecem A−, A e A+ em 94%, 100% e 110%. A escolha fica no navegador e acompanha as outras abas da mesma origem. O tamanho padrão funciona mesmo quando o armazenamento local está indisponível.
- **Interação.** A interface em português usa foco visível, nomes acessíveis em botões com ícones, mensagens de carregamento e erro e diálogos com navegação por teclado. Há regras para toque, telas estreitas, cores forçadas e redução de movimento. O [relatório visual](plans/relatorio-de-melhorias.md) registra os pontos que ainda precisam de ajuste.

| Atalho | Destino |
|---|---|
| `Alt+1` | Painel de impressoras |
| `Alt+2` | Envio de arquivo |
| `Alt+3` | Histórico |
| `Alt+4` | Administração, para quem tem acesso |
| `Alt+5` | Meu perfil |
| `Ctrl+K` no histórico | Focar a busca de trabalhos. O atalho funciona mesmo quando a dica está oculta. |

Os atalhos de navegação ficam inativos durante a edição de campos e com diálogos abertos. Na busca do painel, use as setas para percorrer sugestões, Enter para escolher e Esc para fechar.

### Painel de impressoras

| Recurso | Uso no dia a dia |
|---|---|
| Contadores clicáveis | Filtre por Todas, Imprimindo, Atenção ou Prontas. Os contadores acompanham a busca e aparecem em duas linhas no celular. Imprimindo inclui aquecimento e pausa. Atenção reúne pendências de mesa, manutenção, erros e impressoras offline. |
| Busca com sugestões | Procure por número da bancada, nome, modelo, tipo de conexão, arquivo atual, último arquivo ou responsável pelo último trabalho. A busca aceita texto sem acentos e funciona mesmo com uma máquina. |
| Ordenação | Siga a ordem das bancadas ou traga primeiro as pendências, as impressões em curso ou as máquinas prontas. No celular, o seletor ao lado da busca mostra só o ícone na ordem de bancada e inclui o nome da opção nas outras ordens. A identificação da bancada acompanha o cartão quando a ordem muda. Ao voltar dos detalhes, o painel recupera filtro, busca, ordem e posição de rolagem na mesma sessão e aba. |
| Cartão da máquina | Confira estado, modelo, identificação, trabalho atual ou anterior, responsável e miniatura quando disponível. Quando o arquivo contém os dados, aparecem material e consumo estimado. |
| Progresso | Acompanhe porcentagem, tempo decorrido, estimativa restante e horário previsto. A previsão indica quando o término cai no dia seguinte. Durante o aquecimento ou a pausa, o cartão dá contexto sobre o estado da máquina. |
| Temperaturas | Compare as leituras do bico e da mesa com os alvos e consulte os limites da máquina. A disponibilidade é acompanhada por sensor (bico e mesa independentemente): quando um sensor ainda não enviou medição (ou após reconexão antes de nova amostra), aparece "Sem leitura" em vez de 0°, preservando 0 °C real como leitura válida. Tanto na faixa do cartão quanto na janela ampliada da câmera, cada sensor identifica individualmente leitura atual, leitura antiga (com horário da última amostra válida, atualizando com o passar do tempo mesmo sem novo evento) e leitura ausente. |
| Fila no cartão e no painel | O botão **Abrir fila** no cabeçalho (**Fila** no celular) mostra quantos itens aguardam, carregamento (`…`) ou falha de consulta (`!`, inclusive quando a lista exibe apenas o último estado conhecido após erro de atualização). Cada cartão conta apenas itens compatíveis com o perfil físico e térmico daquela máquina e libera **Iniciar próximo** em um clique somente quando ela está ociosa, sem pausa de fila, com confirmação de mesa dentro do prazo e com a sincronização da fila em dia. Se a conexão em tempo real cair, o Hub continua acessível por HTTP quando a rede permite. Antes de iniciar, o painel consulta a fila novamente e interrompe a ação se a consulta falhar, o primeiro item mudar ou a máquina perder a elegibilidade. Quando há falha de atualização da fila, o painel, os cartões, os detalhes, a gaveta e o diálogo de mesa indicam o estado desatualizado e bloqueiam partidas pela fila até atualizar, mantendo a confirmação independente de mesa livre disponível. |
| Alerta térmico | Quando o equipamento informa que o desligamento dos aquecedores ficou sem confirmação, o cartão pede verificação presencial em português. Abra **Detalhes técnicos** para consultar a mensagem original. Outros erros podem aparecer em inglês. |
| Ações por estado | Abra detalhes, amplie a câmera, confirme a mesa, envie um arquivo, pause, retome ou cancele conforme o estado. O cancelamento mostra arquivo e autor e oferece manter a impressão. |
| Painel vazio | Distingue ausência de impressoras de uma busca sem resultado. Permite limpar filtros e oferece acesso ao cadastro para administradores. |

### Câmera e liberação da mesa

A câmera mostra **imagens sucessivas**. A janela ampliada pede uma imagem a cada 2,5 segundos. Os cartões ativos na tela dividem um ritmo comum: um cartão se atualiza a cada 2,5 segundos e, com dez, cada um leva cerca de 15 segundos. Cartões fora da tela ou atrás de um diálogo não pedem imagens, e uma foto lenta não é cancelada pela seguinte. Esse ritmo limita só as imagens automáticas, a 48 por minuto em cada janela. A imagem que alguém pede ao atualizar ou tentar novamente começa na hora, sem limite no navegador, e as automáticas fazem uma pausa de até 5 segundos, que compensa só parte de muitos pedidos seguidos. O Hub aceita 120 por minuto por usuário, somando janelas, automáticas e pedidas. Nos detalhes, o intervalo é de 2,5 segundos durante atividade e de 8 segundos em repouso. O cartão mantém a miniatura da peça separada da câmera. Toque na foto para ampliar e atualizar. O horário indica quando o navegador recebeu a imagem. Após 30 segundos sem nova imagem, o painel avisa que a foto é antiga. Ao voltar para a aba, a câmera busca uma nova imagem. O navegador suspende as consultas periódicas em aba oculta e quando a máquina está offline.

1. Abra **Confirmar mesa livre**. Escolha verificar pela câmera, quando disponível, ou presencialmente na bancada. Uma máquina sem câmera continua utilizável com conferência presencial.
2. Confira a área e marque a inspeção. A opção remota exige uma imagem carregada no primeiro passo. Se a máquina perder a câmera configurada antes da confirmação final, o formulário volta à inspeção presencial e desmarca a caixa. No segundo passo não há consulta contínua da imagem.
3. Revise a máquina, o método, o trabalho anterior e o responsável antes de autorizar novas impressões. Quando já existe uma peça compatível aguardando na fila e a sincronização da fila está em dia, o segundo passo exibe o resumo dela e oferece **Confirmar mesa livre e iniciar próximo** (ação principal) ou **Apenas confirmar mesa livre**. Se a atualização da fila falhou, o diálogo avisa que os dados da fila estão desatualizados, oferece **Atualizar fila** e mantém disponível a confirmação independente de **Confirmar mesa livre**. O Hub grava a confirmação com horário, prazo de validade e usuário.

A câmera fornece uma imagem para inspeção humana. O sistema não identifica automaticamente objetos sobre a mesa. Ao terminar, cancelar ou desconectar a máquina, a mesa volta a exigir conferência. A liberação também vence pelo prazo da instalação e a interface muda automaticamente para **Confirmação vencida** no momento em que o prazo expira.

Nos diálogos de ampliação e de mesa, a foto mantém a proporção original. O horário e os controles podem cobrir parte dos cantos. O horário exibido corresponde à solicitação da foto. A indicação “Ao vivo” acompanha a atividade da impressora e não confirma a idade da imagem.

### Envio e validação de arquivos

O ponto de partida é um arquivo de texto já preparado por um fatiador. O navegador aceita selecionar ou arrastar `.gcode`, `.gco` e `.g`. Ao escolher o arquivo, o servidor analisa uma única vez todas as impressoras cadastradas, ordena as compatíveis pelo menor tempo estimado de início e tenta guardar uma prévia temporária (staging efêmero) para evitar uma segunda transmissão pela rede na confirmação.

| O que a tela mostra | Como interpretar |
|---|---|
| Seletor multi-impressora | Lista primeiro as máquinas compatíveis ordenadas por disponibilidade e menor tempo de espera. Máquinas incompatíveis, offline ou em manutenção ficam agrupadas em uma seção recolhida. Trocar o destino na lista não reenvia o arquivo. O que a pessoa marcou no relatório (avisos, ignorar a fila, repetir um arquivo recente) e o que a tela sabe da mesa valem só para a impressora escolhida. Quando o destino muda, essas opções voltam desmarcadas, também se a troca vier do endereço da página, da recomendação da análise ou da remoção da impressora. |
| Falha na validação | Use **Tentar novamente** para reenviar o arquivo selecionado. Arquivos binários, inválidos ou incompatíveis com todas as máquinas são descartados imediatamente do armazenamento temporário. |
| Prévia temporária | Quando há espaço no staging, o arquivo compatível fica retido por prazo curto e a confirmação envia apenas os dados da ação em JSON. Quando o arquivo excede a cota ou a capacidade temporária está cheia, a tela avisa antes da confirmação e envia o arquivo uma segunda vez ao confirmar. Cada prévia serve para uma única impressão ou entrada na fila. A tela nunca reenvia o arquivo sozinha. Se o resultado de um envio não for confirmado, ela pede para conferir a impressora ou a fila. Se a prévia expirou ou já foi usada, ela pede para escolher o arquivo de novo, que também é o caminho para imprimir outra cópia. O mesmo vale quando o navegador traz de volta uma página que já tinha saído da tela. Até essa escolha, o aviso continua visível e uma mudança nas impressoras não dispara nova análise do arquivo. Se os limites de uma impressora mudam nesse intervalo, a tela deixa de mostrar o resultado antigo para ela, e só o servidor decide se o arquivo ainda serve. |
| Miniatura e ficha do arquivo | Quando incluídos pelo fatiador, veja perfil, dimensões, tempo estimado, material, massa e temperaturas. O Hub informa quando não existe miniatura embutida. |
| Vista superior em 2D | Compare o espaço ocupado com a área da mesa, folgas e excessos em X e Y. O relatório distingue a área da peça do deslocamento da cabeça. |
| Conferências individuais | Consulte integridade, movimento, limites térmicos, volume útil, modelo do fatiador e situação da mesa. Um arquivo inválido pode impedir a avaliação dos demais itens. |
| Aviso de duplicidade na fila | Se o mesmo conteúdo (SHA-256) já estiver aguardando na fila, a tela mostra a posição elegível ou informa que o item está pulado (sem inventar posição) e atualiza o aviso e a disponibilidade das impressoras conforme a fila muda em outras abas. A precedência entre a análise mais recente (`POST /api/gcode/analyze`, com cursor de eventos) e o retrato da fila (`GET /api/queue`) segue a atualidade real dos dados: um retrato antigo ou com erro de atualização não sobrescreve uma análise posterior bem-sucedida, e a tela avisa quando a sincronização da fila está desatualizada (com botão para atualizar). Continua possível adicionar outra cópia. |
| Modo de envio | Escolha entre **Imprimir agora** e **Adicionar à fila**. No modo fila, defina se a peça pode rodar em qualquer impressora compatível daquele modelo ou em uma máquina específica, quantidade de cópias (1 a 10) e nota curta (até 140 caracteres). Arquivos sem modelo identificado no G-code ficam obrigatoriamente presos a uma impressora específica e pedem confirmação de aviso. |
| Fila à frente | Quando já existem itens compatíveis na fila, o envio direto fica bloqueado para preservar a ordem. Administradores têm uma caixa explícita para ignorar a fila e iniciar direto, mantendo a obrigação de mesa confirmada livre. |

### Fila de impressão

A fila abre em uma gaveta lateral direita (`<dialog>`) sobre a tela atual, mantendo a navegação móvel em cinco abas. Em telas estreitas (até 720 px) ou baixas (até 640 px de altura), a gaveta ocupa a largura disponível e rola o corpo junto com os avisos e controles, mantendo apenas o topo fixo para alcançar a lista mesmo com várias máquinas do mesmo modelo, pausas e seleção ativa.

- **Abas por modelo e filtro.** As abas separam modelos compatíveis (como K1 Max e Ender-3 V2) e o botão **Meus itens** filtra os envios da conta atual.
- **Linhas compactas com detalhes expansíveis.** Cada item exibe nome do arquivo, selos de cópia (`Cópia 1/3`), urgência, item pulado ou máquina fixa. Ao expandir, mostra duração da peça, previsão de início (diferenciando início imediato, fila pausada aguardando retomada e espera atrás de peça sem previsão), previsão de término (ancorada no instante em que a lista da fila foi recebida, com relógio local como `hoje ~18:30` ou marcação de limite inferior quando aplicável), material, autor, aviso de expiração nas últimas 48 horas e nota editável pelo autor ou por administradores.
- **Carregamento e falha de consulta.** A gaveta diferencia carregamento inicial, fila vazia, falha inicial (com botão **Tentar novamente**) e falha em atualização posterior, preservando o último estado conhecido da fila com faixa de aviso, nova tentativa e bloqueio de **Iniciar próximo** até a sincronização voltar a responder.
- **Remoção em lote.** Cada item elegível tem uma bolinha de seleção à esquerda. Ao marcar itens, aparece uma barra vermelha no topo com contagem e botão **Apagar**, sempre com confirmação. Pressionar `Esc` limpa primeiro editores abertos ou a seleção atual antes de fechar a gaveta.
- **Gestão administrativa.** Administradores podem arrastar itens pelo puxador `≡`. O cartão acompanha o movimento e os vizinhos abrem espaço. A lista rola perto das bordas. Solte para salvar a nova ordem ou use Esc para cancelar. Se outra pessoa alterar a ordem durante o gesto, confira a fila e arraste de novo. Também é possível usar os botões **Subir** e **Descer**, promover para o topo, marcar ou desmarcar **Urgente**, pular com motivo opcional, fixar ou liberar a máquina alvo, remover itens de qualquer usuário e pausar ou retomar a fila de cada impressora. Retomar uma fila cuja máquina já está com mesa confirmada pede confirmação extra e nunca inicia impressão sozinho.
- **Partida sempre humana e ordem validada na transação.** Nenhuma peça da fila começa automaticamente. Quando a máquina termina e a mesa é confirmada livre, o operador inicia o próximo item em um clique pelo cartão, pelos detalhes, pela gaveta ou pelo próprio diálogo de confirmação da mesa. A ação **Iniciar próximo** (`POST /api/queue/:id/start`) valida dentro da transação SQLite que o item ainda é a cabeça elegível daquela máquina para todos os perfis, incluindo `admin` e `master_admin`: se a ordem mudou concorrentemente, o Hub recusa com `409 QUEUE_NOT_HEAD`, atualiza a fila e informa o operador (administradores continuam podendo promover, reordenar ou usar `overrideQueue` no envio direto).
- **Reenvio para a fila.** Na tela de detalhes, se o último trabalho falhou após iniciar, aparece o botão **Reenviar para a fila** (falhas no meio da impressão nunca voltam sozinhas para a fila). No histórico, o autor ou um administrador também pode recolocar um trabalho anterior na fila com confirmação; se o `.gcode` de um trabalho antigo já tiver sido removido pela política de retenção de espaço, o registro permanece no histórico e o reenvio retorna `409 QUEUE_FILE_MISSING` pedindo novo envio do arquivo.

### Detalhes e histórico

- **Por impressora.** A tela reúne câmera, trabalho, controles, temperaturas, volume útil, modelo, endereço técnico com opção de cópia e estado de manutenção. Em caso de erro, há um comando com confirmação para solicitar a limpeza do estado e a reconexão.
- **Atividade recente.** Os detalhes mostram até 12 trabalhos daquela máquina entre os registros carregados. A auditoria solicita até 30 eventos e apresenta informações como método de conferência, responsável, arquivo ou código de erro, conforme o evento.
- **Histórico geral.** A carga inicial pede os 100 trabalhos mais recentes. Filtre por máquina e situação, incluindo ativos, concluídos, falhas e cancelamentos. Pesquise pelo arquivo, impressora ou usuário. Consulte miniatura, horário, duração, resultado, progresso e contagem de registros.
- **Leitura do histórico.** O navegador pode adiar a carga das miniaturas distantes da tela. Datas de anos anteriores incluem o ano, salvo “ontem” na virada. Ao voltar dos detalhes, a busca pode ser perdida.
- **Continuação da consulta.** Acompanhar ou abrir os detalhes leva à impressora associada quando disponível. O histórico registra a atividade mesmo quando o arquivo original já foi removido pela limpeza do armazenamento.

## Quem pode fazer o quê

| Ação na interface | Membro | Administrador | Admin Mestre |
|---|:---:|:---:|:---:|
| Consultar painel, câmeras, histórico e auditoria por máquina | Sim | Sim | Sim |
| Confirmar mesa, validar, enviar, entrar na fila e controlar impressões conforme o estado | Sim | Sim | Sim |
| Editar nota, cancelar os próprios itens da fila e iniciar o próximo item da fila com mesa confirmada | Sim | Sim | Sim |
| Reordenar, promover, marcar urgente, pular, trocar máquina, pausar fila, remover itens de terceiros e ignorar fila no envio direto | Não | Sim | Sim |
| Editar o próprio nome de exibição, foto, tamanho de texto e senha | Sim | Sim | Sim |
| Cadastrar e editar impressoras, câmeras e modo de manutenção | Não | Sim | Sim |
| Cadastrar membros e editar seus dados administrativos | Não | Sim | Sim |
| Criar administradores, gerir seus perfis e mudar níveis de acesso | Não | Não | Sim |
| Ativar ou desativar contas de terceiros e remover usuários ou impressoras | Não | Não | Sim |

O cadastro é feito pela administração. Pode haver mais de um Admin Mestre. O Hub protege o último mestre ativo contra exclusão, desativação ou rebaixamento. A remoção de uma conta preserva os registros de impressão. A troca da própria senha renova a sessão atual e encerra as outras sessões daquela conta.

### O que a administração pode adaptar sem editar código

| No cadastro | Campos e efeito |
|---|---|
| Impressora | Nome, modelo, tipo de conexão, dimensões X, Y e Z, temperaturas máximas do bico e da mesa. Esses valores alimentam a validação dos próximos arquivos. |
| Câmera e manutenção | Endereço opcional da imagem e modo de manutenção. É possível manter a máquina cadastrada e bloquear novas partidas durante uma intervenção. |
| Rede com Moonraker | Endereço do serviço, chave de acesso quando necessária e reserva mínima de espaço livre no destino. A interface não devolve a chave já salva. |
| USB com Marlin | Caminho estável do dispositivo, velocidade de comunicação e endereço do serviço serial conforme a instalação. |
| Simulação | Perfis K1 Max, Ender-3 V2 ou personalizado e multiplicador de velocidade. Uma demonstração pode avançar mais rápido que a duração estimada da peça. |
| Pessoas | Usuário de acesso, nome de exibição, senha, função e estado da conta, dentro das permissões da tabela. |

## O que o servidor faz

| Situação | Comportamento implementado |
|---|---|
| Duas pessoas tentam iniciar na mesma máquina | O Hub coordena os pedidos por impressora e usa reserva transacional (`dispatching`) para itens da fila. Em chamadas simultâneas, apenas uma inicia e a outra recebe conflito. |
| A situação muda após a prévia | Antes da partida ou do início pela fila, o servidor revalida disponibilidade, manutenção, pausa de fila, trabalho ativo, cabeça elegível atual da fila (para todos os perfis, dentro da transação SQLite), validade da mesa, presença e integridade do arquivo no disco e perfil atual da máquina. |
| O arquivo é grande ou duplicado | O Hub lê o conteúdo em streaming, calcula SHA-256 e extrai metadados e miniatura sem carregar o arquivo inteiro na memória. O armazenamento permanente reaproveita o mesmo `<sha256>.gcode` entre cópias, histórico e prévias. O recebimento pela rede ainda gera gravação temporária no disco durante a leitura, inclusive para arquivos duplicados ou inválidos, antes do descarte ou deduplicação. Quando `LAPIN_QUEUE_MAX_STORAGE_MB` está ativo, as inclusões na fila serializam a conferência de cota de forma assíncrona fora da transação SQLite e recusam excessos com HTTP `409 QUEUE_STORAGE_LIMIT_EXCEEDED`, impedindo que inclusões simultâneas ultrapassem o limite configurado. |
| Controle da prévia temporária e retenção | O registro em memória impõe limite por usuário (padrão de 3 prévias para suportar múltiplas abas) e limites globais de quantidade (16) e espaço único (512 MiB). Arquivos usados por trabalhos ativos, janela recente de deduplicação, itens ativos da fila, reenvio em andamento ou prévia em uso ficam protegidos contra limpeza automática. Uma recusa antes do envio à impressora ou da gravação na fila devolve a prévia; qualquer outro resultado a encerra. Prévias expiradas são removidas por varredura periódica; arquivos de prévias abandonadas após reinicialização do Hub sem referência persistente no banco deixam de receber a retenção dos 25 arquivos recentes e ficam recuperáveis na limpeza. Já arquivos `.gcode` de trabalhos antigos concluídos ou falhos fora da janela de proteção podem ser removidos pela política de retenção (ou pela limpeza de emergência em disco cheio, `pruneStoredGcodeFiles(0)`): o registro do trabalho permanece no banco de histórico, mas tentar reenviá-lo para a fila retorna HTTP `409 QUEUE_FILE_MISSING`. |
| Falha no disparo pela fila ou queda do Hub | Falhas com prova determinística de não início (validações locais, recusa explícita `401`/`403`/`422`, `503` estruturado do Moonraker indicando Klippy desconectado/não pronto antes de qualquer telemetria do trabalho, erro antes da conexão TCP ou resposta `2xx` do Moonraker com `print_started: false` e `print_queued: false` sem telemetria correspondente) devolvem o item para `queued`. O adaptador exige confirmação positiva de início (`print_started: true` sem `print_queued: true`, ou telemetria inequívoca do mesmo arquivo `lapin/` em andamento/terminal durante o envio). Respostas `503` genéricas ou inconclusivas (`Service Unavailable`, `upstream disconnect`, corpo vazio/nulo ou timeout), `2xx` com `print_queued: true` (mesmo sem `print_started`), `201` com objeto vazio, `204` sem corpo, `4xx`/`5xx` ambíguos, queda de conexão após o envio, impressão externa que interrompe o envio depois que o Hub se conectou à impressora ou reinício do Hub após criar o trabalho mantêm o item conservadoramente como `dispatched` (associado ao trabalho `failed`, mesa revogada para `unknown` e auditoria registrada), impedindo uma segunda impressão física na mesma ou em outra máquina compatível sem conferência humana. |
| O arquivo foi renomeado | A comparação usa o conteúdo, a máquina e o tempo desde a criação do trabalho anterior. Se ele falhou antes de começar, o Hub permite repetir a tentativa sem o alerta de duplicidade. |
| O arquivo tem um problema | O validador verifica texto, movimentos, sinais de truncamento, comandos incompatíveis, temperatura e deslocamentos nos três eixos. Ele compara os limites com o perfil do destino. |
| Falta espaço | O Hub considera os envios em andamento e limpa arquivos antigos elegíveis. No Moonraker, confere também o tamanho do arquivo e a reserva configurada na impressora. |
| Alguém começa uma impressão fora do Hub | Quando o Moonraker informa uma impressão externa, o Hub marca a mesa como ocupada. O término do trabalho externo não equivale a uma inspeção da mesa. |
| O banco recusa gravar o que a impressora avisou | O fim de uma impressão e a impressão externa ficam na memória e o Hub tenta de novo até gravar, com a hora do aviso original. Enquanto isso, ele recusa novas partidas naquela máquina e a mesa não aparece como livre. O item da fila que já foi enviado à impressora sai da fila do mesmo jeito e não volta para ela. Se o processo terminar antes, o Hub consulta a impressora ao voltar e a mesa precisa ser confirmada de novo. |
| O banco recusa gravar uma partida que a impressora recusou | O Hub guarda a recusa e repete só a gravação, sem enviar o arquivo de novo. Trabalho, mesa, item da fila e auditoria são gravados juntos. Enquanto isso, ele recusa partidas naquela máquina. Depois, o item volta para a fila e só começa com nova confirmação da mesa e um novo pedido. Se alguém cancelar ou o Hub reiniciar antes de gravar, o item não volta para a fila e pode ser colocado de novo pelo Histórico. |
| A impressora não confirma o cancelamento e o Hub não tem trabalho nela | A máquina pode ter parado uma impressão que o Hub não viu. A mesa confirmada como livre volta para não confirmada, e nenhuma impressão começa até alguém conferir de novo. O comando é enviado uma vez e a tela mostra o erro. Se o banco recusar o resultado, o Hub repete só a gravação e recusa partidas enquanto isso. |
| O navegador perde a conexão | O painel tenta reconectar e combina os dados recebidos por HTTP com os eventos do WebSocket. A ordem dos eventos evita que uma resposta atrasada substitua uma atualização mais recente. |
| O processo do Hub reinicia | O servidor compara os trabalhos registrados com a situação informada pelos adaptadores. Pode voltar a acompanhar um trabalho identificado em andamento. Uma queda de energia da impressora é um cenário diferente. |
| O serviço web é atualizado durante uma impressão USB | Um processo separado mantém a comunicação serial. O procedimento de atualização verifica se há trabalho ativo antes de reiniciar esse processo. |
| Há falha de comunicação com o Marlin | O serviço acompanha confirmações, repete linhas solicitadas pelo firmware dentro de limites, trata períodos de espera e registra falhas. Há tratamento específico para perda de USB e alerta quando não se confirma o desligamento dos aquecedores. |
| Vários usuários acompanham o laboratório | O Hub mantém sessões individuais e aplica permissões no servidor. As imagens passam pelo Hub autenticado. O banco SQLite guarda perfis, trabalhos, estados e auditoria localmente. |

**Integrações disponíveis no código.** O adaptador Moonraker envia o arquivo e acompanha eventos de impressoras Klipper em rede. O adaptador Marlin conversa com o serviço serial que controla a porta USB. O simulador reproduz estados para desenvolvimento e demonstração. Os alvos físicos do projeto são a K1 Max e a Ender-3 V2. Cada novo modelo precisa de validação própria.

## Como personalizar

Cada pessoa escolhe suas preferências no perfil. Um administrador altera o cadastro da máquina. Quem instala o Hub ajusta os padrões gerais no computador que executa o serviço, seja ele o Raspberry Pi ou um computador de desenvolvimento.

### Configuração da instalação

O arquivo `.env` é um arquivo local de texto com configurações lidas na inicialização. Os nomes abaixo são os que o código reconhece hoje. Os valores são padrões do código e podem diferir dos adotados em uma instalação. Consulte o [exemplo de configuração](../.env.example) sem compartilhar o arquivo real.

| O que ajustar | Configuração | Padrão ou alcance |
|---|---|---|
| Perfil da instalação | `PRINT_HUB_BRAND` | `seal` (padrão) ou `lapin`. A troca exige [compilar de novo](ops/perfis-de-instalacao.md). |
| Validade de uma liberação de mesa | `LAPIN_BED_CONFIRM_TTL_HOURS` | 24 horas. Uma confirmação antiga perde a validade mesmo sem nova impressão. |
| Expiração de itens da fila | `LAPIN_QUEUE_EXPIRE_DAYS` | 14 dias (`0` desativa expiração automática). |
| Limite de espaço da fila | `LAPIN_QUEUE_MAX_STORAGE_MB` | `0` (sem cota dedicada além da limpeza geral do armazenamento) até `100000` MiB. |
| Prévia temporária de envio único | `LAPIN_STAGED_UPLOAD_TTL_SEC`, `LAPIN_STAGED_MAX_PER_USER`, `LAPIN_STAGED_MAX_GLOBAL_ENTRIES`, `LAPIN_STAGED_MAX_TOTAL_MB` | Padrões: 900 segundos, 3 prévias por usuário, 16 prévias globais e 512 MiB únicos no total. |
| Intervalo para reconhecer reenvios | `LAPIN_DEDUP_WINDOW_SEC` | 300 segundos por máquina e conteúdo. |
| Tamanho máximo de arquivo | `LAPIN_MAX_UPLOAD_BYTES` | 200 MiB. O texto de ajuda atual exibe um limite fixo de 200 MB. |
| Sessão de usuário | `LAPIN_SESSION_TTL_HOURS` | 168 horas, equivalentes a sete dias. |
| Solicitações simultâneas de câmera | `LAPIN_MAX_CAMERA_STREAMS` | 4 por máquina. Esse valor limita solicitações concorrentes, não a frequência de imagens na tela. |
| Demonstração | `LAPIN_SEED_MOCK_PRINTERS` | Cria as duas máquinas simuladas quando o cadastro está vazio. Habilitado por padrão fora de produção. |
| Local dos registros e arquivos | `LAPIN_DB_PATH`, `LAPIN_GCODE_DIR` | Caminhos do banco e dos arquivos. O serviço serial precisa enxergar a mesma pasta de G-code. |
| Serviço web | `LAPIN_HUB_HOST`, `LAPIN_HUB_PORT`, `LAPIN_WEB_DIST_DIR` | Endereço, porta e diretório da interface compilada. A porta padrão é 3000. |

Há também configurações de criação do primeiro Admin Mestre, política de sessão, limite de tentativas de entrada e comunicação com o serviço serial. O [Hub](../apps/hub/src/config.ts) e o [serviço USB](../apps/serial-daemon/src/config.ts) têm configurações próprias. O serviço USB permite ajustar tempos de comunicação, leitura de temperatura, histórico de linhas, reenvios e frequência de atualização de estado. Esses parâmetros dependem da instalação e do equipamento.

### Mudanças que exigem desenvolvimento

| Objetivo | Onde alterar |
|---|---|
| Mudar a paleta, contraste, tipografia, bordas e sombras compartilhadas | [Variáveis visuais](../apps/web/src/styles/tokens.css) |
| Ajustar a distribuição no celular, tablet ou computador | [Estilos por área](../apps/web/src/styles/) e [componentes compartilhados](../apps/web/src/components/) |
| Rever textos em português, títulos, nomes acessíveis e mensagens | [Textos da interface](../apps/web/src/strings/pt-br.ts) |
| Mudar critérios de busca, agrupamento dos cartões ou apresentação do progresso | [Regras de apresentação](../apps/web/src/core/printer-view-model.ts) |
| Ligar uma família de impressoras com outro protocolo | [Contratos compartilhados](../packages/shared/src/) e [adaptadores do Hub](../apps/hub/src/adapters/). Um novo protocolo exige código e testes. |
| Mudar a interpretação dos arquivos ou regras de início | [Leitor e validador](../packages/gcode/src/) e [regras do servidor](../apps/hub/src/core/). Mudanças de layout não alteram essas verificações. |

## Limites atuais

- **Estado na tela.** O servidor envia o prazo de validade da confirmação de mesa (`bedConfirmExpiresAt`) e a interface muda para "Confirmação vencida" ao vencer o prazo, inclusive quando chega uma atualização de telemetria logo depois do vencimento. Desconexões observadas pelo Hub também revogam a mesa livre para "Desconhecido". A disponibilidade térmica é acompanhada por sensor (bico e mesa independentemente): enquanto offline, a leitura histórica anterior continua identificável como antiga; ao estabelecer nova conexão no Marlin (na mesma porta ou após troca de porta) ou ao reconectar no Moonraker, a disponibilidade anterior é invalidada e cada sensor só volta a ficar disponível quando recebe sua própria amostra. Sem amostra, aparece "Sem leitura" em vez de zeros (preservando 0 °C real como válido); com leitura atrasada (online ou offline), cada sensor identifica individualmente sua leitura antiga tanto na faixa de temperatura quanto no modal da câmera, atualizando com o passar do tempo mesmo sem novo evento. No Moonraker, a consulta leve periódica via WebSocket (`printer.objects.query`) tem prazo de resposta limitado para recuperar de respostas perdidas, ignora respostas tardias expiradas e limpa pendências em desconexão/reconexão/descarte. Esses comportamentos foram verificados em simuladores e transportes fictícios, ainda sem ensaio em hardware físico.
- **Câmera e arquivos.** O Hub atualiza imagens periódicas e apresenta uma planta 2D. A imagem não comprova por si só a retirada da peça. O fatiamento continua a cargo de um aplicativo externo.
- **Rede e equipamento.** O [guia do Raspberry Pi](ops/raspberry-setup.md) descreve a instalação e o acesso remoto planejados. O funcionamento externo na rede do laboratório segue pendente de verificação.
- **Em planejamento.** Os [alertas de filamento](plans/filament-attention.md) e as [melhorias visuais](plans/melhorias-visuais.md) ficam fora da lista de entregas confirmadas. A [escolha entre Seal e LAPIN](plans/identidade-print-hub.md), que estava aqui, já está na `main`. A notificação de conclusão por WhatsApp está adiada.

## Como conferir e manter este catálogo

Para revisar uma entrega, compare a tela com o comportamento do servidor e atualize a seção correspondente. Informe quando um recurso depender de câmera, permissão, configuração ou firmware. Antes de promover uma proposta a recurso disponível, confira a implementação e o resultado de um teste reproduzível.

| Evidência no projeto | O que conferir |
|---|---|
| [Interface](../apps/web/test/web-core.test.ts) e [atalhos](../apps/web/src/App.tsx) | Pesquisa, filtros, alternativas de máquina, dimensões, escala de texto e navegação |
| [Integração do Hub](../apps/hub/test/api/hub-integration.test.ts), [fila e staging](../apps/hub/test/api/print-queue.test.ts) e [perfil](../apps/hub/test/api/profile-and-avatar.test.ts) | Permissões, partidas simultâneas, fila persistente, staging efêmero, expiração de mesa, foto e sessões |
| [Política da fila](../apps/hub/test/core/queue-policy.test.ts) e [validação de G-code](../packages/gcode/test/validator.test.ts) | Regras puras de ordem, ETA, bloqueios de fila, modelos, arquivos e limites |
| [Moonraker](../apps/hub/test/adapters/moonraker.test.ts), [Marlin](../apps/serial-daemon/test/state-machine.test.ts) e [implantação](../apps/hub/test/ops/deploy-artifacts.test.ts) | Reconexão, trabalhos externos, comunicação serial e atualização com trabalho ativo |

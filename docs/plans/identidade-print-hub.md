# Ficha para o Neon | Identidade do Print Hub por instalação

**Estado em 12 de dezembro de 2026** • Planejamento. O crédito do autor já foi aplicado localmente no rodapé. Os perfis, a configuração e o empacotamento ainda não foram implementados.

## Tarefa

Permitir que terceiros instalem o produto com a marca do próprio projeto. A implantação principal continua com a identidade LAPIN. Manter uma aplicação, um conjunto de componentes e a mesma lógica de impressão para todos. Cada organização instala seu próprio Hub.

**Instrução pronta para outra sessão**

> Leia AGENTS.md, o início de docs/STATUS.md, a fase atual de docs/PHASES.md e esta ficha. Confira o estado local antes de editar. Implemente somente a separação das identidades descrita aqui, mantendo o crédito do autor. Entregue o diff, testes e capturas dos dois perfis. Preserve as alterações locais de outras tarefas e não publique nada.

## Decisões e pendências

- **Autoria.** Thiago Uchoa Gomes criou o projeto, o código e o design de forma independente. O laboratório é o destino da instalação principal. Evitar sugerir patrocínio, autoria ou endosso institucional.
- **Crédito obrigatório nas duas identidades.** Mostrar [Developed by Thiago Uchoa Gomes](https://github.com/histuan) no rodapé autenticado. Usar o nome completo no texto e o apelido somente na URL. Manter o link acessível pelo teclado e em nova aba, sem interromper a sessão do Hub.
- **Nome escolhido para o produto independente.** Seal Print Hub. Usar `seal` como identificador proposto do perfil padrão e `lapin` para o laboratório. Manter a escolha em um só ponto substituível. A mudança ainda não foi aplicada no aplicativo.
- **Identidade provisória.** Preservar o [letreiro vetorial](../design/mocks/seal/nome.svg). A [foca ciano com cubo amarelo](../design/mocks/seal/02-ciano/simbolo.svg) foi escolhida para os mocks. Seguir as [decisões visuais](../design/mocks/decisoes.md) e manter o símbolo substituível. Não criar novas propostas de logo. Usar o nome por extenso se faltar o símbolo.
- **Estilo.** O LAPIN mantém o amarelo `#FFCC3D`. Comparar no Seal ciano claro `#71DFF5` e amarelo `#FFCC3D` em [mocks equivalentes](melhorias-visuais.md#antes-de-implementar). Até a escolha, manter o amarelo como referência provisória. Grafite `#141922` para texto e traços. Usar fundos claros, fontes, controles e layout compartilhados. Manter ícones funcionais.
- **Local de trabalho.** A pasta contém mudanças anteriores sem commit. Conferir `git status --short --untracked-files=all`. O [LICENSE](../../LICENSE), o [README](../../README.md) e o crédito podem diferir da versão remota. Não descartar mudanças, incluir backups ou trabalhar sobre um arquivo que outro agente esteja editando.
- **Leitura complementar.** Consultar a seção 19 do [relatório](relatorio-de-melhorias.md#19-autoria-e-distribuição-para-outras-instalações), as [decisões visuais](../design/VISUAL_IDENTITY.md) e os comandos em [package.json](../../package.json). O código atual prevalece quando uma referência estiver desatualizada.

## Como o responsável escolherá a identidade

| Instalação | Escolha proposta na raiz do projeto | O que deve aparecer |
|---|---|---|
| Padrão | Omitir `PRINT_HUB_BRAND` ou usar `PRINT_HUB_BRAND=seal` | Seal Print Hub e crédito do autor, sem LAPIN ou UNIFOR |
| Laboratório | `PRINT_HUB_BRAND=lapin` no arquivo local `.env` | LAPIN Print Hub, símbolo, instituição e mesmo crédito |
| Valor desconhecido | Erro de configuração legível | Interromper a compilação antes de substituir a interface em uso |

Uma escolha vale para todos os usuários daquela instalação. A troca exige recompilar o front-end e atualizar o Hub. Documentar a seleção de `lapin` antes da primeira atualização do laboratório. O arquivo real de ambiente permanece local e fora do Git. Os exemplos de configuração devem usar valores fictícios.

## Sequência de implementação

1. **Testes primeiro.** Registrar os modos de falha conforme AGENTS.md. Cobrir seleção ausente, válida e desconhecida, texto sem instituição, crédito preservado, assets de marca ausentes e escolha consistente entre build, desenvolvimento e Hub. Usar instalações e dados simulados.
2. **Configuração.** A [inicialização](../../package.json#L17) lê o ambiente da raiz depois da compilação. Fazer [Vite](../../apps/web/vite.config.ts) e [Hub](../../apps/hub/src/config.ts) resolverem a mesma escolha. Definir precedência explícita entre ambiente do processo e arquivo local. Passar ao navegador só os dados públicos do perfil selecionado. Não incluir o ambiente inteiro.
3. **Apresentação compartilhada.** Centralizar título, nome curto, organização opcional, descrição, logotipo, favicon e textos acessíveis. Atualizar [strings](../../apps/web/src/strings/pt-br.ts), [login](../../apps/web/src/pages/LoginPage.tsx), [barra](../../apps/web/src/components/Topbar.tsx), [App](../../apps/web/src/App.tsx) e [HTML inicial](../../apps/web/index.html). Evitar espaços, separadores soltos ou imagem quebrada quando faltar uma instituição. Manter o crédito fora das opções da marca. Em [tokens.css](../../apps/web/src/styles/tokens.css), separar o destaque da marca das cores de estado. Hoje os avisos também derivam de `--lapin-yellow` e de `--accent-text-light`. Preservar os avisos ao trocar o destaque. O seletor de comparação fica só nos mocks.
4. **Arquivos visuais.** O [favicon](../../apps/web/public/favicon.png), o [logo da interface](../../apps/web/src/assets/lapin-logo.png) e o [logo dos documentos](../design/lapin-logo.png) têm o mesmo conteúdo na revisão inicial. Evitar cópia automática do ícone institucional pelo diretório público. A compilação padrão precisa funcionar sem os PNGs do LAPIN. Não remover os arquivos existentes do histórico.
5. **Valores iniciais.** Conferir o [administrador inicial](../../apps/hub/src/config.ts#L34), as [impressoras simuladas](../../apps/hub/src/services/printer.service.ts#L111), o [exemplo de ambiente](../../.env.example) e textos de ajuda. Mudar somente padrões de cadastros novos. Preservar nomes personalizados e registros existentes.
6. **Implantação.** Conferir o [build temporário no Pi](../../scripts/deploy-pi.sh#L452). Validar por simulação que atualizações preservam a escolha e que uma configuração inválida preserva o pacote anterior. Explicar a troca e a reversão no README. Atualizar AGENTS.md se houver mudança de comando, estrutura ou convenção.

## Limites da tarefa

- Preservar autenticação, autorização, controles de mesa, validação de G-code, comunicação com máquinas e separação do daemon. Não tocar em contas, dados reais, credenciais, impressoras físicas ou na rede do laboratório.
- Manter por enquanto os identificadores internos `@lapin/*`, `LAPIN_*`, serviços, banco, cabeçalhos, cookie e caminhos do Moonraker. A migração técnica exige tarefa própria. Evitar substituição global de texto.
- Não criar segunda cópia da aplicação, painel de personalização, serviço compartilhado entre organizações ou troca de marca por visitante.
- Não alterar visibilidade do GitHub, histórico, licença, branches remotas ou publicar pacotes. A separação do material operacional para distribuição pública será outra entrega.
- O [plano da fila](print-queue.md), o [protótipo](../design/queue-proposals-mock.html) e o restante do relatório são contexto. WhatsApp segue adiado. O [portal de visitantes](visitor-requests-discarded.md) permanece descartado.

## Critérios de aceite

- Rodar `npm run check`. Construir os dois perfis em sequência, sem resíduos da compilação anterior. Repetir em ordem inversa e com uma escolha inválida. Validar com teste automatizado que o pacote público não entrega os arquivos de marca do laboratório.
- Verificar no Chrome em 1440 × 900, 1024 × 768, 390 × 844 e 320 × 568, inclusive com A+. Conferir título inicial, favicon, login, painel, menu, detalhes, envio, histórico, perfil, administração, foco de teclado e rodapé sem sobreposição ou rolagem horizontal.
- Comprovar que o crédito é idêntico nos dois perfis e que a URL é exatamente `https://github.com/histuan`. A tela pública não deve exibir nome, logotipo, descrição, ajuda ou dados de demonstração institucionais. Procurar identificadores técnicos remanescentes separadamente.
- Medir erros de console e violações de CSP conforme AGENTS.md. Na inspeção do rodapé, o Chrome bloqueou uma avaliação dinâmica de script no login e no painel com API simulada e a política do Hub. Reproduzir no Hub antes de atribuir a causa. Não afrouxar a política. Se persistir, registrar a pendência e não declarar a etapa visual aprovada.
- Entregar resumo do diff, testes, evidências das duas identidades, o que ficou sem verificar e como testar e reverter. Após duas tentativas frustradas no mesmo problema, registrar o estado e as hipóteses. Não criar commit ou PR sem autorização.

## Pesquisa do nome e distribuição

Em 12 de dezembro de 2026, a busca preliminar na web e no GitHub não encontrou um projeto de impressão com o nome exato “Seal Print Hub”. Há nomes próximos no setor. O [SEAL Print Client](https://www.sealsystems.com/enterprise-output-solutions/enterprise-output-management/plossys-output-engine/) permite enviar trabalhos de impressão pela web. A 3DMakerpro comercializa o [scanner 3D Seal](https://store.3dmakerpro.com/products/seal). A disponibilidade da marca não foi confirmada. Antes da divulgação, consultar a base de marcas conforme o [guia do INPI](https://www.gov.br/inpi/pt-br/servicos/marcas/guia-basico).

Nexo Print Hub foi uma alternativa anterior. A pesquisa encontrou [Nexo Print Server](https://my.nexopos.com/en/marketplace/item/nexo-print-server/instructions) e [Nexo 3D Print](https://nexo3dprint.com/).

Em 12 de dezembro de 2026, [histuan/hub-impressora](https://github.com/histuan/hub-impressora) estava público. A licença remota ainda indicava o laboratório. A recomendação é separar código publicável e documentação operacional local antes de divulgar. Alterar a visibilidade não torna privados os forks públicos existentes, conforme a [documentação do GitHub](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/setting-repository-visibility).

## Retomada em outro chat

Abrir a mesma pasta e indicar esta ficha para a identidade visual. Para outra proposta, localizar sua seção no [índice do relatório](relatorio-de-melhorias.md), conferir a implementação atual e definir critérios de aceite antes de programar. A fila tem especificação própria. As demais ideias têm níveis diferentes de detalhamento. Em outro computador ou checkout, confirmar se os documentos e as alterações de código chegaram à cópia em uso.

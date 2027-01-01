# Planos do Print Hub

**Comece pelo [STATUS](../STATUS.md).** Ele diz o que já está na `main`, o que ainda depende de equipamento e onde ficam o código e os testes de cada mudança. Os arquivos desta pasta são registros com data. Servem para entender uma decisão ou aproveitar uma ideia. Antes de seguir uma tarefa deles, confira no código se ela já foi feita.

## Mapa dos planos

A coluna **Situação** vale para a `main` indicada no STATUS. A [retomada de 13/12](handoff-astra-2026-12-13.md) preserva as medições anteriores à fila.

| Arquivo | Assunto | Situação | Protótipos / Referências |
| :--- | :--- | :--- | :--- |
| [Central de planejamento](central-de-planejamento.md) | Prioridades, ideias adiadas e rodadas | Registro de 14/12. As [15 prioridades](central-de-planejamento.md#as-15-prioridades-originais) continuam úteis. A rodada ativa descrita ali já passou: os perfis estão na `main`. | [Recursos](../FEATURES.md) |
| [Roteiro até a bancada](roteiro-antes-da-bancada.md) | Diagnóstico, redesign, testes e trabalho no PC | Registro de 14/12. As mensagens e fichas prontas partem de uma cópia local anterior aos perfis. | [Mapa técnico](../ARCHITECTURE.md) |
| [Melhorias visuais](melhorias-visuais.md) | Perfis, dois mocks, implementação e testes | Os perfis e a fila estão na `main`. As outras propostas de tela precisam ser conferidas uma a uma. Pular geração de logo. | [Decisões visuais](../design/mocks/decisoes.md) e [captura](../design/topbar-compacta-relato.png) |
| [Fila de impressão](print-queue.md) | Proposta B, ordem, ETA e ações em lote | Q1 a Q4 estão na `main`, testadas com impressoras simuladas. Falta a bancada. | [Protótipo B](../design/queue-proposals-mock.html) |
| [`filament-attention.md`](./filament-attention.md) | Alerta "Precisa de atenção" e detecção de troca/fim de filamento (K1 Max via Moonraker, Ender-3 V2 via host `M600`/Marlin e opção GPIO no Pi 4) | Não implementado. O plano (`F1` a `F5`) é de 14/12: confira no código os trechos e as linhas que ele cita. | [`moonraker.md`](../protocols/moonraker.md), [`marlin-serial.md`](../protocols/marlin-serial.md) |
| [`identidade-print-hub.md`](./identidade-print-hub.md) | Identidade por instalação e crédito do autor | Implementada na `main`. O uso atual está no [guia dos perfis](../ops/perfis-de-instalacao.md). | [`VISUAL_IDENTITY.md`](../design/VISUAL_IDENTITY.md) |
| [`relatorio-de-melhorias.md`](./relatorio-de-melhorias.md) | Diagnóstico de produto, bugs visuais priorizados (seção 3), melhorias por tela, estoque de filamentos e backlog amplo | Diagnóstico de 12/12 e backlog para escolher por seção | [`VISUAL_IDENTITY.md`](../design/VISUAL_IDENTITY.md) |
| [`dev-upload-fixtures.md`](./dev-upload-fixtures.md) | Arquivos G-code prontos na tela de envio, só em desenvolvimento | Implementado (`npm run dev:upload`) | [Como usar](../STATUS.md#how-to-test) |
| [`visitor-requests-discarded.md`](./visitor-requests-discarded.md) | Portal público de visitantes no Hub | Descartado (adotado formulário externo fora do Hub) | Nenhum |

## Ordem de trabalho

A ordem em vigor é a das [fases](../PHASES.md#pc-work-before-phase-5). A [sequência de 14/12](roteiro-antes-da-bancada.md#sequencia) registra como a fila e os perfis foram antecipados para antes do Raspberry Pi. Os dois mocks de redesign previstos nela não estão no repositório.

Preservar as [15 prioridades originais](central-de-planejamento.md#as-15-prioridades-originais). A proposta de [alerta de filamento](filament-attention.md) prevê F1 a F4 em software, incluindo em F3 o alerta térmico não confirmado, e F5 com sensor físico. Estoque, projetos e estatísticas continuam no [relatório de melhorias](relatorio-de-melhorias.md). WhatsApp segue adiado.

## O que fica fora desta pasta

Para evitar duplicação e quebra de links no repositório, a documentação viva e os guias operacionais permanecem nos seus diretórios originais:

- `docs/*.md` (`STATUS.md`, `PHASES.md`, `ARCHITECTURE.md`, `EDGE_CASES.md`, `GOTCHAS.md`): estado atual e arquitetura em vigor. O [`HANDOFF.md`](../HANDOFF.md) e as revisões com data são históricos.
- `docs/design/`: identidade visual, logotipo e protótipos HTML (inclusive os mocks referenciados pelos planos acima).
- `docs/protocols/`: referência ativa dos protocolos Moonraker e Marlin.
- `docs/ops/`: guias do Raspberry Pi 4, checklist de bancada, prevenção de falhas e registros históricos das rodadas pré-Pi (`bug-hunting.md`, `plano-correcao-pre-pi.md`).

## Como usar um plano hoje

1. Leia o STATUS e ache a área na tabela de [código e testes](../STATUS.md#find-the-code-and-the-tests).
2. Confira no código o que o plano já dá como feito ou pendente. As revisões com data preservam o que foi observado naquela versão.
3. Use uma [ficha de tarefa](roteiro-antes-da-bancada.md#fichas) por vez, só como modelo de escopo e prova. Para telas, os critérios estão em [melhorias visuais](melhorias-visuais.md).

# Planos do Print Hub

Comece pela [central de planejamento](central-de-planejamento.md) para conhecer as prioridades ou pelo [roteiro até a bancada](roteiro-antes-da-bancada.md#inicio) para preparar a próxima tarefa. O [STATUS](../STATUS.md) identifica a versão examinada e o que ainda depende de equipamento.

## Mapa dos planos

A [retomada de 13/12](handoff-astra-2026-12-13.md) preserva as medições anteriores à fila. Para conferir a entrega local, siga o [registro dos cinco ajustes](roteiro-antes-da-bancada.md#resultado-neon).

| Arquivo | Assunto | Situação | Protótipos / Referências |
| :--- | :--- | :--- | :--- |
| [Roteiro até a bancada](roteiro-antes-da-bancada.md) | Diagnóstico, redesign, testes e trabalho no PC | Ordem atual e fichas para a central | [Mapa técnico](../ARCHITECTURE.md) |
| [Melhorias visuais](melhorias-visuais.md) | Perfis, dois mocks, implementação e testes | Fila implementada localmente. Pular geração de logo. | [Decisões visuais](../design/mocks/decisoes.md) e [captura](../design/topbar-compacta-relato.png) |
| [Fila de impressão](print-queue.md) | Proposta B, ordem, ETA e ações em lote | Q1 a Q4 implementadas localmente. Conferência final e bancada pendentes. | [Protótipo B](../design/queue-proposals-mock.html) |
| [`filament-attention.md`](./filament-attention.md) | Alerta "Precisa de atenção" e detecção de troca/fim de filamento (K1 Max via Moonraker, Ender-3 V2 via host `M600`/Marlin e opção GPIO no Pi 4) | Blueprint fechado, pronto para implementar (`F1` a `F5`) | [`moonraker.md`](../protocols/moonraker.md), [`marlin-serial.md`](../protocols/marlin-serial.md) |
| [`identidade-print-hub.md`](./identidade-print-hub.md) | Identidade por instalação e crédito do autor | Seal Print Hub e LAPIN Print Hub, implementação pendente | [`VISUAL_IDENTITY.md`](../design/VISUAL_IDENTITY.md) |
| [`relatorio-de-melhorias.md`](./relatorio-de-melhorias.md) | Diagnóstico de produto, bugs visuais priorizados (seção 3), melhorias por tela, estoque de filamentos e backlog amplo | Diagnóstico e backlog para escolher por seção | [`VISUAL_IDENTITY.md`](../design/VISUAL_IDENTITY.md) |
| [`visitor-requests-discarded.md`](./visitor-requests-discarded.md) | Portal público de visitantes no Hub | Descartado (adotado formulário externo fora do Hub) | Nenhum |

## Ordem de trabalho

A [sequência até a bancada](roteiro-antes-da-bancada.md#sequencia) substitui a proposta anterior de aguardar o Raspberry Pi para começar a fila e os perfis. O diagnóstico técnico vem antes dos perfis. Os dois mocks orientam a implementação real da interface durante o período no PC.

Preservar as [15 prioridades originais](central-de-planejamento.md#as-15-prioridades-originais). A proposta de [alerta de filamento](filament-attention.md) prevê F1 a F4 em software, incluindo em F3 o alerta térmico não confirmado, e F5 com sensor físico. Estoque, projetos e estatísticas continuam no [relatório de melhorias](relatorio-de-melhorias.md). WhatsApp segue adiado.

## O que fica fora desta pasta

Para evitar duplicação e quebra de links no repositório, a documentação viva e os guias operacionais permanecem nos seus diretórios originais:

- `docs/*.md` (`STATUS.md`, `PHASES.md`, `ARCHITECTURE.md`, `EDGE_CASES.md`, `GOTCHAS.md`, `HANDOFF.md`): estado atual e arquitetura em vigor.
- `docs/design/`: identidade visual, logotipo e protótipos HTML (inclusive os mocks referenciados pelos planos acima).
- `docs/protocols/`: referência ativa dos protocolos Moonraker e Marlin.
- `docs/ops/`: guias do Raspberry Pi 4, checklist de bancada, prevenção de falhas e registros históricos das rodadas pré-Pi (`bug-hunting.md`, `plano-correcao-pre-pi.md`).

## Como iniciar uma sessão a partir de um plano

Use uma [ficha de tarefa](roteiro-antes-da-bancada.md#fichas) por vez. Confira se a cópia local inclui os arquivos novos. As revisões com data preservam o que foi observado naquela versão. Consulte os critérios de tela em [melhorias visuais](melhorias-visuais.md) quando o trabalho chegar aos perfis e aos mocks.

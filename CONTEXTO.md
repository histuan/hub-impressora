# Contexto do Projeto — LAPIN Print Hub (UNIFOR)

> Este arquivo resume o contexto geral em português. A documentação técnica viva e oficial do repositório fica em [`AGENTS.md`](./AGENTS.md) e na pasta [`docs/`](./docs/).

- **Objetivo:** Hub web próprio em **TypeScript** (Node.js 24 LTS), feito para rodar em um **Raspberry Pi 4** e gerenciar múltiplas impressoras 3D à distância (via Tailscale / Tailscale Funnel).
- **Nomes:** o produto é o **Seal Print Hub**. **LAPIN Print Hub** é a instalação do laboratório **LAPIN (UNIFOR)**, escolhida com `PRINT_HUB_BRAND=lapin` ([perfis de instalação](./docs/ops/perfis-de-instalacao.md)).
- **Impressoras do laboratório** (por enquanto o Hub só rodou com impressoras simuladas):
  1. **Creality K1 Max** (`DC34`, firmware `1.3.3.5`) — pelo Wi-Fi privado do Pi, usando Moonraker (`:7125`).
  2. **Creality Ender-3 V2** (Marlin) — por cabo micro-USB (pino `+5 V` isolado), usando nosso `lapin-serial-daemon` isolado (sem OctoPrint).
- **Arquitetura em 2 serviços no Pi:** `lapin-hub` (Fastify + React + `node:sqlite` + Auth + trava "mesa livre" + proxy de câmeras) separado de `lapin-serial-daemon` (dono exclusivo das portas USB `/dev/serial/by-path/*`) para atualizar o site sem derrubar impressões USB.
- **Estado atual, código e testes de cada mudança:** comece por [`docs/STATUS.md`](./docs/STATUS.md). O roadmap está em [`docs/PHASES.md`](./docs/PHASES.md).
- **Defeitos esperados e guias do Raspberry Pi:** consulte [`docs/EDGE_CASES.md`](./docs/EDGE_CASES.md) e [`docs/ops/raspberry-setup.md`](./docs/ops/raspberry-setup.md).

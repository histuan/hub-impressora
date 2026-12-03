# Contexto do Projeto — LAPAM Print Hub (UNIFOR)

> Este arquivo resume o contexto geral em português. A documentação técnica viva e oficial do repositório fica em [`AGENTS.md`](./AGENTS.md) e na pasta [`docs/`](./docs/).

- **Objetivo:** Hub web próprio em **TypeScript** (Node.js 24 LTS) rodando em um **Raspberry Pi 4** no laboratório **LAPAM (UNIFOR)** para gerenciar múltiplas impressoras 3D à distância (via Tailscale / Tailscale Funnel).
- **Impressoras atuais:**
  1. **Creality K1 Max** (`DC34`, firmware `1.3.3.5`) — conectada via Wi-Fi privado do Pi usando Moonraker (`:7125`).
  2. **Creality Ender-3 V2** (Marlin) — conectada via cabo micro-USB (pino `+5 V` isolado) usando nosso `lapam-serial-daemon` isolado (sem OctoPrint).
- **Arquitetura em 2 serviços no Pi:** `lapam-hub` (Fastify + React + `node:sqlite` + Auth + trava "mesa livre" + proxy de câmeras) separado de `lapam-serial-daemon` (dono exclusivo das portas USB `/dev/serial/by-path/*`) para atualizar o site sem derrubar impressões USB.
- **Estado atual e roadmap:** consulte [`docs/STATUS.md`](./docs/STATUS.md) e [`docs/PHASES.md`](./docs/PHASES.md).
- **Defeitos esperados e guias do Raspberry Pi:** consulte [`docs/EDGE_CASES.md`](./docs/EDGE_CASES.md) e [`docs/ops/raspberry-setup.md`](./docs/ops/raspberry-setup.md).

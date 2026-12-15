# Seal Print Hub

Projeto independente de **Thiago Uchoa Gomes** para gerenciar impressoras 3D a partir de um **Raspberry Pi 4**. A mesma base de código suporta a instalação independente (**Seal Print Hub**, padrão) e a instalação institucional planejada para uso no LAPIN (**LAPIN Print Hub**, via `PRINT_HUB_BRAND=lapin`). O projeto não tem vínculo oficial com o laboratório ou com a Universidade de Fortaleza.

Permite escolher a impressora, validar e enviar arquivos `.gcode`, confirmar visualmente que a mesa está livre pela câmera e acompanhar impressões de qualquer lugar (via **Tailscale** / **Tailscale Funnel**), combinando impressoras em rede (Klipper/Moonraker) e impressoras USB sem internet (Marlin).

[Conheça os recursos do Print Hub](./docs/FEATURES.md) por tela, veja o que cada perfil pode fazer e descubra o que dá para configurar na instalação.

## Impressoras suportadas

- **Rede (Klipper / Moonraker):** Creality K1 Max (e qualquer impressora com API Moonraker na porta `7125`).
- **USB Serial (Marlin):** Creality Ender-3 V2 e futuras impressoras Marlin conectadas por cabo USB ao Raspberry Pi (sem precisar instalar OctoPrint).
- **Modo Simulado (Desenvolvimento):** `MockPrinterAdapter` simula uma K1 Max e uma Ender-3 V2 no próprio computador, permitindo desenvolver e testar sem estar no laboratório.

## Arquitetura em resumo

O sistema roda em **dois serviços `systemd` independentes** no Raspberry Pi 4 para que atualizações da interface web ou da API nunca interrompam uma impressão USB em andamento:

- **`apps/hub` (`lapin-hub`):** API Fastify + interface web React + banco `node:sqlite` (WAL) + autenticação + trava de "mesa livre" + proxy autenticado de câmeras + `MoonrakerAdapter`.
- **`apps/serial-daemon` (`lapin-serial-daemon`):** processo isolado dono exclusivo das portas USB `/dev/serial/by-path/*`, implementando o protocolo serial Marlin (numeração `N`, checksum XOR, `Resend`, auto-report `M155`, watchdog `busy` e macro de cancelamento seguro).
- **`packages/shared`:** contratos TypeScript, schemas Zod e códigos de erro compartilhados.
- **`packages/gcode`:** parser e validador de `.gcode` em streaming (não carrega arquivos grandes na RAM do Pi).
- **`apps/web`:** interface web responsiva em português do Brasil.

## Perfis por instalação (`PRINT_HUB_BRAND`)

A identidade visual é escolhida na compilação do front-end e lida na inicialização do Hub por meio da variável `PRINT_HUB_BRAND`:

- **`PRINT_HUB_BRAND=seal` (ou variável ausente):** compila e inicia o **Seal Print Hub**, sem logotipos, favicon ou textos institucionais do LAPIN/UNIFOR.
- **`PRINT_HUB_BRAND=lapin`:** compila e inicia o **LAPIN Print Hub**, preservando logo, favicon, textos e amarelo institucional.
- **Precedência e validação:** o valor definido no ambiente do processo prevalece sobre o arquivo `.env` na raiz. Valores vazios ou desconhecidos interrompem a compilação e o deploy antes de substituir o pacote válido anterior.
- **Atualização da instalação do laboratório:** antes da primeira atualização ou recompilação no Raspberry Pi do LAPIN, defina `PRINT_HUB_BRAND=lapin` em `/opt/lapin-print-hub/.env`.
- **Troca e reversão:** para alternar ou reverter o perfil, ajuste `PRINT_HUB_BRAND` no `.env` (ou no ambiente do processo), execute `npm run build` e reinicie o Hub (`npm start` localmente ou `./scripts/deploy-pi.sh` no Pi). Usuários, impressoras, histórico e fila já gravados no SQLite permanecem intactos; apenas os valores padrão de instalações novas mudam conforme o perfil.

## Requisitos para desenvolvimento

- **Node.js 24 LTS** (inclui `node:sqlite`, `node:test` e `node:crypto.scrypt` nativos)
- **npm 10+**

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Documentação

- [AGENTS.md](./AGENTS.md) — guia de organização, comandos e regras invioláveis do repositório
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — arquitetura detalhada, fluxos e máquina de estados
- [docs/PHASES.md](./docs/PHASES.md) — roadmap fechado por fases (Fase 0 a Fase 9)
- [docs/EDGE_CASES.md](./docs/EDGE_CASES.md) — defeitos esperados e mitigações
- [docs/STATUS.md](./docs/STATUS.md) — estado atual e decisões ativas
- [docs/GOTCHAS.md](./docs/GOTCHAS.md) — armadilhas conhecidas de hardware, rede e protocolos
- [docs/ops/raspberry-setup.md](./docs/ops/raspberry-setup.md) — guia passo a passo do Raspberry Pi 4 no LAPIN
- [docs/ops/deploy.md](./docs/ops/deploy.md) — como atualizar o Hub sem derrubar impressões

## Licença

[MIT](./LICENSE) · Copyright (c) 2026 Thiago Uchoa Gomes

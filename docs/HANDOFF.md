# Handoff: Pre-Pi Readiness Roadmap (LAPIN Print Hub)

> **Registro histórico de 07/12/2026.** Não descreve a `main` de hoje, e os próximos passos abaixo são daquela data. Para o estado atual, veja o [STATUS](./STATUS.md).

Updated: 2026-12-07
Branch: `main`

---

## Estado Atual na `main`

Todo o núcleo offline das Fases 0 a 4, a preparação pré-Pi e os **Lotes 1 a 5** de correção estrutural ([`docs/ops/plano-correcao-pre-pi.md`](./ops/plano-correcao-pre-pi.md) e [`docs/ops/prevencao-de-falhas.md`](./ops/prevencao-de-falhas.md)) estão implementados na `main`:

- **Base e branding `LAPIN`:** workspaces `@lapin/shared`, `@lapin/gcode`, `@lapin/serial-daemon`, `@lapin/hub` e `@lapin/web`, env vars `LAPIN_*`, cookie `lapin_session`, banco `./data/lapin-hub.db`, udev `/dev/lapin-*` e SPA v3.1 (UNIFOR + LAPIN) com gestão de perfil, avatar e hierarquia `master_admin` / `admin` / `member`.
- **Lote 1 (`@lapin/gcode`):** gramática estrita fail-closed de comandos, bloqueio de bypass `strtof`/notação científica e comandos perigosos adicionais (`G53..G59`, `M301`, `M304`, `M149`, `M0/M1/M25/M125/M600`), liberação segura de `M141` (`0..70 C`) para K1 Max, Golden Corpus em `packages/gcode/test/fixtures/real/` e suíte de fuzzing.
- **Lote 2 (`@lapin/serial-daemon`):** limite de 96 bytes compatível com Marlin 2.x, filtro de `EXCLUDE_OBJECT_*`, Z-lift seguro quando sem homing (`liftZ = 0`), timeouts explícitos em write/drain de cancelamento e failsafe, compensação de `ok` tardio pós-`Resend`, restauração de `bedTarget` após `HOTEND_IDLE_TIMEOUT` e `FakeMarlin` adversarial.
- **Lote 3 (`@lapin/hub`, Moonraker e trava de mesa):** trava de mesa fail-closed (impressão externa em `paused`/término, corrida na confirmação, recusa remota em `offline`, reset em mudança de `connectionConfig`, salto negativo de relógio NTP e revogação no boot sem job ativo), `resetError()` em `MoonrakerAdapter`, reconciliação estrita em `lapin/<safeFilename>`, timeouts dedicados de controle, transição `offline` no `MarlinIpcAdapter` e suíte de contrato compartilhado (`adapter-contract.test.ts`).
- **Lote 4 (`@lapin/hub`, segurança web e armazenamento):** slot de concorrência + rate limit por usuário antes de I/O na câmera, normalização de portas padrão `:443`/`:80` no guard CSRF, bloqueio ampliado de bypasses IPv6 no SSRF, `seedMockPrinters=false` por padrão em produção e contabilidade pessimista de espaço em disco + limpeza de miniaturas órfãs.
- **Lote 5 (`deploy/`, `scripts/`, CI e ops):**
  - `deploy/systemd/lapin-print-hub.tmpfiles.conf` criando `/opt/lapin-print-hub/data`, `/opt/lapin-print-hub/data/gcodes` e `/run/lapin-serial-daemon` (`0750 histuan histuan`) no boot antes dos serviços, com `ReadWritePaths` obrigatório sem prefixo `-` e `Environment=LAPIN_HUB_HOST=127.0.0.1` + `Environment=LAPIN_SEED_MOCK_PRINTERS=false` antes de `EnvironmentFile=` em `deploy/systemd/lapin-hub.service`.
  - Isolamento de `eth0` padronizado em `.env.example`, `docs/ops/lab-bench-checklist.md` e `docs/ops/raspberry-setup.md` (`LAPIN_HUB_HOST=127.0.0.1` + `sudo tailscale serve --bg 3000`, ou regra explícita de firewall `ufw` na `tailscale0`).
  - `scripts/deploy-pi.sh` resiliente: tolera `lapin-serial-daemon.service` parado (`MainPID=0` e `ActiveState=inactive|failed`), grava `.deploy-last-good` antes do pull, compila `@lapin/web` em staging com troca atômica de `apps/web/dist` (sem skew em `409`), cria backup consistente do SQLite antes de novas migrações e suporta `--rollback` preservando impressões USB ativas.
  - `scripts/pi-preflight.sh` para verificação objetiva no Raspberry Pi 4 (permissões `600` do `.env`, escrita real em `data/` e `data/gcodes/`, grupos `dialout`/`video`, serviços `systemd`, socket IPC, `/api/health` e auditoria `ss -tlnp`) e passo `shellcheck` em `.github/workflows/ci.yml`.

---

## Próximos Passos Antes do Dia do Raspberry Pi

1. **Etapa 0 (`O3` e `O4`) e Lote 6 (`@lapin/web`):**
   - Auditar coerência fim a fim (`O3`) e edge cases da SPA (`O4`), expor a ação segura de `POST /api/printers/:id/reset` na `PrinterDetailPage` com confirmação em português e validar no navegador real em `1440x900`, `1024x768`, `390x844` e `320x568`.
2. **Portão Final Pré-Bancada:**
   - Remover a worktree antiga (`.worktrees/hunt-c3`), rodar `npm run check` completo no PowerShell (fora de sandbox), validar 3 arquivos `.gcode` reais do LAPIN (Rodada `R0`) e fazer a revisão final do diff consolidado dos 6 lotes.
3. **Dia do Raspberry Pi (Fases 5, 6 física, 7 e 8 no laboratório):**
   - Seguir [`docs/ops/lab-bench-checklist.md`](./ops/lab-bench-checklist.md) na ordem: SSH + Node 24 + `tmpfiles.d` + systemd -> `./scripts/pi-preflight.sh` -> Hotspot `wlan0` + Tailscale Serve -> K1 Max (`1.3.3.5` + Moonraker) -> Ender-3 V2 (pino `+5 V` isolado + teste a frio + zero-downtime) -> `uStreamer` em `127.0.0.1` -> auditoria final antes de eventual Funnel.

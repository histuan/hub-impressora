# Handoff: Offline Pre-Pi Roadmap (LAPIN Print Hub)

Updated: 2026-12-06  
Base state: `main` at `0099608` + full codebase rename to `LAPIN` (`@lapin/*` workspaces, `LAPIN_*` env vars, `lapin_session` cookie, `./data/lapin-hub.db`, `/dev/lapin-*` udev paths, `lapin-hub`/`lapin-serial-daemon`/`lapin-ustreamer@` units, **63/63 tests passing**, **0 npm audit vulnerabilities**).

---

## Ficha 1 (Concluída): Padronização Completa para `LAPIN`

- **Status:** Concluída. Todos os pacotes (`@lapin/*`, `lapin-print-hub`), variáveis de ambiente (`LAPIN_*`), cookie (`lapin_session`), banco padrão (`./data/lapin-hub.db`), contrato udev (`/dev/lapin-*` e `deploy/udev/99-lapin-printers.rules.example`), serviços `systemd` (`lapin-hub`, `lapin-serial-daemon`, `lapin-ustreamer@`), nomes de seed, testes e documentação ativa foram padronizados para `LAPIN` com `npm run check` passando integralmente.

---

## Sequência Planejada (Trabalho Offline no PC Antes do Dia do Pi)

O acesso físico ao Raspberry Pi 4 será breve, então o plano acordado é adiantar 100% do código e dos scripts que podem ser testados no PC antes da sessão de laboratório:

1. **Fase 4 (`v0.5.0`), Isolated Marlin Serial Daemon (Próxima Ficha):**
   - Implementar `apps/serial-daemon` (`protocol.ts`, `state-machine.ts`, `safety-macros.ts`, `ipc-server.ts`) + `MarlinIpcAdapter` em `apps/hub` (já usando `@lapin/*`, `LAPIN_*` e `/dev/lapin-*`).
   - Seguir todos os invariantes de segurança e falhas da Fase 4 em `docs/PHASES.md` + testes com porta serial simulada e falhas injetadas (`Resend`, `busy`, unplug/EIO, IPC não autenticado, recusa de shutdown com job ativo, reconexão do Hub) + revisão cruzada com Claude (`revisao-claude`) + `npm run check`.
2. **Fase 4.5 (Offline Pre-Pi: código da Fase 6 + pacote de deploy das Fases 5/7/8):**
   - Implementar `MoonrakerAdapter` completo em `apps/hub` com testes automatizados contra servidor HTTP/WS Moonraker simulado (upload streaming SHA-256, checagem de 8 GB livres, WS `printer.objects.subscribe` com backoff, detecção de impressão externa marcando mesa `occupied`, proxy de câmera, timeouts/limites).
   - Preparar os arquivos prontos de produção no repo (LF garantido por `.gitattributes`): `deploy/systemd/lapin-hub.service`, `deploy/systemd/lapin-serial-daemon.service`, `deploy/systemd/lapin-ustreamer@.service`, `deploy/udev/99-lapin-printers.rules`, `scripts/deploy-pi.sh` (com trava fail-closed contra restart do `serial-daemon` durante impressão USB ativa) e um checklist enxuto de bancada em `docs/ops/`.
3. **Dia do Raspberry Pi (Fases 5, 6 física, 7 e 8 no laboratório):**
   - Executar o checklist de bancada: SSH + Node 24 + Hotspot `wlan0` + validação de Tailscale na tomada do LAPIN -> K1 Max root/Moonraker -> Ender-3 V2 com cabo `+5 V` isolado + teste a frio + teste de zero-downtime -> `uStreamer` em `127.0.0.1` -> auditoria final de segurança antes de expor Funnel.

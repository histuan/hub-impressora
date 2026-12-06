# Handoff: LAPAM -> LAPIN Code Rename & Offline Pre-Pi Roadmap

Updated: 2026-12-06  
Base state: `main` at `5711f7a` + post-audit hardening (`printBounds`, `#FFCC3D` unified tokens, Phase 3 security/fidelity fixes, **63/63 tests passing**, **0 npm audit vulnerabilities**).

> Before starting this handoff, confirm `git status` is clean (the post-audit hardening commit above `5711f7a` should already be committed on `main`; if uncommitted changes remain, ask before mixing scopes).

---

## Ficha 1 (Immediate Next Task): Full Code Rename `LAPAM` -> `LAPIN`

- **Objetivo:** Padronizar 100% do código, pacotes, variáveis de ambiente, cookies, caminhos Linux/udev, unidades `systemd`, nomes de seed e documentação de `LAPAM`/`lapam` para `LAPIN`/`lapin` antes de implementar o `serial-daemon` (Fase 4) e provisionar o Raspberry Pi (Fase 5).
- **Saída esperada:** Um commit/PR isolado e limpo contendo apenas o rename (zero mudança de comportamento), com `npm run check` passando integralmente e zero sobras não intencionais de `lapam`.
- **O que ler primeiro:**
  1. `AGENTS.md`
  2. `docs/STATUS.md`
  3. Este arquivo (`docs/HANDOFF.md`)
- **Escopo completo a mapear via busca (`Select-String` / `rg -i lapam`):**
  - **Workspaces e pacotes:** `package.json` raiz (`lapam-print-hub` -> `lapin-print-hub`), todos os `packages/*/package.json` e `apps/*/package.json` (`@lapam/*` -> `@lapin/*`), todos os imports `@lapam/*` em `src/` e `test/`, e regeneração limpa de `package-lock.json` (`npm install`).
  - **Variáveis de ambiente e config:** `.env.example`, `apps/hub/src/config.ts`, `apps/hub/test/**`, `README.md`, `docs/**` (`LAPAM_*` -> `LAPIN_*`, incluindo `LAPIN_HUB_PORT`, `LAPIN_HUB_HOST`, `LAPIN_DB_PATH`, `LAPIN_GCODE_DIR`, `LAPIN_ADMIN_USERNAME`, `LAPIN_ADMIN_PASSWORD`, `LAPIN_ADMIN_DISPLAY_NAME`, `LAPIN_COOKIE_SECURE`, `LAPIN_WEB_DIST_DIR`, etc.).
  - **Runtime / Banco / Cookie / Seed:**
    - Cookie de sessão: `lapam_session` -> `lapin_session` (`apps/hub/src/auth/session.ts` + testes).
    - Caminho padrão do banco: `./data/lapam-hub.db` -> `./data/lapin-hub.db` (`apps/hub/src/config.ts` + `.env.example`).
    - Seed padrão: `"Administrador LAPAM"` -> `"Administrador LAPIN"`, `"LAPAM K1 Max (Simulada)"` -> `"LAPIN K1 Max (Simulada)"`, `"LAPAM Ender-3 V2 (Simulada)"` -> `"LAPIN Ender-3 V2 (Simulada)"`.
  - **Contratos Linux / Hardware / Ops:**
    - Symlinks udev permitidos em `packages/shared/src/types/printer.ts` e testes: `/dev/lapam-` -> `/dev/lapin-` (e `99-lapam-printers.rules` -> `99-lapin-printers.rules` nas docs).
    - Serviços `systemd`: `lapam-hub` -> `lapin-hub`, `lapam-serial-daemon` -> `lapin-serial-daemon`, `lapam-ustreamer@` -> `lapin-ustreamer@` em `AGENTS.md`, `docs/PHASES.md`, `docs/ARCHITECTURE.md`, `docs/ops/*`, `README.md`.
  - **Testes e temporários:** prefixos `lapam-` em `mkdtempSync`, boundaries de multipart em testes, etc.
- **Pode mexer / Não pode mexer:**
  - **Pode mexer:** todos os arquivos de código, config, testes, CI e documentação ativa (`AGENTS.md`, `README.md`, `docs/`).
  - **Não mexer:** lógica de negócio, regras de segurança, layout visual, nem entradas históricas já lançadas em `CHANGELOG.md` (adicione uma entrada nova em `## [Unreleased]` registrando o rename e a quebra de nome das variáveis de ambiente `LAPAM_*` -> `LAPIN_*`).
  - **Atenção no Windows:** rode `npm run clean` antes de `npm install` e `npm run check` para não sobrar `.js`/`.d.ts` antigos em `dist/` referenciando `@lapam/*`.
  - **Atenção ao ambiente local do usuário:** lembre no relatório final de atualizar o `.env` local (não rastreado no git) trocando `LAPAM_*` por `LAPIN_*` e avisar caso exista um banco local antigo em `./data/lapam-hub.db`.
- **Pronto significa:**
  1. Busca case-insensitive por `lapam` no repositório inteiro retorna **0 ocorrências** fora de notas históricas em `CHANGELOG.md` (e eventual histórico arquivado de design, se preservado de propósito).
  2. `npm run clean`, `npm install`, `npm run check` (`typecheck` + `build` + `test` + `npm audit --audit-level=moderate`) passam 100% (63/63 testes, 0 vulnerabilidades).
  3. `docs/STATUS.md` e `CHANGELOG.md` atualizados refletindo `@lapin/*` e `LAPIN_*`.
  4. Comando pronto de commit (Conventional Commits em inglês, sem trailers de IA) entregue ao usuário.

---

## Sequência Planejada Após o Rename (Trabalho Offline no PC Antes do Dia do Pi)

O acesso físico ao Raspberry Pi 4 será breve, então o plano acordado é adiantar 100% do código e dos scripts que podem ser testados no PC antes da sessão de laboratório:

1. **Fase 4 (`v0.5.0`), Isolated Marlin Serial Daemon:**
   - Implementar `apps/serial-daemon` (`protocol.ts`, `state-machine.ts`, `safety-macros.ts`, `ipc-server.ts`) + `MarlinIpcAdapter` em `apps/hub` (já usando `@lapin/*`, `LAPIN_*` e `/dev/lapin-*`).
   - Seguir todos os invariantes de segurança e falhas da Fase 4 em `docs/PHASES.md` + testes com porta serial simulada e falhas injetadas (`Resend`, `busy`, unplug/EIO, IPC não autenticado, recusa de shutdown com job ativo, reconexão do Hub) + revisão cruzada com Claude (`revisao-claude`) + `npm run check`.
2. **Fase 4.5 (Offline Pre-Pi: código da Fase 6 + pacote de deploy das Fases 5/7/8):**
   - Implementar `MoonrakerAdapter` completo em `apps/hub` com testes automatizados contra servidor HTTP/WS Moonraker simulado (upload streaming SHA-256, checagem de 8 GB livres, WS `printer.objects.subscribe` com backoff, detecção de impressão externa marcando mesa `occupied`, proxy de câmera, timeouts/limites).
   - Preparar os arquivos prontos de produção no repo (LF garantido por `.gitattributes`): `deploy/systemd/lapin-hub.service`, `deploy/systemd/lapin-serial-daemon.service`, `deploy/systemd/lapin-ustreamer@.service`, `deploy/udev/99-lapin-printers.rules`, `scripts/deploy-pi.sh` (com trava fail-closed contra restart do `serial-daemon` durante impressão USB ativa) e um checklist enxuto de bancada em `docs/ops/`.
3. **Dia do Raspberry Pi (Fases 5, 6 física, 7 e 8 no laboratório):**
   - Executar o checklist de bancada: SSH + Node 24 + Hotspot `wlan0` + validação de Tailscale na tomada do LAPIN -> K1 Max root/Moonraker -> Ender-3 V2 com cabo `+5 V` isolado + teste a frio + teste de zero-downtime -> `uStreamer` em `127.0.0.1` -> auditoria final de segurança antes de expor Funnel.

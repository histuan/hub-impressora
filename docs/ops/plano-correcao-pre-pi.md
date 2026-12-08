# Plano Fatiado de Correção Pré-Raspberry Pi (LAPIN Print Hub)

Plano de execução para fechar os **24 achados confirmados** das rodadas `C1`, `C2` e `C3` do Gemini 4 Carbon, as **3 lacunas operacionais** já identificadas na preparação e as duas áreas ainda não auditadas (`O3` coerência fim a fim e `O4` SPA `apps/web`), estruturado para funcionar **sem depender de cota do Claude Opus** neste momento.

Regra central deste plano (conforme [`prevencao-de-falhas.md`](./prevencao-de-falhas.md)): **nunca agrupar tudo em um megacommit**. Cada lote abaixo gera **1 commit atômico, testado e reversível com `git revert`**, trazendo junto a contramedida estrutural que impede a volta da classe inteira de bug.

---

## Etapa 0: Cobrir as 2 áreas ainda não auditadas (`O3` e `O4`)

Como as rodadas `C1`, `C2` e `C3` já cobriram profundamente backend, parser, serial-daemon, Moonraker e deploy, faltam apenas os dois pontos que o Carbon ainda não inspecionou:

- **`O3` (coerência fim a fim):** cruzar contratos entre `Hub <-> Serial Daemon <-> Moonraker <-> UI <-> lab-bench-checklist.md`.
- **`O4` (SPA `apps/web`):** clique duplo síncrono, desmontagem/limpeza de estado em logout/`401`/`4402`/troca de impressora, exibição de erros `502`/reset de erro na tela e validação de `PrinterFormModal` para cadastro real da K1 Max e Ender-3 V2.

**Execução sem cota do Opus:** rodar `O3` e `O4` em 2 sessões limpas do **Gemini 4 Carbon** (ou Neon em esforço alto), já que ambas são auditorias lógicas/funcionais e não alterações visuais/estéticas. Os achados reais entram no **Lote 6** abaixo.

---

## Lotes atômicos de correção (1 lote = 1 commit reversível)

### Lote 1: `fix(gcode): enforce strict command grammar, block Marlin strtof bypass, and allow K1 Max M141`

**Itens fechados:** `C1-1` (P0), `C1-2` (P0), `C1-4` (P1), `C1-9` parte G-code (P2).

**Escopo:** `packages/gcode/src/*` e `packages/gcode/test/*`.

**Mudanças:**
1. Rejeitar como comando perigoso (`MALFORMED_GCODE_COMMAND`) qualquer linha não-comentário que, após remover prefixo `N<digits>` válido, não comece por `[A-Za-z_]` ou `/` (block-delete).
2. Manter bloqueio de `baseCmd` em `DANGEROUS_STANDARD_COMMANDS`, mas não aplicar mutações cinemáticas (`G90`, `G91`, `G92`, `G28`, `M82`, `M83`) para subcódigos decimais inesperados (rejeitar subcódigos decimais inválidos).
3. Adicionar `G53..G59`, `M301`, `M304`, `M149`, `M0`, `M1`, `M25`, `M125`, `M600` em `DANGEROUS_STANDARD_COMMANDS`.
4. Detectar e rejeitar notação científica colada em parâmetros numéricos (`[0-9.][eE][+-]?\d`) como `MALFORMED_GCODE_NUMBER`.
5. Ajustar `handleChamberTempCommand`: permitir `M141` com `0 <= S <= 70` (e sem `R > 70`), mantendo bloqueio para `M141 > 70 °C`, `M191 > 0 °C` e `SET_HEATER_TEMPERATURE` em aquecedores desconhecidos.
6. **Defesa estrutural:** criar `packages/gcode/test/fixtures/real/` (Golden Corpus com perfis reais da K1 Max e Ender-3 V2) + suíte de fuzzing/propriedades cobrindo sintaxe malformada.

**Critério de pronto:**
- Novos testes reproduzem `.M109 S500`, `#G1 X999`, `1 M112`, `G90.9`, `G92.9`, `G53 G1 X999`, `M109 S4e2`, `G1 X3e2`, `M149 K`, `M600` (todos bloqueados) e `M141 S35`/`S60` na K1 Max (aprovados).
- `npm test --workspace @lapin/gcode` 100% verde.

---

### Lote 2: `fix(serial-daemon): enforce Marlin 96B line cap, unhomed Z-lift, write timeouts, and bedTarget resume`

**Itens fechados:** `C1-2` defesa em profundidade (P0), `C1-5` (P1), `C1-6` (P1), `C1-7` (P1), `C1-8` (P2), `C1-9` parte daemon (P2).
*(Nota: `C1-3` foi removido após verificação em `Marlin/src/gcode/gcode.h`, onde `G90` executa `set_relative_mode(false)` -> `axis_relative = 0`; manter `G90` zerando `relativeExtrusion` e validar no teste a frio da Ender-3 V2.)*

**Escopo:** `apps/serial-daemon/src/*` e `apps/serial-daemon/test/*`.

**Mudanças:**
1. Em `protocol.ts`: rejeitar expoente científico colado nos argumentos (defesa em profundidade), ignorar `EXCLUDE_OBJECT_(DEFINE|START|END)` (`return null`), truncar texto de `M117` em ~70 bytes UTF-8 e limitar comandos Marlin numerados a `<= 82` bytes (garantindo que o frame completo `N<line> <cmd>*<cs>` caiba no `MAX_CMD_SIZE = 96` do Marlin 2.x).
2. Em `safety-macros.ts`: quando `motion !== undefined && !motion.homedZ && motion.lastZ === null`, definir `liftZ = 0` em `buildSafeCancelMacro` e `buildSafePauseMacro`.
3. Em `serial-transport.ts` e `state-machine.ts`: aplicar timeout explícito aos writes/drains brutos de `cancel()` (`M108\n`) e failsafe (`M104 S0`/`M140 S0`/`M106 S0`), fechando o transporte via `closeTransportQuietly()` se expirar.
4. Em `state-machine.ts`: adicionar `ignoreNextBareOkCount` quando `resendFlushTimer` expirar sem `ok` trailing (limpo em `M110`/reset), evitando deslocamento de lockstep em +1 comando.
5. Em `state-machine.ts` / `safety-macros.ts` / `ipc-server.ts`: salvar e restaurar `bedTarget` após `HOTEND_IDLE_TIMEOUT` no `resume()`, e aplicar `req.setTimeout(240_000)` / `res.setTimeout(240_000)` na rota `POST /pause`.
6. **Defesa estrutural:** endurecer o `FakeMarlin` nos testes para truncar comandos > 95 bytes como o Marlin 2.x real, simular stall de `write/drain` e simular `HOTEND_IDLE_TIMEOUT` zerando mesa e bico.

**Critério de pronto:**
- Testes novos provam todos os 6 cenários (incluindo job OrcaSlicer com `EXCLUDE_OBJECT_DEFINE` + pause/resume, `HOTEND_IDLE_TIMEOUT` zerando mesa+bico, unhomed Z-lift, ok tardio após Resend e stall de `transport.write()` em `cancel()`).
- `npm test --workspace @lapin/serial-daemon` 100% verde.

---

### Lote 3: `fix(hub): harden Moonraker/bed-state safety invariants, error reset, and startup reconciliation`

**Itens fechados:** `C3-1` (P0), `C3-2` (P1), `C3-3` (P1), `C3-4` (P1), `C3-5` (P1), `C3-6` (P1), `C3-7` (P1), `C3-9` (P2).

**Escopo:** `apps/hub/src/adapters/*`, `apps/hub/src/core/bed-state.ts`, `apps/hub/src/services/print.service.ts`, `apps/hub/src/services/printer.service.ts` e `apps/hub/test/*`.

**Mudanças:**
1. **Trava de mesa fail-closed (`C3-1`, `C3-6`, `C3-7`):**
   - `MoonrakerAdapter`: tratar `reportedRawState === "paused"` (sem job ativo do Hub) como impressão externa; resetar `this.externalPrintActive = false` em `handleWebSocketDisconnected`; emitir `onExternalPrintDetected` quando uma impressão externa transicionar para `complete`/`cancelled`/`error`.
   - `PrinterService.confirmBedClear`: registrar um contador monotônico de eventos externos antes de `assertNotPrintingOrBusy` e abortar com `409 PRINTER_BUSY` na transação se houver evento externo concorrente ou mudança de estado ativo; recusar confirmação remota (`mode: "remote_camera"`) quando `status.state === "offline"`.
   - `PrinterService.updatePrinter`: resetar `bedState` para `unknown` (emitindo `printer.bed_state`) sempre que `connectionConfig` alterar o destino físico (`type`, `baseUrl`, `devicePath` ou `daemonUrl`).
   - `bed-state.ts`: retornar `BED_CONFIRMATION_EXPIRED` também quando `confirmedAtMs - nowMs > 60_000` (salto negativo de relógio NTP no Pi 4 sem RTC).
   - `PrintService.reconcileInterruptedJobsOnStartup`: mover impressoras sem job ativo de `clear_confirmed` para `unknown` no boot do Hub.
2. **Resiliência K1 Max / Moonraker (`C3-2`, `C3-3`, `C3-4`, `C3-5`):**
   - `reconcileInterruptedJobsOnStartup` + `attachActiveJob`: validar `status.currentFilename` exato em `lapin/<safeFilename>` (não aceitar arquivos fora de `lapin/`) e não setar `hubJobConfirmedPrinting = true` antes de conferir o snapshot do Moonraker.
   - Implementar `resetError()` em `MoonrakerAdapter` (`POST /printer/firmware_restart` se Klippy em `shutdown`, ou `POST /printer/gcode/script` com `SDCARD_RESET_FILE` se `rawPrintState === "error"`).
   - Manter `wsKeepaliveTimer` ativo enquanto `this.ws` estiver aberto (mesmo com `wsSubscribed === false`), limpar `activeHubFilename = null` em `notify_klippy_shutdown` e preservar `state = "error"` enquanto Klippy permanecer em shutdown.
   - Em `applyStatusPatch`: processar `complete`/`error`/`cancelled`/`standby` mesmo com `startingHubJob === true` quando `hubJobConfirmedPrinting === true` ou `patch.filename` casar com `activeHubFilename`.
   - Timeouts dedicados para controle Moonraker (`60_000 ms` em `pause`/`cancel`, `210_000 ms` em `resume`) e sincronização de `paused <-> printing` no SQLite via callbacks.
3. **Marlin IPC e edição (`C3-9`):**
   - Em `updatePrinter`, chamar `unregisterMarlinPrinterBestEffort` também quando `devicePath` ou `baudRate` mudarem.
   - Em `MarlinIpcAdapter.handleDisconnected`, transicionar `lastStatus.state` para `"offline"` e emitir `onStatusChange`.
4. **Defesa estrutural:** criar suíte de contrato compartilhado (`apps/hub/test/adapters/adapter-contract.test.ts`) validando os mesmos invariantes em `Mock`, `Moonraker` e `Marlin`, mais testes de caos multi-etapa (sequências de 4 eventos em cadeia).

**Critério de pronto:**
- Testes reproduzem os 3 caminhos do `C3-1`, boot com troca de arquivo na tela da K1 Max, `resetError()` no Moonraker, erro imediato de `START_PRINT` durante upload, timeout longo de `resume`, troca de `connectionConfig` e recuo de relógio NTP.
- `npm test --workspace @lapin/hub` 100% verde.

---

### Lote 4: `fix(hub): harden camera concurrency/rate-limit, CSRF host ports, IPv6 SSRF, and disk accounting`

**Itens fechados:** `C2-2` (P1), `C2-3` (P2), `C2-4` (P2), `C2-6` (P2), `C3-8` (P2).

**Escopo:** `apps/hub/src/services/camera-proxy.service.ts`, `apps/hub/src/routes/cameras.routes.ts`, `apps/hub/src/auth/security-guards.ts`, `apps/hub/src/core/upstream-network.ts`, `apps/hub/src/config.ts`, `apps/hub/src/storage/gcode-store.ts`, `apps/hub/src/services/print.service.ts` e testes em `apps/hub/test/`.

**Mudanças:**
1. Em `CameraProxyService.getSnapshot`: adquirir `acquireStreamSlot(printerId)` **antes** de `adapter.getCameraSource()` e `validateCameraUpstreamUrl()` (protegido em `try/finally`), e adicionar `rateLimit` por usuário em `cameras.routes.ts`.
2. Em `security-guards.ts`: normalizar `expectedHost` via `new URL` para remover `:443` em HTTPS e `:80` em HTTP (rejeitando hosts inválidos com `403`).
3. Em `upstream-network.ts`: remover `%zone`, canonizar IPv6 válido via `new URL` e bloquear `2002::/16`, `2001::/32`, `100::/64` e `::/96` (mantendo `::1` apenas quando `allowLoopback === true`).
4. Em `config.ts`: mudar default de `seedMockPrinters` para `false` quando `NODE_ENV === "production"`.
5. Em `gcode-store.ts` e `print.service.ts`: contabilizar uploads concorrentes ativos no cálculo de `assertSufficientLocalDiskSpace()` (`activeUploads * maxUploadBytes + MIN_LOCAL_HEADROOM_BYTES`) e salvar miniatura somente após validação/dedup (ou apagar `thumbs/<sha>.png` em `cleanupOrphanFile` quando não houver referência no banco).

**Critério de pronto:**
- Testes provam proteção do threadpool sob rajada de snapshots, `Host: ...:443`, bypasses IPv6 (`2002::`, `::169.254.169.254`, `::1%lo`, `0::ffff:...`), `seedMockPrinters=false` em produção, 4 uploads concorrentes no limite de disco e zero PNG órfão em upload rejeitado `422`.
- `npm test --workspace @lapin/hub` 100% verde.

---

### Lote 5: `fix(ops,ci): fix systemd EROFS, isolate eth0 bind, add deploy rollback, and harden Linux CI`

**Itens fechados:** `C2-1` (P1), `C2-5` (P2), `C2-6` unit systemd (P2), exposição de `eth0` (pré-levantado), atualização de `docs/HANDOFF.md` e melhorias de CI/rollback.

**Escopo:** `deploy/systemd/*`, `scripts/deploy-pi.sh`, `scripts/pi-preflight.sh` (novo), `.env.example`, `.github/workflows/ci.yml`, `docs/ops/lab-bench-checklist.md`, `docs/ops/raspberry-setup.md`, `docs/HANDOFF.md` e `apps/hub/test/ops/deploy-artifacts.test.ts`.

**Mudanças:**
1. **Corrigir `C2-1` sem a armadilha do `ExecStartPre=+`:**
   - Adicionar `deploy/systemd/lapin-print-hub.tmpfiles.conf` criando `/opt/lapin-print-hub/data` (`0750 histuan histuan`), `/opt/lapin-print-hub/data/gcodes` (`0750 histuan histuan`) e `/run/lapin-serial-daemon` (`0750 histuan histuan`) no boot antes dos serviços;
   - Em `lapin-hub.service`: adicionar `Environment=LAPIN_SEED_MOCK_PRINTERS=false` antes de `EnvironmentFile=`, usar `ReadWritePaths=/opt/lapin-print-hub/data /run/lapin-serial-daemon -/var/log/lapin-print-hub`, e documentar `systemd-tmpfiles --create` no cabeçalho da unit e em `lab-bench-checklist.md`.
2. **Isolamento de rede `eth0`:**
   - Documentar e padronizar `LAPIN_HUB_HOST=127.0.0.1` no `lab-bench-checklist.md` e `raspberry-setup.md` com `tailscale serve --bg 3000` (HTTPS automático privado na tailnet, sem expor porta `3000` na LAN `eth0` da UNIFOR) ou regra explícita de firewall caso use acesso direto.
3. **`deploy-pi.sh` resiliente e com rollback barato (`C2-5` + prevenção Classe 6):**
   - Checar `systemctl show -p ActiveState -p MainPID "$SERIAL_SERVICE"`: se `MainPID=0` e `ActiveState` for `inactive` ou `failed`, permitir o deploy sem exigir `ipc.sock` vivo (subindo o daemon apenas se `--restart-serial-daemon` foi pedido).
   - Salvar `PREV_HEAD` em `.deploy-last-good` antes do `git pull`, compilar `apps/web` com troca atômica de `dist` (sem skew se `/v1/shutdown` retornar `409`), e suportar `--rollback` para voltar `lapin-hub.service` ao commit anterior sem tocar no `lapin-serial-daemon.service` se houver job USB ativo.
4. **Script de pré-voo e CI Linux:**
   - Criar `scripts/pi-preflight.sh` (verifica escrita em `data/`, conexão no socket IPC, `ss -tlnp`, permissões `600` do `.env`, grupos `dialout`/`video` e `/api/health`).
   - Adicionar passo `shellcheck scripts/deploy-pi.sh scripts/pi-preflight.sh` em `.github/workflows/ci.yml`.
   - Atualizar `docs/HANDOFF.md` refletindo o estado atual da `main`.

**Critério de pronto:**
- `apps/hub/test/ops/deploy-artifacts.test.ts` (com `bash` no PowerShell/CI Linux) passa integralmente cobrindo LF, units hardened, daemon parado, fail-closed com job ativo e rollback.

---

### Lote 6: `fix(web): expose printer error reset in UI and close O3/O4 findings`

**Escopo:** `apps/web/src/*` e `apps/web/test/*`.

**Mudanças:**
1. Adicionar ação explícita e segura na `PrinterDetailPage` para acionar `POST /api/printers/:id/reset` quando a impressora (K1 Max ou Ender-3 V2) estiver em estado `error`, com confirmação clara em português (`apps/web/src/strings/pt-br.ts`) lembrando que a mesa continua bloqueada até conferência.
2. Aplicar quaisquer correções P0/P1 descobertas na Etapa 0 (`O3` e `O4`).
3. Conferir no navegador real nos viewports `1440x900`, `1024x768`, `390x844` e `320x568` com 0 erros de console, 0 violações de CSP e 0 overflow horizontal.

---

## Etapa Final: Portão de liberação para o dia do Raspberry Pi

1. Remover a worktree de caça antiga: `git worktree remove --force .worktrees/hunt-c3`.
2. Rodar `npm run check` no PowerShell (fora de sandbox) e confirmar **100% dos testes passando** + **0 vulnerabilidades** no `npm audit`.
3. Executar **Rodada `R0`**: subir `npm run dev` local e validar 3 arquivos `.gcode` reais fatiados no LAPIN (K1 Max PLA/ABS + Ender-3 V2).
4. Rodar revisão final do diff consolidado dos 6 lotes (`git diff 1a953b6..HEAD`):
   - Se a cota do **Claude Opus** tiver retornado: rodar a rodada **`O5`** no Opus.
   - Se a sessão física no laboratório acontecer antes: rodar revisão independente em sessão limpa do **Gemini 4 Carbon** focada exclusivamente no diff dos 6 lotes.
5. Ir para a bancada seguindo [`docs/ops/lab-bench-checklist.md`](./lab-bench-checklist.md) e rodar `./scripts/pi-preflight.sh` logo após subir os serviços no Pi 4.

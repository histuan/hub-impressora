# Plano de Rodadas de Bug Hunting Pré-Raspberry Pi (LAPIN Print Hub)

Guia operacional para caçar falhas de segurança física, corrupção de estado, regressões de integração e brechas de segurança antes da sessão de bancada no laboratório (Raspberry Pi 4, Creality K1 Max `1.3.3.5` e Creality Ender-3 V2).

Base de referência analisada: branch `main` no commit `1a953b6` (Fases 0 a 4 + `MoonrakerAdapter` + artefatos de deploy do Pi concluídos).

---

## Como usar este documento

Para iniciar qualquer rodada sem escrever prompt longo, abra uma sessão limpa do agente escolhido e envie:

> Siga a rodada **<ID>** de `docs/ops/bug-hunting.md`. Trabalhe em modo somente leitura, cumpra todas as regras globais da seção "Regras obrigatórias" e entregue o relatório no formato pedido.

### Painel de controle das rodadas

| ID | Trilha / Agente | Alvo principal | Risco coberto | Status | Bugs P0/P1 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **R0** | Manual no PC (zero cota) | `.gcode` reais + `npm run check` + lacunas já conhecidas | Bloqueio indevido em fatiador real e exposição em `eth0` | Pendente | - |
| **C1** | **Gemini 4 Carbon** | `@lapin/gcode` + `@lapin/serial-daemon` | Dano físico/térmico na Ender-3 V2 e bypass de parser | Concluída (9/9 validados) | 2 P0, 5 P1 (+2 P2) |
| **C2** | **Gemini 4 Carbon** | Superfície Tailscale Funnel: Auth, WS, SSRF, Proxy, Deploy | Invasão remota, SSRF, CSRF/CSWSH, escalonamento | Concluída (6/6 validados) | 0 P0, 2 P1 (+4 P2) |
| **C3** | **Gemini 4 Carbon** | `MoonrakerAdapter` + `PrintService` + `bed-state` + SQLite | Race conditions, bypass de trava da mesa, K1 Max 8 GB | Concluída (9/9 validados) | 1 P0, 6 P1 (+2 P2) |
| **O1** | **Claude Opus (caça cega)** | `@lapin/gcode` + `@lapin/serial-daemon` (independente da `C1`) | Quebrar pontos cegos da família Gemini no risco físico máximo | Adiada (sem cota Opus) | - |
| **O2** | **Claude Opus (caça cega)** | Superfície Tailscale Funnel: Auth, WS, SSRF, Proxy, Deploy (independente da `C2`) | Quebrar pontos cegos da família Gemini na exposição internet | Adiada (sem cota Opus) | - |
| **O3** | **Revisão complementar (Opus ou Carbon/Neon)** | Coerência fim a fim (`Hub <-> Daemon <-> Moonraker <-> Hardware`) + `bed-state`/`PrintService` | Descasamento entre camadas, trava da mesa e firmware real | Pendente | - |
| **O4** | **Auditoria funcional SPA (Opus ou Carbon/Neon)** | Frontend SPA (`apps/web`), fluxos críticos de UI e `PrinterFormModal` | Double-submit, estado stale na UI, cadastro real de K1/Ender | Pendente | - |
| **O5** | **Fechamento (Opus quando disponível, ou Carbon)** | Consolidação/triagem e revisão do diff dos lotes de correção | Evitar falsos positivos e regressões antes do dia do Pi | Pendente | - |

Documentos complementares gerados após `C1`..`C3`:
- Prevenção estrutural por classes de falha e rollback: [`docs/ops/prevencao-de-falhas.md`](./prevencao-de-falhas.md)
- Plano fatiado de correção em 6 lotes atômicos: [`docs/ops/plano-correcao-pre-pi.md`](./plano-correcao-pre-pi.md)

**Ordem recomendada:**
1. `R0` (manual no PC).
2. Em paralelo (caça cega, sem um ler o relatório do outro): `C1` (Carbon) + `O1` (Opus) no risco físico; depois `C2` (Carbon) + `O2` (Opus) na superfície de internet.
3. Complementares: `C3` (Carbon), `O3` (Opus) e `O4` (Opus no SPA).
4. Aplicar correções dos achados confirmados e encerrar com `O5` (triagem + revisão do diff).

---

## Regras obrigatórias para todo agente de bug hunting

1. **Somente leitura durante a caça:** não edite código nem testes enquanto estiver auditando. Primeiro entregue o relatório; a correção acontece em passo separado após aprovação.
2. **Prova antes de afirmação:** todo achado precisa de `arquivo:linha`, caminho concreto de execução e prova (trecho exato do código ou teste/comando reproduzível). Suspeita sem prova vai numa seção separada de "Perguntas para validar na bancada", nunca como bug.
3. **Escopo fechado:** inspecione apenas os arquivos e commits listados na rodada. Não leia `node_modules/`, `dist/`, `dist-test/` nem faça auditoria cosmética do repositório inteiro.
4. **Sem aumento de escopo:** não sugira refactors estéticos, novas features ou trocas de biblioteca. Foque exclusivamente em bugs de segurança física, segurança web, perda/corrupção de dados, travamento de impressora ou falha no deploy do Pi.
5. **Severidade objetiva:**
   - **P0 (Bloqueante):** risco físico à impressora (sobreaquecimento, colisão, bico quente parado na peça, bypass de trava da mesa, restart do daemon com impressão USB ativa) ou brecha crítica de segurança (auth bypass, RCE, SSRF explorável, exposição na LAN/internet).
   - **P1 (Alto):** falha que trava a impressora/UI, corrompe histórico/estado no SQLite, quebra reconexão ou derruba impressão legítima de fatiador real.
   - **P2 (Médio):** edge case real de menor impacto ou hardening operacional importante para o Pi 4.
   - Descarte nits de estilo e comentários.
6. **Teto de rodadas:** no máximo 1 rodada de descoberta por alvo em cada trilha e 1 rodada de rechecagem do diff após correção (`O5`). Se `C1` + `O1` só retornarem detalhes sem impacto real, avalie pular `C3`/`O3` e seguir para a bancada física.
7. **Regra de caça cega (`O1` e `O2`):** nas rodadas paralelas, o Claude Opus **não** deve ler o relatório do Carbon (nem o Carbon ler o do Opus) antes de concluir a própria busca, para evitar viés de ancoragem. A comparação dos dois relatórios acontece apenas depois, na `O5`.

### Formato padrão de saída do agente

```markdown
## Resumo da rodada <ID>
- Veredito: limpo | achados P2 | bloqueado por P0/P1
- Comandos rodados: <comandos e resultado resumido>

## Achados confirmados
### [P0|P1|P2] Título curto
- **Local:** `caminho/do/arquivo.ts:linha`
- **Causa raiz:** explicação objetiva em 2 a 4 linhas.
- **Como reproduzir / provar:** sequência exata ou teste mínimo.
- **Impacto real (Pi 4 / K1 Max / Ender-3 V2 / Funnel):** o que acontece na prática.
- **Correção mínima sugerida:** menor mudança segura que fecha a causa raiz.

## Pontos verificados sem bug (cobertura)
- Lista curta dos vetores da rodada conferidos no código.

## Perguntas para validar na bancada física (sem código errado confirmado)
- Apenas o que depende do firmware/rede reais.
```

---

## Commits prioritários (hotspots de densidade de risco)

Use estes commits como mapa histórico de onde houve maior volume de mudança recente e maior chance de efeitos colaterais:

| Commit | Data | Por que merece inspeção |
| :--- | :--- | :--- |
| `5da267e` | 2026-12-07 | **Maior hotspot:** 45 arquivos (+3562 / -622 linhas). Endureceu `metadata-parser.ts` (+506), `print.service.ts` (+373), `state-machine.ts` (+234), `moonraker.adapter.ts` (+200), `upstream-network.ts` (+266), `gcode-store.ts` (+177) e `deploy-pi.sh` (+126). |
| `95ef9f4` | 2026-12-06 | Integração cruzada Moonraker/Marlin, reconciliação no startup, edição live de `cameraUrl` e alinhamento de schemas. |
| `8833945` / `60c7165` | 2026-12-06 | Implementação completa do `apps/serial-daemon` e `MarlinIpcAdapter`. |
| `1124076` / `48a275f` | 2026-12-06 | Implementação completa do `MoonrakerAdapter` (`moonraker*.ts`). |
| `d4204bd` | 2026-12-06 | Units `systemd`, regra `udev`, `scripts/deploy-pi.sh` e checklist de bancada. |
| `e6cd5fc` | 2026-12-06 | Hierarquia `master_admin`, `/profile`, upload/serving de avatares (`Migration 004`) e rotação de senha/sessões. |

---

## Pontos já levantados nesta preparação (fechar antes ou na Rodada R0)

Itens concretos já identificados na inspeção inicial do repositório para não gastar cota redescobrindo:

1. **Exposição do Hub na rede da universidade (`eth0`):** `.env.example:4` define `LAPIN_HUB_HOST=0.0.0.0` e `docs/ops/lab-bench-checklist.md:28-32` não instrui alterar para `127.0.0.1` (para uso atrás de `tailscale serve` / `tailscale funnel`) nem aplicar firewall em `eth0`, contrariando o requisito de isolamento da Fase 5 (`docs/PHASES.md:98`).
2. **Salto de relógio no Raspberry Pi 4 (sem RTC):** `apps/hub/src/core/bed-state.ts:28` valida expiração apenas com `nowMs - confirmedAtMs > maxAgeMs`. Se o Pi 4 subir sem NTP sincronizado com relógio atrasado ou adiantado e o `systemd-timesyncd` recuar o relógio depois, `nowMs - confirmedAtMs` fica negativo e não invalida a confirmação.
3. **`docs/HANDOFF.md` desatualizado:** ainda descreve a Fase 4 como próxima etapa (base `0099608`).

---

## Rodada R0: Validação real no PC (sem Raspberry Pi e sem cota de IA)

Execute antes das rodadas de IA:

1. No PowerShell do Windows (fora de sandbox restrito), rodar `npm run check` e confirmar **146/146 testes** + **0 vulnerabilidades** no `npm audit` (incluindo os 2 testes bash de `deploy-artifacts.test.ts`).
2. Exportar 3 arquivos `.gcode` **reais** dos fatiadores usados no laboratório:
   - 1 peça para **Creality K1 Max** (OrcaSlicer e/ou Creality Print, incluindo `START_PRINT`/`CX_PRINT_START` e `END_GCODE` reais).
   - 1 peça para **Creality Ender-3 V2** (OrcaSlicer ou Cura, incluindo linha de purga e `END_GCODE` reais).
   - 1 peça pequena com raft ou suporte.
3. Subir o Hub local (`npm run dev`), fazer upload dos 3 arquivos em `/upload` e confirmar:
   - Nenhum comando legítimo do fatiador dispara falso positivo de `GCODE_DANGEROUS_COMMAND` ou `GCODE_TRUNCATED`.
   - `printBounds` (SVG da mesa) e `bounds` (validação física) batem com o fatiador.
   - Miniatura, tempo estimado, material e peso aparecem corretamente.
   - K1 Max bloqueia o `.gcode` da Ender-3 V2 e vice-versa.

---

## Trilha 1: Gemini 4 Carbon (caça adversarial profunda)

O Carbon concentra a caça a bypasses de parser/protocolo, race conditions, vulnerabilidades de rede e estados extremos de falha.

### Rodada C1 (Piloto): Risco físico máximo, `@lapin/gcode` e `@lapin/serial-daemon`

**Por que é a prioridade 1:** qualquer bypass aqui pode aquecer acima do limite, bater eixo na estrutura, deixar bico quente derretendo a peça ou corromper a fila serial da Ender-3 V2.

**Arquivos no escopo (ler apenas estes + seus testes quando precisar checar cobertura):**
- `packages/gcode/src/stream-reader.ts` (143 linhas)
- `packages/gcode/src/metadata-parser.ts` (1253 linhas)
- `packages/gcode/src/validator.ts` (149 linhas)
- `packages/gcode/src/thumbnail-extractor.ts` (104 linhas)
- `apps/serial-daemon/src/protocol.ts` (274 linhas)
- `apps/serial-daemon/src/safety-macros.ts` (231 linhas)
- `apps/serial-daemon/src/gcode-line-source.ts` (249 linhas)
- `apps/serial-daemon/src/serial-transport.ts` (216 linhas)
- `apps/serial-daemon/src/state-machine.ts` (1700 linhas; foco em `startPrint:261`, `pause:362`, `resume:388`, `cancel:415`, tratamento de `ok`, `Resend`, `busy`, `reboot`, `EIO`)
- `apps/serial-daemon/src/ipc-server.ts` (454 linhas)
- `apps/serial-daemon/src/daemon-manager.ts` (308 linhas)

**Commit para revisar em detalhe:** `git show 5da267e -- packages/gcode apps/serial-daemon`

**Vetores específicos para atacar:**
1. **Diferencial de parser (`packages/gcode` vs `apps/serial-daemon/src/protocol.ts` vs Marlin/Klipper):**
   - Existe algum comando que passa por `metadata-parser.ts` mas altera física/temperatura no Marlin ou Klipper? Verificar especificamente: `M149` (troca unidade de temperatura para Fahrenheit/Kelvin), `M301`/`M304` (ganhos PID em RAM), `M220`/`M221` (speed/flow override extremo), `G53` (coordenadas absolutas de máquina ignorando `G92`), `G54`..`G59` (work offsets), `M0`/`M1`/`M600` (pausa interativa esperando clique no LCD que trava a Ender remotamente), `G10`/`G11` (retração de firmware), `M80`/`M81`, `M106`/`M107`, comandos em minúsculas/tabulações/comentários aninhados ou comandos Klipper compostos/templates Jinja2.
   - Existe divergência entre o que `metadata-parser.ts` limpa/interpreta e o que `stripAndCleanGcodeLine()` em `apps/serial-daemon/src/protocol.ts` envia de fato pela serial?
2. **Falsos positivos contra fatiadores reais:**
   - Alguma regra de `5da267e` bloqueia arquivos reais válidos de OrcaSlicer, PrusaSlicer, Cura ou Creality Print (ex.: `M204`/`M205`, `EXCLUDE_OBJECT_*`, `SET_VELOCITY_LIMIT`, `M141 S0`, `G92 E0`, comentários longos de thumbnail/slicer)?
3. **Macros de segurança e firmware Marlin stock (Ender-3 V2):**
   - Em `safety-macros.ts`, revisar `buildSafeCancelMacro`, `buildSafePauseMacro` e `buildSafeResumeMacro`: o que acontece se cancelar durante `M109`/`M190` num Marlin stock **sem `EMERGENCY_PARSER`** (onde `M108` não é processado imediatamente)?
   - No `buildSafeResumeMacro` (`safety-macros.ts:154-231`): verificar interação entre `M82` (extrusão absoluta) + `M83`/`G1 E-2` na pausa + `M83`/`G1 E2` no resume + eventual re-aquecimento `M109` quando `HOTEND_IDLE_TIMEOUT` disparou. Há chance de extrusão fria, posição E errada ou colisão de Z?
   - Cancelamento quando `lastZ` está em `249 mm` (próximo do topo `bedZ = 250`) ou quando `G28` ainda não rodou (`homedX/Y/Z = false`).
4. **Máquina de estados e falhas seriais (`state-machine.ts` e `serial-transport.ts`):**
   - `RealSerialPortTransport.write()` (`serial-transport.ts:149-170`) chama `port.write` + `port.drain`: se o cabo USB for puxado durante `drain`, a Promise pode ficar pendurada para sempre travando cancelamento/dispose?
   - Corrida entre `cancel()`, `pause()`, `resume()`, `dispose()`, erro fatal síncrono e `Resend: N` no mesmo chunk ou durante execução de macro.
   - `StreamingGcodeLineSource` (`gcode-line-source.ts`): verificar `openAndValidateGcodeFile` (TOCTOU entre `realpath` e `open` no Linux), manejo de linhas no exato limite de 64 KiB e UTF-8 multibyte dividido entre chunks.
5. **Segurança do IPC (`ipc-server.ts` e `daemon-manager.ts`):**
   - Algum endpoint permite injetar G-code bruto, apontar `filePath` fora de `gcodeBaseDir`, burlar a recusa de `POST /v1/shutdown` / `SIGTERM` com job ativo ou vazar file descriptors em rajadas de SSE (`GET /v1/events`)?

**Comandos de verificação permitidos:**
- `npm test --workspace @lapin/gcode`
- `npm test --workspace @lapin/serial-daemon`

---

### Rodada C2: Superfície de internet (Tailscale Funnel), Auth, SSRF, Proxy e Deploy

**Por que é crítica:** com Tailscale Funnel ligado, o Hub fica acessível em URL HTTPS pública (`*.ts.net`). Qualquer falha de auth, CSRF/CSWSH, SSRF ou configuração do Pi vira comprometimento da rede interna do laboratório ou acesso às câmeras/impressoras.

**Arquivos no escopo:**
- `apps/hub/src/app.ts`
- `apps/hub/src/config.ts`
- `apps/hub/src/index.ts`
- `apps/hub/src/auth/password.ts`
- `apps/hub/src/auth/security-guards.ts`
- `apps/hub/src/auth/session.ts`
- `apps/hub/src/services/auth.service.ts`
- `apps/hub/src/core/avatar-image.ts`
- `apps/hub/src/core/upstream-network.ts`
- `apps/hub/src/services/camera-proxy.service.ts`
- `apps/hub/src/routes/auth.routes.ts`
- `apps/hub/src/routes/cameras.routes.ts`
- `apps/hub/src/routes/ws.routes.ts`
- `apps/hub/src/routes/static.routes.ts`
- `apps/hub/src/routes/printers.routes.ts`
- `apps/hub/src/routes/jobs.routes.ts`
- `deploy/systemd/*.service`
- `scripts/deploy-pi.sh`

**Commits para revisar em detalhe:** `5da267e`, `e6cd5fc`, `d4204bd`

**Vetores específicos para atacar:**
1. **Autenticação, sessões e RBAC (`member` / `admin` / `master_admin`):**
   - Alguma rota REST, estática, thumbnail, avatar ou upgrade WS escapa de autenticação?
   - Rebaixamento de role (`master_admin` -> `admin` -> `member`), desativação ou troca de senha: todas as sessões e WebSockets abertos são revogados imediatamente? Um `admin` comum consegue promover a si mesmo, editar/desativar um `master_admin` ou reativar conta desativada?
   - Bypass de rate limit de login/troca de senha (spoofing de `X-Forwarded-For`, abuso de `trustProxy: ["127.0.0.1", "::1"]`, estouro de memória em maps de throttle/lockout).
2. **CSRF / CSWSH e proxy reverso Tailscale Serve/Funnel (`security-guards.ts`):**
   - Testar mentalmente e por código o que chega atrás do Tailscale Serve/Funnel (`https://relay-impressora.<tailnet>.ts.net` -> `127.0.0.1:3000`): `Host`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `Origin` (com e sem porta explícita `:443`), `Sec-Fetch-Site`. Há risco de falso bloqueio legítimo ou de bypass?
   - Verificar `LAPIN_COOKIE_SECURE` e `isSecureCookieContext()` (`session.ts:30-35`) quando acessado via HTTP vs HTTPS proxy.
3. **SSRF, DNS pinning e Camera Proxy (`upstream-network.ts` e `camera-proxy.service.ts`):**
   - Verificar `isBlockedUpstreamIp()` (`upstream-network.ts:30-93`) contra variantes de IPv6: IPv4-mapped abreviado (`0::ffff:169.254.169.254`, `::0:ffff:...`), IPv4-translated (`::ffff:0:0/96`), 6to4 (`2002::/16`), Teredo (`2001:0::/32`), ULA (`fc00::/7`), zone IDs (`fe80::1%eth0`), octais/hex/inteiros ou dual-stack DNS rebinding.
   - Como `allowLoopback` é `true` para `uStreamer` em `127.0.0.1`, avaliar o que um `admin` comprometido alcança via `cameraUrl` ou `baseUrl` e se há vazamento de resposta não-imagem ou socket leak em streams MJPEG / slowloris upstream.
   - `avatar-image.ts`: testar parser de PNG/JPEG/WebP contra polyglots, bombs de dimensões/memória, DoS de CPU e headers de resposta.
4. **Hardening de produção no Pi (`deploy/systemd/*` e `scripts/deploy-pi.sh`):**
   - Revisar `deploy-pi.sh` (parsing de `.env`, `curl --config -`, detecção de mudanças no `serial-daemon`, janela TOCTOU entre `POST /v1/shutdown` e `sudo systemctl start`, comportamento se `git pull` ou `npm run build` falhar no meio).
   - Revisar permissões e `ReadWritePaths` / `UMask` entre `lapin-hub.service` (`UMask=0027`) e `lapin-serial-daemon.service` (`UMask=0077`): confirmar que `lapin-serial-daemon` sempre consegue ler arquivos `.gcode` gravados pelo `lapin-hub` em `/opt/lapin-print-hub/data/gcodes` sob `ProtectSystem=strict` e que `lapin-hub` consegue abrir `/run/lapin-serial-daemon/ipc.sock` criado com `chmod 0600`.
   - Verificar `lapin-hub.service` + `.env.example` quanto à exposição na `eth0` (`LAPIN_HUB_HOST=0.0.0.0`).

**Comando de verificação permitido:**
- `npm test --workspace @lapin/hub`

---

### Rodada C3: `MoonrakerAdapter`, `PrintService`, trava da mesa, concorrência e armazenamento

**Por que é crítica:** garante que duas pessoas nunca iniciem impressão juntas, que a trava `clear_confirmed` nunca seja burlada, que a K1 Max nunca trave por disco cheio (8 GB) e que quedas de rede ou reinícios do Hub não deixem a impressora em estado zumbi.

**Arquivos no escopo:**
- `apps/hub/src/adapters/moonraker.adapter.ts` (1304 linhas)
- `apps/hub/src/adapters/moonraker-http.ts` (503 linhas)
- `apps/hub/src/adapters/moonraker-protocol.ts` (412 linhas)
- `apps/hub/src/adapters/marlin-ipc.adapter.ts` (1055 linhas)
- `apps/hub/src/adapters/registry.ts` (101 linhas)
- `apps/hub/src/core/bed-state.ts` (70 linhas)
- `apps/hub/src/core/print-guard.ts` (103 linhas)
- `apps/hub/src/core/queue-policy.ts` (16 linhas)
- `apps/hub/src/services/print.service.ts` (894 linhas)
- `apps/hub/src/services/printer.service.ts` (542 linhas)
- `apps/hub/src/storage/gcode-store.ts` (419 linhas)
- `apps/hub/src/db/database.ts`, `jobs.repo.ts`, `printers.repo.ts`, `migrations/*`

**Commits para revisar em detalhe:** `5da267e`, `95ef9f4`, `1124076`

**Vetores específicos para atacar:**
1. **Invariante físico da trava de mesa (`bed-state.ts`, `print-guard.ts`, `print.service.ts`, `printer.service.ts`):**
   - Existe qualquer sequência (race condition, erro parcial em `adapter.startPrint`, crash/restart do Hub, edição de impressora, impressão externa na tela da K1 Max, salto de relógio NTP no Pi 4) que permita iniciar impressão com a mesa ocupada ou manter `clear_confirmed` após início/falha/cancelamento?
2. **Concorrência e locks (`printerLocks` + `BEGIN IMMEDIATE`):**
   - Testar disputas simultâneas: `startUploadedPrint` vs `startUploadedPrint`, `startUploadedPrint` vs `cancelPrint`/`pausePrint`, `deletePrinter`/`updatePrinter` vs job ativo ou upload em andamento, `pruneOldGcodeFiles` vs upload simultâneo com mesmo SHA-256 ou impressão USB prestes a abrir o arquivo no `serial-daemon`.
   - `MAX_CONCURRENT_PERSIST_UPLOADS` (`print.service.ts:35`): há caminho de erro/abort de rede onde `activePersistUploads` não é decrementado (leak permanente travando todos os uploads futuros)?
3. **K1 Max e Moonraker (`moonraker*.ts`):**
   - Upload streaming multipart de arquivo grande (>100 MB) quando o Wi-Fi cai no meio: o Hub limpa stream/timers/locks sem travar e sem marcar mesa como `clear_confirmed`?
   - Checagem de espaço nos 8 GB internos (`minFreeStorageMb`): falha fechada se a K1 retornar formato inesperado ou unidade diferente?
   - `attachActiveJob` / `detachActiveJob` e `reconcileInterruptedJobsOnStartup` (`print.service.ts:63-220`): se a K1 Max concluir um job **enquanto o Hub está desligado** e depois alguém iniciar outro arquivo com o **mesmo nome** direto na tela da K1 Max, o Hub confunde os jobs?
   - Se o Klippy entrar em `shutdown` ou `error` no meio da impressão, o `MoonrakerAdapter` notifica `onJobFailed` e muda a mesa para `occupied` sem ficar em loop infinito de reconexão?
4. **Reconciliação `MarlinIpcAdapter` <-> `lapin-serial-daemon`:**
   - Se o Hub reiniciar no meio de uma impressão USB, o `MarlinIpcAdapter` reconecta o SSE e preserva o `jobId` sem disparar DTR reset na Ender-3 V2?
   - Se `cancelPrint` receber `MARLIN_CANCEL_UNCONFIRMED` (HTTP `502`), qual é o estado final do job no SQLite, do `bedState` e como o operador consegue recuperar via `POST /api/printers/:id/reset`?
5. **SQLite e migrações (`apps/hub/src/db/*`):**
   - Migrações `001` a `004` em banco novo e em banco migrado de versão anterior: integridade de FKs, transações `BEGIN IMMEDIATE`, preservação de histórico ao deletar usuário ou impressora, comportamento sob `SQLITE_BUSY`.

**Comando de verificação permitido:**
- `npm test --workspace @lapin/hub`

---

## Trilha 2: Revisão cruzada (outra empresa: Claude Opus)

Usa uma família de modelo diferente do Gemini para quebrar pontos cegos compartilhados entre Neon e Carbon. Nos dois alvos de risco P0 (`O1` e `O2`), o Opus faz **caça cega independente** (sem ver o relatório do Carbon antes). Nos demais, complementa com visão de sistema (`O3`), frontend crítico (`O4`) e fechamento (`O5`).

### Rodada O1 (Caça cega): Risco físico máximo, `@lapin/gcode` e `@lapin/serial-daemon`

**Regra anti-viés:** rode em sessão limpa **sem fornecer os achados da `C1`**.

**Arquivos e commit no escopo:** exatamente os mesmos da rodada **`C1`** (`packages/gcode/src/*`, `apps/serial-daemon/src/*` e `git show 5da267e -- packages/gcode apps/serial-daemon`).

**Ângulo de ataque do Opus (independente do Carbon):**
1. Auditar de forma independente os vetores da `C1` (bypass de temperatura/limites físicos, comandos perigosos faltantes ou falsos positivos em fatiadores reais, divergência entre `@lapin/gcode` e `protocol.ts`).
2. Traçar a máquina de estados de `state-machine.ts` e `safety-macros.ts` linha a linha em cenários de falha composta: queda de energia/USB no meio de `M109`/`M190`, `cancel()` durante `pause()` ou `resume()`, `Resend: N` durante macro de segurança, Marlin stock sem `EMERGENCY_PARSER` e aquecimento após `HOTEND_IDLE_TIMEOUT`.
3. Verificar se `RealSerialPortTransport` (`serial-transport.ts`) e `StreamingGcodeLineSource` (`gcode-line-source.ts`) podem travar indefinidamente (Promise sem resolução, deadlock em `drain`/`close`, vazamento de `FileHandle`).

**Comandos de verificação permitidos:**
- `npm test --workspace @lapin/gcode`
- `npm test --workspace @lapin/serial-daemon`

---

### Rodada O2 (Caça cega): Superfície Tailscale Funnel, Auth, SSRF, Proxy e Deploy

**Regra anti-viés:** rode em sessão limpa **sem fornecer os achados da `C2`**.

**Arquivos e commits no escopo:** exatamente os mesmos da rodada **`C2`** (`apps/hub/src/app.ts`, `config.ts`, `index.ts`, `auth/*`, `services/auth.service.ts`, `core/avatar-image.ts`, `core/upstream-network.ts`, `services/camera-proxy.service.ts`, `routes/*`, `deploy/systemd/*.service`, `scripts/deploy-pi.sh`; commits `5da267e`, `e6cd5fc`, `d4204bd`).

**Ângulo de ataque do Opus (independente do Carbon):**
1. Auditar de forma independente autenticação, RBAC (`member`/`admin`/`master_admin`), rotação/revogação de sessões e WebSockets, rate limiting atrás de `trustProxy` e CSRF/CSWSH com cabeçalhos reais do Tailscale Serve/Funnel (`*.ts.net`).
2. Caçar bypasses em `upstream-network.ts` (`isBlockedUpstreamIp`, DNS pinning), `camera-proxy.service.ts` (MJPEG, redirects, timeout, socket leak) e `avatar-image.ts`.
3. Auditar `deploy/systemd/*.service` e `scripts/deploy-pi.sh` sob o ponto de vista operacional do Raspberry Pi 4 (permissões `UMask`/`ReadWritePaths`, isolamento de `eth0`, falha no meio do deploy, janela TOCTOU de shutdown do daemon).

**Comando de verificação permitido:**
- `npm test --workspace @lapin/hub`

---

### Rodada O3 (Complementar): Coerência fim a fim, trava da mesa e cenários reais de laboratório

**Escopo:** visão transversal dos contratos entre `packages/shared`, `packages/gcode`, `apps/serial-daemon`, `apps/hub` (com foco em `core/bed-state.ts`, `core/print-guard.ts`, `services/print.service.ts`, `services/printer.service.ts`, `adapters/marlin-ipc.adapter.ts`, `adapters/moonraker.adapter.ts`) e `docs/ops/lab-bench-checklist.md`.

**O que caçar (complementar à `C3`):**
1. **Invariante de trava da mesa (`bed-state.ts` + `print.service.ts` + `printer.service.ts`):**
   - Verificar qualquer caminho onde `bedState` possa ficar em `clear_confirmed` indevidamente após falha/cancelamento/impressão externa/reinício do Hub ou salto de relógio NTP no Pi 4.
2. **Consistência de contrato entre camadas:**
   - Comparar o payload emitido por `apps/serial-daemon/src/ipc-server.ts` com o que `apps/hub/src/adapters/marlin-ipc.adapter.ts` e `scripts/deploy-pi.sh` consomem (campos, status HTTP, códigos de erro, timeouts: ex.: `RESUME_REQUEST_TIMEOUT_MS = 210_000` no Hub vs timeout interno do `M109` no daemon).
   - Comparar o que `apps/hub` envia em `ErrorCode` e eventos WebSocket com o que `apps/web/src/context/HubContext.tsx` e `apps/web/src/strings/pt-br.ts` tratam (ex.: o erro `502 MARLIN_CANCEL_UNCONFIRMED` e a ação `POST /api/printers/:id/reset` têm fluxo utilizável na UI web ou ficam inacessíveis sem `curl`?).
3. **Realismo de hardware na K1 Max (`1.3.3.5`) e Ender-3 V2 (Marlin stock):**
   - Simular passo a passo o fluxo real do dia da bancada (`docs/ops/lab-bench-checklist.md`) cruzando com o código: primeira subida com banco vazio, boot sem rede temporariamente, cadastro da K1 Max e da Ender-3 V2 pelo painel Admin, primeira impressão, pausa longa (>10 min com `HOTEND_IDLE_TIMEOUT`), cancelamento durante aquecimento, desligamento inesperado da impressora na tomada.
   - Procurar qualquer lugar onde o checklist de bancada manda configurar algo que o código rejeita (ou vice-versa), como: URLs de câmera `http://127.0.0.1:8081/snapshot`, `LAPIN_SERIAL_IPC_PATH` com/sem `LAPIN_SERIAL_IPC_TOKEN`, caminhos `/dev/lapin-ender-1`, `baseUrl` da K1 Max em `192.168.50.x`.
4. **Verificação de recuperação de falha (modo "operador cansado no laboratório"):**
   - Quando uma impressora entra em `error` ou `offline`, o operador consegue entender o que houve na UI e recuperar sem reiniciar o Raspberry Pi?

---

### Rodada O4 (Frontend): SPA (`apps/web`) e fluxos críticos de interface

**Arquivos no escopo:**
- `apps/web/src/context/HubContext.tsx` (465 linhas)
- `apps/web/src/api/client.ts` (364 linhas)
- `apps/web/src/api/ws.ts` (127 linhas)
- `apps/web/src/hooks/usePrinterJobControls.ts` (101 linhas)
- `apps/web/src/components/BedConfirmModal.tsx` (332 linhas)
- `apps/web/src/components/CancelPrintModal.tsx` (108 linhas)
- `apps/web/src/pages/UploadPage.tsx` (251 linhas)
- `apps/web/src/pages/PrinterDetailPage.tsx` (361 linhas)
- `apps/web/src/pages/ProfilePage.tsx` (501 linhas)
- `apps/web/src/pages/AdminPage.tsx` (264 linhas)
- `apps/web/src/pages/admin/PrinterFormModal.tsx` (433 linhas)

**Vetores objetivos para checar:**
1. **Proteção contra clique duplo e corrida na UI:**
   - "Confirmar mesa livre", "Iniciar impressão", "Pausar", "Retomar", "Cancelar" e "Excluir impressora/usuário": o botão trava de forma síncrona no primeiro clique (sem depender só do próximo render do React)?
2. **Desmontagem e troca de estado limpa:**
   - Logout, expiração `401`, rotação de senha (`4402` no WS) e navegação rápida entre impressoras: algum estado da impressora anterior (ex.: confirmação de mesa, modal armado de cancelamento, relatório de validação de upload, preview de câmera) vaza para outra impressora?
3. **Coerência de erros e recuperação na tela:**
   - Falhas de rede / HTTP `500` / `502` / `409` / `413` / `422` / `429`: a tela sempre mostra feedback claro em português (sem logout falso e sem estado fake otimista)?
   - Se a impressora exigir `POST /api/printers/:id/reset` (após erro fatal/cancelamento não confirmado), existe botão na UI ou esse endpoint está órfão no backend?
4. **Conferência de `PrinterFormModal.tsx` para cadastro real na bancada:**
   - Todos os campos necessários para cadastrar a K1 Max (`type: moonraker`, `baseUrl`, `apiKey`, `minFreeStorageMb`, `cameraUrl`) e a Ender-3 V2 (`type: marlin-serial`, `devicePath: /dev/lapin-ender-1`, `baudRate: 115200`, `cameraUrl: http://127.0.0.1:8081/snapshot`) passam na validação Zod do front e do back sem atrito?

**Comandos de verificação permitidos:**
- `npm test --workspace @lapin/web`
- `npm run build --workspace @lapin/web`

---

### Rodada O5 (Fechamento): Consolidação, triagem adversarial e revisão do diff de correção

**Quando rodar:** somente depois de encerrar `C1`..`C3` e `O1`..`O4` (e aplicar as correções aprovadas).

**O que fazer:**
1. Cruzar os relatórios independentes (`C1` vs `O1` e `C2` vs `O2`): confirmar contra o código real o que só um modelo achou, o que ambos concordaram e descartar falsos positivos ou exageros de severidade.
2. Revisar o `git diff` das correções aplicadas procurando:
   - Regressões introduzidas pelo próprio fix (muito comum em parser de G-code e máquina de estados serial).
   - Testes novos que realmente falham sem a correção (sem mocks frágeis).
3. Responder o fechamento de alto risco antes de ir para o Pi:
   - Quais riscos ainda restam para o dia da bancada?
   - Qual é o pior caso se algo falhar fisicamente?
   - Como reverter rápido no Pi?

---

## Critério de parada (quando parar de caçar bugs e ir para o Raspberry Pi)

Encerre o bug hunting offline quando:
1. `R0` estiver concluída com `.gcode` reais do LAPIN passando sem falso positivo e `npm run check` verde (`146/146` + `0` vulnerabilidades).
2. A lacuna de exposição em `eth0` (`LAPIN_HUB_HOST` / firewall) estiver corrigida nos artefatos de deploy e no checklist de bancada.
3. Todos os achados **P0** e **P1** encontrados em `C1`..`C3` e `O1`..`O4` estiverem corrigidos com teste de regressão dedicado e revalidados em `O5`.
4. Nenhum novo bug P0/P1 surgir na rodada de rechecagem.

A partir desse ponto, riscos restantes (isolamento `+5 V`, `EMERGENCY_PARSER` do Marlin stock, `v4l2-ctl` MJPEG da webcam, saída Tailscale na tomada da UNIFOR e Root/Moonraker na K1 Max `1.3.3.5`) só podem ser provados fisicamente executando [`docs/ops/lab-bench-checklist.md`](./lab-bench-checklist.md).

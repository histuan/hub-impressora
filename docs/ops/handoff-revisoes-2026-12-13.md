# Handoff: Frente de Revisoes Claude + GPT-6.1-SOL (Pos-Lote A5)

- **Data:** 2026-12-13
- **Branch:** `main`
- **Ultimo commit verificado antes do Lote A5:** `aad33c7`
- **Proposito:** permitir que uma nova sessao limpa de revisao retome exatamente de onde paramos, sem perder nenhuma decisao, fronteira de escopo ou evidencia verificada no codigo.

---

## 1. Linha do tempo dos commits ja na `main`

- `346bdb8`: base pre-auditoria Copilot.
- `41b1330`: blueprint `print-queue` + prototipo.
- `7080f53`: consolidacao dos Lotes 1 a 3 (auditoria GPT-6 Luna) + Lote A1 (`C01`, `C02`, `D01`, `D02`).
- `7d8e758`: Lote A2 (`I01`, `I02`, `I03`, `R01`, `R04`, `R07`).
- `ee760b5`: Lote A3 (`I04`, `R02`, `R03`, `R05`, `R08`, `I05`, `I11`, `I09`, `I10`).
- `aad33c7`: Lote A4 (`I06`, `I07`, `I08`, `R06`, `U01`-`U05`, `S03`-`S05`).
- **Proximo lote em execucao (fora desta sessao):** **Lote A5**, que fecha as 6 pendencias/regressoes reais encontradas pela revisao cruzada do GPT sobre `41b1330..aad33c7` + 1 teste complementar de `I10`.

### Arquivos nao rastreados ja existentes no workspace (nao apagar nem misturar em commit sem pedido)
- `docs/revisao-claude-2026-12-12.md` e `docs/revisao-gpt-2026-12-12.md` (relatorios fonte desta frente).
- `docs/FEATURES.md`, `docs/plans/*`, `docs/design/mocks/*`, `docs/design/topbar-compacta-relato.png` (documentos/planos do GPT-6.3-Astra).
- `_para_apagar/` e a pasta temporaria recorrente `Microsoft/` (cache PowerShell).

---

## 2. Regras de escopo e decisoes fechadas (respeitar na nova sessao)

1. **Somente Claude + GPT-6.1-SOL:** esta frente trata **exclusivamente** os achados de `docs/revisao-claude-2026-12-12.md` (`C01`-`C02`), `docs/revisao-gpt-2026-12-12.md` (`D01`-`D02`, `I01`-`I11`, `R01`-`R08`, `U01`-`U05`, `S03`-`S05`) e regressoes introduzidas pelos commits `41b1330..HEAD`.
2. **NAO tocar em territorio do GPT-6.3-Astra:** deixar 100% intactos para o Astra todos os itens de `docs/plans/relatorio-de-melhorias.md` (`3.1` "Sem leitura", `3.2` expiracao de mesa na UI, `3.4` selo "Ao vivo"/timestamp `onLoad`, `3.5` upload unico, `5.1` redesign da area sem camera, `S01`/`S02`) e todos os planos em `docs/plans/` (`print-queue.md`, `filament-attention.md`, `identidade-print-hub.md`, `melhorias-visuais.md`).
3. **Sem simulador extra de Raspberry Pi:** ideia de criar harness `dev:lab` ou QEMU foi descartada (o projeto ja usa `MockPrinterAdapter` em `npm run dev` e servidores falsos nos testes).
4. **Hardware fisico adiado (1+ mes):** o Raspberry Pi 4 e as impressoras fisicas vao demorar mais de 1 mes, entao toda verificacao segue 100% offline/PC (`npm run check` com mocks e SQLite `:memory:`).

---

## 3. Mapa completo dos 33 itens (o que ja esta fechado, recusado ou pendente no A5)

### A. Itens FECHADOS e verificados (nao reabrir salvo regressao no A5)

- **Claude:** `C01` (`M105` antes de park/`M84`), `C02` (rollback de `emittedTerminalJobs` + `knownActiveJobId` se callback terminal falhar) -> fechados em `7080f53`.
- **Protocolo/Fisico:** `I01` (uint16 opcodes; gerou regressao `protocol.ts:154` tratada no A5), `I02` (parametros colados), `R01` (`M400` no EOF), `R04` (`G92` offsets), `R07` (eixos duplicados) -> fechados em `7d8e758`.
- **Hub/Deploy/Moonraker:** `R02` (`cancel()` preservando `lastObservedFilename`), `I11` (semaforo `/validate` + timeouts), `I09` (`flock` em `deploy-pi.sh`) -> fechados em `ee760b5`.
- **Seguranca auditada por nos (GPT pulou auth/SSRF, verificamos diretamente no codigo em `aad33c7`):**
  - `R03` (`apps/hub/src/adapters/moonraker.adapter.ts:946-1068, 1789-1812`): valida DNS uma unica vez, passa o mesmo `pinnedTarget` para `fetchOneshotToken` e abre `WsClient` com `lookup: createPinnedLookup(target)`, `Host`, `servername` TLS e `followRedirects: false`. **FECHADO.**
  - `I05` (`apps/hub/src/routes/auth.routes.ts:141-256`, `apps/hub/src/services/auth.service.ts:338-505`): `PUT /api/auth/me/avatar`, `POST /api/users` e `PATCH /api/users/:id` exigem `sessionTokenHash`, avatar tem deadline limitado e os 3 metodos executam `assertActiveSession` dentro de `withImmediateTransaction` apos os `await`. **FECHADO.**
  - `I06` (`apps/hub/src/routes/auth.routes.ts:51-64`, `apps/hub/src/services/auth.service.ts:150-182`, `apps/web/src/context/HubContext.tsx:473-530`): login revoga cookie anterior com `4401` e `HubContext` sincroniza entre abas via `createAuthSyncBus`. **FECHADO.**
- **Frontend/UI:** `I08` (geracao 401), `R06` (updater parcial no perfil), `U02` (`hasCamera` no `PrinterStateCallout`), `S03` (`loading="lazy"`), `S04` (dica `Ctrl+K`), `S05` (ano em datas antigas) -> fechados em `aad33c7`.

### B. Itens RECUSADOS como aumento de escopo (nao reabrir)

- `I07`, `U01`, `U03`, `U04`, `U05` ("sem cobertura automatizada renderizada de DOM"): correcoes ja implementadas em `aad33c7`; por arquitetura `@lapin/web` testa logica pura em `node:test` + browser gate real, e Playwright fica no roteiro `T02` do Astra.
- `R08` ("sem trava global impedindo rede na suite inteira"): o endereco privado de LAN usado anteriormente no teste ja foi substituido por loopback em `ee760b5`.
- `S01`, `S02`: fora desta frente porque colidem com o trabalho visual/copy do Astra.

### C. Os 7 pontos exatos que o Lote A5 deve fechar (FOCO DA PROXIMA REVISAO)

Todos os 6 bugs abaixo foram confirmados diretamente no codigo real em `aad33c7`:

1. **Regressao `D01`** (`apps/hub/src/adapters/marlin-ipc.adapter.ts:234-264, 1121-1127`): `updateCachedStatus()` incrementa `statusObservationRev` mesmo quando chamado pelo proprio `getStatus()`, fazendo o 1o de dois polls simultaneos (`idle`) invalidar o 2o (`printing`). **O que auditar no A5:** se a invalidacao externa (SSE/controle/desconexao) foi separada da ordenacao entre polls sem reintroduzir o bug original de SSE `paused` ser sobrescrito por `GET` velho `printing`.
2. **Regressao `protocol.ts:154`** (`apps/serial-daemon/src/protocol.ts:154, 234-253` + `packages/gcode/`): `assertSafeMarlinCommandGrammar` rejeitava `G1 X31 (move)` e `/G1 X31` no meio da impressao mesmo depois de `@lapin/gcode` aprovar no upload. **O que auditar no A5:** se ha paridade 100% entre `validateGcode` (para Marlin) e `stripAndCleanGcodeLine()` sem abrir brecha de bypass em `(...)`, `/` ou `M117`/`M486`.
3. **`D02`** (`apps/hub/src/events/event-bus.ts:16-24`, `apps/hub/src/services/printer.service.ts:763-785`, adapters, `apps/web/src/core/ws-sync.ts:175-190`): `safeGetStatus()` carimbava um `statusRev` novo so no retorno, deixando um HTTP velho (`40%`) ganhar `statusRev = 3` e vencer um WS mais recente (`50%`, `statusRev = 2`). **O que auditar no A5:** se `statusRev` agora nasce na observacao real do adapter (mesma escala monotonica entre HTTP e WS por impressora), sem depender de `Date.parse(updatedAt)` e sem quebrar troca de `bootId`.
4. **`I03` (fisico)** (`apps/serial-daemon/src/state-machine.ts:1916-1960`): `G28 O` com `!anyHomed` no daemon fabricava `homedZ = true` e `lastZ = 0` mesmo com a cabeca fisicamente em `Z248`. **O que auditar no A5:** se `G28 O` sem conhecimento previo do eixo agora falha fechado (`last* = null`, `homed* = false`) e se pausa/retomada nao fabrica `Z0` nem lift cego de `Z10`.
5. **`I04` (fisico)** (`apps/hub/src/services/printer.service.ts:91-107, 633-673, 763-785` + `marlin-ipc.adapter.ts`): `clear_confirmed` sobrevivia em 3 caminhos (`safeGetStatus` timeout/erro, falha transitoria SQLite engolida por `eventBus.emit()` apos gravar `lastObservedStates = "offline"`, e `offline -> ensure -> idle` sem emitir `offline`). **O que auditar no A5:** se todos os 3 caminhos revogam `clear_confirmed -> unknown` de forma fail-closed e bloqueiam `startPrint` sem nova confirmacao.
6. **`R05`** (`apps/hub/src/adapters/moonraker.adapter.ts:1363-1465`): apos `hubJobConfirmedPrinting === true` para `part.gcode`, um evento terminal explicito com `filename: "lapin/PART.gcode"` ainda concluia `part.gcode`. **O que auditar no A5:** se eventos terminais (`complete`/`cancelled`/`error`) com `patch.filename !== undefined` divergente sao ignorados/tratados como arquivo estrangeiro mesmo apos `hubJobConfirmedPrinting === true`, sem quebrar eventos validos sem `filename`.
7. **`I10`** (`apps/hub/test/ops/deploy-artifacts.test.ts`): teste complementar de 1o deploy sem `.deploy-last-good` falhando no health check inicial.

---

## 4. Referencia: Prompt do Lote A5 enviado para implementacao

Caso precise conferir exatamente o contrato pedido a sessao que implementou o Lote A5:
- Artefato original desta conversa: `<artefato-local-da-sessao>/fichas-sprint-a-e-simulador.md` (secao `Prompt 5: Lote A5`).
- O escopo do A5 esta listado item a item na Secao 3C acima.

---

## 5. Roteiro da proxima sessao de revisao (pos-A5)

1. Conferir `git status --short`, `git log --oneline aad33c7..HEAD` e `git diff aad33c7..HEAD` (ou working tree se o A5 ainda nao estiver commitado).
2. Rodar `npm run check` ao vivo (confirmando 0 erros TS, 100% testes verdes e 0 vulnerabilidades).
3. Auditar linha a linha os 7 pontos da Secao 3C no codigo real e verificar se o A5 introduziu qualquer nova regressao ou quebrou algo ja fechado (`C01`, `C02`, `I01`, `I05`, `I06`, `R02`, `R03`).
4. Se houver cota de Claude Opus High via `swarm`, rodar `revisao-claude` sobre o diff do A5; caso contrario, fazer auditoria independente com subagente Neon e entregar um prompt curto de verificacao final para o GPT (apenas sobre `aad33c7..HEAD`, se restar qualquer duvida).
5. Se todos os 7 pontos estiverem fechados sem regressao, declarar a frente **Claude + GPT-6.1-SOL 100% encerrada** para liberar as proximas sessoes para o **GPT-6.3-Astra** (`docs/plans/README.md`).

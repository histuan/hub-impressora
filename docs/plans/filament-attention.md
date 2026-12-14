# Blueprint de Implementação: Alerta "Precisa de atenção" e Troca de Filamento

> **Status:** Especificação técnica revisada contra o código atual e pronta para implementação (nenhum arquivo de código alterado nesta etapa).
> **Como usar na próxima sessão:** Abrir este arquivo e implementar na ordem `F1` -> `F2` -> `F3` -> `F4` (com `F5` opcional quando houver sensor físico GPIO na bancada da Ender-3 V2). Antes de fechar cada etapa, conferir a Seção 4 (Auditoria Pré-Implementação de Segurança, Falhas e Testes Adversariais).

---

## 1. Objetivo e Limite Técnico Real

Quando uma impressora sem trocador automático pausa no meio da peça (porque o filamento acabou, porque o fatiador inseriu troca de cor/material ou porque o firmware travou aguardando confirmação humana), a página principal do Hub precisa destacar imediatamente que a máquina **precisa de atenção**, dizer **por quê** (troca de filamento, fim de filamento ou confirmação no painel), informar **há quanto tempo** aguarda e oferecer **ações seguras** para concluir a troca e retomar ou cancelar a impressão.

### Matriz de viabilidade real por impressora e cenário

| Impressora | Cenário real | Como o Raspberry Pi / Hub detecta | Depende de quê? |
| :--- | :--- | :--- | :--- |
| **Creality K1 Max** (Klipper + Moonraker) | Fim de filamento no meio da impressão (runout físico) | Descoberta dinâmica de `filament_switch_sensor *` / `filament_motion_sensor *` via `printer.objects.list` (`filament_detected: false`) + `print_stats.state: "paused"` + `display_status.message` + `notify_gcode_response` | Sensor físico de fábrica da K1 Max + Moonraker (já previsto na Fase 6) |
| **Creality K1 Max** (Klipper + Moonraker) | Troca de cor/filamento programada no fatiador (`M600` / `PAUSE`) | `notify_gcode_response` com `action:prompt_begin/text/button/show` + `display_status.message` + `pause_resume.is_paused` + hidratação pós-reconexão via `/server/gcode_store?count=200` | Para `M600` nativo na K1 Max stock `1.3.3.5`, instalar **M600 Support** pelo Guilouz Helper Script. O Hub também verifica `gcode_macro M600` em `printer.objects.list` e avisa antes de imprimir se o macro faltar |
| **Creality K1 Max** (Klipper + Moonraker) | Pausa feita no LCD ou por macro desconhecida | `print_stats.state` muda para `paused` sem ter sido solicitado pelo Hub (`hubInitiatedPause === false`) | Zero config extra (funciona sempre como fallback `user_interaction_required`) |
| **Ender-3 V2** (Marlin USB via `lapin-serial-daemon`) | Troca programada no fatiador (`M600`) em firmware **100% stock** | **Interceptação no host (`Host-Managed M600`)**: o `lapin-serial-daemon` lê o `.gcode` linha por linha antes de enviar na serial, intercepta o `M600` usando o mesmo parser canônico do validador, executa macro segura de estacionamento/troca e muda o estado para `paused` com `attention` | **Zero hardware extra e zero troca de firmware.** Funciona na Ender-3 V2 stock mesmo sem `ADVANCED_PAUSE_FEATURE` |
| **Ender-3 V2** (Marlin USB com firmware `mriscoc` ou Marlin custom) | `M600` nativo do firmware, sensor ligado na placa 4.2.2/4.2.7 ou prompt de tela | Parser serial para `//action:pause`, `//action:paused`, `//action:prompt_begin/button/show/end` e `echo:busy: paused for user` (hoje já recebido em `state-machine.ts:1429`, mas sem sinalizar atenção), em modo **firmware-managed** (sem duplo park) | Firmware com `HOST_ACTION_COMMANDS` / `HOST_PROMPT_SUPPORT` (ou `busy: paused for user`; resposta remota `M108`/`M876` depende de `EMERGENCY_PARSER`) |
| **Ender-3 V2** (stock, sem mexer no firmware) | Fim de filamento físico no meio da impressão | **Sensor switch externo (~R\$ 15 a R\$ 30) ligado no GPIO do Raspberry Pi 4**, monitorado via `gpiomon` (`libgpiod`) pelo `lapin-serial-daemon`, disparando a mesma macro de troca no host | Hardware simples (1 microswitch passivo + 2 fios em pino GPIO + GND do Pi 4) + grupo `gpio` no `systemd`. Etapa `F5` opcional |
| **Ender-3 V2** (stock, sem nenhum sensor físico) | Fim de filamento sem `M600` no arquivo | **Não existe detecção confiável só por software.** Sem sensor físico (na placa ou no Pi), o firmware continua extrusando no ar e retorna `ok` normal | Exige um sensor físico (Etapa `F5` no GPIO do Pi ou sensor na placa). Detecção por câmera/IA fica fora de escopo por falsos positivos e limite de CPU do Pi 4 |

### Ponto crítico já encontrado no código atual

Hoje `packages/gcode/src/metadata-parser.ts:25-45` classifica `M600`, `M0`, `M1`, `M25` e `M125` em `DANGEROUS_STANDARD_COMMANDS`, bloqueando qualquer `.gcode` com troca de filamento antes mesmo do envio. Isso foi uma trava correta enquanto o Hub não sabia lidar com pausas interativas. Na Etapa `F1`, apenas `M600` passa a ser tratado como comando de pausa controlada com função de reconhecimento canônica compartilhada entre `@lapin/gcode` e `@lapin/serial-daemon`, mantendo `M0`, `M1`, `M25`, `M125` e demais comandos perigosos bloqueados.

---

## 2. Arquitetura e Contrato Compartilhado

### 2.1. Novo bloco `attention` em `PrinterStatus` (`packages/shared/src/types/printer.ts`)

Não criar um novo valor em `PrinterOperationalStateSchema` (`offline | idle | heating | printing | paused | error`) para evitar quebrar reconciliação de boot, trava da mesa (`bed-state.ts`) e a futura fila de impressão (`print-queue.md`). Em vez disso, adicionar um campo estruturado com default retrocompatível `attention: PrinterAttentionSchema.nullable().default(null)` em `PrinterStatusSchema` (preservando snapshots antigos do `lapin-serial-daemon` durante rollouts independentes e fixtures existentes; incluir `attention: null` nos fallbacks offline de `PrinterService.safeGetStatus` em `printer.service.ts:711-726` e `MarlinIpcAdapter` em `marlin-ipc.adapter.ts:215-230`):

```ts
export const PrinterAttentionKindSchema = z.enum([
  "filament_runout",           // Evidência forte de fim de filamento (sensor Klipper, GPIO ou mensagem de runout)
  "filament_change",           // Evidência forte de troca programada (M600 no host, macro/prompt M600)
  "user_interaction_required", // Máquina pausou/travou esperando ação humana sem causa de filamento confirmada
  "heater_unconfirmed_alert",  // Alerta térmico crítico já existente (HEATERS_MAY_BE_ON)
]);

export const PrinterAttentionSourceSchema = z.enum([
  "klipper_filament_sensor",
  "klipper_prompt",
  "klipper_display_message",
  "klipper_unexpected_pause",
  "gcode_m600_host",
  "marlin_host_action",
  "marlin_busy_user",
  "pi_gpio_sensor",
  "thermal_safety",
]);

export const PrinterAttentionActionSchema = z.enum([
  "resume",
  "cancel",
  "purge_short",
  "reheat_nozzle",
  "klipper_load_filament",
  "klipper_unload_filament",
  "klipper_purge_more",
  "marlin_continue_m108",
  "marlin_prompt_select",
]);

export const PrinterAttentionSchema = z.object({
  kind: PrinterAttentionKindSchema,
  severity: z.enum(["warning", "critical"]),
  source: PrinterAttentionSourceSchema,
  since: z.string().datetime(),
  hotendCooledForSafety: z.boolean().default(false),
  changeIndex: z.number().int().positive().nullable().default(null),
  totalPlannedChanges: z.number().int().positive().nullable().default(null),
  // Texto sanitizado vindo do firmware/prompt, exibido apenas em detalhe recolhível.
  rawPromptTitle: z.string().max(120).nullable().default(null),
  rawPromptText: z.string().max(240).nullable().default(null),
  // Ações permitidas via allowlist fechada (nunca G-code livre vindo da rede/serial).
  allowedActions: z.array(PrinterAttentionActionSchema).default(["resume", "cancel"]),
  // Para prompts Marlin M876, rótulos sanitizados associados ao índice 0..5.
  promptOptions: z
    .array(z.object({ index: z.number().int().min(0).max(5), label: z.string().max(48) }))
    .max(6)
    .default([]),
});
```

Regras de honestidade de estado:
1. **Pausa manual no Hub (`POST /api/printers/:id/pause`)** mantém `state: "paused"` com `attention: null`. A UI diferencia "Pausada pelo usuário" de "Precisa de atenção".
2. **Prioridade de severidade:** `heater_unconfirmed_alert` (`critical`) sempre tem precedência sobre avisos de filamento (`warning`).
3. **Nunca adivinhar "filamento" sem evidência:** se a impressora pausou sozinha sem sensor de filamento acionado, sem `M600` e sem texto de filamento no prompt/display, emitir `kind: "user_interaction_required"` ("Impressora pausou e aguarda atenção na bancada"), nunca inventar "troca de filamento".

### 2.2. Contrato `PrinterAdapter`, política de autorização e eventos no `HubEventBus`

1. **Contrato `PrinterAdapter` (`packages/shared/src/adapter.ts`):**
   - Adicionar `plannedFilamentChanges?: number` em `AdapterStartPrintRequest` (para que `MarlinPrinterSession` conheça `totalPlannedChanges` sem reler o arquivo inteiro).
   - Adicionar método opcional `executeAttentionAction?(input: AttentionActionInput): Promise<void>` em `PrinterAdapter`, coberto na suíte compartilhada `adapter-contract.test.ts` (`docs/ops/prevencao-de-falhas.md:38`).
   - Opcionalmente expor `supportsGcodeM600?(): boolean | null` (usado pelo `MoonrakerAdapter` com base em `printer.objects.list` para saber se `gcode_macro M600` existe).
2. **Política única de autorização (coerente com `printers.routes.ts:106-145`):**
   - No Hub atual, `pause`, `resume` e `cancel` exigem `requireAuth` (qualquer usuário autenticado do laboratório pode operar a bancada fisicamente e tudo fica gravado com `actor.id` no `audit_log`).
   - `POST /api/printers/:id/attention-action` segue exatamente essa mesma regra (`requireAuth` + validação CSRF `Origin`/`Host`/Fetch Metadata + registro obrigatório no `audit_log` com ação, motivo e `confirmPhysicalReady`), evitando um bloqueio artificial que impediria outro bolsista na bancada de concluir a troca ou seria contornável chamando `/resume`.
3. **Ponto único de emissão de eventos (`packages/shared/src/types/events.ts` e `apps/hub/src/app.ts`):**
   - Adicionar `printer.attention_required` e `printer.attention_cleared` no `HubEventBus`.
   - Centralizar a detecção de borda (transição `null -> non-null`, troca de `kind` ou `non-null -> null`) em um único ponto no Hub ao receber `onStatusChange` dos adaptadores, evitando deriva entre `MoonrakerAdapter`, `MarlinIpcAdapter` e `MockPrinterAdapter`.
   - No `HubContext.tsx` / `ws-sync.ts`, deduplicar notificações/sons do navegador por `(printerId, attention.kind, attention.since)` para não disparar alertas duplicados durante `refreshAll()` ou reconexão do WebSocket.

---

## 3. Detalhamento por Camada e Etapas Atômicas

### Etapa F1: Contrato compartilhado, gramática canônica de `M600` e validação segura (`@lapin/shared` + `@lapin/gcode`)

**Arquivos principais:**
- `packages/shared/src/types/printer.ts`
- `packages/shared/src/types/events.ts`
- `packages/shared/src/types/job.ts`
- `packages/shared/src/adapter.ts`
- `packages/shared/src/errors.ts`
- `packages/gcode/src/metadata-parser.ts`
- `packages/gcode/src/validator.ts`

**Mudanças:**
1. **Função pura compartilhada de reconhecimento canônico de `M600`** (exportada em `@lapin/shared` ou `@lapin/gcode` e consumida tanto por `metadata-parser.ts` quanto por `apps/serial-daemon/src/protocol.ts`):
   - Elimina parser differential (Classes 1 e 2 de `docs/ops/prevencao-de-falhas.md`): reconhece exatamente a mesma gramática (`M600`, `M0600`, `M 600`, `M600X10`), rejeita subcódigo decimal (`M600.1`), e extrai parâmetros nomeados.
2. **Validação semântica de `M600` em `packages/gcode/src/metadata-parser.ts`:**
   - Remover `"M600"` de `DANGEROUS_STANDARD_COMMANDS` (`metadata-parser.ts:45`) e criar `handleFilamentChangeCommand(rawArgs)`:
     - Rejeitar notação científica/hex e letras desconhecidas ou duplicadas.
     - Validar coordenadas com a semântica real do `M600` sem mutar `posX`/`posY`/`posZ` do `MetadataAccumulator` (pois após `M600` a impressora retorna à posição da peça):
       - `X` e `Y` (absolutos de park, se presentes): registrar em limites de verificação de `M600` para validar contra `[0..bedX]` e `[0..bedY]` com tolerância de `validator.ts`.
       - `Z` (elevação **relativa** no Marlin/Klipper): exigir `Z >= 0` e `(posZ ?? 0) + Z <= bedZ + tolerance`.
       - `E`, `U`, `L` (retração/descarga/carga; `E` costuma ser negativo como `E-5`): exigir `Math.abs(val) <= 1000`.
       - `B` (beeps) e `T` (extruder/tool): inteiros não-negativos pequenos (`0..20` e `0..4`).
     - Incrementar `filamentChangeCount`, registrar a camada atual (quando houver `;LAYER:N`) e sincronizar/clonar esses contadores no `altAccumulator` (`metadata-parser.ts:263-276`) para que `/M600` ou `M600 (x)` não burlem o limite máximo de 30 trocas (`GCODE_EXCESSIVE_FILAMENT_CHANGES`).
   - Também contabilizar `PAUSE` (já aceito em `metadata-parser.ts:54-71`) em `filamentChangeCount` ou em contador explícito `plannedPauseCount` quando presente em G-code Klipper, para avisar o usuário antes do envio.
   - Manter `M0`, `M1`, `M25`, `M125` bloqueados em `DANGEROUS_STANDARD_COMMANDS`.
3. **Metadados e códigos de erro retrocompatíveis:**
   - Em `GcodeMetadataSchema` (`packages/shared/src/types/job.ts:42-60`), adicionar `filamentChangeCount: z.number().int().nonnegative().default(0)` e `filamentChangeLayers: z.array(z.number().int()).default([])` (opcionais/com default para não quebrar jobs antigos no SQLite).
   - Em `packages/shared/src/errors.ts`, registrar `GCODE_HAS_FILAMENT_CHANGE`, `GCODE_EXCESSIVE_FILAMENT_CHANGES`, `GCODE_M600_UNSUPPORTED_ON_PRINTER` e `PRINTER_COLD_EXTRUSION`.
   - Em `packages/gcode/src/validator.ts`:
     - Quando `metadata.filamentChangeCount > 0`, emitir warning `GCODE_HAS_FILAMENT_CHANGE` com `params: { count: metadata.filamentChangeCount, layers: metadata.filamentChangeLayers.slice(0, 10).join(", ") }` (apenas `string | number`, compatível com `ValidationIssueSchema.params` em `job.ts:66`).
     - Manter `requiresConfirmation: true` (comportamento natural de `validator.ts:116` e `print-guard.ts:89`): exige que o usuário marque o checkbox confirmando que está ciente de que a peça terá pausa para troca manual de filamento.
     - Para impressoras `moonraker` em que o adaptador confirmou via `printer.objects.list` que `gcode_macro M600` **não** existe, adicionar warning forte `GCODE_M600_UNSUPPORTED_ON_PRINTER` avisando que a K1 Max sem **M600 Support** pode ignorar a troca e continuar imprimindo sem pausar.
4. **Testes obrigatórios (F1):**
   - `M600`, `M0600`, `M 600 X10 Y10 Z5 E-5 U50 L30` aprovados com `filamentChangeCount === 1`, `requiresConfirmation === true` e `posX/posY/posZ` inalterados.
   - `M600.1`, `M600 X9999`, `M600 Z-5`, `M600 Z500`, `M600 E4e2`, `M600 U1500` e arquivo com 31 `M600` (inclusive via `/M600`) rejeitados.
   - Jobs legados no SQLite sem `filamentChangeCount` continuam passando no `GcodeMetadataSchema`.
   - `M25`, `M0`, `M1`, `M125`, `M112` continuam bloqueados.

---

### Etapa F2: Detecção completa no `MoonrakerAdapter` e controle seguro no `@lapin/hub`

**Arquivos principais:**
- `apps/hub/src/adapters/moonraker-protocol.ts`
- `apps/hub/src/adapters/moonraker.adapter.ts`
- `apps/hub/src/adapters/mock.adapter.ts`
- `apps/hub/src/services/printer.service.ts`
- `apps/hub/src/services/print.service.ts`
- `apps/hub/src/routes/printers.routes.ts`
- `apps/hub/src/app.ts`

**Mudanças no `MoonrakerAdapter`:**
1. **Descoberta dinâmica de objetos Klipper (WS e HTTP fallback):**
   - Ao abrir o WS (e novamente em `notify_klippy_ready` em `moonraker.adapter.ts:1175-1186`), consultar `printer.objects.list` com timeout curto.
   - Se `printer.objects.list` falhar ou expirar, **não derrubar o WebSocket**: fazer fallback seguro para o conjunto base `SUBSCRIBE_OBJECTS` (já incluindo `display_status: ["progress", "message"]` e `pause_resume: ["is_paused"]`).
   - Quando disponível, descobrir até 8 objetos `filament_switch_sensor <nome>` / `filament_motion_sensor <nome>` (com sanitização de nome) e registrar se `gcode_macro M600` está presente (`hasM600Macro: boolean | null`).
   - Assinar no WS e incluir também no `pollStatusOnce()` (`moonraker.adapter.ts:270-275`):
     - `print_stats`: `["state", "filename", "total_duration", "print_duration", "filament_used", "message"]`
     - `display_status`: `["progress", "message"]`
     - `pause_resume`: `["is_paused"]`
     - `extruder` / `heater_bed`: `["temperature", "target"]`
     - Cada sensor de filamento descoberto: `["filament_detected", "enabled"]`
2. **Leitura de `notify_gcode_response` e hidratação com `/server/gcode_store?count=200`:**
   - Tratar `method === "notify_gcode_response"` em `moonraker.adapter.ts:1154`:
     - Parser dedicado do protocolo Klipper `action:prompt_*` (`prompt_begin`, `prompt_text`, `prompt_button`, `prompt_show`, `prompt_end`).
     - **Allowlist fechada em `action:prompt_button <label>|<macro>|<style>`:** mapear `<macro>` apenas contra o mapa fixo (`LOAD_FILAMENT` -> `klipper_load_filament`, `UNLOAD_FILAMENT` -> `klipper_unload_filament`, `PURGE` / `PURGE_MORE` -> `klipper_purge_more`, `RESUME` -> `resume`, `CANCEL_PRINT` -> `cancel`). Qualquer outro macro é descartado.
     - Também registrar textos recentes de runout/M600 (`M600`, `Filament runout`, `Change filament`, `PAUSE_NO_FILAMENT`) para diferenciar `filament_runout` de `filament_change`.
   - **Recuperação após restart do `lapin-hub` ou queda de WS:** ao conectar/subscrever com `print_stats.state === "paused"` ou `pause_resume.is_paused === true`, consultar `GET /server/gcode_store?count=200` (respeitando `maxResponseBytes` e timeout curto) para reconstruir prompts ainda abertos sem `action:prompt_end` posterior. Se o prompt já tiver saído da janela de 200 entradas, cair no sensor (`filament_runout`) ou em `user_interaction_required`.
3. **Classificação determinística de `attention` e `resume()` não-otimista:**
   - Quando `rawPrintState === "paused"` (ou `pause_resume.is_paused === true`):
     - Se algum sensor habilitado reportar `filament_detected === false` -> `kind: "filament_runout"`, `source: "klipper_filament_sensor"`.
     - Senão, se houver prompt ativo ou mensagem recente em `display_status.message` / `print_stats.message` / `gcode_store` indicando filamento ou `M600` -> `filament_change` (ou `filament_runout` se mencionar runout/sem filamento).
     - Senão, se `!this.hubInitiatedPause` -> `kind: "user_interaction_required"`, `source: "klipper_unexpected_pause"`. *(Decisão fail-closed explícita: após restart do `lapin-hub`, `hubInitiatedPause` inicia `false`, então uma pausa em andamento na K1 Max aparece como `user_interaction_required` até a equipe conferir ou retomar, em vez de esconder uma pausa real.)*
     - Senão (pausa manual iniciada no Hub sem sensor/prompt) -> `attention: null`.
   - **Corrigir `resume()` otimista (`moonraker.adapter.ts:613-617`):**
     - Se algum sensor habilitado ainda reportar `filament_detected === false`, recusar `resume` sem confirmação ou exigir `confirmPhysicalReady: true` (evitando clicar em Retomar antes de inserir o novo filamento).
     - Não apagar otimisticamente `attention` nem forçar `state = "printing"` antes de receber confirmação de telemetria quando houver sensor vazio; ao receber `rawPrintState === "printing"` (ou estado terminal), limpar `attention`, prompt e `hubInitiatedPause`.
   - Usar `this.resumeTimeoutMs` (não `requestTimeoutMs` curto) ao disparar macros Klipper `LOAD_FILAMENT`, `UNLOAD_FILAMENT` e `PURGE` via `POST /printer/gcode/script`, pois aquecimento e carga de filamento seguram o `gcode_mutex` por 1 a 3 minutos (`docs/ops/prevencao-de-falhas.md:60`).
4. **Rota segura e preemptável no Hub (`POST /api/printers/:id/attention-action`):**
   - Em `apps/hub/src/routes/printers.routes.ts`: `requireAuth` + proteção CSRF (`Origin`/`Host`/Fetch Metadata) + `setRouteSocketTimeout(request, reply, 610_000)` (igual `/resume` em `printers.routes.ts:125`).
   - Em `apps/hub/src/services/print.service.ts`: usar **exatamente o mecanismo preemptável de `pauseResumeLocks` + `cancelEpochs`** (em `print.service.ts:46-48, 658-661`), nunca prender `printerLocks` em operação longa, garantindo que `cancelPrint()` sempre preempte `reheat_nozzle`, `purge_short`, `klipper_load_filament` ou `resume` sem retornar `409 PRINTER_START_CONFLICT`.
   - Aceitar apenas `{ action: PrinterAttentionAction, confirmPhysicalReady?: boolean, promptOptionIndex?: number }`, validar se `action` está em `status.attention.allowedActions` e gravar `audit_log` com `actor.id`, `printerId`, `action` e `attention.kind`.
5. **Simulação no `MockPrinterAdapter`:**
   - Suportar `M600` em `.gcode` simulado e método/gatilho de teste para `filament_runout` e `filament_change`, permitindo validar todo o fluxo e a UI no Chrome sem impressora física.

**Testes obrigatórios (F2):**
- `filament_switch_sensor filament_sensor` com `filament_detected: false` + `paused` gera `filament_runout` e emite `printer.attention_required` uma única vez na borda.
- Prompt Klipper com botão malicioso (`Exploit|SAVE_CONFIG` ou `Shell|FIRMWARE_RESTART`) é ignorado; chamada HTTP tentando ação fora da allowlist retorna `400`.
- `printer.objects.list` falhando no open faz fallback para `SUBSCRIBE_OBJECTS` sem derrubar WS; `notify_klippy_ready` redescobre sensores.
- Restart do `MoonrakerAdapter` com máquina em `paused` reconstrói alerta via sensores e `/server/gcode_store?count=200`.
- `cancelPrint()` chamado concorrentemente durante `klipper_load_filament` ou `reheat_nozzle` **preempta** sem retornar `409`.
- Requisição sem sessão retorna `401`; sem `Origin` válido retorna `403`.

---

### Etapa F3: Troca de filamento no host (`Host-Managed M600`) e sinais Marlin no `@lapin/serial-daemon`

**Arquivos principais:**
- `apps/serial-daemon/src/protocol.ts`
- `apps/serial-daemon/src/safety-macros.ts`
- `apps/serial-daemon/src/state-machine.ts`
- `apps/serial-daemon/src/ipc-server.ts`
- `apps/hub/src/adapters/marlin-ipc.adapter.ts`

**Mudanças:**
1. **Rastreamento de extrusão `lastE` em `SavedMotionState` (`safety-macros.ts:5-18` e `state-machine.ts:1790-1891`):**
   - Adicionar `lastE: number | null` em `SavedMotionState` e rastrear `E` em `updateMotionStateFromCommand()` (em `G0`/`G1`/`G2`/`G3` respeitando `relativeExtrusion`, e em `G92` / `G92 E<val>`).
   - Em `buildSafeResumeMacro`: após o prime em `M83` e imediatamente antes de restaurar `M82`, emitir `G92 E<savedE>` sempre que `!saved.relativeExtrusion && saved.lastE !== null`. Isso impede que `purge_short` (+8,5 mm líquidos por clique) ou troca manual desloquem o contador `E` absoluto do firmware e façam o próximo `G1 E...` retrair o filamento inteiro na peça.
2. **Macro de troca de filamento e purga segura (`safety-macros.ts`):**
   - Criar `buildFilamentChangeParkMacro(limits, motion, nozzleCurrent)`:
     - Retrai `5 mm` (somente se `nozzleCurrent >= 170 °C`, via `M83` + `G1 E-5 F1800`).
     - Sobe `Z` em até `20 mm` (clampado em `bedZ - lastZ`, somente se `homedZ || hasKnownZ`).
     - Move para `X0 Y0` (mesmo ponto padronizado de `safety-macros.ts:155`, clampado em `limits`, somente se `homedX && homedY`).
     - Envia `M84 S0` para manter os motores travados durante a troca na bancada.
     - Envia `M117 Trocar filamento` (dentro do teto de 70 bytes UTF-8 de `protocol.ts:14`).
   - Criar `buildPurgeShortMacro(nozzleCurrent)`:
     - Exige `nozzleCurrent >= 170 °C` (senão falha com `PRINTER_COLD_EXTRUSION`) e máquina estacionada em `paused`.
     - Envia `M83`, `G1 E10 F180` (purga controlada de 10 mm) e `G1 E-1.5 F1800` (alívio anti-gotejamento).
     - Atualiza o `retractedE` pendente no contexto de pausa ativa para `1.5` (nunca mantendo `5 mm`, evitando despejar `+3,5 mm` extras em cima da peça no resume).
3. **Contexto de pausa ativa na sessão + polling de temperatura em pausa (`state-machine.ts`):**
   - Promover `savedNozzleTarget`, `savedBedTarget`, `pauseMode` (`"none" | "hub_manual" | "host_filament_change" | "firmware_managed"`), `hotendIdleTimer`, `attention`, `attentionActionInFlight` e `plannedFilamentChanges` para campos da classe `MarlinPrinterSession` (hoje `savedNozzleTarget`/`savedBedTarget` são locais a `handlePauseBoundary()` em `state-machine.ts:925-926`).
   - **Manter fallback polling de `M105` durante `state === "paused"`** quando não houver `M155` recente (somente quando `this.inFlight === null && !this.attentionActionInFlight && !this.resuming`), evitando temperatura congelada em Ender-3 V2 stock após `M104 S0` ou `HOTEND_IDLE_TIMEOUT` nativo do Marlin.
   - Antes de `purge_short`, se a última leitura de temperatura tiver mais de `tempPollIntervalMs`, forçar um `M105` fresco antes de verificar `nozzleCurrent >= 170`.
   - Não expor `reheat_nozzle` em `allowedActions` se `savedNozzleTarget < 170`.
4. **Interceptação `Host-Managed M600` (`state-machine.ts`):**
   - Usar a função canônica compartilhada (Etapa `F1`) antes de enviar cada linha do `.gcode`.
   - Ao encontrar `M600` (modo padrão `host`):
     1. Não envia `M600` cru para a placa.
     2. Salva `savedNozzleTarget`, `savedBedTarget` e `savedMotion` (incluindo `lastE`).
     3. Executa `buildFilamentChangeParkMacro(...)` e entra em `state = "paused"`, `pauseMode = "host_filament_change"`, com `attention = { kind: "filament_change", source: "gcode_m600_host", changeIndex, totalPlannedChanges, allowedActions: [...] }`.
     4. Inicia `hotendIdleTimer` (`hotendIdleTimeoutMs`, padrão `15 * 60 * 1000` ms): ao vencer (e somente se nenhuma ação de atenção ou resume estiver rodando), envia `M104 S0` (desliga **só o bico**, mantendo mesa e `M84 S0`), marca `hotendCooledForSafety: true` e emite status.
     5. No `resume()`: limpa `hotendIdleTimer`, atualiza leitura `M105` se necessário, delega ao `buildSafeResumeMacro` completo passando **ambos** `targetBedTemp: savedBedTarget` e `targetNozzleTemp: savedNozzleTarget` (cobrindo tanto `hotendIdleTimer` quanto `HOTEND_IDLE_TIMEOUT` nativo do Marlin), usa o `retractedE` atualizado (`5` ou `1.5` após purga), emite `G92 E<savedE>` em `M82`, limpa `attention` e continua da linha seguinte.
     6. No `cancel()`: limpa `hotendIdleTimer`, aborta qualquer ação de atenção (`reheat_nozzle` / `purge_short`) e executa imediatamente `M108` + `executeSafeCancelMacro()` + verificação `M105` `0 °C`.
5. **Separação explícita de pausa `firmware_managed` (`//action:pause` / `//action:prompt_*` / `busy: paused for user`):**
   - Em `protocol.ts`: adicionar tipos `host_action` (`//action:pause|paused|resume|resumed|cancel|notification`) e `host_prompt` (`//action:prompt_begin|button|show|end`).
   - Quando o firmware custom (`mriscoc`/Marlin) emitir `//action:pause` ou `//action:paused` fora de um `pauseRequested` do Hub, entrar em `pauseMode = "firmware_managed"`: **suspender o envio de novas linhas sem rodar `buildSafePauseMacro`/`buildSafeResumeMacro`** (evita dupla elevação Z / duplo park por cima do estacionamento que o firmware já fez).
   - Quando `busy: paused for user` chegar repetidamente (2 eventos seguidos ou > 3 s sem `ok`) ou `//action:prompt_show` estiver ativo com comando `inFlight` bloqueado, enviar `M108` (`marlin_continue_m108`) ou `M876 S<index>` (`marlin_prompt_select`, inteiro `0..5`) via `writeRawWithTimeout` fora do lockstep `inFlight` (igual `state-machine.ts:477-481`), documentando na UI que a ação remota depende de `EMERGENCY_PARSER` no firmware e indicando o LCD como alternativa física.
6. **Unificação de `HEATERS_MAY_BE_ON` e propagação IPC:**
   - Quando `this.thermalAlert` estiver ativo, preencher `attention = { kind: "heater_unconfirmed_alert", severity: "critical", source: "thermal_safety", ... }` (complementando a tradução do ponto 3.3 do `relatorio-de-melhorias.md`).
   - Em `apps/serial-daemon/src/ipc-server.ts`: aceitar `plannedFilamentChanges` opcional em `POST /v1/printers/:id/print` e expor `POST /v1/printers/:id/attention-action` (autenticado por `X-Lapin-Ipc-Token` e com timeout longo de socket para `reheat_nozzle`).
   - Em `apps/hub/src/adapters/marlin-ipc.adapter.ts:247-254`: emitir `onStatusChange` também quando `attention` mudar (mesmo que `state` continue `"paused"`).

**Testes obrigatórios (F3):**
- `.gcode` em modo `M82` com `M600` + 2 cliques em `purge_short` + `resume`: prova `retractedE === 1.5`, emissão de `G92 E<savedE>` antes de `M82`, retorno exato a `(X, Y, Z)` e conclusão do arquivo sem retração indevida.
- Variantes `M 600` e `M600X10` interceptadas no host (nenhum `M600` vaza para a serial).
- Ender-3 V2 sem `M155`: polling `M105` continua durante `state === "paused"`; após `M104 S0` do timer de 15 min, `purge_short` lê temperatura fresca (`< 170 °C`) e recusa com `PRINTER_COLD_EXTRUSION`.
- Timer de 15 min + simulação de `HOTEND_IDLE_TIMEOUT` desligando mesa: `resume()` envia `M190 S<savedBedTarget>` e `M109 S<savedNozzleTarget>` antes de mover.
- `cancel()` durante espera de `M600`, durante `reheat_nozzle` (`M109`) ou durante `purge_short` limpa `hotendIdleTimer` e confirma `0 °C`.
- Pausa `firmware_managed` (`//action:pause` + `//action:prompt_begin/button/show`): não envia park duplicado, envia `M876 S<index>` via escrita raw fora do `inFlight` e rejeita índice fora de `0..5`.

---

### Etapa F4: Interface "Precisa de atenção" no `@lapin/web`

**Arquivos principais:**
- `apps/web/src/strings/pt-br.ts`
- `apps/web/src/core/printer-view-model.ts`
- `apps/web/src/pages/upload/upload-view-model.ts`
- `apps/web/src/pages/upload/ValidationReportCard.tsx`
- `apps/web/src/components/PrinterCard.tsx`
- `apps/web/src/components/PrinterStateCallout.tsx`
- `apps/web/src/components/AttentionBanner.tsx` (novo)
- `apps/web/src/components/ResumeAfterAttentionModal.tsx` (novo)
- `apps/web/src/pages/DashboardPage.tsx`
- `apps/web/src/pages/PrinterDetailPage.tsx`
- `apps/web/src/context/HubContext.tsx`
- `apps/web/src/styles/printers.css`, `detail.css`, `modals.css`

**Mudanças de UX, design tokens e acessibilidade:**
1. **Resolução limpa de estados em `printer-view-model.ts` e no card/detalhe:**
   - Hoje `PrinterCard.tsx:143` e `PrinterDetailPage.tsx:275` renderizam `{busy ? <PrintProgressBlock /> : <PrinterStateCallout />}` (e `isPrinterBusy()` inclui `paused`).
   - Quando `status.attention !== null` e `status.state === "paused"`, renderizar um **callout compacto de atenção junto com a barra/porcentagem de progresso** no mesmo bloco (sem depender do ramo `!busy` do `PrinterStateCallout`), mantendo o card enxuto em `320x568` e `390x844`.
   - Em `printer-view-model.ts`:
     - Diferenciar `paused` manual (`attention === null`) de `paused` com `attention` (`warning`) e `error`/`heater_unconfirmed_alert` (`critical`).
     - Promover qualquer impressora com `status.attention !== null` para o filtro/KPI `"attention"` (saindo de `"printing"`), preservando o botão `resetError` (`PrinterDetailPage.tsx:313`) quando `state === "error"`.
     - Em `sortDashboardPrinters`: fixar impressoras com `attention` (crítico primeiro, depois aviso) no topo antes da ordenação secundária (`bay`, nome ou estado) para que nenhum alerta fique escondido abaixo da dobra no celular.
   - Reutilizar exclusivamente os tokens semânticos de `apps/web/src/styles/tokens.css:65-78` (`--warn`, `--warn-bg`, `--warn-border`, `--err`, `--err-bg`, `--err-border`), sem hex ou `rgba()` fora de `tokens.css`.
2. **Hierarquia imediata no `DashboardPage` e `PrinterCard`:**
   - Exibir `AttentionBanner` compacto no topo do Dashboard quando 1+ máquinas exigem atenção, com atalho direto para abrir ou rolar até a impressora.
   - Badge específico: **"Fim de filamento"**, **"Troca de filamento"**, **"Precisa de atenção"** ou **"Alerta térmico"**.
   - Botões com alvo tátil mínimo `44x44px` em `pointer: coarse`: **"Já troquei · Retomar"** (abre `ResumeAfterAttentionModal` com confirmação de 1 passo: *"Confirmo que o novo filamento está carregado e o bico está limpo"*) e **"Cancelar"**.
3. **Tela de detalhe (`PrinterDetailPage`):**
   - Painel guiado com origem do sinal em português, tempo aguardando (`since`), aviso se `hotendCooledForSafety === true`, botões filtrados por `allowedActions` (na Ender-3 V2: **Reaquecer bico**, **Purgar 10 mm** desabilitado abaixo de 170 °C com explicação, **Retomar impressão**; na K1 Max com prompt Guilouz: **Carregar filamento**, **Purgar mais**, **Retomar impressão**; em Marlin `busy: paused for user`: **Enviar continuar (M108)** com nota sobre confirmar no LCD se o firmware não suportar `EMERGENCY_PARSER`) e acordeão recolhido "Detalhes técnicos do firmware".
4. **Pré-aviso no Upload (`ValidationReportCard` + `upload-view-model.ts`):**
   - Adicionar `GCODE_HAS_FILAMENT_CHANGE`, `GCODE_EXCESSIVE_FILAMENT_CHANGES` e `GCODE_M600_UNSUPPORTED_ON_PRINTER` em `COVERED_CHECK_CODES` (`upload-view-model.ts:23-32`) e em `pt-br.ts`.
   - Mostrar claramente quantas trocas `M600` existem, em quais camadas e (quando aplicável na K1 Max) se o macro `M600` está ausente na impressora.
5. **Notificações e som compatíveis com a CSP (`security-guards.ts:6-17`):**
   - Título dinâmico da aba: `(N) Atenção · LAPIN Print Hub`.
   - Toggle opt-in no `/profile` / popover da conta (salvo em `localStorage`):
     - **Som suave de alerta:** sintetizado via **Web Audio API (`AudioContext` + `OscillatorNode`)** desbloqueada no clique do toggle (0 violações de `default-src 'self'`; nunca usar `<audio src="data:...">` ou `blob:`).
     - **Notificações do navegador:** exibir o toggle apenas quando `window.isSecureContext && "Notification" in window` (com explicação curta quando acessado por HTTP puro na LAN, onde navegadores bloqueiam `Notification`), pedindo `Notification.requestPermission()` somente em clique explícito do usuário.
   - Deduplicar alertas recebidos por `(printerId, attention.kind, attention.since)` no `HubContext.tsx`.
6. **Validação visual obrigatória (F4):**
   - Testar no Chrome em `1440x900`, `1024x768`, `390x844` e `320x568` (com `A+` a 110% e `prefers-reduced-motion`), 0 erros de console, 0 violações de CSP, 0 overflow horizontal e 0 sobreposição de controles.

---

### Etapa F5 (Opcional): Sensor físico de filamento no GPIO do Raspberry Pi 4 para a Ender-3 V2 stock

Esta etapa permite detectar **fim de filamento inesperado** na Ender-3 V2 stock **sem trocar o firmware da impressora e sem soldar nada na placa**.

**Hardware necessário (~R\$ 15 a R\$ 30):**
- 1 sensor de filamento mecânico simples (microswitch passivo de 2 fios `COM` + `NO/NC`) ou módulo óptico 3,3 V compatível com o nível lógico do Raspberry Pi 4 (**nunca ligar saída de 5 V direto num pino GPIO do Pi 4**).
- Ligação recomendada (switch mecânico passivo): 1 fio no pino `GPIO17` (pino físico 11) e 1 fio no `GND` (pino físico 9), usando pull-up interno do Pi 4.

**Implementação segura sem módulo nativo C++ no `@lapin/serial-daemon`:**
- **Permissão no `systemd` (`deploy/systemd/lapin-serial-daemon.service:19`):** atualizar `SupplementaryGroups=dialout` para `SupplementaryGroups=dialout gpio` (mantendo `NoNewPrivileges=yes`), permitindo acesso a `/dev/gpiochip0` sem root.
- Criar `apps/serial-daemon/src/gpio-filament-sensor.ts` com interface mockável `FilamentSensorMonitor`:
  - Implementação Linux usa `child_process.spawn("gpiomon", args, { shell: false })` do pacote `gpiod`, com allowlist estrita de configuração (`chip` em `/^gpiochip[0-4]$/` e `line` inteiro na lista de pinos GPIO livres do Pi 4, evitando injeção de flags).
  - **Versão do `gpiod` no Raspberry Pi OS:** conferir na bancada `gpiomon --version` (Bookworm usa `libgpiod` v1.6 com `--bias=pull-up`; versões v2/Trixie usam `-b pull-up -c gpiochip0`).
  - **Debounce + cooldown obrigatórios:** exigir estado "sem filamento" estável por `1500 ms` contínuos antes de disparar e respeitar cooldown mínimo de `10 s` após retomada (`resume()`).
  - **Ativo apenas durante `state === "printing"`:** ignorar eventos de GPIO em `idle`, `heating`, `paused`, `offline` ou durante `G28`/homing inicial.
  - **Teardown garantido:** encerrar o processo filho `gpiomon` em `dispose()` e `removePrinter()` (sem deixar processos órfãos).
  - **Resiliência:** falha do `gpiomon` ou ausência do pacote `gpiod` apenas registra aviso estruturado sem derrubar o `lapin-serial-daemon` nem abortar impressões USB (Regra #3 do `AGENTS.md`).
  - **Ação ao disparar:** aciona o mesmo fluxo `Host-Managed M600` da Etapa `F3` com `kind: "filament_runout"` e `source: "pi_gpio_sensor"`.

---

## 4. Auditoria Pré-Implementação de Segurança, Falhas e Testes Adversariais

| Modo de falha ou abuso | Risco | Contramedida estrutural obrigatória | Teste adversarial 1-para-1 |
| :--- | :--- | :--- | :--- |
| Macro malicioso em `action:prompt_button` (ex.: `FIRMWARE_RESTART`, `SAVE_CONFIG`) | Execução remota de G-code arbitrário via prompt forjado | Allowlist fechada de `PrinterAttentionAction`; o Hub nunca repassa string de macro recebida do prompt | Prompt com botão `Exploit|SAVE_CONFIG` é ignorado e chamada HTTP com ação fora do enum retorna `400` |
| Deriva de parser `M600` (`M 600`, `M600X10`, `M600.1`) entre validador e serial-daemon | `M600` passa no validador mas vaza cru para Ender-3 V2 stock | Função pura canônica compartilhada entre `@lapin/gcode` e `@lapin/serial-daemon` | Teste valida que `M 600` e `M600X10` são interceptados no host e `M600.1` é rejeitado em ambos |
| Desalinhamento de `E` absoluto (`M82`) e duplo prime após `purge_short` | Retração brusca do filamento inteiro na peça ou blob de `+3,5 mm` sobre a peça | Rastrear `lastE` em `SavedMotionState`, atualizar `retractedE` para `1.5` após purga e emitir `G92 E<savedE>` antes de `M82` | Teste `M82` com `M600` + 2 purgas + `resume` comprova `G92 E<savedE>` e prime de apenas `1.5 mm` |
| `M600` com parâmetros fora dos limites (`X9999`, `Z-5`, `Z500`, `E4e2`, `U1500`) | Colisão mecânica ou extrusão excessiva | Validação semântica de todos os argumentos no `@lapin/gcode` (com `Z` relativo e `altAccumulator`) + park sempre clampado em `limits` no host | Arquivos com `M600 X9999`, `M600 Z-5`, `M600 E4e2` e 31 `/M600` são bloqueados |
| `attention-action` segurando `printerLocks` em operação lenta (`M109` / `LOAD_FILAMENT`) | Botão de cancelamento de emergência retornar `409` | Usar `pauseResumeLocks` + `cancelEpochs` preemptáveis por `cancelPrint()` e `setRouteSocketTimeout(..., 610_000)` | Teste chama `cancelPrint()` no meio de `reheat_nozzle` / `klipper_load_filament` e comprova preempção sem `409` |
| Temperatura congelada em pausa longa na Ender-3 V2 stock sem `M155` | `purge_short` executar com bico frio (`< 170 °C`) ou UI mentir temperatura | Polling `M105` mantido durante `state === "paused"` + leitura `M105` fresca antes de `purge_short` | Teste sem `M155` após `M104 S0` comprova recusa `PRINTER_COLD_EXTRUSION` sem enviar `G1 E` |
| Pausa longa (horas) sem retorno ou `HOTEND_IDLE_TIMEOUT` nativo do firmware | Carbonização de filamento no bico ou retomada com mesa/bico frios | `hotendIdleTimeoutMs` (15 min) desliga só o bico (`M104 S0`), preserva mesa e `M84 S0`; `resume()` sempre usa `buildSafeResumeMacro` com `savedBedTarget` e `savedNozzleTarget` | Teste comprova `M104 S0` automático, `M190` + `M109` no resume e `M84 S120` no cancelamento |
| Pausa `firmware_managed` (`//action:pause` / `busy: paused for user`) conflitando com park ou `inFlight` | Dupla elevação Z ou erro `CONCURRENT_IN_FLIGHT_COMMAND` em `M108`/`M876` | Modo `firmware_managed` sem park duplicado; `M108`/`M876` enviados via `writeRawWithTimeout` fora do `inFlight` | Teste envia `//action:pause` + `//action:prompt_show` e comprova ausência de park duplicado e envio limpo de `M876 S0` |
| Reinício do `lapin-hub` durante troca de filamento | Perda do alerta na tela ou `attention` oculto em pausa | Estado `attention` derivado da telemetria do daemon (SSE + `getStatus()`) e no Moonraker via sensores + `/server/gcode_store?count=200` | Teste reconecta `MoonrakerAdapter` e `MarlinIpcAdapter` com impressora pausada e comprova restauração de `attention` |
| Clique duplo no celular ou acesso sem sessão / cross-origin | Dupla purga na peça ou acionamento não autorizado | Lock síncrono no cliente + `pauseResumeLocks` no servidor + `requireAuth` + CSRF (`Origin`/`Host`/Fetch Metadata) + dedup de notificações | 2 chamadas concorrentes a `attention-action` executam 1 vez; sem cookie retorna `401`; `Origin` inválido retorna `403` |
| Ruído elétrico / permissão / processo órfão no sensor GPIO (Etapa F5) | Pausa falsa, `Permission denied` ou `gpiomon` zumbi | Grupo `gpio` no `systemd`, allowlist de chip/pino com `shell: false`, debounce `1500 ms`, cooldown `10 s`, ativo só em `printing`, kill em `dispose()` | Pulsos de `100 ms` geram 0 pausas; pulso de `1600 ms` pausa 1 vez; chip/pino inválido é rejeitado |

---

## 5. Checklist de Validação Física na Bancada (Dia do Raspberry Pi)

Antes de declarar a funcionalidade validada no laboratório, conferir fisicamente:

1. **K1 Max (`1.3.3.5` + Guilouz Helper Script):**
   - Rodar `curl -s http://<k1-ip>:7125/printer/objects/list` e registrar o nome exato do objeto `filament_switch_sensor` (esperado: `filament_switch_sensor filament_sensor`) e a presença de `gcode_macro M600`.
   - Instalar **M600 Support** pelo Guilouz Helper Script e inspecionar os comandos emitidos em `GET /server/gcode_store?count=50` durante um teste seco de `M600`.
   - Testar simulação de fim de filamento puxando um pedaço de filamento do sensor durante uma impressão pequena (1 camada) e conferir o alerta em tempo real no celular.
2. **Ender-3 V2 (USB + `lapin-serial-daemon`):**
   - Fatiar um cubo pequeno (5 min) no OrcaSlicer/Cura (em modo `M82` e em `M83`) com 1 `M600` na camada 5.
   - Enviar pelo Hub, confirmar aviso prévio e checkbox no `ValidationReportCard`, observar o estacionamento automático no host (`X0 Y0`), testar **Purgar 10 mm** + **Retomar** e conferir alinhamento perfeito das camadas sem retração indevida.
   - Testar também cancelar no meio da espera do `M600` e no meio do reaquecimento `M109`, confirmando bico e mesa a `0 °C`.
3. **Sensor GPIO na Ender-3 V2 (somente se executar Etapa F5):**
   - Verificar `gpiomon --version` e grupo `gpio` no Raspberry Pi OS do Pi 4.
   - Conferir com multímetro/inspeção que o sensor é switch passivo (sem 5 V indo para o pino GPIO do Pi).
   - Testar fechamento/abertura do switch e confirmar disparo após 1,5 s durante impressão e silêncio completo quando ociosa.

---

## 6. Instrução Pronta para Próxima Sessão

> Leia `AGENTS.md`, `docs/STATUS.md` e `docs/plans/filament-attention.md`. Confira o estado atual do repositório com `git status --short` antes de editar. Implemente as etapas `F1` a `F4` (deixando a Etapa `F5` de GPIO opcional para depois, salvo instrução em contrário), com testes adversariais 1-para-1 em cada etapa, `npm run check` verde, auditoria de segurança sobre as novas rotas/parsers e validação visual em navegador real nos 4 viewports exigidos pelo `AGENTS.md`.

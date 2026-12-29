# Blueprint Final de Implementação: Sistema de Fila de Impressão (Print Queue)

> **Estado em 14/12/2026.** Q1 a Q4 estão implementadas na cópia local. Consulte a [conferência dos cinco ajustes](roteiro-antes-da-bancada.md#resultado-neon) e o [STATUS](../STATUS.md) antes de retomar. A revisão final e os testes físicos continuam pendentes.
> **Protótipo visual oficial aprovado:** [`docs/design/queue-proposals-mock.html`](../design/queue-proposals-mock.html) (**Proposta B: Gaveta Direita Melhorada**, verificada em navegador real em `1440x900`, `390x844` e `320x568` com `0` erros e `0` achados no `impeccable detect`).
> **Como usar.** Este plano preserva os critérios de implementação e risco. Os pontos de criação de arquivos e as referências de linha refletem o desenho original. Para a execução atual, consulte o [fluxo de partida](../ARCHITECTURE.md#31-print-start-guard-flow) e o [catálogo](../FEATURES.md). [Quantidade livre e notas individuais por cópia](#quantidade-e-notas-por-cópia) continuam propostas.

---

## 1. Visão Geral e Decisões Arquiteturais Fechadas

### 1.1. Tabela dedicada `print_queue` com `target_scope` explícito (não misturar com `jobs`)
Na migração `001_init.ts:52-68`, a tabela `jobs` tem `printer_id TEXT NOT NULL` e representa trabalhos realmente disparados em uma máquina específica (usada por `reconcileInterruptedJobsOnStartup()`, `listActiveJobs()`, `findRecentBySha256()` e `HistoryPage`).

Usar uma tabela separada `print_queue` (`005_print_queue.ts`) garante:
1. **Fila nativa por modelo compatível ou impressora específica:** a coluna explícita `target_scope` (`'model' | 'printer'`) separa de forma inequívoca itens do pool de modelo de itens travados em uma máquina específica (evitando o bug silencioso de `ON DELETE SET NULL` transformar um item travado em pool livre caso a impressora seja deletada).
2. **Zero regressão na reconciliação de boot e histórico:** `jobs` continua registrando apenas impressões reais. Itens cancelados, removidos ou expirados na fila não poluem o histórico de impressões físicas.
3. **Deduplicação de disco para múltiplas cópias:** criar 4 cópias na fila gera 4 linhas em `print_queue` apontando para o mesmo `sha256`/`file_path` no `GcodeStore` (**0 bytes extras** no microSD do Raspberry Pi 4) e reaproveita a mesma miniatura `thumbs/<sha256>.png`.
4. **Reuso integral da trava física:** o disparo da fila chama o mesmo núcleo de segurança do `PrintService` (`evaluateBedForPrint`, `evaluatePrintStartGuard`, `printerLocks`, checagem de 8 GB Moonraker e `withImmediateTransaction`).

### 1.2. Layout oficial aprovado: Proposta B (Gaveta Lateral Direita Melhorada)
- **Por que NÃO criar uma 6ª aba/página separada `/fila`:**
  1. Em `apps/web/src/components/MobileNav.tsx:14-52`, administradores já têm **5 itens** na barra inferior mobile (`Impressoras`, `Enviar`, `Histórico`, `Admin`, `Perfil`). Adicionar um 6º item apertaria os botões abaixo do limite seguro em `320x568`.
  2. A fila é uma lista curta e operacional; abrir uma gaveta deslizante diretamente sobre a tela principal evita desperdiçar uma página inteira e mantém o acesso imediato.
- **Desenho oficial fechado (Proposta B em [`docs/design/queue-proposals-mock.html`](../design/queue-proposals-mock.html)):**
  - **Gaveta lateral direita (`<dialog>` aberto com `showModal()`):** entra pela borda direita (`min(440px, 92vw)` no desktop, folha limpa `100vw` no mobile `<= 720px`) com backdrop cinza-escuro desfocado (`backdrop-filter: blur(5px)`), light-dismiss clicando fora, `Esc` nativo e contenção de scroll (`overscroll-behavior: contain` no `<dialog>` e `overflow: hidden; overscroll-behavior: contain` no `::backdrop`, sem mutar `body { overflow: hidden }`).
  - **Gatilhos de abertura:** botão institucional retangular **`Abrir fila [N]`** no cabeçalho da tela principal (`DashboardPage`, sempre visível em desktop e mobile) + aba lateral discreta na borda direita (`.edge-tab`) somente em telas largas (`> 720px`, oculta no mobile para nunca sobrepor KPIs ou cards em `320px`) + link **`Ver fila (N)`** na faixa compacta de cada `PrinterCard`.
  - **Organização dentro da gaveta:** abas retangulares por modelo compatível (`K1 Max`, `Ender-3 V2`) com contador técnico (`4px`, zero pílulas redondas `999px`), filtro `Meus itens`, controle **Pausar/Retomar fila** (admin), tempo total para zerar a fila e banner de destaque **"Mesa livre · Iniciar próximo"** no topo quando houver máquina compatível pronta.
  - **Linhas estilo Spotify Queue:** bolinha vazia à esquerda (fica vermelha ao clicar -> exibe barra no topo com botão **Lixeira / Apagar** abrindo `ConfirmDangerModal`), setinha `<details>`/`<summary>` antes do nome abrindo os 3 tempos + material/gramas + autor + nota editável inline + ações de admin, linha secundária em cinza com modelo/duração/horário de término, e três barrinhas `≡` à direita (admin) para arrastar e reordenar.
  - *(Outras 4 propostas avaliadas e preservadas apenas para referência histórica no mesmo simulador: A pura sem abas, C seção no Dashboard, D split-view desktop e E embutida nos cards.)*
- **Unificação do disparo após `Mesa livre` (`BedConfirmModal` em 1 clique):**
  - **Por que não disparar 100% silenciosamente ao confirmar mesa livre:** a peça anterior pode ser PLA e a próxima PETG (material/cor diferente carregado no extrusor), ou o operador pode estar limpando a mesa no fim do expediente/antes de manutenção.
  - **Solução sem clique redundante:** quando existe próximo item elegível na fila (e a fila não está pausada), o próprio `BedConfirmModal` já exibe o resumo da próxima peça (nome, material/gramas, duração, autor e nota) com dois botões finais claros:
    1. **Primário (1 clique só):** **"Confirmar mesa livre e iniciar próximo"** (executa `confirmBed` + `startQueuedItem` em fluxo contínuo).
    2. **Secundário:** **"Apenas confirmar mesa livre"** (para trocar filamento, fazer manutenção ou encerrar o expediente).
  - Se a mesa já estava `clear_confirmed` antes e a fila estava pausada, clicar em **"Retomar fila"** não dispara de surpresa; oferece confirmação explícita.

### 1.3. Ordem soberana (`sort_order`) vs etiqueta `Urgente`
- A ordem de execução da fila é **sempre governada por `skipped ASC, sort_order ASC, created_at ASC`**.
- **Motivo:** o admin pode arrastar qualquer item livremente de qualquer posição para qualquer outra (ex.: do 5º para o 3º ou 1º). Se `priority = 'urgent'` travasse a ordenação no banco, arrastar um item normal acima de um urgente quebraria o drag-and-drop.
- **Como funciona `Urgente`:** adiciona destaque visual claro (badge de urgência) e oferece atalho de subir ao topo (`sort_order = MIN - 10`), mantendo liberdade total para reordenar depois.

### 1.4. Falha pré-início vs Falha no meio da impressão
- **Falha determinística pré-início** (ex.: `PRINTER_STORAGE_LOW`, `PRINTER_OFFLINE`, `BED_NOT_CONFIRMED`, rejeição HTTP `4xx` antes de o adaptador iniciar): o item **volta automaticamente para `queued`** mantendo seu `sort_order`.
- **Falha ambígua / timeout durante `adapter.startPrint()`:** como não há certeza se a impressora começou a aquecer ou imprimir, **NÃO** devolve automaticamente para `queued` (fail-closed contra impressão duplicada/colisão). Mantém associado ao job `failed` para conferência humana.
- **Falha no meio da impressão (`started_at !== null`):** **NÃO** volta automaticamente para a fila (evita loop infinito de arquivo mal fatiado ou peça soltando). Em vez disso, exibe botão de **1 clique "Reenviar para a fila"** no `HistoryPage` e no banner de erro da `PrinterDetailPage` (`POST /api/queue/from-job/:jobId`).

---

## 2. Regras de Produto, UX e Qualidade de Vida (QoL)

### 2.1. Upload arquivo-primeiro com prévia multi-impressora ordenada por menor ETA
1. Na `UploadPage`, o usuário escolhe o `.gcode` primeiro (se veio de uma impressora específica, ela continua destacada, mas todas as compatíveis aparecem).
2. `POST /api/gcode/analyze` recebe o arquivo por streaming, compara os perfis cadastrados e pode devolver um `stagedUploadId`. O [serviço](../../apps/hub/src/services/queue.service.ts) usa `persist: true` com deduplicação em disco. A [referência temporária](../../apps/hub/src/storage/staged-upload.store.ts) pertence ao usuário e fica em memória. Com prévia válida, o envio final usa JSON. Se o limite impedir a prévia, a tela avisa sobre o segundo multipart. Cada prévia vale para um único envio, e a tela não reenvia o arquivo sozinha. Com `409 STAGED_UPLOAD_EXPIRED` ou `409 STAGED_UPLOAD_USED`, a pessoa escolhe o arquivo de novo.
3. As impressoras aparecem ordenadas do **menor para o maior ETA**:
   - **1º:** compatíveis + `idle` + `clear_confirmed` + sem fila elegível (ETA `0`, **Imprimir agora**).
   - **2º:** compatíveis + `idle` precisando apenas confirmar `Mesa livre` + sem fila elegível.
   - **3º:** compatíveis ocupadas ou com fila, ordenadas do menor para o maior `estimatedStartInSec`.
   - **4º (recolhidas/desabilitadas com motivo claro):** compatíveis `offline`/manutenção e incompatíveis (`GCODE_PRINTER_MISMATCH`, `GCODE_BOUNDS_EXCEEDED`, `GCODE_TEMP_EXCEEDED`).
4. **Modo de envio:**
   - Se houver máquina compatível pronta sem fila, o CTA principal é **Imprimir agora**.
   - Se todas as compatíveis estiverem ocupadas (ou já houver fila), o CTA vira **"Adicionar à fila"**, pré-selecionando **"Qualquer impressora compatível (modelo [X])"** (`targetScope: 'model'`) quando o modelo foi reconhecido, ou exigindo escolha de impressora específica (`targetScope: 'printer'`) + confirmação quando `GCODE_MODEL_UNKNOWN`.
   - O membro também pode travar opcionalmente em uma impressora específica (ex.: cor/filamento carregado).
   - **Campos opcionais na entrada:** `copies` (`1..10`, padrão `1`) e `note` (até `140` caracteres).
   - **Alerta de duplicata na fila (QOL-2):** se o mesmo `sha256` já estiver ativo na fila (fora do fluxo explícito de múltiplas cópias), exibe aviso suave *"Este arquivo já está na fila (posição #N). Adicionar outra cópia mesmo assim?"* para evitar cliques duplos no celular.

#### Quantidade e notas por cópia

**Pendente, 13/12/2026.** Complemento ao fluxo de envio para uma rodada posterior aos 13 achados da revisão. Ver também [V07](melhorias-visuais.md#v07-envio-e-validação).

- **Digitar a quantidade.** Em “Cópias na fila”, permitir substituir o 1 inicial ao focar e digitar, apagar todo o conteúdo e escrever outro valor. Hoje o [campo](../../apps/web/src/pages/upload/ValidationReportCard.tsx) limita o número a cada tecla e ignora o vazio. Quem tenta escrever 7 pode acabar com 17 convertido em 10. Manter as setas e o teclado numérico no celular. Aceitar somente inteiros de 1 a 10 ao confirmar. Se o valor for inválido, explicar o limite e impedir o envio sem trocar a quantidade silenciosamente.
- **Notas individuais antes de enfileirar.** Manter a nota comum como padrão. Com duas ou mais cópias, oferecer “Personalizar notas por cópia” e identificar cada campo como “Cópia 1/5”, “Cópia 2/5” etc. Preencher inicialmente com a nota comum e permitir editar ou deixar em branco cada nota, até 140 caracteres. Ao mudar a quantidade, preservar as notas das cópias mantidas.
- **Vínculo com a peça.** Hoje o [serviço](../../apps/hub/src/services/queue.service.ts) recebe uma nota para o lote. Prever notas individuais tanto no envio com prévia quanto no envio direto do arquivo. Validar o lote inteiro antes de criar os itens e compartilhar o mesmo G-code. Ao reordenar a fila, a nota acompanha a cópia, inclusive no resumo de confirmação da mesa.
- **Teste de aceitação.** No computador e no celular, trocar 1 por 7 sem usar as setas e digitar 10 em duas teclas. Conferir que vazio, 0 e 11 não criam itens. Criar cinco cópias com notas diferentes, uma delas em branco. Promover a cópia 3/5, recarregar e conferir a identificação e a nota na gaveta e na confirmação.

### 2.2. Três tempos por item + horário humano + tempo total da fila
Função pura `estimateQueueTimeline(items, printersWithStatus, nowMs)` em `apps/hub/src/core/queue-policy.ts`:
- Considera apenas impressoras ativas (`!maintenanceMode && status.state !== 'offline' && !queuePaused`).
- Para cada máquina em `printing`/`heating`/`paused`, usa o tempo restante estimado; se a máquina estiver `paused` ou o job atual/anterior não tiver `estimatedTimeSec`, marca `etaIsLowerBound: true` (nunca finge precisão falsa).
- Para cada item elegível na ordem `sort_order ASC, created_at ASC`:
  - Se `targetScope === 'printer'` e a impressora foi removida (`targetPrinterId === null`): `printerMissing: true`, não casa com nenhuma máquina.
  - Se nenhuma impressora compatível está ativa/despausada: `noActiveCompatiblePrinters: true`, ETAs `null`.
  - Caso contrário, simula na máquina compatível com menor `freeAtSec`:
    - `estimatedDurationSec` (ex.: `30min`)
    - `estimatedStartInSec` (ex.: `~2h 10min`)
    - `estimatedFinishInSec = estimatedStartInSec + estimatedDurationSec` (ex.: `~2h 40min`)
- **Horário humano no cliente (QOL-4):** o navegador calcula `Date.now() + estimatedFinishInSec * 1000` (imune a diferença de relógio/fuso entre Pi e celular) e exibe em pt-BR: ex. `Duração: 30min · Começa em ~2h 10min · Termina hoje às 17:15` (ou `amanhã às 02:30`, ajudando a decidir antes do laboratório fechar).
- **No topo de cada grupo de modelo:** exibe o tempo total até a fila zerar (`totalRemainingSec`).

### 2.3. Interação na Seção da Fila (Drag estilo Spotify + Bolinha Vermelha + Lixeira no Topo)
- **Agrupamento por modelo compatível:** abas/pílulas de modelo (ex.: `K1 Max (3)` | `Ender-3 V2 (2)`), mais filtro toggle **"Meus itens"** e barra de controle de **Pausar/Retomar fila** (admin) para cada impressora daquele modelo.
- **Drag-and-drop (`≡` handle, somente `admin` / `master_admin`):**
  - Pointer Events capturados **exclusivamente no botão handle `≡`** (`touch-action: none` só no handle, alvo tátil `44x44px` em `pointer: coarse`, threshold `4px` antes de iniciar arraste, cancelável com `Esc`/`pointercancel`).
  - Fallback acessível no teclado/botão (**Subir**, **Descer**, **Colocar como próximo**).
- **Seleção em lote (bolinha vazia -> vermelha -> lixeira no topo):**
  - Ao lado de cada item elegível, uma **bolinha circular vazia** (checkbox estilizado):
    - **Admin:** aparece em todos os itens.
    - **Membro:** aparece apenas nos itens onde `item.userId === user.id`.
  - Ao clicar na bolinha, ela fica **vermelha** (`--lapin-err`).
  - Enquanto houver 1 ou mais itens selecionados, o cabeçalho do topo da fila mostra a barra contextual: **`X selecionado(s)` · `Limpar` (`Esc`) · botão de Lixeira vermelha**.
  - Clicar na lixeira abre `ConfirmDangerModal`: **"Deseja remover X item(ns) da fila?"** -> confirma -> `POST /api/queue/bulk-delete`.
  - **Podagem automática de seleção (QOL-6):** se algum item selecionado for disparado ou removido por outro usuário via WebSocket, ele é retirado automaticamente da seleção local.
- **Qualidade de Vida adicional nos cards da fila:**
  - **QOL-1 (Editar nota sem reenviar):** dono ou admin pode editar a `note` inline enquanto o item estiver em `queued` (`PATCH /api/queue/:id/note`).
  - **QOL-3 (Badge de lote `2/4`):** itens criados juntos via `copies > 1` mostram pílula discreta `Cópia 2/4` para diferenciar lote proposital de duplicata acidental.
  - **QOL-5 (Motivo opcional ao pular):** ao clicar em **Pular** (admin), campo curto opcional (ex.: `"Falta PLA branco"`) exibido no selo `Pulado`, evitando perguntas no WhatsApp sobre por que a peça foi pulada.
  - **Demais ações de admin:** **Colocar como próximo**, **Urgente/Normal**, **Soltar trava de impressora / Mover para outra compatível** (revalidando no backend; bloqueado para itens com `GCODE_MODEL_UNKNOWN`), **Pausar fila**.

### 2.4. Expiração automática e proteção do microSD
- `LAPIN_QUEUE_EXPIRE_DAYS` em `apps/hub/src/config.ts` (padrão `14` dias; `0` desativa).
- Aviso visual nos últimos 2 dias (`"Expira em Xh / Xd"`).
- Roda na inicialização e antes de `pruneStoredGcodeFiles()`, marcando `status = 'expired'`, gravando `audit_log` e liberando o `.gcode` se não houver outro job/item ativo com o mesmo `sha256`.
- **Sem teto artificial de itens por membro**; proteção real de disco garantida por `MAX_CONCURRENT_PERSIST_UPLOADS = 4`, headroom livre de `256 MiB` no `GcodeStore`, rate limit por usuário (`30/min`), limite de `copies` por envio (`1..10`) e teto opcional de bytes acumulados na fila (`LAPIN_QUEUE_MAX_STORAGE_MB`, padrão `0` = usa apenas o headroom de `256 MiB`, configurável no Pi se necessário).

---

## 3. Esquema SQL: Migração `005_print_queue.ts`

Arquivo: `apps/hub/src/db/migrations/005_print_queue.ts` (registrar em `apps/hub/src/db/database.ts:9-14`).

```sql
ALTER TABLE printers
  ADD COLUMN queue_paused INTEGER NOT NULL DEFAULT 0 CHECK (queue_paused IN (0, 1));

CREATE TABLE IF NOT EXISTS print_queue (
  id TEXT PRIMARY KEY,
  batch_id TEXT,
  copy_index INTEGER NOT NULL DEFAULT 1,
  copy_total INTEGER NOT NULL DEFAULT 1,
  target_scope TEXT NOT NULL CHECK (target_scope IN ('model', 'printer')),
  target_model TEXT NOT NULL,                 -- normalizePrinterModel(model)
  target_model_label TEXT NOT NULL,
  target_printer_id TEXT,                     -- obrigatório na criação se target_scope = 'printer'
  model_unknown INTEGER NOT NULL DEFAULT 0 CHECK (model_unknown IN (0, 1)),
  user_id TEXT,
  user_display_name TEXT NOT NULL,
  filename TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  file_path TEXT NOT NULL,
  metadata_json TEXT,
  has_thumbnail INTEGER NOT NULL DEFAULT 0 CHECK (has_thumbnail IN (0, 1)),
  confirm_warnings INTEGER NOT NULL DEFAULT 0 CHECK (confirm_warnings IN (0, 1)),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'urgent')),
  sort_order INTEGER NOT NULL,                -- ordem soberana (menor = mais próximo do topo)
  skipped INTEGER NOT NULL DEFAULT 0 CHECK (skipped IN (0, 1)),
  skip_reason TEXT,                           -- motivo curto opcional (QOL-5, máx. 100 chars)
  note TEXT,                                  -- nota curta opcional (máx. 140 chars)
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued',
    'dispatching',
    'dispatched',
    'canceled',
    'removed',
    'expired'
  )),
  source_job_id TEXT,
  dispatched_printer_id TEXT,
  dispatched_job_id TEXT,
  resolved_by TEXT,
  resolved_reason TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (target_printer_id) REFERENCES printers(id) ON DELETE SET NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
  FOREIGN KEY (source_job_id) REFERENCES jobs(id) ON DELETE SET NULL,
  FOREIGN KEY (dispatched_printer_id) REFERENCES printers(id) ON DELETE SET NULL,
  FOREIGN KEY (dispatched_job_id) REFERENCES jobs(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_print_queue_active_order
  ON print_queue(status, skipped ASC, sort_order ASC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_print_queue_model_active
  ON print_queue(target_model, status, skipped ASC, sort_order ASC);
CREATE INDEX IF NOT EXISTS idx_print_queue_sha256
  ON print_queue(sha256, status);
CREATE INDEX IF NOT EXISTS idx_print_queue_expires
  ON print_queue(status, expires_at);
```

---

## 4. Contratos Compartilhados (`packages/shared`)

1. **`packages/shared/src/errors.ts:3-41`:** adicionar ao `ERROR_CODES`:
   - `QUEUE_ITEM_NOT_FOUND`
   - `QUEUE_ITEM_NOT_ACTIVE`
   - `QUEUE_NOT_HEAD`
   - `QUEUE_PRINTER_INCOMPATIBLE`
   - `QUEUE_PAUSED`
   - `QUEUE_FILE_MISSING`
   - `QUEUE_REORDER_INVALID`
   - `QUEUE_MODEL_POOL_FORBIDDEN` (tentativa de soltar item `model_unknown = 1` para `targetScope = 'model'`)
2. **`packages/shared/src/types/printer.ts`:** adicionar `queuePaused: z.boolean().default(false)` em `PrinterProfileSchema`.
3. **`packages/shared/src/types/events.ts:15-45`:** adicionar variante `queue.updated` com `EventCursorFields`.
4. **`packages/shared/src/types/queue.ts` (novo + export em `index.ts`):**
   - `QueueTargetScopeSchema = z.enum(["model", "printer"])`
   - `QueuePrioritySchema = z.enum(["normal", "urgent"])`
   - `QueueItemStatusSchema = z.enum(["queued", "dispatching", "dispatched", "canceled", "removed", "expired"])`
   - `QueueTimelineItemSchema`: campos do item + `positionInModel`, `estimatedDurationSec`, `estimatedStartInSec`, `estimatedFinishInSec`, `etaIsLowerBound`, `noActiveCompatiblePrinters`, `printerMissing`.
   - `QueueModelSummarySchema`: `targetModel`, `targetModelLabel`, `activeCount`, `totalRemainingSec`, `etaIsLowerBound`, `activePrinterCount`, `pausedPrinterCount`.
   - `GcodeMultiAnalyzeResponseSchema`: `filename`, `sha256`, `metadata`, `detectedModel`, `detectedModelLabel`, `duplicateInQueuePosition: z.number().int().positive().nullable()`, `matches` (ordenados por menor ETA), `recommendedMode`.
   - Schemas de mutação estritos (evitando mass assignment):
     - `PatchQueueNoteSchema`: `{ note: z.string().trim().max(140).nullable() }` (dono ou admin).
     - `PatchQueueAdminSchema`: `{ priority?: "normal" | "urgent", skipped?: boolean, skipReason?: string | null, targetScope?: "model" | "printer", targetPrinterId?: string | null, note?: string | null }` (admin).
     - `BulkDeleteQueueSchema`: `{ ids: z.array(z.string().min(1)).min(1).max(50), reason?: z.string().trim().max(200) }`.
     - `ReorderQueueSchema`: `{ targetModel: z.string().min(1), orderedIds: z.array(z.string().min(1)).min(1).max(200) }`.

---

## 5. Mapa de Backend (`apps/hub/src/`)

### 5.1. Endpoints REST (`apps/hub/src/routes/queue.routes.ts` + `app.ts`)
Todas as rotas exigem `requireAuth`, CSRF/Fetch Metadata e rate limit por usuário (`user:${id}`):

| Método e Rota | Permissão | Ação e Regras |
| :--- | :--- | :--- |
| `POST /api/gcode/analyze` | Membro / Admin | Um multipart. Retorna destinos, duplicidade e, quando disponível, o identificador da prévia. Os cabeçalhos de versão permitem comparar a análise com a fila. |
| `DELETE /api/gcode/staged/:id` | Titular da prévia | Solicita a liberação da prévia do usuário e retorna 204. |
| `GET /api/queue` | Membro / Admin | Retorna `{ items, modelSummaries, nextByPrinterId }` + headers `x-lapin-boot-id` e `x-lapin-event-seq`. |
| `GET /api/queue/:id/thumbnail` | Membro / Admin | Serve miniatura PNG por `sha256` (`nosniff`, `sandbox` CSP, `private` cache). |
| `POST /api/queue` | Membro / Admin | JSON com `stagedUploadId` ou multipart com `.gcode`. Inclui escopo, destino, 1 a 10 cópias, nota e confirmação de avisos conforme o caso. Retorna `201 { items }`. |
| `POST /api/queue/from-job/:jobId` | Dono do job ou Admin | Revalida `.gcode` no disco (`sha256` + `validateGcodeForPrinter`) e enfileira (`201 { items }`). |
| `POST /api/queue/:id/start` | Membro / Admin | Confere mesa válida e próximo item elegível para todos os papéis na transação. Uma promoção concorrente pode gerar `409 QUEUE_NOT_HEAD`. A exceção `overrideQueue` é do envio direto administrativo. |
| `PATCH /api/queue/:id/note` | Dono (membro) ou Admin | Edita apenas `note` (schema estrito, zero mass assignment) -> `200 { item }`. |
| `DELETE /api/queue/:id` | Dono (membro) ou Admin | Cancela (`canceled`) ou remove (`removed`) 1 item -> `200 { item }`. |
| `POST /api/queue/bulk-delete` | Membro (só próprios) ou Admin | **Fail-closed atômico:** se membro incluir 1 ID de terceiro, aborta tudo (`403 FORBIDDEN`) sem deletar nada -> `200 { removedIds }`. |
| `POST /api/queue/:id/promote` | Admin / Master | Sobe para o topo (`sort_order = MIN - 10`, limpa `skipped`) -> `200 { item }`. |
| `PATCH /api/queue/reorder` | Admin / Master | `{ targetModel, orderedIds }` -> renumera `sort_order` atomicamente preservando novos itens concorrentes no final -> `200 { ok: true }`. |
| `PATCH /api/queue/:id` | Admin / Master | Atualiza `priority`, `skipped`/`skipReason`, `targetScope`/`targetPrinterId` (revalidando arquivo no disco!) ou `note` -> `200 { item }`. |
| `PATCH /api/printers/:id/queue-pause` | Admin / Master | `{ paused }` -> pausa/retoma fila da impressora -> `200 { printer }`. |

### 5.2. Arquivos de Backend a Criar / Alterar
- `apps/hub/src/config.ts`: `queueExpireDays` (`LAPIN_QUEUE_EXPIRE_DAYS`, padrão `14`), `queueMaxStorageMb` (`LAPIN_QUEUE_MAX_STORAGE_MB`, opcional, padrão `0`).
- `apps/hub/src/db/migrations/005_print_queue.ts` + `apps/hub/src/db/database.ts:9-14`.
- `apps/hub/src/db/printers.repo.ts`: `queue_paused` + `updateQueuePaused`.
- `apps/hub/src/db/queue.repo.ts` (novo).
- `apps/hub/src/core/queue-policy.ts`: expandir com `doesQueueItemMatchPrinter`, `sortActiveQueueItems`, `findNextEligibleItemForPrinter`, `shouldBlockDirectPrintForQueue`, `estimateQueueTimeline`, `rankPrintersForGcodeAnalysis`.
- `apps/hub/src/services/print.service.ts`:
  - `reconcileInterruptedJobsOnStartup()` resolve `dispatching` com `dispatched_job_id` como `dispatched`. Sem vínculo, devolve a `queued`. Confira também `expireStaleItems` no repositório.
  - `pruneStoredGcodeFiles()` (linha 269) e `cleanupOrphanFile()` (linha 345): proteger `sha256` ativos da `print_queue`.
  - Extrair `dispatchPreparedGcode()` a partir de `startUploadedPrint()` (linhas 353+) para reuso completo.
  - Em `startUploadedPrint()`: aplicar `shouldBlockDirectPrintForQueue` (`overrideQueue` proibido para `member` -> `403 FORBIDDEN`).
- `apps/hub/src/services/queue.service.ts` (novo) + `apps/hub/src/routes/queue.routes.ts` (novo) + registro em `apps/hub/src/app.ts` e `overrideQueue` em `apps/hub/src/routes/jobs.routes.ts`.

---

## 6. Mapa de Frontend (`apps/web/src/`, Proposta B Aprovada)

- **`api/types.ts`, `api/client.ts`, `core/ws-sync.ts`, `context/HubContext.tsx`:** carregar/sincronizar estado da fila em tempo real via `queue.updated` + reconciliação de cursor + limpeza total no logout/`401` e troca de conta.
- **`components/QueueDrawer.tsx` + `core/queue-view-model.ts` (referência visual: Proposta B em `docs/design/queue-proposals-mock.html`):**
  - Gaveta lateral direita em `<dialog>` (`showModal()`) com backdrop desfocado, light-dismiss no clique fora, `Esc` nativo e `overscroll-behavior: contain` no `<dialog>` e `::backdrop`.
  - Abas retangulares por modelo compatível (`K1 Max`, `Ender-3 V2`), filtro `"Meus itens"`, controle **Pausar/Retomar fila** (admin), tempo total até zerar a fila e banner **"Mesa livre · Iniciar próximo"** no topo quando houver máquina compatível pronta.
  - Lista estilo Spotify: bolinha vazia -> vermelha -> barra de **Lixeira / Apagar** no topo com `ConfirmDangerModal`, acordeão nativo `<details>`/`<summary>` com setinha antes do nome (3 tempos + horário humano `QOL-4`, material/gramas, autor, nota editável inline `QOL-1`, tag retangular `Cópia 2/4` `QOL-3`, motivo do pulo `QOL-5`, aviso `Expira em ...` e `Nenhuma impressora compatível ativa`) e handle `≡` à direita (admin, Pointer Events + fallback acessível Subir/Descer/Colocar como próximo).
- **`pages/DashboardPage.tsx` + `components/PrinterCard.tsx` (`core/printer-view-model.ts`):**
  - Botão **`Abrir fila [N]`** no cabeçalho do Dashboard + aba discreta na borda direita (`.edge-tab`, somente `> 720px`).
  - Faixa compacta na base de cada `PrinterCard` mostrando próxima peça + contagem (`Ver fila (N)`) ou destaque verde **"Pronto para iniciar"** com botão 1 clique quando `idle` + `clear_confirmed`.
- **`components/BedConfirmModal.tsx`:** quando houver item elegível na fila compatível (e fila não pausada), exibir resumo do próximo item (nome, material/gramas, duração, autor e nota) no passo final com botão primário **"Confirmar mesa livre e iniciar próximo"** e secundário **"Apenas confirmar mesa livre"**.
- **`pages/UploadPage.tsx` + `pages/upload/*`:** fluxo arquivo-primeiro via `POST /api/gcode/analyze` (com `AbortController` + contador de revisão anti-race), impressoras ordenadas por menor ETA, aviso de duplicata na fila (`QOL-2`), `copies` (`1..10`) e `note` (`140` chars).
- **`pages/PrinterDetailPage.tsx` + `pages/printer-detail/PrinterActivityPanels.tsx`:** card **Próximo da fila** + botão **"Iniciar próximo da fila"** (ou abrir `BedConfirmModal` unificado) + botão **"Reenviar para a fila"** quando a última impressão falhou no meio.
- **`pages/HistoryPage.tsx`:** botão **"Colocar na fila novamente"** (1 clique + confirmação curta) para jobs com `.gcode` disponível no disco.
- **`styles/queue.css`** (importado em `main.tsx`, 100% tokens de `tokens.css`, zero pílulas redondas `999px` em tags/contadores) e **`strings/pt-br.ts`**.
- **`MobileNav.tsx`:** **inalterada** (mantém os 5 itens atuais, zero risco de aperto em `320x568`).

---

## 7. Ordem de Execução e Gates

- **Etapa Q1 (Base pura e banco):** `packages/shared`, migração `005`, `config.ts`, `printers.repo.ts`, `queue.repo.ts`, `queue-policy.ts` + testes unitários e SQLite. Gate: `npm run check`.
- **Etapa Q2 (Serviços, `PrintService`/`GcodeStore` e API REST):** `print.service.ts`, `queue.service.ts`, `queue.routes.ts`, `jobs.routes.ts`, `app.ts` + testes 1-para-1 cobrindo todos os riscos da Seção 9. Gate: `npm run check` + auditoria `security`.
- **Etapa Q3 (Frontend completo, Proposta B):** `HubContext`/`ws-sync`, `QueueDrawer`, `BedConfirmModal` unificado, `DashboardPage`/`PrinterCard`, `UploadPage`, `PrinterDetailPage`, `HistoryPage`, `queue.css`, `pt-br.ts` + `web-core.test.ts` + gate em browser real (`1440x900`, `1024x768`, `390x844`, `320x568` com 0 erros de console, 0 CSP, 0 overflow, 0 sobreposição). Gate: `npm run check` + browser gate + `revisao-claude`.
- **Etapa Q4 (Docs):** atualizar `docs/STATUS.md`, `CHANGELOG.md` e `AGENTS.md`.

---

## 8. Matriz de Qualidade de Vida (QoL)

| Código | Melhoria | Onde aparece |
| :--- | :--- | :--- |
| **QOL-1** | Editar nota curta (`note`) sem cancelar e reenviar o `.gcode` | Dono ou admin na gaveta `QueueDrawer` (`PATCH /api/queue/:id/note`) |
| **QOL-2** | Alerta de arquivo já presente na fila (`sha256` ativo) | `UploadPage` na resposta de `POST /api/gcode/analyze` |
| **QOL-3** | Tag retangular `Cópia 2/4` (`4px`) nos itens do mesmo lote | Linha da fila (`copy_index` / `copy_total`) |
| **QOL-4** | Horário humano de conclusão (`hoje ~17:15` / `amanhã ~02:30`) | Calculado no cliente via duração relativa (imune a drift de relógio) |
| **QOL-5** | Motivo curto opcional ao pular um item (ex.: `"Falta PLA branco"`) | Botão **Pular** (admin), visível no selo `Pulado` |
| **QOL-6** | `Esc` limpa seleção + podagem automática quando WS remove/dispara item | Gaveta da fila (`QueueDrawer`) |

---

<a id="queue-risks"></a>

## 9. Auditoria Pré-Implementação: Riscos Altos, Bugs Silenciosos e O Que Certificar

Esta lista é **obrigatória** na implementação e nos testes adversariais 1-para-1 da Etapa Q2 e Q3:

### R1. Corrida de disparo duplo e ambiguidade de timeout no adaptador (**Crítico / Segurança Física**)
- **Falha possível:** (a) 2 operadores clicam "Iniciar próximo" simultaneamente na mesma máquina ou em 2 máquinas do mesmo modelo puxando o mesmo item; (b) `adapter.startPrint()` dá timeout após enviar comando à K1 Max / serial-daemon e o sistema devolve o item para `queued`, causando **dupla impressão / colisão física**.
- **Certificar obrigatoriamente:**
  - `claimForDispatch()` roda dentro do mesmo `withImmediateTransaction` que valida `freshActor`, `evaluateBedForPrint`, `evaluatePrintStartGuard` e `!queuePaused`.
  - Depois da reserva, só uma recusa comprovadamente anterior à partida devolve o item a `queued`. O código HTTP isolado é insuficiente. Resposta ambígua, ausência de confirmação ou fila remota preservam a tentativa como `dispatched` para impedir repetição automática. Ver [testes de M02](../../apps/hub/test/api/print-queue.test.ts#L1725).
  - Teste automatizado: 2 promessas simultâneas em `/start` (mesma máquina e 2 máquinas iguais) -> exatamente 1x `201` e 1x `409`.

### R2. Divergência de perfil / arquivo corrompido / destravamento indevido de `GCODE_MODEL_UNKNOWN` (**Crítico / Segurança Física**)
- **Falha possível:** (a) Admin reduz `maxNozzleTemp` ou edita o modelo de uma impressora depois que um item já estava na fila; (b) admin deleta uma impressora onde havia item travado com `GCODE_MODEL_UNKNOWN` e o `ON DELETE SET NULL` faria `target_printer_id` virar `NULL` e cair no pool livre; (c) arquivo `.gcode` foi corrompido ou removido no disco.
- **Certificar obrigatoriamente:**
  - Coluna `target_scope` (`'model' | 'printer'`) impede que `target_printer_id = NULL` vire pool de modelo (`doesQueueItemMatchPrinter` retorna `false` se `target_scope === 'printer'` e `target_printer_id === null`).
  - Item com `model_unknown = 1` **nunca** pode mudar para `target_scope = 'model'` (`400 QUEUE_MODEL_POOL_FORBIDDEN`).
  - `PATCH /api/queue/:id` ao trocar `targetPrinterId` **revalida** o arquivo no disco contra a nova impressora antes de aceitar.
  - `POST /api/queue/:id/start` **sempre** re-analisa o arquivo no disco (`sha256` idêntico + `validateGcodeForPrinter` contra o perfil atual) antes de disparar.

### R3. Deleção prematura de `.gcode` compartilhado por múltiplas cópias ou corrida com `pruneOldGcodeFiles` (**Alto / Perda de Dados**)
- **Falha possível:** Membro cria 4 cópias (mesmo `sha256`) e cancela a 1ª; ou `pruneStoredGcodeFiles(0)` durante um upload de 150 MB apaga um `.gcode` que ainda estava na fila.
- **Certificar obrigatoriamente:**
  - Cancelar/remover/expirar item **nunca** faz `unlink()` direto do `.gcode`; apenas atualiza o banco e delega a limpeza física ao `GcodeStore.pruneOldGcodeFiles()` com `isSha256Protected(sha) = jobsRepo.isSha256Protected(sha, cutoff) || queueRepo.hasActiveSha256(sha)`.
  - `cleanupOrphanFile()` em `print.service.ts` e `queue.service.ts` checa ambas as tabelas (`jobs` e `print_queue`).
  - Teste automatizado: criar 2 cópias, cancelar a 1ª, rodar `pruneStoredGcodeFiles(0)`, disparar a 2ª com sucesso.

### R4. Esgotamento de disco / DoS no microSD do Raspberry Pi 4 (**Alto / Disponibilidade**)
- **Falha possível:** Como não há limite de itens por membro, múltiplos uploads grandes simultâneos ou arquivos esquecidos por meses lotam o microSD e travam o SQLite WAL.
- **Certificar obrigatoriamente:**
  - Compartilhar o semáforo `MAX_CONCURRENT_PERSIST_UPLOADS = 4` entre `/print` e `/queue`.
  - Manter headroom mínimo de `256 MiB` livres no `GcodeStore` contabilizando uploads concorrentes em voo + `onBeforeDiskFull` limpando apenas jobs finalizados fora da janela de proteção.
  - Rate limit por usuário (`30/min`), `copies` limitado a `1..10`, e expiração automática `LAPIN_QUEUE_EXPIRE_DAYS` ativa por padrão (`14` dias).

### R5. Bypass de autorização, `IDOR` em `bulk-delete` e Mass Assignment (**Alto / Segurança**)
- **Falha possível:** (a) Membro manda `POST /api/queue/bulk-delete` misturando 1 ID próprio + 1 ID de outro usuário; (b) membro tenta alterar `priority`/`skipped` ao editar nota; (c) membro passa `overrideQueue=true` no `/print`; (d) admin rebaixado/desativado em outra aba usa sessão antiga.
- **Certificar obrigatoriamente:**
  - `bulk-delete` valida propriedade de **todos** os IDs dentro da mesma transação antes de alterar qualquer linha (1 ID indevido -> `403 FORBIDDEN`, zero linhas removidas).
  - Nota de membro usa rota/schema separado (`PATCH /api/queue/:id/note`) que aceita somente `{ note }`.
  - `overrideQueue` em `/print` exige `isAdminRole(freshActor.role)` (membro recebe `403 FORBIDDEN`).
  - Todas as mutações re-validam `freshActor` + sessão ativa na transação (padrão existente do Hub).

### R6. Corrida no Drag-and-Drop (`reorder`) e conflito de scroll no touch (**Médio-Alto / Integridade e UX**)
- **Falha possível:** Dois admins reordenam juntos, ou um novo item entra na fila durante o arraste, e o `orderedIds` fica desatualizado; ou no celular o usuário tenta rolar a tela e arrasta um card sem querer.
- **Certificar obrigatoriamente:**
  - `PATCH /api/queue/reorder` rejeita duplicatas e IDs de outro `targetModel` (`400 QUEUE_REORDER_INVALID`), mas **preserva no final** itens novos que entraram no mesmo milissegundo e ignora IDs já disparados, emitindo `queue.updated` para sincronizar todos os clientes.
  - Pointer Events presos **somente** ao handle `≡` (`touch-action: none` no handle, threshold `4px`), fallback acessível Subir/Descer/Promover e rollback visual em erro de API.

### R7. Loop infinito de falha no meio da impressão (**Alto / Segurança Operacional**)
- **Falha possível:** Peça falha após 1h por erro de fatiamento/adesão e voltaria sozinha para a fila desperdiçando filamento em repetição.
- **Certificar obrigatoriamente:**
  - Falha com `started_at !== null` **nunca** reinsere automaticamente na `print_queue`.
  - `POST /api/queue/from-job/:jobId` exige dono do job ou admin, revalida o `.gcode` do disco (retornando `409 QUEUE_FILE_MISSING` se o arquivo já foi podado) e grava `source_job_id` + `audit_log`.

### R8. ETA enganoso em impressora pausada ou G-code sem tempo estimado (**Médio / UX**)
- **Falha possível:** Somar `0` silenciosamente quando um `.gcode` não traz `estimatedTimeSec` ou quando a impressora está `paused`, prometendo `"Começa em 0 min"` enquanto a máquina está parada em pausa.
- **Certificar obrigatoriamente:**
  - Propagar `etaIsLowerBound = true` e exibir prefixo claro (`"pelo menos ~..."` ou `"Aguardando retomada"`) quando houver pausa ou ausência de estimativa; calcular horário de relógio no navegador a partir de segundos relativos.

### R9. Dessincronização de UI, seleção stale, troca de conta e fetch fora de ordem (**Médio / UX e Privacidade**)
- **Falha possível:** (a) Item selecionado na bolinha vermelha é disparado por outro operador via WS e depois o clique na lixeira dá `404`; (b) usuário faz logout/troca de conta e vê fila da conta anterior; (c) no Upload, resposta atrasada do arquivo A sobrescreve análise do arquivo B.
- **Certificar obrigatoriamente:**
  - Podar `selectedIds` automaticamente a cada atualização de `queueItems`; limpar todo estado da fila no logout/`401` em `HubContext.tsx`; usar `AbortController` + contador de revisão em `POST /api/gcode/analyze` na `UploadPage`.

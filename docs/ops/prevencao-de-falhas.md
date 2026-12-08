# Prevenção Estrutural de Falhas e Engenharia Defensiva (LAPIN Print Hub)

Princípios arquiteturais, invariantes testáveis e mecanismos de contenção/rollback para impedir que **classes inteiras de bugs graves** voltem a surgir de formas diferentes no projeto, especialmente em segurança física (K1 Max e Ender-3 V2), segurança web (Tailscale Funnel) e operação no Raspberry Pi 4.

Este documento não lista remendos isolados de bugs antigos. Ele define **mudanças de processo, código, testes e deploy** que bloqueiam famílias inteiras de erros antes de chegarem ao hardware.

---

## 1. Hierarquia de defesa (sempre corrigir na camada mais forte)

Texto de regra sozinho não impede regressão: qualquer agente ou desenvolvedor pode esquecer uma observação escrita em markdown. Sempre que uma classe de falha grave aparecer, aplique a defesa na camada mais alta possível desta lista:

1. **Arquitetura e código fail-closed:** tornar o estado perigoso impossível de representar ou exigir recusa automática em caso de dúvida.
2. **Fonte única da verdade + contrato compartilhado:** eliminar lógica duplicada entre módulos gêmeos.
3. **Testes automatizados fiéis ao mundo real:** colocar limites reais de hardware, protocolo e sistema operacional dentro dos simuladores e do CI Linux.
4. **Rollback barato e atômico:** garantir que, se algo escapar para o Raspberry Pi, a reversão leve segundos sem interromper impressões USB.
5. **Documentação de regra:** apenas como complemento das camadas 1 a 4.

---

## 2. Seis classes estruturais de falha e como matar cada uma na raiz

### Classe 1: Validação por lista negra (Parser Differential)

**Como o problema surge:** firmwares reais (`klippy/gcode.py` em Python, Marlin 2.x em C++ com `strtof`) aceitam sintaxes não padronizadas (prefixos estranhos, subcódigos decimais, notação científica colada, comandos de controle). Tentar bloquear comandos ruins um por um numa lista negra sempre deixa um caminho novo passar, ou acaba bloqueando comandos legítimos de fatiadores reais.

**Contramedidas permanentes:**
- **Gramática estrita fail-closed:** em vez de tentar adivinhar o que o firmware fará com sintaxe exótica, rejeitar qualquer linha não-comentário que fuja da gramática limpa de fatiadores reais (prefixo válido, comando alfabético padrão ou macro nomeada conhecida, números estritamente decimais sem expoente científico, zero bytes de controle).
- **Golden Corpus de fatiadores reais (`packages/gcode/test/fixtures/real/`):** manter trechos reais exportados dos fatiadores usados no laboratório (Creality Print e OrcaSlicer para K1 Max; OrcaSlicer e Cura para Ender-3 V2). Toda regra nova de hardening precisa passar 100% pelo corpus real para impedir falsos positivos.
- **Testes de equivalência e fuzzing no `npm test`:** gerar variações aleatórias/adversariais de linhas G-code e garantir que `@lapin/gcode` e `apps/serial-daemon/src/protocol.ts` nunca discordem sobre o que é seguro enviar.

### Classe 2: Deriva entre módulos gêmeos (Contract Drift)

**Como o problema surge:** uma proteção é adicionada num adaptador ou pacote e esquecida no irmão (por exemplo, controle cinemático de `G90`/`M83` implementado no validador mas diferente no daemon serial; timeout longo e `resetError()` implementados no adaptador Marlin mas ausentes no adaptador Moonraker; teto de tamanho de linha diferente entre upload e serial).

**Contramedidas permanentes:**
- **Módulo puro compartilhado para regras comuns:** cinemática (`G90`/`G91`/`M82`/`M83`/`G28`/`G92`), limites de protocolo e normalizações críticas vivem em um único lugar (`packages/shared` ou `packages/gcode`), consumido por todos os serviços.
- **Suíte de contrato de adaptador (`adapter-contract.test.ts`):** um conjunto único de testes parametrizados que executa os **mesmos invariantes** contra `MockPrinterAdapter`, `MoonrakerAdapter` e `MarlinIpcAdapter`:
  - erro recuperável e fatal expõem estado `error` e suportam `resetError()`;
  - desconexão de rede/IPC emite `offline` em tempo real;
  - `pause`, `resume` e `cancel` respeitam timeouts compatíveis com macros reais (reaquecimento e homing);
  - impressão externa sempre aciona o bloqueio de mesa `occupied`;
  - edição de hardware ou exclusão de impressora limpa recursos e descarta permissões antigas.

### Classe 3: Falhas compostas multi-etapa e permissões que sobrevivem à incerteza

**Como o problema surge:** testes unitários normalmente validam um evento por vez. No laboratório real, falhas acontecem em cadeia (impressão externa -> queda de Wi-Fi -> confirmação de mesa em `offline` -> reconexão WS; ou reinício do Hub -> salto de relógio NTP -> troca de IP da impressora).

**Contramedidas permanentes:**
- **Regra de ouro física: toda incerteza revoga `clear_confirmed`.** Uma confirmação de mesa livre é uma autorização física temporária e frágil. Qualquer um destes eventos deve derrubá-la automaticamente para `unknown` ou `occupied`:
  - reinício do `lapin-hub` quando não há job ativo vinculado;
  - alteração de `connectionConfig` (tipo, `baseUrl`, `devicePath`, `daemonUrl`);
  - salto de relógio do sistema para frente ou para trás acima da tolerância (Pi 4 não tem bateria RTC);
  - qualquer impressão externa detectada (`printing`, `paused` ou término observado sem job ativo do Hub);
  - falha ambígua ao iniciar, pausar ou cancelar job.
- **Testes de caos de máquina de estados:** toda mudança em `PrintService`, `MoonrakerAdapter` ou `MarlinPrinterSession` deve incluir testes de sequências compostas de 3 a 5 eventos intercalados (quedas de rede, reinícios no meio de upload/impressão, corrida entre WS/SSE e HTTP).

### Classe 4: Simuladores otimistas escondendo limites do hardware e do Linux

**Como o problema surge:** mocks escritos apenas para fazer o teste passar não reproduzem as restrições duras do hardware real (`MAX_CMD_SIZE = 96` do Marlin, `EMERGENCY_PARSER` desabilitado, `HOTEND_IDLE_TIMEOUT` zerando mesa e bico, `gcode_mutex` do Klipper bloqueando requisições HTTP por dezenas de segundos, `ProtectSystem=strict` do `systemd`).

**Contramedidas permanentes:**
- **Simuladores adversariais por padrão:** os fakes usados nos testes automatizados devem emular explicitamente as limitações reais de fábrica:
  - `FakeMarlin`: truncar linhas acima de 95 bytes, responder `strtof` real, suportar modo sem `EMERGENCY_PARSER` e simular `HOTEND_IDLE_TIMEOUT` zerando `nozzleTarget` e `bedTarget`.
  - `FakeMoonraker`: simular bloqueio longo em `/printer/print/resume` e `/printer/print/cancel`, `print_stats.state = "error"` persistente até `SDCARD_RESET_FILE`, e `notify_klippy_shutdown` real.
- **Validação Linux no CI (`.github/workflows/ci.yml`):** aproveitar que o CI já roda em `ubuntu-latest` para executar automaticamente em todo commit/PR:
  - `npm run check` completo (com `bash` real testando `scripts/deploy-pi.sh`);
  - `shellcheck scripts/deploy-pi.sh` (bloqueia bugs de shell antes do Pi);
  - checagem automatizada das units `deploy/systemd/*.service` (diretivas, diretórios obrigatórios e permissões).
- **Script de pré-voo no Raspberry Pi:** rodar uma verificação objetiva pós-instalação/pós-deploy no Linux real conferindo escrita em `data/`, conexão no socket `/run/lapin-serial-daemon/ipc.sock`, portas abertas (`ss -tlnp`, zero exposição indevida em `eth0`/`0.0.0.0`) e saúde dos dois serviços.

### Classe 5: I/O externo sem deadline ou executado antes de controle de carga

**Como o problema surge:** chamadas de DNS (`dns.lookup` no threadpool de 4 threads do `libuv`), `port.drain()` na serial, ou checagens de disco (`statfs`) rodam sem timeout ou antes do semáforo/rate-limit. Sob erro de rede ou rajada de requisições, congelam o processo inteiro ou deixam locks presos indefinidamente.

**Contramedidas permanentes:**
- **Ordem fixa de entrada em qualquer rota ou serviço:**
  1. autenticação e autorização;
  2. rate limit e semáforo de concorrência (sempre **antes** de DNS, disco, rede, `scrypt` ou IPC);
  3. validação de entrada;
  4. operação de I/O com deadline explícito (`AbortSignal.timeout` ou timer com limpeza garantida em `finally`).
- **Zero `await` infinito em hardware/rede:** nenhuma escrita serial, leitura de socket, chamada HTTP ou espera de macro pode ficar sem timeout máximo. Todo contador de concorrência ou lock (`printerLocks`, `activeStreams`, `activePersistUploads`) precisa ser liberado em `finally`.
- **Contabilização pessimista de recursos compartilhados:** reservas de disco (`statfs`) e memória devem somar todas as operações concorrentes em voo, nunca olhar apenas a requisição atual.

### Classe 6: Megacommits sem fatiamento e deploys sem rollback barato

**Como o problema surge:** agrupar dezenas de correções de subsistemas diferentes num único commit gigante aumenta o risco de efeitos colaterais e impede reverter uma regressão específica sem desfazer dezenas de outras correções importantes.

**Contramedidas permanentes:**
- **Commits atômicos por domínio de risco:** cada commit toca apenas 1 subsistema lógico (ex.: 1 commit para `@lapin/gcode`, 1 para `@lapin/serial-daemon`, 1 para `MoonrakerAdapter`/`bed-state`, 1 para segurança HTTP/Proxy, 1 para `deploy/`). Se algo falhar na bancada do Pi, um único `git revert <hash>` isola e desfaz a mudança sem afetar o resto.
- **Rollback operacional no Raspberry Pi (`scripts/deploy-pi.sh`):**
  - gravar o commit saudável anterior (`PREV_HEAD`) antes de atualizar;
  - compilar o frontend em diretório temporário e trocar `apps/web/dist` de forma atômica (evita servir SPA nova contra API antiga se o deploy abortar no meio);
  - se `wait_for_hub_health` falhar após reiniciar `lapin-hub.service`, oferecer/executar reversão rápida para o commit anterior sem nunca derrubar `lapin-serial-daemon.service` durante impressão USB ativa;
  - antes de qualquer deploy que introduza nova migração SQLite (`apps/hub/src/db/migrations/`), gerar backup consistente do banco (`lapin-hub.db.bak-<data>`) no Pi.

---

## 3. Checklist rápido antes de fechar qualquer mudança crítica

Antes de dar uma tarefa ou correção como pronta, confirmar os 5 pontos:

1. **Escopo e reversibilidade:** a mudança está isolada num único domínio e pode ser revertida com `git revert` sem quebrar outro módulo?
2. **Falha fechada:** se o firmware responder algo inesperado, se a rede cair no meio ou se o relógio/serviço reiniciar, o sistema bloqueia com segurança (`unknown`/`occupied`/`error`) ou falha aberto?
3. **Simetria:** se a correção vale para um adaptador, rota ou parser, o módulo irmão (`Moonraker` vs `Marlin`, `@lapin/gcode` vs `protocol.ts`, API vs SPA) também recebeu o mesmo tratamento?
4. **Teste que prova a causa raiz:** existe teste automatizado que **falha sem a correção** e simula o comportamento real do hardware/SO (não apenas o caminho feliz do mock)?
5. **Ordem de recursos e timeouts:** todo I/O externo adicionado tem timeout explícito e roda atrás de rate-limit/semáforo com cleanup em `finally`?

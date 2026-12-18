# Guia de Atualização Segura (Deploy no Raspberry Pi 4)

A separação em dois serviços (`lapin-hub.service` e `lapin-serial-daemon.service`) existe para permitir atualizações rápidas da interface web e da API **sem derrubar impressões em andamento**.

## Regra de ouro de deploy

1. **Mudanças apenas em `apps/web`, `apps/hub`, `packages/shared` ou `packages/gcode`:**
   - É seguro atualizar e reiniciar **apenas** `lapin-hub.service`, mesmo com a K1 Max e a Ender-3 V2 imprimindo.
   - A K1 Max continua imprimindo internamente; a Ender-3 V2 continua recebendo G-code sem interrupção através do `lapin-serial-daemon.service`.
2. **Mudanças em `apps/serial-daemon`:**
   - **Nunca** reinicie `lapin-serial-daemon.service` enquanto houver qualquer impressora USB em estado `printing` ou `paused`.
   - O script `scripts/deploy-pi.sh` consulta `GET /v1/status` do daemon (via `/run/lapin-serial-daemon/ipc.sock` ou `LAPIN_SERIAL_DAEMON_URL`) em modo fail-closed e aborta automaticamente se houver job USB ativo ou se o daemon não responder HTTP `200` com `hasActiveJobs: false`.

## Pré-requisito de perfil na instalação do laboratório

A partir do suporte a perfis por instalação (`PRINT_HUB_BRAND`), o padrão quando a variável não está definida passa a ser `seal` (Seal Print Hub). **Antes da primeira atualização no Raspberry Pi do laboratório**, adicione ao arquivo `/opt/lapin-print-hub/.env`:

```env
PRINT_HUB_BRAND=lapin
```

- O `scripts/deploy-pi.sh` lê `PRINT_HUB_BRAND` respeitando a precedência do ambiente do processo sobre o arquivo indicado em `--env-file` (padrão `<repo-dir>/.env`), exporta o valor validado para a compilação isolada do front-end e grava apenas `PRINT_HUB_BRAND=<seal|lapin>` em `apps/web/dist/.print-hub-brand.env` dentro do diretório de staging promovido atomicamente.
- A unit `deploy/systemd/lapin-hub.service` carrega `EnvironmentFile=-/opt/lapin-print-hub/apps/web/dist/.print-hub-brand.env` após `EnvironmentFile=/opt/lapin-print-hub/.env`. Assim, o serviço reiniciado usa sempre a mesma marca efetiva compilada no pacote web (inclusive quando `--env-file` alternativo ou `PRINT_HUB_BRAND` no processo sobrescreve o `.env` fixo). Em instalações existentes que ainda tenham a unit antiga em `/etc/systemd/system/lapin-hub.service`, copie a unit atualizada e rode `sudo systemctl daemon-reload` antes do deploy.
- Para verificar o Hub reiniciado, o script consulta o `MainPID` de `lapin-hub.service` no systemd e procura os sockets TCP `LISTEN` desse processo em `ss -H -ltnp` (pacote `iproute2`), comparando o campo real `pid=` (sem confundir com o nome do processo). Aceita um único listener TCP do processo ou o par dual-stack `127.0.0.1` e `::1` do mesmo `MainPID` na mesma porta (preferindo `127.0.0.1`), e rejeita portas diferentes, processos diferentes ou múltiplos endereços incompatíveis. Execute o deploy com o usuário do serviço, que consegue ver os metadados de processo em `ss`; quando `ss` não mostra `users:...`, o diagnóstico aponta ausência de informações de processo e possível problema de permissão, sem elevar privilégios nem usar a porta de `.env` ou `--env-file` como fallback. A verificação exige `status="ok"` e a marca esperada em `GET /api/health` (permitindo ausência de `brand` apenas em `--rollback` para versões anteriores aos perfis ou em pacotes restaurados sem marcador), e confere novamente o `MainPID` e o endereço após a resposta HTTP.
- Se o reinício ou a verificação falhar e houver um pacote anterior, o script restaura `apps/web/dist` e reinicia apenas `lapin-hub.service` para registrar os caminhos dos arquivos antigos. A verificação da interface restaurada reutiliza o limite de 10 tentativas (sem loops aninhados) para tolerar falhas transitórias e confere `/api/health` (incluindo a marca esperada quando há marcador válido), o HTML (`/`), o JavaScript de entrada, os arquivos CSS referenciados pelo HTML, o favicon (quando presente) e a identidade final do processo. Falhas persistentes impedem a confirmação da recuperação. Mesmo quando a interface é recuperada, o deploy termina com código de erro e não marca a versão rejeitada como válida.
- Compatibilidade do marcador `.print-hub-brand.env` na recuperação: o script aceita finais de linha LF ou CRLF e preserva pacotes manuais ou instalações anteriores aos perfis (sem marcador). Se o marcador restaurado estiver inválido, o script nunca aceita a marca silenciosamente: ainda reinicia `lapin-hub.service` para não manter em memória rotas incompatíveis com os arquivos restaurados, mas recusa confirmar a recuperação e falha explicitamente. No primeiro deploy sem pacote anterior, o pacote web não verificado é removido e o diagnóstico informa explicitamente que não existe versão anterior recuperável.
- **Escopo da recuperação automática vs `--rollback`:** a recuperação automática restaura **apenas o pacote web (`apps/web/dist`)**. O código compilado do Hub, as dependências (`node_modules`), o banco SQLite e o `.env` **podem continuar na versão nova** (não há rollback automático de código, dependências ou banco). Use `./scripts/deploy-pi.sh --rollback` quando a falha envolver código do Hub (por exemplo, após `git pull` de um novo commit) **e existir uma versão anterior verificada em `.deploy-last-good`**; ele reverte o commit do Hub sem interromper impressões USB ativas no `lapin-serial-daemon.service`. Se não existir `.deploy-last-good` (como no primeiro deploy ou antes de um deploy anterior verificado), `--rollback` não está disponível e a reversão precisa ser feita manualmente. Se a recuperação automática também falhar, confira `journalctl -u lapin-hub.service -n 50` e a configuração fixa da unit antes de repetir a implantação.
- No fluxo manual de referência (`npm run build` seguido de `sudo systemctl restart lapin-hub.service`), a compilação limpa `apps/web/dist` (removendo `.print-hub-brand.env`) e o serviço volta a ler `PRINT_HUB_BRAND` diretamente de `/opt/lapin-print-hub/.env`.
- Não coloque comentários `#` na mesma linha de `PRINT_HUB_BRAND` no `.env` (o `EnvironmentFile` do `systemd` trata `#` inline como parte do valor); o `scripts/deploy-pi.sh` também rejeita comentários inline nessa linha antes do build.
- Valores vazios ou desconhecidos abortam o deploy antes de alterar o Git ou substituir `apps/web/dist`. Quando `PRINT_HUB_BRAND` não está definida, o deploy registra um aviso explícito e assume `seal`.
- Para trocar ou reverter o perfil no Pi, ajuste `PRINT_HUB_BRAND` no `.env` e rode `./scripts/deploy-pi.sh --skip-git --skip-npm-ci` (não altera dados existentes no SQLite nem interrompe impressões USB ativas).

## Fluxo automatizado recomendado

```bash
cd /opt/lapin-print-hub
./scripts/deploy-pi.sh
./scripts/pi-preflight.sh
```

- O script compila os workspaces e prepara a interface em um diretório temporário. Só substitui `apps/web/dist` após as verificações do daemon. Se houver uma nova migração em `apps/hub/src/db/migrations/`, cria um backup consistente do SQLite. Por padrão, reinicia **somente** `lapin-hub.service`.
- O script grava o commit em `.deploy-current-good` após reiniciar o Hub e confirmar que `/api/health` responde. Ao atualizar para outro commit, copia a versão verificada para `.deploy-last-good`. Em um Pi sem marcadores, o primeiro upgrade continua disponível, mas não há rollback automático para a versão anterior. Para preservar essa opção, execute `./scripts/deploy-pi.sh --skip-git` com a versão atual limpa antes de atualizar e confira se o deploy terminou com sucesso.
- Se `lapin-serial-daemon.service` estiver comprovadamente parado (`MainPID=0` e `ActiveState` igual a `inactive` ou `failed`), o deploy prossegue sem exigir `ipc.sock` ativo e mantém o daemon parado (a menos que `--restart-serial-daemon` seja informado).
- Para reiniciar também `lapin-serial-daemon.service` (quando nenhuma impressão USB estiver ativa), use `./scripts/deploy-pi.sh --restart-serial-daemon`.
- Para reverter o código compilado do Hub (e não apenas `apps/web/dist`) ao commit anterior verificado registrado em `.deploy-last-good`, sem interromper impressões USB ativas no `lapin-serial-daemon.service`, use `./scripts/deploy-pi.sh --rollback` (disponível somente quando já existe um commit verificado em `.deploy-last-good`; também compatível com retorno para commits anteriores aos perfis cujo `/api/health` não inclui `brand`).
- Para apenas validar se o daemon serial está seguro para reinício: `./scripts/deploy-pi.sh --check-daemon-only`.
- Units `systemd` e `tmpfiles.d` prontas para produção ficam em `deploy/systemd/` e o roteiro completo do dia de laboratório está em [`docs/ops/lab-bench-checklist.md`](./lab-bench-checklist.md).

## Fluxo manual de referência

```bash
cd /opt/lapin-print-hub
git pull --ff-only
npm ci
npm run build
sudo systemctl restart lapin-hub.service
```

Para acompanhar logs em tempo real:

```bash
journalctl -u lapin-hub.service -f
journalctl -u lapin-serial-daemon.service -f
```

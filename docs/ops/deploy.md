# Guia de Atualização Segura (Deploy no Raspberry Pi 4)

A separação em dois serviços (`lapin-hub.service` e `lapin-serial-daemon.service`) existe para permitir atualizações rápidas da interface web e da API **sem derrubar impressões em andamento**.

## Regra de ouro de deploy

1. **Mudanças apenas em `apps/web`, `apps/hub`, `packages/shared` ou `packages/gcode`:**
   - É seguro atualizar e reiniciar **apenas** `lapin-hub.service`, mesmo com a K1 Max e a Ender-3 V2 imprimindo.
   - A K1 Max continua imprimindo internamente; a Ender-3 V2 continua recebendo G-code sem interrupção através do `lapin-serial-daemon.service`.
2. **Mudanças em `apps/serial-daemon`:**
   - **Nunca** reinicie `lapin-serial-daemon.service` enquanto houver qualquer impressora USB em estado `printing` ou `paused`.
   - O script `scripts/deploy-pi.sh` consulta `GET /v1/status` do daemon (via `/run/lapin-serial-daemon/ipc.sock` ou `LAPIN_SERIAL_DAEMON_URL`) em modo fail-closed e aborta automaticamente se houver job USB ativo ou se o daemon não responder HTTP `200` com `hasActiveJobs: false`.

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
- Para reverter rapidamente `lapin-hub.service` ao commit anterior registrado em `.deploy-last-good` sem interromper impressões USB ativas no `lapin-serial-daemon.service`, use `./scripts/deploy-pi.sh --rollback`.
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

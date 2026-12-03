# Guia de Atualização Segura (Deploy no Raspberry Pi 4)

A separação em dois serviços (`lapam-hub.service` e `lapam-serial-daemon.service`) existe para permitir atualizações rápidas da interface web e da API **sem derrubar impressões em andamento**.

## Regra de ouro de deploy

1. **Mudanças apenas em `apps/web`, `apps/hub`, `packages/shared` ou `packages/gcode`:**
   - É seguro atualizar e reiniciar **apenas** `lapam-hub.service`, mesmo com a K1 Max e a Ender-3 V2 imprimindo.
   - A K1 Max continua imprimindo internamente; a Ender-3 V2 continua recebendo G-code sem interrupção através do `lapam-serial-daemon.service`.
2. **Mudanças em `apps/serial-daemon`:**
   - **Nunca** reinicie `lapam-serial-daemon.service` enquanto houver qualquer impressora USB em estado `printing` ou `paused`.
   - O script `scripts/deploy-pi.sh` (criado na Fase 8) consulta o status do daemon antes de reiniciar e aborta automaticamente se houver job USB ativo.

## Fluxo manual de referência

```bash
cd /opt/lapam-print-hub
git pull --ff-only
npm ci
npm run build
sudo systemctl restart lapam-hub.service
```

Para acompanhar logs em tempo real:

```bash
journalctl -u lapam-hub.service -f
journalctl -u lapam-serial-daemon.service -f
```

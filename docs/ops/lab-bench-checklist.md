# Checklist de Bancada no Laboratório (Raspberry Pi 4, K1 Max e Ender-3 V2)

Roteiro único para levar o LAPIN Print Hub ao ar na sessão de laboratório na UNIFOR, executando as verificações das Fases 5, 6 (física), 7 e 8 na ordem segura.

## 1. Raspberry Pi 4: SSH, Node.js 24 e serviços systemd

1. Ligar o Pi 4 na ordem: cartão microSD, cabo Ethernet da parede (`eth0`) e fonte USB-C oficial (`5,1 V / 3 A`).
2. Adicionar a chave SSH pública do PC de desenvolvimento em `~/.ssh/authorized_keys` do usuário `histuan` e confirmar `ssh histuan@relay-impressora.local` sem senha.
3. Atualizar pacotes e instalar dependências do sistema:
   ```bash
   sudo apt update && sudo apt upgrade -y
   sudo apt install -y git curl v4l-utils ustreamer
   curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
   sudo apt install -y nodejs
   node -v
   sudo usermod -aG dialout,video histuan
   ```
   Fazer logout e login novamente para ativar os grupos `dialout` e `video`.
4. Clonar o repositório em `/opt/lapin-print-hub`, criar `.env` com `chmod 600` e preparar o diretório de dados:
   ```bash
   sudo mkdir -p /opt/lapin-print-hub
   sudo chown histuan:histuan /opt/lapin-print-hub
   git clone <URL_DO_REPO> /opt/lapin-print-hub
   cd /opt/lapin-print-hub
   cp .env.example .env
   chmod 600 .env
   ```
5. Editar `/opt/lapin-print-hub/.env` antes do primeiro boot (e antes de qualquer atualização do laboratório):
   - `PRINT_HUB_BRAND=lapin` (obrigatório na instalação do laboratório; sem esta variável o build usa o perfil padrão `seal`)
   - `LAPIN_HUB_HOST=127.0.0.1` (mantém a porta `3000` isolada da LAN `eth0` da UNIFOR; não usar `0.0.0.0` sem firewall)
   - `LAPIN_SEED_MOCK_PRINTERS=false` (já é o padrão da unit `lapin-hub.service` e de `NODE_ENV=production`)
   - `LAPIN_ADMIN_PASSWORD=<senha_forte>` (remover do `.env` após o primeiro boot)
   - `LAPIN_SERIAL_IPC_PATH=/run/lapin-serial-daemon/ipc.sock`
   - `LAPIN_COOKIE_SECURE=false` somente durante o teste inicial em `http://127.0.0.1:3000` (trocar para `true` ao ativar `tailscale serve --bg 3000` ou `tailscale funnel --bg 3000`)
6. Compilar, registrar o `tmpfiles.d` (obrigatório para garantir `/opt/lapin-print-hub/data`, `/opt/lapin-print-hub/data/gcodes` e `/run/lapin-serial-daemon` antes do `ProtectSystem=strict` em todo boot) e instalar as units hardened:
   ```bash
   npm ci
   npm run build
   sudo cp deploy/systemd/lapin-print-hub.tmpfiles.conf /etc/tmpfiles.d/lapin-print-hub.conf
   sudo systemd-tmpfiles --create /etc/tmpfiles.d/lapin-print-hub.conf
   sudo cp deploy/systemd/lapin-hub.service /etc/systemd/system/
   sudo cp deploy/systemd/lapin-serial-daemon.service /etc/systemd/system/
   sudo cp deploy/systemd/lapin-ustreamer@.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now lapin-serial-daemon.service lapin-hub.service
   ```
7. Rodar o pré-voo objetivo no Pi e conferir persistência SQLite WAL:
   ```bash
   ./scripts/pi-preflight.sh
   ```
   Confirmar que todos os checks passam (escrita real em `data/` e `data/gcodes/`, permissões `600` do `.env`, grupos `dialout`/`video`, socket IPC `600`, `/api/health` HTTP `200` e porta `3000` restrita a `127.0.0.1`). Em seguida, criar um usuário ou impressora de teste, rodar `sudo systemctl restart lapin-hub.service` e confirmar que os dados continuam intactos.

## 2. Hotspot Wi-Fi isolado (`wlan0`) e Tailscale (`eth0`)

1. Criar o Hotspot privado para as impressoras sem rotear clientes da rede do campus para portas internas:
   ```bash
   sudo nmcli connection add type wifi ifname wlan0 con-name lapin-printers autoconnect yes ssid "LAPIN-Printers"
   sudo nmcli connection modify lapin-printers 802-11-wireless.mode ap 802-11-wireless.band bg
   sudo nmcli connection modify lapin-printers wifi-sec.key-mgmt wpa-psk wifi-sec.psk "<SENHA_FORTE_HOTSPOT>"
   sudo nmcli connection modify lapin-printers ipv4.method shared ipv4.addresses 192.168.50.1/24
   sudo nmcli connection modify lapin-printers ipv6.method ignore
   sudo nmcli connection up lapin-printers
   ```
2. Confirmar que `wlan0` recebeu `192.168.50.1/24` e que `eth0` manteve conectividade com a tomada do LAPIN (`ip -4 addr`).
3. Instalar o Tailscale, manter o Hub isolado da `eth0` (`LAPIN_HUB_HOST=127.0.0.1`) e publicar o acesso privado HTTPS na tailnet (validando em um celular no 4G/5G fora da UNIFOR):
   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up
   tailscale status
   ```
   - **Caminho recomendado (sem abrir porta `3000` na `eth0`):** definir `LAPIN_COOKIE_SECURE=true` em `/opt/lapin-print-hub/.env`, reiniciar `sudo systemctl restart lapin-hub.service` e publicar via Tailscale Serve privado:
     ```bash
     sudo tailscale serve --bg 3000
     tailscale serve status
     ```
     O Hub fica acessível somente para a tailnet em `https://relay-impressora.<sua-tailnet>.ts.net`, enquanto o processo Node escuta exclusivamente em `127.0.0.1:3000`.
   - **Alternativa (somente se precisar acesso direto sem Tailscale Serve):** manter firewall explícito bloqueando a porta `3000` na `eth0` e **liberando DHCP/DNS na `wlan0`** (senão a K1 Max não recebe IP no hotspot `LAPIN-Printers`):
     ```bash
     sudo apt install -y ufw
     sudo ufw default deny incoming
     sudo ufw default allow outgoing
     sudo ufw allow ssh
     sudo ufw allow in on wlan0 to any port 67 proto udp
     sudo ufw allow in on wlan0 to any port 53
     sudo ufw allow in on tailscale0 to any port 3000 proto tcp
     sudo ufw enable
     ```
     Nesse modo HTTP direto pela `tailscale0`, configure `LAPIN_HUB_HOST=<IP_TAILSCALE>` (ou `0.0.0.0` somente com o `ufw` acima ativo) e `LAPIN_COOKIE_SECURE=false` em `/opt/lapin-print-hub/.env`, reinicie `lapin-hub.service` e rode `./scripts/pi-preflight.sh --allow-exposed-port`.

## 3. Creality K1 Max (firmware `1.3.3.5` + Moonraker)

1. Habilitar root na tela da K1 Max, executar o factory reset recomendado pelo Guilouz Helper Script e trocar imediatamente a senha root padrão via SSH (`passwd`).
2. Instalar Moonraker via Guilouz Helper Script.
3. Conectar a K1 Max ao Wi-Fi `LAPIN-Printers` e fixar o IP da impressora (lease estático no dnsmasq do NetworkManager ou IP fixo em `192.168.50.x`).
4. Editar `moonraker.conf` na K1 Max restringindo `trusted_clients` estritamente ao IP do Pi no hotspot (`192.168.50.1/32`) e remover acessos abertos de toda a sub-rede se não forem necessários.
5. Cadastrar a K1 Max no painel admin do Hub (`type: moonraker`, `baseUrl: http://<IP_K1>:7125`, `minFreeStorageMb: 500`, `apiKey` se configurada).
6. Validar na bancada:
   - Telemetria em tempo real (temperaturas de bico e mesa atualizando no Hub).
   - Checagem de espaço livre dos 8 GB internos funcionando.
   - Confirmar mesa livre (`clear_confirmed`), iniciar uma impressão teste pequena (cubo de 10 min) e acompanhar progresso e câmera autenticada.
   - Testar detecção de impressão externa: confirmar mesa livre, iniciar uma impressão direto na tela da K1 Max e confirmar que o Hub muda `bedState` imediatamente para `occupied`.
   - Nunca aceitar atualizações OTA da Creality na tela da K1 Max sem checar compatibilidade do Helper Script.

## 4. Creality Ender-3 V2 (USB Marlin + zero-downtime)

1. Isolar fisicamente o pino `+5 V` do conector USB-A do cabo micro-USB (fita isolante fina ou USB power blocker).
2. Teste físico obrigatório antes de ligar a fonte da Ender: com a fonte da Ender-3 V2 desligada e o Pi 4 ligado, plugar o cabo USB e confirmar que a tela LCD e a placa da Ender permanecem apagadas.
3. Ligar a Ender-3 V2, identificar o caminho físico estável e criar a regra `udev`:
   ```bash
   udevadm info -q property -n /dev/ttyUSB0 | grep ID_PATH=
   sudo cp /opt/lapin-print-hub/deploy/udev/99-lapin-printers.rules.example /etc/udev/rules.d/99-lapin-printers.rules
   sudo nano /etc/udev/rules.d/99-lapin-printers.rules
   sudo udevadm control --reload-rules && sudo udevadm trigger
   ls -l /dev/lapin-ender-1
   ```
   Etiquetar fisicamente a porta USB escolhida no Raspberry Pi 4.
4. Confirmar que `lapin-serial-daemon.service` está ativo e escutando no UNIX socket `/run/lapin-serial-daemon/ipc.sock` com permissão restrita (`ls -l /run/lapin-serial-daemon/ipc.sock`).
5. Teste a frio (sem filamento, bico e mesa frios): verificar leitura de `M115` e temperaturas `M155`, iniciar um arquivo curto de teste a frio e testar o botão Cancelar confirmando a macro segura (`M104 S0`, `M140 S0`, `M106 S0`, subida em Z, recuo da mesa e `M84`) e a transição da mesa para `occupied`.
6. Teste real + verificação zero-downtime:
   - Iniciar uma impressão real curta na Ender-3 V2.
   - Com a impressora imprimindo, rodar `sudo systemctl restart lapin-hub.service` (ou `./scripts/deploy-pi.sh --skip-git --skip-npm-ci`).
   - Confirmar que a Ender-3 V2 continua imprimindo sem parar e o Hub reconecta a telemetria.
   - Testar a trava fail-closed durante a impressão ativa: `./scripts/deploy-pi.sh --check-daemon-only` deve falhar com código diferente de zero bloqueando qualquer restart de `lapin-serial-daemon.service`.
   - Ao final (ou cancelamento), confirmar que `bedState` volta para `occupied` e nunca volta sozinho para `clear_confirmed`.

## 5. Webcam USB (`uStreamer`) e auditoria antes do Tailscale Funnel

1. Conferir se a webcam USB suporta MJPEG nativo e obter o caminho físico estável:
   ```bash
   v4l2-ctl --list-formats-ext
   ls -l /dev/v4l/by-path/
   ```
2. Criar `/etc/lapin/ustreamer-ender-1.env` com `USTREAMER_DEVICE`, `USTREAMER_PORT=8081`, `USTREAMER_FORMAT=MJPEG`, `USTREAMER_RESOLUTION=1280x720` e `USTREAMER_FPS=15`, ajustar permissão (`chmod 640`, dono `root:histuan`) e ativar `sudo systemctl enable --now lapin-ustreamer@ender-1.service`.
3. Cadastrar `cameraUrl` da Ender-3 V2 no Hub como `http://127.0.0.1:8081/snapshot` e conferir a imagem no navegador autenticado.
4. Auditoria de portas e exposição obrigatória:
   ```bash
   sudo ss -tlnp
   ./scripts/pi-preflight.sh
   ```
   Confirmar que tanto `lapin-hub` (`127.0.0.1:3000`) quanto `ustreamer` (`127.0.0.1:8081`) escutam apenas em `127.0.0.1` (zero `0.0.0.0` ou `[::]` expostos na `eth0`) e que nenhum socket IPC interno está exposto em interfaces externas.
5. Verificação de segurança antes de habilitar Tailscale Funnel (se for usar acesso público HTTPS):
   - Confirmar `LAPIN_HUB_HOST=127.0.0.1` e `LAPIN_COOKIE_SECURE=true` no `/opt/lapin-print-hub/.env` e reiniciar `lapin-hub.service`.
   - Confirmar que `./scripts/pi-preflight.sh` termina com `0 failed`.
   - Confirmar que `GET /api/printers`, `GET /api/jobs`, `GET /api/printers/<id>/camera/snapshot` e `/api/ws` retornam `401` sem sessão.
   - Confirmar que `./scripts/deploy-pi.sh --check-daemon-only` retorna `0` com as impressoras ociosas.
   - Ativar `sudo tailscale funnel --bg 3000`, abrir no navegador externo e conferir zero erros no console e zero violações de CSP.

# Guia de Configuração do Raspberry Pi 4 (LAPIN — UNIFOR)

Guia passo a passo pensado para quem nunca administrou um Raspberry Pi. Este guia será executado na **Fase 5** (depois que o Hub já estiver testado no PC com impressoras simuladas).

## Estado atual do cartão microSD

- **SO gravado:** Raspberry Pi OS (64-bit)
- **Hostname:** `Relay-Impressora` (`relay-impressora.local`)
- **Usuário:** `histuan`
- **Rede:** Ethernet DHCP (cabo de rede) + SSH ativado

---

## 1. Primeiro acesso SSH (a partir do seu PC Windows)

1. Ligue o Raspberry Pi 4 na seguinte ordem: cartão microSD → cabo de rede (no roteador ou ponto de rede) → fonte USB-C oficial (`5,1 V / 3 A`). Aguarde ~3–5 minutos no primeiro boot.
2. No PowerShell do Windows, gere sua chave SSH (se este PC ainda não tiver):
   ```powershell
   ssh-keygen -t ed25519
   ```
3. Exiba sua chave pública e adicione-a ao arquivo `~/.ssh/authorized_keys` do usuário `histuan` no Pi (cada membro da equipe do LAPIN adiciona a sua própria chave pública — nunca compartilhe a chave privada `id_ed25519`):
   ```powershell
   Get-Content $env:USERPROFILE\.ssh\id_ed25519.pub
   ```
4. Teste o acesso sem senha:
   ```powershell
   ssh histuan@relay-impressora.local
   ```

---

## 2. Instalar Node.js 24 LTS e dependências de sistema

Dentro do Pi (via SSH):

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y git curl v4l-utils ustreamer
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node -v
```

Garanta que o usuário `histuan` tem permissão para abrir portas seriais USB:

```bash
sudo usermod -aG dialout,video histuan
```
*(Faça logout e login no SSH após rodar `usermod`.)*

---

## 3. Rede no LAPIN: cabo da parede (`eth0`) + Hotspot privado (`wlan0`)

Para que a tomada da UNIFOR enxergue apenas **1 endereço MAC** (o Pi) e a Creality K1 Max nunca sofra com isolamento de clientes da rede universitária, o Wi-Fi interno do Pi cria uma rede dedicada só para as impressoras:

```bash
sudo nmcli connection add type wifi ifname wlan0 con-name lapin-printers autoconnect yes ssid "LAPIN-Printers"
sudo nmcli connection modify lapin-printers 802-11-wireless.mode ap 802-11-wireless.band bg
sudo nmcli connection modify lapin-printers wifi-sec.key-mgmt wpa-psk wifi-sec.psk "TROCAR_SENHA_FORTE"
sudo nmcli connection modify lapin-printers ipv4.method shared ipv4.addresses 192.168.50.1/24
sudo nmcli connection modify lapin-printers ipv6.method ignore
sudo nmcli connection up lapin-printers
```

Depois, conecte a **Creality K1 Max** na rede Wi-Fi `LAPIN-Printers`.

---

## 4. Acesso remoto via Tailscale (isolando `eth0`) e opção Tailscale Funnel

Para nunca expor a porta `3000` na rede da universidade (`eth0`), mantenha `LAPIN_HUB_HOST=127.0.0.1` no `/opt/lapin-print-hub/.env` (padrão de produção da unit `lapin-hub.service` e do `.env.example`). Na instalação do laboratório, inclua também `PRINT_HUB_BRAND=lapin` nesse mesmo `.env` antes da compilação e antes de atualizar o Hub (sem essa variável, o padrão é `seal`).

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

- **Modo privado recomendado (HTTPS na tailnet, até 6 usuários grátis):** defina `LAPIN_COOKIE_SECURE=true` no `.env`, reinicie `lapin-hub.service` e ative o Tailscale Serve apontando para `127.0.0.1:3000`:
  ```bash
  sudo tailscale serve --bg 3000
  ```
  Quem estiver autenticado na tailnet acessa `https://relay-impressora.<sua-tailnet>.ts.net` com TLS automático, sem abrir porta na `eth0`.
- **Alternativa sem Tailscale Serve (acesso direto pela interface `tailscale0`):** aplique regra explícita de firewall bloqueando a `eth0` e **liberando DHCP/DNS na `wlan0`** (para a K1 Max pegar IP no hotspot `LAPIN-Printers`) antes de trocar `LAPIN_HUB_HOST`:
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
  Em acesso HTTP direto pela `tailscale0`, defina `LAPIN_HUB_HOST=<IP_TAILSCALE>` (ou `0.0.0.0` com o `ufw` acima ativo) e `LAPIN_COOKIE_SECURE=false` no `.env`, reinicie `lapin-hub.service` e valide com `./scripts/pi-preflight.sh --allow-exposed-port`.
- **Modo site público gratuito (opcional após Fase 8, com hardening concluído e `LAPIN_COOKIE_SECURE=true`):**
  ```bash
  sudo tailscale funnel --bg 3000
  ```
  Gera um endereço HTTPS fixo `https://relay-impressora.<sua-tailnet>.ts.net` acessível em qualquer navegador sem instalar o Tailscale.
- Após subir os serviços e configurar o acesso, execute `./scripts/pi-preflight.sh` para validar permissões, escrita em `data/`, socket IPC, `/api/health` e isolamento de portas em `ss -tlnp`.

---

## 5. Identificação estável da Ender-3 V2 (USB `/dev/serial/by-path`)

> **Atenção física obrigatória:** antes de plugar o cabo micro-USB da Ender-3 V2 no Pi, isole o pino `+5 V` do conector USB-A (com fita isolante fina ou um *USB power blocker*) para evitar retorno de energia na placa da Ender.

Como placas Creality com chip **CH340** não têm número de série único, descubra o caminho fixo pela porta física USB:

```bash
ls -l /dev/serial/by-path/
```

Use esse caminho completo (ex.: `/dev/serial/by-path/platform-fd500000.pcie-pci-0000:01:00.0-usb-0:1.2:1.0-port0`) ou crie uma regra em `/etc/udev/rules.d/99-lapin-printers.rules` (modelo em `deploy/udev/`) e etiquete fisicamente a porta USB no Pi.

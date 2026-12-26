# Seal Print Hub

[![CI](https://github.com/histuan/hub-impressora/actions/workflows/ci.yml/badge.svg)](https://github.com/histuan/hub-impressora/actions/workflows/ci.yml) [![Licença: MIT](https://img.shields.io/github/license/histuan/hub-impressora?label=licen%C3%A7a)](./LICENSE)

[Read this in English](./README.en.md)

Um hub para laboratórios com várias impressoras 3D. Ele conecta máquinas diferentes, de rede (Klipper) ou só com cabo USB (Marlin), e reúne o controle num lugar só, que as pessoas do laboratório acessam pelo navegador. Foi feito para rodar num Raspberry Pi 4.

![Tela de envio: o arquivo passou nas checagens de temperatura, tamanho e modelo, mas a impressão espera a confirmação de que a mesa está vazia](./docs/images/upload.png)

Você envia um arquivo `.gcode`, o servidor confere se ele cabe na mesa e respeita os limites de temperatura da máquina, e a impressão só começa depois que alguém confirma que a mesa está vazia. Essa trava existe porque começar um trabalho em cima de uma peça esquecida pode danificar a impressora.

> **Situação atual:** funciona de ponta a ponta com impressoras simuladas. Falta testar no Raspberry Pi e nas impressoras de verdade.

## O que dá para fazer

- Acompanhar todas as impressoras numa tela, com progresso, temperaturas e tempo restante atualizados por WebSocket.
- Enviar um arquivo e ver em quais impressoras ele pode rodar. Quando não serve, o relatório diz o motivo.
- Montar uma fila, com cópias, itens urgentes e ordem ajustável.
- Pausar, retomar e cancelar impressões.
- Consultar quem imprimiu o quê e quem liberou a mesa. As contas têm três níveis: membro, administrador e admin mestre.

A lista completa, tela por tela, está em [FEATURES.md](./docs/FEATURES.md).

| Painel | Fila |
|---|---|
| ![Painel com uma impressora imprimindo e outra esperando a retirada da peça](./docs/images/dashboard.png) | ![Gaveta da fila de impressão com três trabalhos e a previsão de término de cada um](./docs/images/queue.png) |

No celular, a navegação vai para o rodapé:

<img src="./docs/images/mobile.png" alt="Painel, envio de arquivo e detalhes da impressora no celular" width="720">

## Como funciona

São dois processos separados no Raspberry Pi:

- **Hub** (`apps/hub`): API em Fastify, login, fila, banco SQLite e interface. Conversa com as impressoras de rede pelo Moonraker.
- **Serviço serial** (`apps/serial-daemon`): o único que fala com as portas USB, no protocolo do Marlin.

Eles são separados porque uma impressão por USB recebe os comandos linha a linha, durante horas. Num processo só, atualizar o site no meio do trabalho derrubaria a impressão.

| Pasta | O que tem |
|---|---|
| `apps/web` | Interface em React 19 e Vite, em português |
| `packages/gcode` | Leitura e validação do `.gcode` em streaming, para não carregar o arquivo inteiro na memória do Pi |
| `packages/shared` | Tipos, schemas Zod e códigos de erro usados pelo servidor e pela interface |

### Quando a conexão cai no meio do envio

Se a rede cai logo depois de o Hub mandar imprimir, não dá para saber se a impressora começou. O Hub não tenta de novo sozinho, porque a segunda tentativa poderia virar uma segunda impressão. Ele marca o trabalho como falho e pede uma conferência na máquina. O item só volta para a fila quando há prova de que nada começou.

## Rodar no seu computador

Precisa do [Node.js 24](https://nodejs.org/). Não é preciso ter impressora: em desenvolvimento, o Hub cria uma K1 Max e uma Ender-3 V2 simuladas.

```bash
git clone https://github.com/histuan/hub-impressora.git
cd hub-impressora
npm install
cp .env.example .env
```

Abra o `.env`, escolha uma senha em `LAPIN_ADMIN_PASSWORD` (8 caracteres ou mais) e rode:

```bash
npm run dev
```

O painel abre em `http://localhost:3000`, com o usuário `admin`. Há arquivos `.gcode` de exemplo em [`packages/gcode/test/fixtures/real`](./packages/gcode/test/fixtures/real).

## Testes

```bash
npm run check
```

Esse comando confere os tipos, compila, roda os 362 testes e procura vulnerabilidades nas dependências. O GitHub Actions faz o mesmo em cada pull request. Nenhum teste toca numa impressora real: eles usam simuladores, portas seriais falsas e bancos temporários.

## Impressoras

- **Rede:** Creality K1 Max. Outras com Klipper e a API do Moonraker usam o mesmo adaptador, mas cada modelo novo precisa ser testado.
- **USB:** Creality Ender-3 V2, sem precisar de OctoPrint.

## Documentação

- [Arquitetura](./docs/ARCHITECTURE.md) e [estado atual](./docs/STATUS.md)
- [Instalação no Raspberry Pi](./docs/ops/raspberry-setup.md) e [atualização sem derrubar impressões](./docs/ops/deploy.md)
- [Perfis de instalação](./docs/ops/perfis-de-instalacao.md), para trocar nome e identidade visual
- [Armadilhas conhecidas](./docs/GOTCHAS.md) e [falhas previstas](./docs/EDGE_CASES.md)
- [Fases do projeto](./docs/PHASES.md) e [guia para quem contribui e para agentes de IA](./AGENTS.md)

Projeto independente. Existe um perfil de instalação pensado para o laboratório LAPIN, mas não há vínculo oficial com o laboratório nem com a Universidade de Fortaleza.

## Licença

[MIT](./LICENSE) © 2026 Thiago Uchoa Gomes

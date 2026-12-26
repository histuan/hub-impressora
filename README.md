# Seal Print Hub

[![CI](https://github.com/histuan/hub-impressora/actions/workflows/ci.yml/badge.svg)](https://github.com/histuan/hub-impressora/actions/workflows/ci.yml) [![Licença: MIT](https://img.shields.io/github/license/histuan/hub-impressora?label=licen%C3%A7a)](./LICENSE)

[Read this in English](./README.en.md)

Um hub para laboratórios com várias impressoras 3D. Ele conecta impressoras diferentes, de rede ou USB, e as pessoas do laboratório controlam todas no mesmo lugar, pelo navegador.

O projeto está em desenvolvimento. Por enquanto funciona com impressoras simuladas, e a próxima etapa é testar nas de verdade.

## O que ele faz

- Mostra o progresso, as temperaturas e o tempo restante de cada impressora
- Confere cada arquivo `.gcode` antes de imprimir
- Organiza a fila de impressão
- Só começa a imprimir depois que alguém confirma que a mesa está vazia
- Tem contas individuais, com histórico de quem imprimiu o quê

## Impressoras

- **Rede:** Creality K1 Max, com Klipper
- **USB:** Creality Ender-3 V2, com Marlin

## Tecnologias

React, TypeScript, Node.js, Fastify e SQLite. Feito para rodar num Raspberry Pi 4.

## Como rodar

Precisa do [Node.js 24](https://nodejs.org/). Não é preciso ter impressora.

```bash
git clone https://github.com/histuan/hub-impressora.git
cd hub-impressora
npm install
cp .env.example .env
```

Escolha uma senha em `LAPIN_ADMIN_PASSWORD`, no arquivo `.env`, e inicie:

```bash
npm run dev
```

Abra `http://localhost:3000` e entre com o usuário `admin`.

## Documentação

- [Recursos](./docs/FEATURES.md)
- [Arquitetura](./docs/ARCHITECTURE.md)
- [Instalação no Raspberry Pi](./docs/ops/raspberry-setup.md)
- [Perfis de instalação](./docs/ops/perfis-de-instalacao.md)

## Licença

[MIT](./LICENSE). Projeto independente, sem vínculo oficial com o LAPIN ou com a Universidade de Fortaleza.

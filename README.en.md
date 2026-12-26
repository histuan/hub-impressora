# Seal Print Hub

[![CI](https://github.com/histuan/hub-impressora/actions/workflows/ci.yml/badge.svg)](https://github.com/histuan/hub-impressora/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/github/license/histuan/hub-impressora)](./LICENSE)

[Leia em português](./README.md)

A hub for labs with several 3D printers. It connects different printers, over the network or USB, and people in the lab control all of them from one place, in the browser.

The project is in development. For now it works with simulated printers, and the next step is testing on real ones. The interface is in Brazilian Portuguese.

## What it does

- Shows the progress, temperatures and time left of each printer
- Checks every `.gcode` file before printing
- Keeps the print queue
- Starts printing only after someone confirms the bed is empty
- Has individual accounts, with a history of who printed what

## Printers

- **Network:** Creality K1 Max, with Klipper
- **USB:** Creality Ender-3 V2, with Marlin

## Built with

React, TypeScript, Node.js, Fastify and SQLite. Made to run on a Raspberry Pi 4.

## Running it

You need [Node.js 24](https://nodejs.org/). No printer is required.

```bash
git clone https://github.com/histuan/hub-impressora.git
cd hub-impressora
npm install
cp .env.example .env
```

Choose a password in `LAPIN_ADMIN_PASSWORD`, in the `.env` file, and start it:

```bash
npm run dev
```

Open `http://localhost:3000` and sign in as `admin`.

## Documentation

- [Features](./docs/FEATURES.md)
- [Architecture](./docs/ARCHITECTURE.md)
- [Raspberry Pi setup](./docs/ops/raspberry-setup.md)
- [Installation profiles](./docs/ops/perfis-de-instalacao.md)

## License

[MIT](./LICENSE). Independent project, with no official ties to LAPIN or Universidade de Fortaleza.

# Seal Print Hub

[![CI](https://github.com/histuan/hub-impressora/actions/workflows/ci.yml/badge.svg)](https://github.com/histuan/hub-impressora/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/github/license/histuan/hub-impressora)](./LICENSE)

[Leia em português](./README.md)

A hub for labs with several 3D printers. It connects different machines, over the network (Klipper) or with only a USB cable (Marlin), and people in the lab control all of them from one place in the browser. It is made to run on a Raspberry Pi 4.

![Upload screen in Portuguese: the file passed the temperature, size and model checks, but the print waits for someone to confirm the bed is empty](./docs/images/upload.png)

You send a `.gcode` file, the server checks that it fits the bed and stays within the printer's temperature limits, and the print starts only after someone confirms the bed is empty. That last lock is there because starting a job on top of a forgotten part can damage the printer.

> **Current state:** everything works end to end with simulated printers. Testing on the Raspberry Pi and on real printers is still to be done. The interface is in Brazilian Portuguese.

## What it does

- Shows every printer on one screen, with progress, temperatures and time left updated over WebSocket.
- Tells you which printers can run a file and, when one can't, why.
- Keeps a print queue with copies, priorities and manual reordering.
- Pauses, resumes and cancels prints.
- Records who printed what and who cleared the bed, with three account levels.

| Dashboard | Queue |
|---|---|
| ![Dashboard with one printer running and another waiting for the part to be removed](./docs/images/dashboard.png) | ![Print queue drawer with three jobs and an estimated finish time for each](./docs/images/queue.png) |

## How it works

Two separate processes run on the Raspberry Pi:

- **Hub** (`apps/hub`): Fastify API, login, queue, SQLite database and the web interface. It talks to network printers through Moonraker.
- **Serial service** (`apps/serial-daemon`): the only process that touches the USB ports, using the Marlin protocol.

They are separate because a USB print receives its commands line by line for hours. With a single process, updating the website halfway through would kill the print.

| Folder | Contents |
|---|---|
| `apps/web` | React 19 and Vite interface |
| `packages/gcode` | Streaming `.gcode` reader and validator, so large files never sit whole in the Pi's memory |
| `packages/shared` | Types, Zod schemas and error codes used on both sides |

### When the connection drops during a send

If the network fails right after the Hub sends a print, there is no way to know whether the printer started. The Hub does not retry on its own, because a retry could become a second print. It marks the job as failed and asks someone to check the machine. A job goes back to the queue only when there is proof that nothing started.

## Run it on your computer

You need [Node.js 24](https://nodejs.org/). No printer is required: in development, the Hub creates a simulated K1 Max and a simulated Ender-3 V2.

```bash
git clone https://github.com/histuan/hub-impressora.git
cd hub-impressora
npm install
cp .env.example .env
```

Open `.env`, set `LAPIN_ADMIN_PASSWORD` (8 characters or more) and run:

```bash
npm run dev
```

The dashboard opens at `http://localhost:3000`, and the user is `admin`. Sample `.gcode` files are in [`packages/gcode/test/fixtures/real`](./packages/gcode/test/fixtures/real).

## Tests

`npm run check` type-checks, builds, runs the 362 tests and audits the dependencies. GitHub Actions runs the same command on every pull request. No test touches a real printer.

More detail in [Architecture](./docs/ARCHITECTURE.md), [Status](./docs/STATUS.md) and [Gotchas](./docs/GOTCHAS.md).

This is an independent project, with no official link to the LAPIN laboratory or to Universidade de Fortaleza.

## License

[MIT](./LICENSE) © 2026 Thiago Uchoa Gomes

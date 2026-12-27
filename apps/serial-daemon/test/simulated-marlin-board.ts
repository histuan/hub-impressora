// Only the two heater setpoints and G1 moves are modeled. The test supplies sensor
// readings. The board stays powered across cable changes, without a DTR reset.
// A command interrupted before execution stays pending and is never replayed.
export class SimulatedMarlinBoard {
  readonly temperatures = {
    nozzleCurrent: 192.5, nozzleTarget: 0,
    bedCurrent: 48.5, bedTarget: 0,
  };
  readonly processedMoves: string[] = [];
  readonly received: string[] = [];
  readonly applied: string[] = [];
  readonly confirmed: string[] = [];
  readonly pending = new Set<{ command: string }>();
  readonly lostResponses: string[] = [];

  formatTemperatureReport(): string {
    const { nozzleCurrent, nozzleTarget, bedCurrent, bedTarget } = this.temperatures;
    return `T:${nozzleCurrent} /${nozzleTarget} B:${bedCurrent} /${bedTarget}`;
  }

  receive(command: string, cable: { isOpen(): boolean; emitLine(line: string): void }) {
    const entry = { command };
    let replied = false;
    this.received.push(command);
    this.pending.add(entry);

    return {
      apply: () => {
        if (!this.pending.delete(entry)) throw new Error(`Already applied: ${command}`);
        this.applied.push(command);
        const heater = /^(M104|M140) S(\d+)$/.exec(command);
        if (heater) {
          const target = heater[1] === "M104" ? "nozzleTarget" : "bedTarget";
          this.temperatures[target] = Number(heater[2]);
        }
        if (command.startsWith("G1 ")) this.processedMoves.push(command);
      },
      deliverAck: () => {
        if (this.pending.has(entry)) throw new Error(`Not applied: ${command}`);
        if (replied) throw new Error(`Already replied: ${command}`);
        replied = true;
        if (!cable.isOpen()) {
          this.lostResponses.push(command);
          return;
        }
        cable.emitLine("ok");
        this.confirmed.push(command);
      },
    };
  }
}

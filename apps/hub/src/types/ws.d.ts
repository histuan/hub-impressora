declare module "ws" {
  import type http from "node:http";

  export interface WsClientOptions {
    lookup?: NonNullable<http.RequestOptions["lookup"]> | undefined;
    headers?: Record<string, string> | undefined;
    servername?: string | undefined;
    followRedirects?: boolean | undefined;
    handshakeTimeout?: number | undefined;
    maxPayload?: number | undefined;
  }

  export class WebSocket {
    static readonly CONNECTING: 0;
    static readonly OPEN: 1;
    static readonly CLOSING: 2;
    static readonly CLOSED: 3;

    readonly readyState: number;
    readonly bufferedAmount: number;

    constructor(address: string | URL, options?: WsClientOptions);

    send(data: string | Buffer): void;
    ping(data?: unknown, mask?: boolean, cb?: (err: Error) => void): void;
    pong(data?: unknown, mask?: boolean, cb?: (err: Error) => void): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
    on(event: string, listener: (...args: unknown[]) => void): this;
    once(event: string, listener: (...args: unknown[]) => void): this;
    off(event: string, listener: (...args: unknown[]) => void): this;
    addEventListener(type: string, listener: (event: unknown) => void): void;
    removeEventListener(type: string, listener: (event: unknown) => void): void;
  }

  export type Server = unknown;
  export default WebSocket;
}

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  analyzeArchitecture, exceptions, formatArchitectureReport, loadProductionSourceFiles,
} from "./check-architecture.mjs";

function source(path, ...lines) {
  return { path, content: lines.join("\n") };
}

function expectAllowed(...files) {
  assert.deepEqual(analyzeArchitecture(files, []).violations, []);
}

// Match every bad line individually. A spurious error must not hide a missed import.
function expectBlocked(path, rule, lines) {
  const { violations } = analyzeArchitecture([source(path, ...lines)], []);
  assert.deepEqual(
    violations.map((v) => [v.file, v.line, v.rule]),
    lines.map((_, index) => [path, index + 1, rule]),
  );
}

test("production entry points can use their own modules and shared packages", () => {
  expectAllowed(
    source("packages/gcode/src/validator.ts",
      'import { AppError } from "@lapin/shared";',
      'import { parseStandardGcodeCommand } from "./gcode-syntax.js";',
      "export const ok = [AppError, parseStandardGcodeCommand];",
    ),
    source("apps/hub/src/index.ts",
      'import { WORKSPACE_VERSION } from "@lapin/shared";',
      'import { analyzeGcodeFile } from "@lapin/gcode";',
      'import { buildApp } from "./app.js";',
      "export const ok = [WORKSPACE_VERSION, analyzeGcodeFile, buildApp];",
    ),
    source("apps/serial-daemon/src/protocol.ts",
      'import { MARLIN_DEVICE_PATH_RE } from "@lapin/shared";',
      'import { parseStandardGcodeCommand } from "@lapin/gcode";',
      "export const ok = [MARLIN_DEVICE_PATH_RE, parseStandardGcodeCommand];",
    ),
    source("apps/web/src/App.tsx",
      'import { isAdminRole } from "@lapin/shared";',
      'import { Icon } from "./components/Icon.js";',
      "export function App() { return <Icon data-admin={isAdminRole('admin')} />; }",
    ),
  );
});

test("apps are independent and packages cannot load an app by name or path", () => {
  for (const [file, imports] of [
    ["apps/hub/src/index.ts", [
      'import webRoot from "@lapin/web";',
      'import { App } from "@lapin/web/src/App.js";',
      'import { daemon } from "../../serial-daemon/src/index.js";',
      'import "../../web";',
    ]],
    ["apps/web/src/main.tsx", [
      'import { buildApp } from "@lapin/hub";',
      'import { ipc } from "../../serial-daemon/src/ipc-server.js";',
    ]],
    ["apps/serial-daemon/src/index.ts", [
      'import { loadConfig } from "@lapin/hub/src/config.js";',
      'import { App } from "../../web/src/App.tsx";',
    ]],
    ["packages/shared/src/index.ts", [
      'import { buildApp } from "@lapin/hub";',
      'import { App } from "../../../apps/web/src/App.js";',
    ]],
    ["packages/gcode/src/index.ts", [
      'import { protocol } from "@lapin/serial-daemon/src/protocol.js";',
      'import { start } from "../../../apps/hub/src/index.js";',
    ]],
  ]) expectBlocked(file, "workspace-boundary", imports);
});

test("comments, strings, type references, adjacent package names and local require are safe", () => {
  expectAllowed(
    source("packages/gcode/src/gcode-syntax.ts",
      "// Shared with @lapin/serial-daemon and ../../../apps/hub/src/index.ts",
      '/* import { x } from "@lapin/web"; */',
      'import type { HubConfig } from "@lapin/hub";',
      'export type { HubConfig } from "@lapin/hub";',
      'export type WebApp = import("@lapin/web").AppProps;',
      'export type DaemonMod = typeof import("@lapin/serial-daemon");',
      'export const doc = "import(\\"@lapin/hub\\") from ../../../apps/web/src/App.js";',
    ),
    source("apps/hub/src/routes/static.routes.ts",
      'import path from "node:path";',
      'import { helper } from "@lapin/hub-extra";',
      'export const dir = path.resolve("..", "..", "..", "web", "dist");',
      "export const ok = [dir, helper];",
    ),
    source("apps/hub/src/core/shadow-require.ts",
      "export function run(require: (id: string) => unknown, obj: { require: (id: string) => unknown }) {",
      '  return [require("node:fs"), obj.require("node:sqlite")];',
      "}",
    ),
    source("apps/hub/src/routes/ambient.ts",
      'declare module "fastify" { import { Repo } from "../db/queue.repo.js"; interface Request { repo: Repo } }',
    ),
    source("apps/web/src/index.ts", 'import "@lapin/hub-extra";', 'import "@lapin/serial-daemon-tools";'),
  );
});

test("verbatimModuleSyntax erases whole type declarations but retains inline type imports and re-exports", () => {
  const sample = source("apps/hub/src/services/syntax-check.ts",
    'import type { T1 } from "@lapin/web";',
    'import type T2 from "@lapin/web";',
    'import type * as T3 from "@lapin/web";',
    'export type { T1 } from "@lapin/web";',
    'export type * from "@lapin/web";',
    'export type * as T4 from "@lapin/web";',
    'type T5 = import("@lapin/web").Thing;',
    'import type t6 = require("@lapin/web");',
    'import { type RetainedImport } from "@lapin/web";',
    'export { type RetainedExport } from "@lapin/web";',
    'import def, { named, type Mixed } from "@lapin/web";',
    'import * as ns from "@lapin/web";',
    'import "@lapin/web";',
    'export * from "@lapin/web";',
    'export * as webNs from "@lapin/web";',
    'import eq = require("@lapin/web");',
    "export async function load(name: string) {",
    '  const a = await import("@lapin/web");',
    "  const b = await Promise.all([import(`@lapin/web/src/App.js`), import(('@lapin/serial-daemon'))]);",
    '  const c = require("@lapin/web");',
    "  const d = globalThis.require(`@lapin/serial-daemon`);",
    "  const computed = await import(`@lapin/${name}`);",
    "  return [def, named, ns, eq, a, b, c, d, computed];",
    "}",
    "export type Keep = [T1, T2, T3, T4, T5, t6, RetainedImport, Mixed];",
  );
  const { violations } = analyzeArchitecture([sample], []);
  assert.deepEqual(violations.map(({ line, target }) => [line, target]), [
    ...[9, 10, 11, 12, 13, 14, 15, 16, 18].map((line) => [line, "@lapin/web"]),
    [19, "@lapin/web/src/App.js"], [19, "@lapin/serial-daemon"],
    [20, "@lapin/web"], [21, "@lapin/serial-daemon"],
  ]);
});

test("core can use named G-code validators and local policies, adapters and services can use net", () => {
  expectAllowed(
    source("apps/hub/src/core/queue-policy.ts",
      "import {",
      "  validateGcodeForPrinter,",
      "  validateGcodeMetadataForPrinter as validateMeta,",
      "  type GcodeAnalysis,",
      '} from "@lapin/gcode";',
      'import { AppError, type PrinterProfile } from "@lapin/shared";',
      'import type http from "node:http";',
      'import type { ValidatedUpstreamTarget } from "../net/upstream.js";',
      'import { evaluateBedForPrint } from "./bed-state.js";',
      'import { helper } from "./net-helpers.js";',
      'export { validateGcodeForPrinter } from "@lapin/gcode";',
      "export const ok = [validateMeta, AppError, evaluateBedForPrint, helper];",
      "export type Keep = [GcodeAnalysis, PrinterProfile, http.IncomingMessage, ValidatedUpstreamTarget];",
    ),
    source("apps/hub/src/net/upstream.ts",
      'import { lookup } from "node:dns/promises";',
      'import net from "node:net";',
      "export const ok = [lookup, net];",
    ),
    ...["adapters/moonraker-http.ts", "services/camera-proxy.service.ts"].map((file) => source(`apps/hub/src/${file}`,
      'import { validateUpstreamUrlWithDnsPinning } from "../net/upstream.js";',
      "export const ok = validateUpstreamUrlWithDnsPinning;",
    )),
  );
});

test("core blocks I/O, infrastructure and file readers even through aliases", () => {
  expectBlocked("apps/hub/src/core/bad-core.ts", "hub-core-no-io", [
    'import fs from "node:fs";',
    'import { z } from "zod";',
    'import { db } from "../db/database.js";',
    'import { util } from "../core-extra/util.js";',
    'import { lookup } from "node:dns/promises";',
    'import net from "node:net";',
    'import { validateUpstreamUrlWithDnsPinning } from "../net/upstream.js";',
    'import { isBlockedUpstreamIp } from "./sub/../../net/upstream.ts";',
    'export { createPinnedLookup } from "@lapin/hub/src/net/upstream.js";',
    'const pinned = () => import("../net/upstream.js");',
    'import { analyzeGcodeFile } from "@lapin/gcode";',
    'import { analyzeGcodeFile as validateGcodeForPrinter } from "@lapin/gcode";',
    'import * as gcode from "@lapin/gcode";',
    'import "@lapin/gcode";',
    'import { type GcodeAnalysis } from "@lapin/gcode";',
    'export * from "@lapin/gcode";',
    'export { analyzeGcodeStream } from "@lapin/gcode";',
    'import { validateGcodeForPrinter as direct } from "@lapin/gcode/dist/validator.js";',
    'export async function load() { return await import("@lapin/gcode"); }',
    'import def, { validateGcodeForPrinter } from "@lapin/gcode";',
    'const read = () => import("node:fs" as const);',
    '@trace(() => import("node:fs")) class Handler {}',
  ]);
});

test("net can use network I/O, shared contracts, its own modules and erased Hub types", () => {
  expectAllowed(
    source("apps/hub/src/net/upstream.ts",
      'import { lookup } from "node:dns/promises";',
      'import https from "node:https";',
      'import net from "node:net";',
      'import WsClient from "ws";',
      'import { AppError } from "@lapin/shared";',
      'import type { HubConfig } from "../config.js";',
      'import { parseAddress } from "./address.js";',
      'export { formatAddress } from "@lapin/hub/src/net/address.js";',
      'export const probe = () => fetch("http://127.0.0.1");',
      "export const ok = [lookup, https, net, WsClient, AppError, parseAddress];",
      "export type Keep = HubConfig;",
    ),
  );
});

test("net cannot load other Hub modules at runtime", () => {
  const file = "apps/hub/src/net/bad-net.ts";
  expectBlocked(file, "hub-net-isolated", [
    'import { openDatabase } from "../db/database.js";',
    'import { registerQueueRoutes } from "../routes/queue.routes.js";',
    'import { AdapterRegistry } from "../adapters/registry.js";',
    'import { type PrintService } from "../services/print.service.js";',
    'import { evaluateBedForPrint } from "../core/bed-state.js";',
    'import { loadHubConfig } from "../config.js";',
    'import { helper } from "../net-extra/helper.js";',
    'import "./sub/../../db/database.js";',
    'import "../../dist/db/database.js";',
    'import "@lapin/hub";',
    'export { GcodeStore } from "@lapin/hub/src/storage/gcode-store.js";',
    'const lazy = () => import("../services/print.service.js");',
    'const legacy = require("../adapters/registry.js");',
  ]);
  const report = formatArchitectureReport(analyzeArchitecture([source(file, 'import "../db/database.js";')]));
  assert.match(report, /bad-net\.ts:1 \[hub-net-isolated\] \.\.\/db\/database\.js  Keep net independent/);
});

test("shared contracts can use zod and local modules without loading infrastructure", () => {
  expectAllowed(
    source("packages/shared/src/types/job.ts",
      'import { z } from "zod";',
      'import { ErrorCodeSchema } from "../errors.js";',
      'import type { Readable } from "node:stream";',
      "export const ok = [z, ErrorCodeSchema];",
      "export type R = Readable;",
    ),
  );
  expectBlocked("packages/shared/src/bad-shared.ts", "shared-no-io", [
    'import crypto from "node:crypto";',
    'import { validateGcodeForPrinter } from "@lapin/gcode";',
    'import pkg from "../package.json";',
  ]);
});

test("global fetch references in core and shared include shorthand and static property access", () => {
  expectBlocked("apps/hub/src/core/bad-fetch.ts", "core-no-global-fetch", [
    'export const a = () => fetch("https://example.com");',
    'export const b = () => globalThis.fetch("https://example.com");',
    'export const c = () => globalThis?.fetch("https://example.com");',
    'export const d = () => globalThis["fetch"]("https://example.com");',
    'export const e = () => globalThis[`fetch`]("https://example.com");',
    "export const f = () => ({ fetch });",
    'export function g(fetch: number) { return [fetch, globalThis.fetch("https://example.com")]; }',
    'export function h(flag: boolean) { if (flag) { const fetch = () => 1; fetch(); } return fetch("https://example.com"); }',
    "export function i(fn = fetch) { return fn; }",
    'export function j({ fetch: myFetch }: { fetch: () => void }) { myFetch(); return fetch("https://example.com"); }',
    'const get = () => (globalThis as any).fetch("x");',
    'const getNode = () => global.fetch("x");',
    'class Example extends mixin(global["fetch"]) {}',
  ]);
  expectBlocked("packages/shared/src/bad-fetch.ts", "core-no-global-fetch", ['const run = () => fetch("x");']);
});

test("object members, types, local bindings and labels named fetch are safe", () => {
  expectAllowed(
    source("apps/hub/src/core/clean-fetch.ts",
      '// fetch("https://example.com") and globalThis.fetch()',
      'export const text = "fetch(\'https://example.com\')";',
      "export type FetchType = typeof fetch;",
      "export type GlobalFetchType = typeof globalThis.fetch;",
      "export interface HttpClient { fetch(url: string): Promise<void>; }",
      "export function identity<fetch>(value: fetch): fetch { return value; }",
      "export function useMember(client: HttpClient) { return client.fetch('x'); }",
      "export function useParam(fetch: (url: string) => void) { return fetch('x'); }",
      "export function useDestructured({ fetch }: { fetch: () => number }) { return fetch(); }",
      "export function useRenamed({ fetch: renamed }: { fetch: () => number }) { return renamed(); }",
      "export function useLocalConst() { const fetch = () => 1; return { fetch }; }",
      "export function useShadowedGlobal(globalThis: { fetch: () => number }) { return globalThis.fetch(); }",
      "export function useNodeAlias(global: { fetch: () => number }) { return global.fetch(); }",
      "interface Derived extends globalThis.fetch {}",
      "class Local implements globalThis.fetch {}",
      "export const obj = { fetch: () => 1 };",
      "export class Service { fetch() { return this.fetch; } }",
      "export function useLabel() { fetch: for (let i = 0; i < 1; i++) { break fetch; } }",
    ),
    source("./apps/hub/src/core//local.ts", 'import { fetch } from "./lookup.js"; fetch();'),
    source("apps/hub/src/adapters/moonraker-http.ts", 'export const call = () => fetch("x");'),
  );
});

test("routes may use repository types, services, static assets and methods named prepare", () => {
  expectAllowed(
    source("apps/hub/src/routes/ws.routes.ts",
      'import type { SessionsRepository } from "../db/sessions.repo.js";',
      'import type { DatabaseSync } from "node:sqlite";',
      'import { helper } from "../services/auth.service.js";',
      'import { dbHelper } from "../db-helpers.js";',
      "export function run(service: { prepare: (q: string) => void }, _r?: SessionsRepository, _d?: DatabaseSync) {",
      '  service.prepare("not-sql-heuristic");',
      "  return [helper, dbHelper];",
      "}",
    ),
    source("apps/hub/src/routes/static.routes.ts",
      'import fastifyStatic from "@fastify/static";',
      'import { existsSync } from "node:fs";',
      'import path from "node:path";',
      "export const ok = [fastifyStatic, existsSync, path];",
    ),
  );
});

test("routes cannot load SQLite or repositories through relative or package paths", () => {
  expectBlocked("apps/hub/src/routes/bad.routes.ts", "hub-routes-no-db", [
    'import { SessionsRepository } from "../db/sessions.repo.js";',
    'import { type UsersRepository } from "../db/users.repo.js";',
    'export { type JobsRepository } from "../db/jobs.repo.js";',
    'import "../db/database.js";',
    'import "../db";',
    'import { DatabaseSync } from "node:sqlite";',
    'import { x } from "@lapin/hub/src/db/queue.repo.js";',
    'import dbEq = require("../db/audit.repo.js");',
    'const a = import("../db/printers.repo.js");',
    'const b = import(`node:sqlite`);',
    'const c = require("../db/migrations/001_init.js");',
    'const d = global.require("node:sqlite");',
    'const q = () => import("../db/sessions.repo.js" as string);',
    'import "@lapin/hub/src/./db/sessions.repo.js";',
    'import "../../dist/db/database.js";',
    'import "../lib/../db/database.js?test";',
  ]);
});

// Production has no exceptions, so these fixtures supply their own to cover the mechanism.
const networkFile = "apps/hub/src/core/network-fixture.ts";
const network = source(networkFile,
  'import { lookup } from "node:dns/promises";',
  'import type http from "node:http";',
  'import net from "node:net";',
  'import { AppError } from "@lapin/shared";',
  "export const ok = [lookup, net, AppError];",
  "export type Req = http.RequestOptions;",
);
const allowed = ["node:dns/promises", "node:net"].map((target) => (
  { file: networkFile, rule: "hub-core-no-io", target, reason: "Exercise the exception list." }
));

test("production has no exceptions, so network imports in core are rejected by default", () => {
  assert.deepEqual(exceptions, []);
  const { active, violations } = analyzeArchitecture([network]);
  assert.equal(active, 0);
  assert.deepEqual(violations.map((v) => [v.line, v.rule, v.target]), [
    [1, "hub-core-no-io", "node:dns/promises"], [3, "hub-core-no-io", "node:net"],
  ]);
  assert.deepEqual(analyzeArchitecture([network], allowed), { files: 1, active: 2, violations: [] });
});

test("an exception applies only once to its own file, rule and target", () => {
  const result = analyzeArchitecture([
    source(networkFile, network.content, 'import netAgain from "node:net";', 'import "node:fs";'),
    source("apps/hub/src/core/bed-state.ts", 'import "node:net";'),
  ], allowed);
  assert.deepEqual(result.violations.map(({ file, line, target }) => [file, line, target]), [
    [networkFile, 7, "node:net"], [networkFile, 8, "node:fs"], ["apps/hub/src/core/bed-state.ts", 1, "node:net"],
  ]);
  const wrongRule = allowed.map((item) => ({ ...item, rule: "shared-no-io" }));
  assert.equal(analyzeArchitecture([network], wrongRule).active, 0);
});

test("stale and duplicate exceptions must be removed", () => {
  const stale = analyzeArchitecture([source(networkFile, 'import "node:net";')], allowed);
  assert.deepEqual(stale.violations.map((v) => [v.rule, v.target]), [["exemption-obsolete", "node:dns/promises"]]);
  const duplicate = analyzeArchitecture([network], [...allowed, allowed[0]]);
  assert.deepEqual(duplicate.violations.map((v) => v.rule), ["exemption-duplicate"]);
});

test("diagnostics include a portable path, line, rule, target and next step", () => {
  const bad = source(".\\apps\\hub\\src\\routes\\example.routes.ts", '\r\nimport { DatabaseSync } from "node:sqlite";');
  const message = formatArchitectureReport(analyzeArchitecture([network, bad], allowed));
  assert.ok(message.includes("apps/hub/src/routes/example.routes.ts:2 [hub-routes-no-db] node:sqlite"));
  assert.match(message, /Delegate database access/);
  assert.match(message, /2 active exceptions/);
});

test("discovery requires every source root and only reads production TypeScript, including untracked files", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "architecture-"));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const files = [
    "apps/hub/src/a.mts", "apps/hub/src/b.cts", "apps/hub/src/core/policy.ts",
    "apps/serial-daemon/src/protocol.ts", "apps/web/src/App.tsx", "packages/shared/src/index.ts",
  ];
  for (const file of [...files, "apps/hub/src/types.d.ts", "apps/hub/src/ambient.d.mts", "apps/web/src/styles.css",
    "apps/hub/src/dist/ignored.ts", "apps/web/test/example.ts"]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), 'throw new Error("never execute scanned sources");');
  }
  assert.throws(() => loadProductionSourceFiles(root), /packages[\\/]gcode[\\/]src/);
  fs.mkdirSync(path.join(root, "packages/gcode/src"), { recursive: true });
  assert.deepEqual(loadProductionSourceFiles(root).map((file) => file.path), files);
});

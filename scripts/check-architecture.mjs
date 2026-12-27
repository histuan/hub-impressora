import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const apps = ["hub", "serial-daemon", "web"];
const roots = [...apps.map((app) => `apps/${app}/src`), "packages/shared/src", "packages/gcode/src"];
const core = "apps/hub/src/core/";
const shared = "packages/shared/src/";
const upstream = core + "upstream-network.ts";

// The G-code entry point also exports file and stream readers.
const validators = new Set(["validateGcodeForPrinter", "validateGcodeMetadataForPrinter"]);

// Each entry covers one import. Moving the network helper out of core retires both.
export const exceptions = [
  { file: upstream, rule: "hub-core-no-io", target: "node:dns/promises", reason: "Resolve upstream hostnames for DNS pinning." },
  { file: upstream, rule: "hub-core-no-io", target: "node:net", reason: "Classify the resolved IP addresses." },
];

const guidance = {
  "workspace-boundary": "Keep applications independent. Put shared contracts in @lapin/shared or use HTTP/IPC.",
  "hub-core-no-io": "Keep I/O in services or adapters. Core can use local policies, @lapin/shared and named G-code validators.",
  "shared-no-io": "Keep shared contracts independent of I/O. Use local modules or zod.",
  "core-no-global-fetch": "Perform HTTP requests outside pure modules and pass the result in.",
  "hub-routes-no-db": "Delegate database access to a service. Use import type for erased references.",
  "exemption-obsolete": "Remove this unused exception from scripts/check-architecture.mjs.",
  "exemption-duplicate": "Remove the duplicate exception from scripts/check-architecture.mjs.",
};

function isValidatorImport(node) {
  const bindings = ts.isImportDeclaration(node) && !node.importClause?.name
    ? node.importClause?.namedBindings
    : node.exportClause;
  if (!bindings || !(ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) return false;
  const values = bindings.elements.filter((item) => !item.isTypeOnly);
  return values.length > 0 && values.every((item) => validators.has((item.propertyName ?? item.name).text));
}

function resolveTarget(file, specifier) {
  const [name] = specifier.replaceAll("\\", "/").split(/[?#]/, 1);
  if (name.startsWith(".")) return path.posix.join(path.posix.dirname(file), name);
  const [scope, app, ...rest] = name.split("/");
  if (scope === "@lapin" && apps.includes(app)) return path.posix.join("apps", app, ...rest);
  return name;
}

function dependencyRule(file, node, specifier) {
  const target = resolveTarget(file, specifier);
  const targetApp = /^apps\/([^/]+)(?:\/|$)/.exec(target)?.[1];
  if (targetApp && !file.startsWith(`apps/${targetApp}/`)) return "workspace-boundary";

  if (file.startsWith(core)) {
    // The one network helper still in core must not become a dependency of other policies.
    const source = target.replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "");
    if (target.startsWith(core) && source + ".ts" !== upstream) return;
    if (specifier === "@lapin/shared") return;
    if (specifier === "@lapin/gcode" && isValidatorImport(node)) return;
    return "hub-core-no-io";
  }

  if (file.startsWith(shared) && !target.startsWith(shared) && specifier !== "zod") {
    return "shared-no-io";
  }

  if (file.startsWith("apps/hub/src/routes/") &&
      (target === "node:sqlite" || /^apps\/hub\/(src|dist)\/db(\/|$)/.test(target))) {
    return "hub-routes-no-db";
  }
}

// Bind names without loading libraries or resolving imports. This keeps a local
// parameter named fetch or require distinct from a call to the global function.
function bindSource(source) {
  const options = { noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.fileExists = () => false;
  host.readFile = () => undefined;
  host.getSourceFile = (name) => name === source.fileName ? source : undefined;
  return ts.createProgram([source.fileName], options, host).getTypeChecker();
}

function literal(expression) {
  if (!expression) return;
  const value = ts.skipOuterExpressions(expression);
  if (ts.isStringLiteralLike(value)) return value.text;
}

function scanSource(file, content, report) {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const checkFetch = file.startsWith(core) || file.startsWith(shared);
  let checker;

  function globalName(expression, name) {
    const id = ts.skipOuterExpressions(expression);
    if (!ts.isIdentifier(id) || id.text !== name) return false;
    checker ??= bindSource(source);
    const symbol = checker.resolveName(name, id, ts.SymbolFlags.Value, false);
    return !symbol?.declarations?.length;
  }

  function globalMember(node, name) {
    const key = ts.isPropertyAccessExpression(node) ? node.name.text
      : ts.isElementAccessExpression(node) ? literal(node.argumentExpression) : undefined;
    return key === name &&
      (globalName(node.expression, "globalThis") || globalName(node.expression, "global"));
  }

  function moduleName(node) {
    // With verbatimModuleSyntax, import { type T } still emits import {}.
    // Only a declaration-level type modifier erases the whole load.
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) return node.moduleSpecifier.text;
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) return node.moduleSpecifier?.text;
    if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
      return literal(node.moduleReference.expression);
    }
    if (ts.isCallExpression(node)) {
      const fn = ts.skipOuterExpressions(node.expression);
      if (fn.kind === ts.SyntaxKind.ImportKeyword || globalName(fn, "require") || globalMember(fn, "require")) {
        return literal(node.arguments[0]);
      }
    }
  }

  function visit(node) {
    if (node.flags & ts.NodeFlags.Ambient || ts.isInterfaceDeclaration(node)) return;
    // A class's extends expression runs, while its implements clause is erased.
    if (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ImplementsKeyword) return;
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;

    const specifier = moduleName(node);
    if (specifier !== undefined) {
      const rule = dependencyRule(file, node, specifier);
      if (rule) flag(node, rule, specifier);
    }
    if (checkFetch) {
      if (globalMember(node, "fetch")) {
        const receiver = ts.skipOuterExpressions(node.expression);
        flag(node, "core-no-global-fetch", `${receiver.text}.fetch`);
      } else if (ts.isIdentifier(node) && node.text === "fetch" &&
                 (ts.isExpressionNode(node) || ts.isShorthandPropertyAssignment(node.parent)) &&
                 !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
                 globalName(node, "fetch")) {
        flag(node, "core-no-global-fetch", "fetch");
      }
    }
    ts.forEachChild(node, visit);
  }

  function flag(node, rule, target) {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    report({ file, line, rule, target });
  }

  visit(source);
}

export function analyzeArchitecture(sources, allowed = exceptions) {
  const violations = [];
  const remaining = new Map();
  const key = ({ file, rule, target }) => JSON.stringify([file, rule, target]);
  for (const entry of allowed) {
    if (remaining.has(key(entry))) violations.push({ ...entry, rule: "exemption-duplicate" });
    remaining.set(key(entry), entry);
  }
  const configured = remaining.size;
  for (const { path: file, content } of sources) {
    scanSource(path.posix.normalize(file.replaceAll("\\", "/")), content, (issue) => {
      if (!remaining.delete(key(issue))) violations.push(issue);
    });
  }
  for (const entry of remaining.values()) violations.push({ ...entry, rule: "exemption-obsolete" });
  return { files: sources.length, violations, active: configured - remaining.size };
}

export function loadProductionSourceFiles(repoRoot) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
      const file = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!["node_modules", "dist", "dist-test", "out", "data"].includes(entry.name)) walk(file);
      } else if (entry.isFile() && /\.(?:[cm]?ts|tsx)$/.test(file) && !/\.d\.[cm]?ts$/.test(file)) {
        files.push(file);
      }
    }
  }
  for (const root of roots) walk(root); // A missing workspace must fail the check.
  return files.sort().map((file) => ({ path: file, content: fs.readFileSync(path.join(repoRoot, file), "utf8") }));
}

export function formatArchitectureReport({ files, violations, active }) {
  const count = (n, label) => `${n} ${label}${n === 1 ? "" : "s"}`;
  return [
    `Architecture: ${count(files, "file")}, ${count(violations.length, "violation")}, ${count(active, "active exception")}.`,
    ...violations.map(({ file, line, rule, target }) =>
      `${file}${line ? ":" + line : ""} [${rule}] ${target}  ${guidance[rule]}`),
  ].join("\n");
}

if (import.meta.main ?? (import.meta.filename === process.argv[1])) {
  const result = analyzeArchitecture(loadProductionSourceFiles(path.resolve(import.meta.dirname, "..")));
  console.log(formatArchitectureReport(result));
  if (result.violations.length) process.exitCode = 1;
}

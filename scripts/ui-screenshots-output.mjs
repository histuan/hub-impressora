// Picks and creates the output directory of scripts/ui-screenshots.mjs. It must be new,
// so nothing that already exists is ever removed, reused or written through a link.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function refuse(target, reason) {
  throw new Error(
    `Refusing "${target}": ${reason}. Pass a new directory inside an existing one, or no argument to create one under out/.`,
  );
}

function assertNewDir(target, outRoot) {
  let current = path.parse(target).root;
  for (const name of target.slice(current.length).split(path.sep)) {
    current = path.join(current, name);
    const entry = fs.lstatSync(current, { throwIfNoEntry: false });
    if (current === target) {
      if (entry) refuse(target, "it already exists");
    } else if (!entry) {
      // Only out/ itself is created on demand. path.relative ignores case on Windows.
      if (path.relative(outRoot, current) !== "") refuse(target, `"${current}" does not exist`);
    } else if (entry.isSymbolicLink()) {
      refuse(target, `"${current}" is a link`);
    } else if (!entry.isDirectory()) {
      refuse(target, `"${current}" is not a directory`);
    }
  }
}

/** Validates the command line without creating anything. */
export function resolveOutputDir(argv, { repoRoot, cwd }) {
  if (argv.length > 1) throw new Error("Usage: node scripts/ui-screenshots.mjs [output-dir]");
  const outRoot = path.join(repoRoot, "out");
  const unique = `ui-screenshots-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${crypto.randomBytes(4).toString("hex")}`;
  const raw = argv[0] ?? path.join(outRoot, unique);

  // Only leading ./ and ../ are accepted: a later ".." could step back through a link.
  // Windows drops trailing dots and spaces, and "?" only appears in its device paths.
  const names = raw.replace(/^(?:\.{1,2}[\\/]+)+/, "").split(/[\\/]+/).filter(Boolean);
  if (names.length === 0) refuse(raw, "it does not name a new directory");
  const unsafe = names.find((name) => /[\s.?]$/.test(name));
  if (unsafe !== undefined) refuse(raw, `"${unsafe}" is not an accepted directory name`);

  const target = path.resolve(cwd, raw);
  assertNewDir(target, outRoot);
  return target;
}

export function createOutputDir(target, { repoRoot }) {
  const outRoot = path.join(repoRoot, "out");
  assertNewDir(target, outRoot);
  if (path.relative(outRoot, path.dirname(target)) === "") fs.mkdirSync(outRoot, { recursive: true });
  fs.mkdirSync(target); // Not recursive: fails if someone else created it meanwhile.
}

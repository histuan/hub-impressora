import fs from "node:fs";
import path from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import type { Plugin } from "vite";

/**
 * Writes `.br` and `.gz` copies beside the built JS and CSS, and the Hub picks one per request.
 * HTML, images and fonts get no copy. Browsers on plain HTTP ask for gzip but not Brotli.
 */
export function createPrecompressPlugin(): Plugin {
  return {
    name: "print-hub-precompress",
    writeBundle(options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        if (!/\.(?:js|css)$/.test(fileName)) continue;
        const filePath = path.join(options.dir!, fileName);
        const source = fs.readFileSync(filePath);
        fs.writeFileSync(`${filePath}.br`, brotliCompressSync(source));
        fs.writeFileSync(`${filePath}.gz`, gzipSync(source, { level: 9 }));
      }
    },
  };
}

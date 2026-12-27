// Must run before @lapin/shared creates Zod schemas so strict script-src 'self' CSP never sees dynamic Function calls.
import { config } from "zod";

config({ jitless: true });

/**
 * Writes ENGINE-REGISTRY.json at the repo root from products/prove/research/engine-registry.ts (the source of truth).
 * Usage: npm run engines:registry
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { registryJson } from "../products/prove/research/engine-registry";

writeFileSync(join(import.meta.dirname, "..", "ENGINE-REGISTRY.json"), registryJson());
console.log("ENGINE-REGISTRY.json written");

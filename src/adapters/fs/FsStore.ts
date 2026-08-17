/**
 * Filesystem adapter for the `Store` port.
 *
 * The port was declared in `ports.ts` and implemented by nothing: the
 * architecture diagram in REPORT.md showed `Store → fs` while `tools/replay.ts`
 * loaded artifacts with `readFileSync` against a path string it built inline.
 * A port with no adapter is a drawing, not a boundary, so this is the adapter
 * that makes the drawing true.
 *
 * Naming is the convention already on disk and cited throughout the docs:
 *
 *   store/<id>.v<version>.json                     capability
 *   store/<baseId>.v<baseVersion>.<variant>.overlay.json   overlay
 *
 * PARSING IS PART OF LOADING. `loadCapability` returns a validated `Capability`
 * or throws — never a half-parsed object. The zod mirror is the boundary
 * between "some JSON on disk" and the typed domain, and an adapter that skips
 * it hands the domain a lie with the right TypeScript type.
 *
 * A MISSING FILE IS `undefined`, A MALFORMED FILE THROWS. They are different
 * questions: "is there an artifact here" has a legitimate negative answer, and
 * "is this artifact readable" does not.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Store } from "../../domain/ports";
import type { Capability, CapabilityOverlay } from "../../domain/schema";
import { safeParseCapability, safeParseOverlay } from "../../domain/schema.zod";

export class FsStore implements Store {
  /** @param root directory holding the artifacts; `store/` in this repo. */
  constructor(private readonly root: string = "store") {}

  capabilityPath(id: string, version: number): string {
    return join(this.root, `${id}.v${version}.json`);
  }

  overlayPath(baseId: string, baseVersion: number, variant: string): string {
    return join(this.root, `${baseId}.v${baseVersion}.${variant}.overlay.json`);
  }

  async loadCapability(id: string, version: number): Promise<Capability | undefined> {
    const path = this.capabilityPath(id, version);
    if (!existsSync(path)) return undefined;
    const parsed = safeParseCapability(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.ok) {
      throw new Error(`artifact at ${path} is invalid: ${JSON.stringify(parsed.issues).slice(0, 400)}`);
    }
    return parsed.value;
  }

  async saveCapability(capability: Capability): Promise<void> {
    const path = this.capabilityPath(capability.id, capability.version);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(capability, null, 2)}\n`);
  }

  async loadOverlay(
    baseId: string,
    baseVersion: number,
    variant: string,
  ): Promise<CapabilityOverlay | undefined> {
    const path = this.overlayPath(baseId, baseVersion, variant);
    if (!existsSync(path)) return undefined;
    const parsed = safeParseOverlay(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.ok) {
      throw new Error(`overlay at ${path} is invalid: ${JSON.stringify(parsed.issues).slice(0, 400)}`);
    }
    return parsed.value;
  }

  async saveOverlay(overlay: CapabilityOverlay): Promise<void> {
    const path = this.overlayPath(overlay.baseId, overlay.baseVersion, overlay.variant);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(overlay, null, 2)}\n`);
  }
}

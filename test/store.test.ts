import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsStore } from "../src/adapters/fs/FsStore";
import type { Store } from "../src/domain/ports";

/**
 * The Store port had no adapter: `tools/replay.ts` read `store/*.json` with
 * readFileSync against a path it built inline, while REPORT.md's diagram showed
 * `Store -> fs`. These tests exist so the port stays implemented.
 */
describe("FsStore — the adapter that makes the Store port real", () => {
  const shipped = "store";

  it("is assignable to the port it claims to implement", () => {
    const s: Store = new FsStore(shipped);
    expect(typeof s.loadCapability).toBe("function");
    expect(typeof s.saveCapability).toBe("function");
    expect(typeof s.loadOverlay).toBe("function");
    expect(typeof s.saveOverlay).toBe("function");
  });

  it("loads both shipped capabilities, parsed and validated", async () => {
    const store = new FsStore(shipped);
    for (const id of ["dolibarr.get_customer_summary", "dolibarr.create_draft_invoice"]) {
      const cap = await store.loadCapability(id, 1);
      expect(cap, `${id} should load`).toBeDefined();
      expect(cap!.id).toBe(id);
      expect(cap!.schema).toBe("capability/v1");
      // Proof it went through the zod mirror rather than JSON.parse alone.
      expect(cap!.provenance.model).toMatch(/^anthropic:/);
    }
  });

  it("returns undefined for a missing artifact — a legitimate negative answer", async () => {
    const store = new FsStore(shipped);
    expect(await store.loadCapability("dolibarr.nope", 1)).toBeUndefined();
    expect(await store.loadCapability("dolibarr.get_customer_summary", 99)).toBeUndefined();
  });

  it("THROWS on a malformed artifact — 'is it readable' has no legitimate no", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fsstore-"));
    writeFileSync(join(dir, "broken.v1.json"), JSON.stringify({ schema: "capability/v1" }));
    const store = new FsStore(dir);
    await expect(store.loadCapability("broken", 1)).rejects.toThrow(/invalid/);
  });

  it("round-trips a capability through save and load", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fsstore-"));
    const source = new FsStore("store");
    const cap = (await source.loadCapability("dolibarr.get_customer_summary", 1))!;

    const store = new FsStore(dir);
    await store.saveCapability(cap);
    const back = await store.loadCapability(cap.id, cap.version);
    expect(back).toEqual(cap);
  });

  it("writes the on-disk naming convention the docs and tools already use", async () => {
    const store = new FsStore("store");
    expect(store.capabilityPath("dolibarr.get_customer_summary", 1)).toBe(
      "store/dolibarr.get_customer_summary.v1.json",
    );
    expect(store.overlayPath("dolibarr.get_customer_summary", 1, "acme-dolibarr-v21")).toBe(
      "store/dolibarr.get_customer_summary.v1.acme-dolibarr-v21.overlay.json",
    );
  });

  it("round-trips the shipped overlay fixture", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fsstore-"));
    const overlay = JSON.parse(
      readFileSync("fixtures/legacy-hand-authored/dolibarr.get_customer_summary.v21.overlay.json", "utf8"),
    );
    const store = new FsStore(dir);
    await store.saveOverlay(overlay);
    const back = await store.loadOverlay(overlay.baseId, overlay.baseVersion, overlay.variant);
    expect(back).toEqual(overlay);
  });

  it("returns undefined for a missing overlay", async () => {
    const store = new FsStore("store");
    expect(
      await store.loadOverlay("dolibarr.get_customer_summary", 1, "no-such-tenant"),
    ).toBeUndefined();
  });
});

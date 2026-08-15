/**
 * Architecture enforcement. `npm run lint` MUST fail when these are violated.
 *
 * Two rules carry real weight:
 *   1. domain-is-io-free  — src/domain/** may not reach node builtins or any
 *      npm package except zod. This is what makes "hexagonal" checkable rather
 *      than aspirational.
 *   2. replay-cannot-reach-planner — the replay executor may not import the
 *      Planner port. "No LLM in the decision loop" becomes structural: it is
 *      not possible to call a planner from replay without the build failing.
 */
module.exports = {
  forbidden: [
    {
      name: "domain-no-node-builtins",
      comment:
        "src/domain must be pure. No fs, node:*, http, crypto, etc. Adapters do I/O.",
      severity: "error",
      from: { path: "^src/domain" },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "domain-no-npm-except-zod",
      comment:
        "src/domain may only depend on zod (pure validation). No playwright, no SDK.",
      severity: "error",
      from: { path: "^src/domain" },
      to: {
        dependencyTypes: ["npm", "npm-dev", "npm-optional", "npm-peer", "npm-bundled"],
        pathNot: "^node_modules/zod(/|$)",
      },
    },
    {
      name: "domain-no-adapters",
      comment: "Dependencies point inward. Domain never imports an adapter.",
      severity: "error",
      from: { path: "^src/domain" },
      to: { path: "^src/adapters" },
    },
    {
      name: "replay-cannot-reach-planner",
      comment:
        "The Planner port is discovery-only. Replay importing it would put an LLM " +
        "back in the decision loop. Structural, not a promise.",
      severity: "error",
      from: { path: "^src/domain/replay" },
      to: { path: "^src/domain/ports\\.discovery\\.ts$" },
    },
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "no-orphans",
      severity: "warn",
      comment: "Informational: unreferenced modules (ports.discovery.ts is expected here).",
      from: { orphan: true, pathNot: "\\.(json|d\\.ts)$" },
      to: {},
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsConfig: { fileName: "tsconfig.json" },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      extensions: [".ts", ".js", ".json"],
    },
    reporterOptions: { text: { highlightFocused: true } },
  },
};

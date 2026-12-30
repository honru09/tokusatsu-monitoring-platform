import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  initialWorkspaceNavigationState,
  parseWorkspaceParam,
} from "../lib/workspace-navigation";

const pageSource = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
const workbenchSource = readFileSync(
  new URL("../components/workbench-workspace.tsx", import.meta.url),
  "utf8",
);
const decisionCss = readFileSync(
  new URL("../components/decision-cards-workspace.module.css", import.meta.url),
  "utf8",
);
const governanceCss = readFileSync(
  new URL("../components/governance-panels.module.css", import.meta.url),
  "utf8",
);

describe("web-mount-r2 mounting, DESIGN.md & 390px layout contracts", () => {
  it("mounts K13 DecisionCardsWorkspace and K14/K15/K16 AiResourcesWorkspace into page.tsx and workbench", () => {
    expect(pageSource).toContain('import("../components/decision-cards-workspace")');
    expect(pageSource).toContain('import("../components/ai-resources-workspace")');
    expect(pageSource).toContain('workspace === "decisions"');
    expect(pageSource).toContain('workspace === "resources"');
    expect(pageSource).toContain("<DecisionCardsWorkspace");
    expect(pageSource).toContain("<AiResourcesWorkspace");
    expect(pageSource).toContain('navigateWorkspace("resources")');

    expect(workbenchSource).toContain('onNavigate("decisions")');
    expect(workbenchSource).toContain('onNavigate("resources")');
    expect(workbenchSource).toContain("TERMS.decisionCards");
    expect(workbenchSource).toContain("TERMS.aiResources");
  });

  it("registers decisions and resources as secondary workbench workspaces without breaking legacy redirects", () => {
    expect(parseWorkspaceParam("decisions")).toBe("decisions");
    expect(parseWorkspaceParam("resources")).toBe("resources");
    expect(initialWorkspaceNavigationState("decisions")).toEqual({
      workspace: "decisions",
      trail: ["workbench"],
    });
    expect(initialWorkspaceNavigationState("resources")).toEqual({
      workspace: "resources",
      trail: ["workbench"],
    });
  });

  it("enforces DESIGN.md tokens and 390px zero-overflow + single-line label rules", () => {
    for (const css of [decisionCss, governanceCss]) {
      expect(css).toContain("#101014");
      expect(css).toContain("#0066ff");
      expect(css).toContain("border-radius: 28px");
      expect(css).toContain("border-radius: 9999px");
      expect(css).toContain("overflow-x: hidden");
      expect(css).toContain("white-space: nowrap");
      expect(css).toContain("min-height: 44px");
      expect(css).toContain("prefers-reduced-motion: reduce");
    }
    // K14 table must scroll inside its container instead of overflowing a 390px viewport
    expect(governanceCss).toMatch(/\.tableWrap\s*\{[\s\S]*?overflow-x:\s*auto/);
    expect(governanceCss).toMatch(/\.table th\s*\{[\s\S]*?white-space:\s*nowrap/);
  });
});

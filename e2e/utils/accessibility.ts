import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import type { AxeResults, Result } from "axe-core";

const BLOCKING_IMPACTS = new Set<Result["impact"]>(["serious", "critical"]);

export async function analyzePageAccessibility(page: Page): Promise<AxeResults> {
  return new AxeBuilder({ page }).analyze();
}

export function getBlockingAccessibilityViolations(results: AxeResults): Result[] {
  return results.violations.filter((violation) => BLOCKING_IMPACTS.has(violation.impact));
}

export function formatAccessibilityViolations(violations: Result[]) {
  return violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact,
    description: violation.description,
    nodes: violation.nodes.map((node) => node.target.join(" ")),
  }));
}

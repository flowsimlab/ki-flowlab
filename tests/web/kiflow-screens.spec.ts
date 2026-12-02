import { test, expect } from '@playwright/test';
import { shotPath } from '../e2e/utils/element-tracker';

/**
 * Ki-Flow smoke screenshots: open the PCB and schematic editors on the demo
 * project and capture them once the loading cover is gone, so a human can see
 * the editor actually rendered (tools-open.spec.ts screenshots the moment the
 * title settles, which can still show the loading overlay).
 */
const SCOPE = 'default';
const CASES = [
  { name: 'pcbnew', route: 'demo.kicad_pcb', titleRe: /demo — PCB Editor/i },
  { name: 'eeschema', route: 'demo.kicad_sch', titleRe: /demo — Schematic Editor/i },
];

test.describe('Ki-Flow screens', () => {
  for (const c of CASES) {
    test(`${c.name} renders`, async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`/${SCOPE}/projects/demo/${c.route}`);
      await expect(page.locator('#canvas')).toBeVisible({ timeout: 120000 });
      await expect
        .poll(() => page.title(), { timeout: 120000, intervals: [1000] })
        .toMatch(c.titleRe);
      // Wait for the "Loading…" cover to go away, then let the first frames paint.
      await expect(page.getByText('Downloading the editor')).toBeHidden({ timeout: 60000 });
      await page.waitForTimeout(6000);
      await page.screenshot({ path: shotPath(page, `kiflow-${c.name}.png`), scale: 'css' });
      expect(errors, `page errors:\n${errors.join('\n')}`).toHaveLength(0);
    });
  }
});

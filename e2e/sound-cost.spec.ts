import { expect, test } from "@playwright/test";
import { sounds } from "../src/sounds/registry";
import { COST_BUDGET, COST_SLACK } from "./sound-thresholds";

/**
 * Each sound's render cost: render time ÷ audio time for one layer at its
 * defaults, the best of at least five 60 s renders in an OfflineAudioContext,
 * against the budget for the `cost` its metadata declares. Its reverb sends go
 * to a silent sink, as the engine sends them to the context's shared
 * convolvers: the layer's own cost, without the reverb every layer shares.
 *
 * Timing needs a quiet machine, so these run in the "cost" project: one at a
 * time, after every other browser test has finished. A shared CI runner can
 * still stall for longer than five renders take, so a sound over its budget is
 * rendered again for up to a minute: noise only adds time, so a sound that is
 * really too expensive never gets under.
 */

const SECONDS = 60;
const RUNS = 5;
const PATIENCE_MS = 60_000;

for (const sound of sounds) {
  test(sound.id, async ({ page }) => {
    test.setTimeout(120_000);
    await page.goto("/e2e/harness.html");
    await page.waitForFunction(() => "harness" in window);
    const budget = COST_BUDGET[sound.cost] * COST_SLACK;
    const cost = await page.evaluate(
      async ([spec, options]) => window.harness.bestCost(spec, options),
      [
        { id: sound.id, seconds: SECONDS, reverb: "silent" },
        { runs: RUNS, budget, patienceMs: PATIENCE_MS },
      ] as const,
    );
    await test.info().attach("sound-measurements", {
      body: JSON.stringify({ id: sound.id, costPercent: Number((cost * 100).toFixed(3)) }),
      contentType: "application/json",
    });
    expect(
      cost,
      `${(cost * 100).toFixed(2)} % against the "${sound.cost}" budget of ${(budget * 100).toFixed(2)} %`,
    ).toBeLessThan(budget);
  });
}

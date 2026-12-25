import { expect, test, type Page } from "@playwright/test";

/** How long a two-second colour ease may take to show in the shots. */
const EASE_TIMEOUT = 15_000;

/** The backdrop's pixels as the page shows them: mean colour and the range of brightness. */
async function backdropPixels(page: Page) {
  // Hides whatever sits in front of the backdrop (the play prompt, a toast) for the shot.
  const png = await page.locator("canvas.backdrop").screenshot({
    style: ".app > :not(.backdrop) { visibility: hidden !important; }",
  });
  return page.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.codePointAt(0) ?? 0);
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("No 2D context");
    }
    context.drawImage(bitmap, 0, 0);
    const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
    const sum = [0, 0, 0];
    let min = 255;
    let max = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      sum[0] += r;
      sum[1] += g;
      sum[2] += b;
      const luma = (r + g + b) / 3;
      min = Math.min(min, luma);
      max = Math.max(max, luma);
    }
    const n = data.length / 4;
    return { mean: sum.map((s) => s / n), min, max };
  }, png.toString("base64"));
}

test("draws a soft glow that takes the mix's tint while playing", async ({ page }) => {
  const errors: string[] = [];
  const warnings: string[] = [];
  page.on("pageerror", (error) => {
    errors.push(error.message);
  });
  page.on("console", (message) => {
    if (message.type() === "error") {
      errors.push(message.text());
    } else if (message.type() === "warning") {
      warnings.push(message.text());
    }
  });
  await page.goto("/#layers=engine-core&panel=hidden");
  const canvas = page.locator("canvas.backdrop");
  await expect(canvas).toBeVisible();

  // Playing: Starship Engine Core's blue, once the two-second ease is over.
  // Headless Chromium autoplays, but a slow start can offer Tap to play first; a
  // click anywhere starts playback then, where one on the prompt itself could land
  // after a slow autoplay had started, and pause it.
  const playing = page.locator('button[aria-label="Pause"]:not([aria-busy="true"])');
  const tap = page.getByRole("button", { name: "Tap to play" });
  await expect(playing.or(tap)).toBeAttached();
  if (await tap.isVisible()) {
    await page.mouse.click(5, 5);
  }
  await expect(playing).toBeAttached();
  // The ease runs on animation frames, which come slowly while parallel browsers
  // share software rendering, so the shots allow it several times its length.
  await expect
    .poll(
      async () => {
        const [r = 0, , b = 0] = (await backdropPixels(page)).mean;
        return b - r;
      },
      { timeout: EASE_TIMEOUT },
    )
    .toBeGreaterThan(8);

  // Paused: back to a dim neutral, darker at the edges, so not all one colour.
  // Measured after pausing rather than before playing: the autoplay can start the
  // ease to the tint before a slow runner has taken the first shot.
  await page.keyboard.press(" ");
  await expect(playing).toHaveCount(0);
  await expect(async () => {
    const neutral = await backdropPixels(page);
    const [r = 0, , b = 0] = neutral.mean;
    expect(b - r).toBeLessThan(4);
    expect(neutral.max).toBeLessThan(64);
    expect(neutral.max).toBeGreaterThan(8);
    expect(neutral.max - neutral.min).toBeGreaterThan(4);
  }).toPass({ timeout: EASE_TIMEOUT });

  expect(errors).toEqual([]);
  expect(warnings.filter((w) => w.includes("backdrop"))).toEqual([]);
});

test("Off shows the plain background", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("aural-farm.display.backdrop", "off");
  });
  await page.goto("/#panel=hidden");
  await expect(page.locator('.backdrop[data-backdrop="off"]')).toBeAttached();
  await expect(page.locator("canvas")).toHaveCount(0);
});

test("Night dims the panel too", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".panel-wrap")).toHaveCSS("filter", "none");
  await page.evaluate(() => {
    localStorage.setItem("aural-farm.display.backdrop", "night");
  });
  await page.reload();
  await expect(page.locator(".panel-wrap")).toHaveCSS("filter", "brightness(0.6)");
});

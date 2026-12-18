import { test as playwrightTest, expect, type Page } from "@playwright/test";
import type { Layer } from "../src/mixes/mix";
import { defaults } from "../src/sounds/params";
import { sounds, type SoundEntry } from "../src/sounds/registry";
import type { ParamValues } from "../src/sounds/types";
import { paramSets } from "../src/test/param-sets";
import type { Measurements, SoundSpec } from "./harness";
import { extraSets, silentSet, threshold, THRESHOLDS } from "./sound-thresholds";

/**
 * Every registered sound rendered in a real browser, through the registry's
 * lazy load, in an OfflineAudioContext, and measured: level, peaks, spectrum,
 * stereo, clicks, determinism and time-addressability. Each sound is a group of
 * short tests, a check or a few renders each, so the renders spread across the
 * workers rather than queueing in one long test per sound; the pass marks are
 * in `sound-thresholds.ts`. A final test plays every sound at once through the
 * master chain. Render cost is measured on its own, in `sound-cost.spec.ts`.
 *
 * Each test attaches its measurements, which the sound reporter merges by sound
 * into `test-results/sounds.json` and a table.
 */

const MAX_MIX_LAYERS = 8;
/** Param sets rendered per test: about 30 s of audio, a few seconds of work. */
const SETS_PER_TEST = 3;

interface Harness {
  page: Page;
  /** Page errors and console errors since the test began. */
  errors: string[];
}

/**
 * The render harness, opened once per worker and shared by its tests: each test
 * renders in a fresh OfflineAudioContext, so a page load per test would only add
 * time. A failed test restarts the worker, and with it the page.
 */
const test = playwrightTest.extend<{ harness: Harness }>({
  harness: async ({ page }, provide) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => {
      errors.push(error.message);
    });
    page.on("console", (message) => {
      if (message.type() === "error") {
        errors.push(message.text());
      }
    });
    await page.goto("/e2e/harness.html");
    await page.waitForFunction(() => "harness" in window);
    await provide({ page, errors });
    expect(errors, "page errors").toEqual([]);
  },
});

/** Attaches measurements for the sound reporter, which merges them by `id`. */
const report = (results: Record<string, unknown> & { id: string }) =>
  test.info().attach("sound-measurements", {
    body: JSON.stringify(results),
    contentType: "application/json",
  });

const measure = (page: Page, spec: SoundSpec) =>
  page.evaluate(async (s) => window.harness.measureSound(s), spec);

const fixed = (value: number, digits = 1) => Number(value.toFixed(digits));

/**
 * Each number param (but the seed) at the end of its range farther from its
 * default, then each select at an option other than its default, and each
 * toggle flipped.
 */
function farChanges(sound: SoundEntry): { numbers: ParamValues; others: ParamValues } {
  const numbers: ParamValues = {};
  const others: ParamValues = {};
  for (const [key, def] of Object.entries(sound.params)) {
    switch (def.kind) {
      case "number":
        if (key !== "seed") {
          numbers[key] = def.default - def.min > def.max - def.default ? def.min : def.max;
        }
        break;
      case "select": {
        const option = def.options.findLast((o) => o.value !== def.default);
        if (option) {
          others[key] = option.value;
        }
        break;
      }
      case "boolean":
        others[key] = !def.default;
        break;
      default:
        def satisfies never;
    }
  }
  return { numbers, others };
}

/** A seed other than the default, inside the seed param's range. */
function otherSeed(sound: SoundEntry): number {
  const def = Object.entries(sound.params).find(([key]) => key === "seed")?.[1];
  if (def?.kind !== "number") {
    return 2;
  }
  return def.default + 1 <= def.max ? def.default + 1 : def.default - 1;
}

for (const sound of sounds) {
  const { id } = sound;
  const limit = (name: Parameters<typeof threshold>[1]) => threshold(id, name);

  test.describe(id, () => {
    test("not silent, no NaN, DC, sub-bass, mono and small speakers", async ({ harness }) => {
      const m = await measure(harness.page, { id, seconds: 10 });
      await report({
        id,
        cost: sound.cost,
        loudness: fixed(m.loudness),
        peakDb: fixed(m.peakDb),
        dc: fixed(m.dc, 5),
        subBassDb: fixed(m.subBassDb),
        speakersDb: fixed(m.speakersDb),
        monoLossDb: fixed(m.monoLossDb, 2),
        correlation: fixed(m.correlation, 2),
        slope: fixed(m.slope, 2),
      });
      expect.soft(m.errors, "errors").toEqual([]);
      expect.soft(m.finite, "finite").toBe(true);
      expect.soft(m.loudness, "not silent").toBeGreaterThan(limit("audibleLufs"));
      expect.soft(m.dc, "DC offset").toBeLessThan(limit("dcOffset"));
      expect.soft(m.subBassDb, "energy below 25 Hz").toBeLessThan(limit("subBassDb"));
      expect.soft(m.monoLossDb, "mono loss").toBeLessThan(limit("monoLossDb"));
      expect.soft(m.speakersDb, "energy at 150 Hz–4 kHz").toBeGreaterThan(limit("speakersDb"));
    });

    for (const seed of [1, 2, 3]) {
      test(`level at seed ${String(seed)}`, async ({ harness }) => {
        const m = await measure(harness.page, { id, seconds: 30, seed });
        await report({ id, levels: { [seed]: fixed(m.loudness) } });
        expect.soft(m.errors, "errors").toEqual([]);
        expect
          .soft(Math.abs(m.loudness - limit("targetLufs")), `loudness at seed ${String(seed)}`)
          .toBeLessThan(limit("levelToleranceDb"));
      });
    }

    const base = defaults(sound.params);
    const sets = [
      ...paramSets(sound.params),
      ...extraSets(id).map((set) => ({ name: set.name, params: { ...base, ...set.params } })),
    ];
    for (let first = 0; first < sets.length; first += SETS_PER_TEST) {
      const chunk = sets.slice(first, first + SETS_PER_TEST);
      test(`peaks and level at ${chunk.map((set) => set.name).join(", ")}`, async ({ harness }) => {
        const peaks: Record<string, number> = {};
        const levels: Record<string, number> = {};
        for (const set of chunk) {
          const m = await measure(harness.page, { id, seconds: 10, params: set.params });
          peaks[set.name] = fixed(m.peakDb);
          levels[set.name] = fixed(m.loudness);
          const label = `${set.name}: ${m.loudness.toFixed(1)} LUFS, peak ${m.peakDb.toFixed(1)} dBFS`;
          expect.soft(m.errors, label).toEqual([]);
          expect.soft(m.finite, label).toBe(true);
          expect.soft(m.peakDb, label).toBeLessThanOrEqual(limit("peakDbfs"));
          expect.soft(m.loudness, label).toBeLessThan(limit("paramSetMaxLufs"));
          if (!silentSet(id, set.name)) {
            expect.soft(m.loudness, label).toBeGreaterThan(limit("paramSetMinLufs"));
            expect.soft(m.monoLossDb, `${label}: mono loss`).toBeLessThan(limit("monoLossDb"));
            expect
              .soft(m.speakersDb, `${label}: energy at 150 Hz–4 kHz`)
              .toBeGreaterThan(limit("speakersDb"));
          }
        }
        await report({ id, paramSetPeaks: peaks, paramSetLevels: levels });
      });
    }

    test("44.1 kHz", async ({ harness }) => {
      const at48 = await harness.page.evaluate(
        async (s) => {
          const r = await window.harness.renderSound(s);
          return r.channels.map((c) => c.reduce((sum, v) => sum + v * v, 0) / c.length);
        },
        { id, seconds: 10 },
      );
      const at44 = await harness.page.evaluate(
        async (s) => {
          const r = await window.harness.renderSound(s);
          return {
            power: r.channels.map((c) => c.reduce((sum, v) => sum + v * v, 0) / c.length),
            peak: Math.max(
              ...r.channels.map((c) => c.reduce((p, v) => Math.max(p, Math.abs(v)), 0)),
            ),
            finite: r.channels.every((c) => c.every((v) => Number.isFinite(v))),
          };
        },
        { id, seconds: 10, sampleRate: 44100 },
      );
      const db = (power: number[]) => 10 * Math.log10(power.reduce((a, b) => a + b, 0));
      const difference = db(at44.power) - db(at48);
      await report({ id, sampleRateDb: fixed(difference, 2) });
      expect.soft(at44.finite, "finite at 44.1 kHz").toBe(true);
      expect
        .soft(20 * Math.log10(at44.peak), "peak at 44.1 kHz")
        .toBeLessThanOrEqual(limit("peakDbfs"));
      expect
        .soft(Math.abs(difference), "level at 44.1 kHz against 48 kHz")
        .toBeLessThan(limit("sampleRateDb"));
    });

    test("determinism", async ({ harness }) => {
      const spec = { id, seconds: 5 };
      const difference = await harness.page.evaluate(
        async (s) => window.harness.difference(s, s, 0, 0),
        spec,
      );
      await report({ id, determinismDb: fixed(difference) });
      expect
        .soft(difference, "two renders with the same seed")
        .toBeLessThanOrEqual(limit("determinismDb"));
    });

    test("time-addressable", async ({ harness }) => {
      const difference = await harness.page.evaluate(
        async ([whole, late]) => window.harness.difference(whole, late, 10, 2),
        [
          { id, seconds: 20 },
          { id, seconds: 10, startAt: 10 },
        ] satisfies [SoundSpec, SoundSpec],
      );
      await report({ id, timeAddressableDb: fixed(difference) });
      expect
        .soft(difference, "a render from 10 s against the same stretch rendered from 0")
        .toBeLessThan(limit("timeAddressableDb"));
    });

    test("param changes are click-free", async ({ harness }) => {
      const { numbers, others } = farChanges(sound);
      const updates = [{ at: 4, params: numbers }];
      if (Object.keys(others).length > 0) {
        updates.push({ at: 6, params: others });
      }
      const spec: SoundSpec = { id, seconds: 8, updates };
      const { scores, errors: soundErrors } = await harness.page.evaluate(
        async ([s, at]) => window.harness.clicks(s, at),
        [spec, updates.map((u) => u.at)] as const,
      );
      await report({ id, paramClickDb: fixed(Math.max(...scores)) });
      expect.soft(soundErrors, "errors").toEqual([]);
      scores.forEach((score, i) => {
        expect
          .soft(score, `click score at ${JSON.stringify(updates[i]?.params)}`)
          .toBeLessThan(limit("clickDb"));
      });
    });

    test("seed crossfade", async ({ harness }) => {
      const at = 3;
      const spec: SoundSpec = {
        id,
        seconds: 8,
        updates: [{ at, params: { seed: otherSeed(sound) } }],
      };
      const { scores, windows } = await harness.page.evaluate(
        async ([s, t]) => window.harness.clicks(s, [t]),
        [spec, at] as const,
      );
      const steady = windows.reduce((a, b) => a + b, 0) / windows.length;
      const swing = Math.max(...windows.map((w) => Math.abs(w - steady)));
      await report({
        id,
        seedClickDb: fixed(scores[0] ?? Number.NaN),
        seedSwingDb: fixed(swing, 2),
      });
      expect.soft(scores[0], "click score at the seed change").toBeLessThan(limit("clickDb"));
      expect.soft(swing, "level through the seed crossfade").toBeLessThan(limit("seedSwingDb"));
    });
  });
}

test("a mix of every sound stays clear of the limiter", async ({ harness }) => {
  test.setTimeout(120_000);
  const layers: Layer[] = sounds.slice(0, MAX_MIX_LAYERS).map((s) => ({
    id: s.id,
    volume: 70,
    muted: false,
    params: defaults(s.params),
  }));
  const settle = 3;
  const m = await harness.page.evaluate(
    async (mix) => window.harness.measureMix({ mix, seconds: 30, reductionEvery: 0.1 }),
    { master: 100, layers },
  );
  // The limiter's detector starts from a state that reads as reduction and
  // recovers over about 2 s, even for a quiet input: skip that.
  const readings = m.reduction.slice(settle * 10);
  const clear = readings.filter((r) => r > -THRESHOLDS.mixReductionDb).length / readings.length;
  await report({
    id: "mix",
    loudness: fixed(m.loudness),
    peakDb: fixed(m.peakDb),
    limiterClear: fixed(clear, 3),
    worstReductionDb: fixed(Math.min(...readings), 2),
  } satisfies Partial<Measurements> & Record<string, unknown>);
  expect(m.errors).toEqual([]);
  expect(m.finite).toBe(true);
  expect(readings.length).toBeGreaterThan(200);
  expect(clear, "share of readings under 1 dB of gain reduction").toBeGreaterThanOrEqual(
    THRESHOLDS.mixReductionShare,
  );
});

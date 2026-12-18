import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FullConfig, Reporter, TestCase, TestResult } from "@playwright/test/reporter";

/**
 * Collects the measurements the sound checks attach ("sound-measurements"),
 * merges them by sound, writes them to `test-results/sounds.json` and prints a
 * compact table, so a regression shows at a glance. A sound's checks are split
 * across tests, so a measurement that is a map (a level per seed, a peak per
 * param set) is merged key by key, and the table's summaries of the param sets
 * are worked out once every test has reported.
 */

type Row = Record<string, unknown> & { id: string };

/** The table's columns: a heading and the measurement it shows. */
const COLUMNS: readonly (readonly [string, string])[] = [
  ["LUFS", "loudness"],
  ["seeds 1–3", "levels"],
  ["peak", "worstPeakDb"],
  ["sets LUFS", "paramSetLufs"],
  ["DC", "dc"],
  ["<25 Hz", "subBassDb"],
  ["150–4k", "speakersDb"],
  ["mono", "monoLossDb"],
  ["corr", "correlation"],
  ["slope", "slope"],
  ["44.1k", "sampleRateDb"],
  ["repeat", "determinismDb"],
  ["from 10 s", "timeAddressableDb"],
  ["param click", "paramClickDb"],
  ["seed click", "seedClickDb"],
  ["seed swing", "seedSwingDb"],
  ["cost %", "costPercent"],
  ["limiter <1 dB", "limiterClear"],
  ["max GR", "worstReductionDb"],
  ["budget", "cost"],
];

const show = (value: unknown): string => {
  if (value === undefined) {
    return "";
  }
  if (value === null) {
    // JSON has no −Infinity: renders that matched exactly.
    return "same";
  }
  if (Array.isArray(value)) {
    return value.map((v) => show(v)).join(" ");
  }
  if (isMap(value)) {
    return Object.keys(value)
      .toSorted()
      .map((key) => show(value[key]))
      .join(" ");
  }
  return typeof value === "number" || typeof value === "string" ? String(value) : "?";
};

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `row` with `part` merged in, maps key by key. */
function merge(row: Row | undefined, part: Row): Row {
  const merged: Row = { ...row, ...part };
  for (const [key, value] of Object.entries(part)) {
    const before = row?.[key];
    if (isMap(value) && isMap(before)) {
      merged[key] = { ...before, ...value };
    }
  }
  return merged;
}

/** The worst peak and the range of levels across a sound's param sets. */
function summarize(row: Row): Row {
  const peaks = isMap(row.paramSetPeaks) ? Object.values(row.paramSetPeaks).map(Number) : [];
  const levels = isMap(row.paramSetLevels) ? Object.values(row.paramSetLevels).map(Number) : [];
  return {
    ...row,
    ...(peaks.length > 0 ? { worstPeakDb: Math.max(...peaks) } : {}),
    ...(levels.length > 0 ? { paramSetLufs: [Math.min(...levels), Math.max(...levels)] } : {}),
  };
}

const isRow = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && typeof Reflect.get(value, "id") === "string";

export default class SoundReporter implements Reporter {
  private rows = new Map<string, Row>();
  private outputDir = "test-results";

  onBegin(config: FullConfig): void {
    this.outputDir = config.projects[0]?.outputDir ?? this.outputDir;
  }

  onTestEnd(_test: TestCase, result: TestResult): void {
    for (const attachment of result.attachments) {
      if (attachment.name !== "sound-measurements" || !attachment.body) {
        continue;
      }
      const parsed: unknown = JSON.parse(attachment.body.toString("utf8"));
      if (isRow(parsed)) {
        this.rows.set(parsed.id, merge(this.rows.get(parsed.id), parsed));
      }
    }
  }

  onEnd(): void {
    if (this.rows.size === 0) {
      return;
    }
    const rows = Array.from(this.rows.values(), summarize);
    const file = join(this.outputDir, "sounds.json");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(rows, null, 2)}\n`);

    const columns = COLUMNS.filter(([, key]) => rows.some((row) => row[key] !== undefined));
    const table = [
      ["sound", ...columns.map(([heading]) => heading)],
      ...rows.map((row) => [row.id].concat(columns.map(([, key]) => show(row[key])))),
    ];
    const widths = table[0]?.map((_, c) =>
      Math.max(...table.map((line) => (line[c] ?? "").length)),
    );
    const lines = table.map((line) =>
      line.map((cell, c) => cell.padEnd(widths[c] ?? 0)).join("  "),
    );
    process.stdout.write(`\nSound measurements (${file}):\n${lines.join("\n")}\n\n`);
  }

  printsToStdio(): boolean {
    return false;
  }
}

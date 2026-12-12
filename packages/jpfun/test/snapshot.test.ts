import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { strictEqual } from "node:assert/strict";

import { Fraction } from "../src/fraction.js";
import { compilePlayback } from "../src/playback/compile.js";
import { compileScore } from "../src/pipeline.js";
import { paintLayout } from "../src/render/paint.js";
import { RecordingPainter } from "../src/render/recording.js";
import { corpus, type CorpusCase } from "./corpus.js";

/**
 * 整谱快照：绘制命令（含分组）、诊断、页界与播放事件
 *
 * 只提交摘要；`UPDATE_SNAPSHOTS=1` 重写摘要，`SNAPSHOT_DUMP=目录` 导出完整内容供两次运行对比
 */
const file = new URL("snapshots.json", import.meta.url);
const expected: Record<string, string> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
const { UPDATE_SNAPSHOTS: update, SNAPSHOT_DUMP: dump } = process.env;
const actual: Record<string, string> = {};

function capture({ source, options }: CorpusCase) {
    const { diagnostics, layout, lowering } = compileScore(source, options);
    const painter = new RecordingPainter();
    paintLayout(layout, painter);
    return {
        diagnostics: diagnostics.map(({ code, span }) => [code, span.start, span.end]),
        bounds: layout.bounds,
        pages: layout.pages.map(({ bounds, lineStart, lineEnd }) => [bounds, lineStart, lineEnd]),
        commands: painter.commands,
        playback: compilePlayback(lowering).events,
    };
}

/** 键排序、坐标取 1e-4 精度，摘要只反映可见差异而不是浮点噪声或字段顺序 */
function canonical(_key: string, value: unknown) {
    if (typeof value === "number") return Math.round(value * 1e4) / 1e4 || 0;
    if (value instanceof Fraction) return value.toString();
    if (value && typeof value === "object" && !Array.isArray(value)) {
        return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    }
    return value;
}

if (dump) mkdirSync(dump, { recursive: true });

for (const entry of corpus) {
    test(`快照：${entry.name}`, () => {
        const value = capture(entry);
        if (dump) writeFileSync(join(dump, `${entry.name.replaceAll("/", "~")}.json`), JSON.stringify(value, canonical, 1));
        actual[entry.name] = createHash("sha256").update(JSON.stringify(value, canonical)).digest("hex").slice(0, 16);
        if (!update) strictEqual(actual[entry.name], expected[entry.name], `${entry.name} 的快照变化；用 SNAPSHOT_DUMP 导出前后两版对比`);
    });
}

if (update) after(() => writeFileSync(file, `${JSON.stringify(actual, null, 2)}\n`));

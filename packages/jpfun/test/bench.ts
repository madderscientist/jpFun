import { performance } from "node:perf_hooks";

import { defaultFunctions } from "../src/functions/default.js";
import { createLayoutPrepareContext } from "../src/layout/default.js";
import { layoutDocument } from "../src/layout/engine.js";
import { lowerScore } from "../src/pipeline.js";
import { corpus } from "./corpus.js";

/** 整谱 lowering 与排版耗时（毫秒）：`pnpm bench [轮数]` */
const runs = Number(process.argv[2] ?? 30);
const context = createLayoutPrepareContext(defaultFunctions);

function stats(samples: number[]) {
    samples.sort((a, b) => a - b);
    const at = (q: number) => samples[Math.min(samples.length - 1, Math.floor(q * samples.length))].toFixed(2);
    return `${at(0.5)} / ${at(0.95)}`;
}

const rows: Record<string, { "lower p50 / p95": string; "layout p50 / p95": string }> = {};
for (const { name, source, options } of corpus) {
    if (source.length < 1000) continue;
    const lower: number[] = [];
    const layout: number[] = [];
    for (let i = -5; i < runs; i++) {
        const t0 = performance.now();
        const { lowering } = lowerScore(source);
        const t1 = performance.now();
        layoutDocument(lowering, context, options);
        const t2 = performance.now();
        if (i < 0) continue;
        lower.push(t1 - t0);
        layout.push(t2 - t1);
    }
    rows[name] = { "lower p50 / p95": stats(lower), "layout p50 / p95": stats(layout) };
}
console.table(rows);

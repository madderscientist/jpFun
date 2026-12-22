import { performance } from "node:perf_hooks";

import { corpus } from "./corpus.js";

// 动态导入编译产物 dist/，既避开 tsx 的 esbuild keepNames(__name) 注入，也不让无 dist/ 时的 typecheck 失败
const { defaultFunctions, createLayoutResources, layoutDocument, lowerScore } =
    await import(new URL("../dist/index.js", import.meta.url).href) as typeof import("../src/index.js");

/** 整谱 lowering 与排版耗时（毫秒，测编译后的 dist/）：`pnpm bench [轮数]` */
const runs = Number(process.argv[2] ?? 30);
const context = createLayoutResources(defaultFunctions);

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

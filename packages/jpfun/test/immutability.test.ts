import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";

import { layoutDocument } from "../src/layout/engine.js";
import { lowerScore } from "../src/pipeline.js";
import { paintLayout } from "../src/render/paint.js";
import { RecordingPainter } from "../src/render/recording.js";
import { corpus } from "./corpus.js";
import { layoutContext } from "./helpers.js";

/** 冻结 lowering 可达的全部对象（含 AST、Track、附件与折叠成员）；布局写入任何一处都会在严格模式下抛错 */
function deepFreeze(value: unknown, seen = new WeakSet<object>()) {
    if (!value || typeof value !== "object" || seen.has(value) || ArrayBuffer.isView(value)) return;
    seen.add(value);
    if (value instanceof Map) for (const entry of value) deepFreeze(entry, seen);
    else if (value instanceof Set) for (const item of value) deepFreeze(item, seen);
    for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key], seen);
    Object.freeze(value);
}

function paint(layout: ReturnType<typeof layoutDocument>) {
    const painter = new RecordingPainter();
    paintLayout(layout, painter);
    return { bounds: layout.bounds, commands: painter.commands };
}

for (const { name, source, options } of corpus) {
    test(`布局只读 lowering，同一份结果可重复排版：${name}`, () => {
        const { lowering } = lowerScore(source);
        deepFreeze(lowering);
        const first = layoutDocument(lowering, layoutContext, options);
        const second = layoutDocument(lowering, layoutContext, options);
        deepStrictEqual(paint(second), paint(first));
    });
}

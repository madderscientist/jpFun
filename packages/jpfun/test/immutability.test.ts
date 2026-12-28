import { deepStrictEqual, throws } from "node:assert/strict";
import { test } from "node:test";

import { Diagnostic } from "../src/diagnostic.js";
import { NoteNameMap } from "../src/parser/parse-utils/note-utils.js";
import { layoutDocument } from "../src/layout/engine.js";
import { lowerScore } from "../src/pipeline.js";
import { paintLayout } from "../src/render/paint.js";
import { RecordingPainter } from "../src/render/recording.js";
import { corpus } from "./corpus.js";
import { assert, layoutContext, layoutOf } from "./helpers.js";

/** 冻结 lowering 可达的全部对象（含 AST、Track、附件与折叠成员）；布局写入任何一处都会在严格模式下抛错 */
function deepFreeze(value: unknown, seen = new WeakSet<object>()) {
    if (!value || typeof value !== "object" || seen.has(value) || ArrayBuffer.isView(value)) return;
    seen.add(value);
    if (value instanceof Map || value instanceof Set) {
        for (const item of value) deepFreeze(item, seen);
    }
    for (const key of Reflect.ownKeys(value)) deepFreeze(Reflect.get(value, key), seen);
    Object.freeze(value);
}

test("音名表、诊断工厂与交给画笔的文字样式不可改写", () => {
    throws(() => Object.assign(NoteNameMap, { C: 1 }), TypeError);
    throws(() => Object.assign(Diagnostic.error, { MissingArg: undefined }), TypeError);
    throws(() => Object.assign(Diagnostic, { warning: {} }), TypeError);
    // 样式在排版时生成，画笔与测量器拿到的都是借用
    for (const source of [
        "#1 b2", "@tempo(84)", "@grace(1,{2})", "@meter(0,0)", "@voices(@voice(1),@voice(2))",
        "@key(D) @meter(4,4) @rest(3) @tuplet({1 2 3},2) $fine",
    ]) {
        const painter = new RecordingPainter();
        const { drawText } = painter;
        painter.drawText = (text, x, y, style) => {
            assert(Object.isFrozen(style), `${source}: ${text}`);
            drawText.call(painter, text, x, y, style);
        };
        paintLayout(layoutOf(source), painter);
    }
});

for (const { name, source, options } of corpus) {
    test(`布局只读 lowering，同一份结果可重复排版：${name}`, () => {
        const { lowering } = lowerScore(source);
        deepFreeze(lowering);
        const snapshot = () => {
            const layout = layoutDocument(lowering, layoutContext, options);
            const painter = new RecordingPainter();
            paintLayout(layout, painter);
            return { bounds: { ...layout.bounds }, commands: painter.commands };
        };
        const first = snapshot();
        deepStrictEqual(snapshot(), first);
    });
}

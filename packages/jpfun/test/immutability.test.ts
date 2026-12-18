import { deepStrictEqual, throws } from "node:assert/strict";
import { test } from "node:test";

import { Diagnostic } from "../src/diagnostic.js";
import type { BuiltinFunction } from "../src/functions/ASTtypes.js";
import { BoxNode } from "../src/functions/box/index.js";
import { defaultFunctions } from "../src/functions/default.js";
import { NoteNameMap } from "../src/parser/parse-utils/note-utils.js";
import { layoutDocument } from "../src/layout/engine.js";
import { compileScore, lowerScore } from "../src/pipeline.js";
import { paintLayout } from "../src/render/paint.js";
import { RecordingPainter } from "../src/render/recording.js";
import { corpus } from "./corpus.js";
import { assert, layoutContext } from "./helpers.js";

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

test("默认函数注册表、内置函数的定义、音名表、诊断工厂与交给画笔的固定路径、文字样式跨编译不可改写", () => {
    const padding = BoxNode.def.args!.find(arg => arg.name === "padding")!.default as { px: number };
    throws(() => (defaultFunctions as BuiltinFunction[]).splice(0, 1), TypeError);
    throws(() => { padding.px += 5; }, TypeError);
    throws(() => { (BoxNode as { def: unknown }).def = { ...BoxNode.def }; }, TypeError);
    throws(() => { (NoteNameMap as Record<string, number>).C = 1; }, TypeError);
    throws(() => { (Diagnostic.error as Record<string, unknown>).MissingArg = undefined; }, TypeError);
    throws(() => { (Diagnostic as { warning: unknown }).warning = {}; }, TypeError);
    // 样式取自 lowering 结果，画笔与测量器拿到的都是借用
    for (const source of ["#1 b2", "@tempo(84)", "@grace(1,{2})", "@meter(0,0)", "@voices(@voice(1),@voice(2))", "@key(D) @meter(4,4) @rest(3) @tuplet({1 2 3},2) $fine"]) {
        const painter = new RecordingPainter();
        const drawPath = painter.drawPath.bind(painter);
        const drawText = painter.drawText.bind(painter);
        painter.drawPath = (commands, ...rest) => {
            assert(Object.isFrozen(commands) && commands.every(command => Object.isFrozen(command)), source);
            drawPath(commands, ...rest);
        };
        painter.drawText = (text, x, y, style) => {
            assert(Object.isFrozen(style), `${source}: ${text}`);
            drawText(text, x, y, style);
        };
        paintLayout(compileScore(source).layout, painter);
    }
});

for (const { name, source, options } of corpus) {
    test(`布局只读 lowering，同一份结果可重复排版：${name}`, () => {
        const { lowering } = lowerScore(source);
        deepFreeze(lowering);
        const first = layoutDocument(lowering, layoutContext, options);
        const second = layoutDocument(lowering, layoutContext, options);
        deepStrictEqual(paint(second), paint(first));
    });
}

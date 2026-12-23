import { deepStrictEqual, ok } from "node:assert/strict";

import { ErrorDiagnostic } from "../src/diagnostic.js";
import { ASTBraceNode } from "../src/functions/ASTtypes.js";
import { defaultFunctions } from "../src/functions/default.js";
import { SymbolNode, symbols } from "../src/functions/symbol/index.js";
import { createLayoutResources } from "../src/layout/default.js";
import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import { paintLayout } from "../src/render/paint.js";
import type { PlacedAttachment } from "../src/layout/types.js";
import { LoweringContext } from "../src/lowering/loweringContext.js";
import { ParserContext } from "../src/parser/parserContext.js";
import { preprocessSource } from "../src/parser/preprocess.js";
import { compileScore, lowerScore, type CompileScoreOptions } from "../src/pipeline.js";
import { compilePlayback } from "../src/playback/compile.js";
import { performanceTimeToBpm } from "../src/playback/time.js";
import type {
    PlaybackNoteOffEvent,
    PlaybackNoteOnEvent,
    PlaybackPlan,
    PlaybackState,
} from "../src/playback/types.js";
import { RecordingPainter, type RecordedPaintCommand } from "../src/render/recording.js";

export function assert(condition: unknown, message: string): asserts condition {
    ok(condition, message);
}

/** 几何断言统一走这个容差，不要在用例里另写 1e-6 */
export function nearly(a: number, b: number) {
    return Math.abs(a - b) < 1e-6;
}

// ---- 流水线入口 ----
// 需要完整结果时，无诊断场景用 compileValid，否则直接用 compileScore

/** 成功场景统一检查诊断，避免只验证结果而漏掉警告 */
export function compileValid(source: string, options?: CompileScoreOptions) {
    const result = compileScore(source, options);
    deepStrictEqual(result.diagnostics, [], source);
    return result;
}

export function createParser(source: string) {
    const parser = new ParserContext({ source });
    parser.registerFunctions(defaultFunctions);
    return parser;
}

export function parse(source: string) {
    const { maskedSource } = preprocessSource(source);
    const nodes = createParser(maskedSource).parse();
    return new ASTBraceNode({ start: 0, end: source.length }, nodes);
}

export function createLowering() {
    return new LoweringContext();
}

export function lower(source: string) {
    return createLowering().lowerDocument(parse(source));
}

export function playbackOf(source: string) {
    return compilePlayback(lower(source));
}

export function expectTempos(
    score: string | ReturnType<typeof lower>,
    expected: readonly (readonly number[])[],
    message = typeof score === "string" ? score : undefined,
) {
    const plan = typeof score === "string" ? playbackOf(score) : compilePlayback(score);
    deepStrictEqual(plan.tempoMap.map(point => [point.performance, point.bpm]), expected, message);
    return plan;
}

type StateEdit = (state: PlaybackState) => void;

/** 每条谱例只触发一次自定义记号，默认使用 $edit，也可按名称提供回调 */
export function playWithStateEdit(source: string, edit: StateEdit | Record<string, StateEdit>) {
    let calls = 0;
    const handlers = typeof edit === "function" ? { edit } : edit;
    const definitions = Object.entries(handlers).map(([name, apply]) => ({
        name, description: name,
        text: { content: name, fontFamily: "serif" },
        onPlaybackState(state: PlaybackState) {
            calls++;
            apply(state);
        },
    }));
    const Custom = SymbolNode.with([...symbols.core, ...definitions]);
    const functions = [...defaultFunctions.filter(fn => fn !== SymbolNode), Custom];
    const { lowering } = lowerScore(source, { functions });
    deepStrictEqual(calls, 0, source);
    const plan = compilePlayback(lowering);
    deepStrictEqual(calls, 1, source);
    const programs = plan.events.filter(event => event.kind === "program-change");
    return { lowering, plan, notes: playedNotes(plan), programs };
}

/** 测试专用的事件配对视图；生产 API 仍只暴露 NoteOn/NoteOff */
export function playedNotes(plan: PlaybackPlan) {
    const noteOffs = new Map<number, PlaybackNoteOffEvent>();
    for (const event of plan.events) {
        if (event.kind === "note-off") noteOffs.set(event.noteId, event);
    }
    return plan.events
        .filter((event): event is PlaybackNoteOnEvent => event.kind === "note-on")
        .map(note => {
            const off = noteOffs.get(note.noteId);
            assert(off, `NoteOn ${note.noteId} 缺少 NoteOff`);
            return {
                ...note,
                start: note.at,
                end: off.at,
                duration: off.at.clone().sub(note.at),
                bpm: performanceTimeToBpm(plan.tempoMap, note.at.toNumber()),
            };
        });
}

/** 只有要先改 LoweringResult 再单独布局的用例才需要它，其余一律走 layoutOf */
export const layoutContext = createLayoutResources(defaultFunctions);

export function layoutOf(source: string, fontSize?: number) {
    return compileScore(source, { variables: fontSize === undefined ? undefined : { fontsize: fontSize } }).layout;
}

// ---- 绘制记录 ----

type DrawCommand = Exclude<RecordedPaintCommand, { kind: "begin-group" | "end-group" }>;

/** 只保留图元命令，分组结构由 svg-group 用例单独检查 */
export function recordCommands(result: DocumentLayoutResult) {
    const recording = new RecordingPainter();
    paintLayout(result, recording);
    return recording.commands.filter((command): command is DrawCommand =>
        command.kind !== "begin-group" && command.kind !== "end-group");
}

/** 两段源码画出的谱面相同，且都没有诊断 */
export function sameAs(source: string, expanded: string) {
    deepStrictEqual(recordCommands(compileValid(source).layout), recordCommands(compileValid(expanded).layout), source);
}

export function commandsOfKind<K extends DrawCommand["kind"]>(
    source: string,
    kind: K,
    fontSize?: number,
) {
    return recordCommands(layoutOf(source, fontSize)).filter(
        (command): command is Extract<DrawCommand, { kind: K }> => command.kind === kind,
    );
}

export function attachmentCommands(attachment: PlacedAttachment) {
    const recording = new RecordingPainter();
    attachment.paint(recording);
    return recording.commands;
}

// ---- 断言工具 ----

/** 捕获 run 抛出的 ErrorDiagnostic 并校验它的 code；没抛出就是测试失败 */
export function expectDiagnostic(run: () => unknown, code: string) {
    try {
        run();
    } catch (error) {
        assert(error instanceof ErrorDiagnostic, `Expected ${code} to throw ErrorDiagnostic, got ${String(error)}`);
        assert(error.code === code, `Expected ${code}, got ${error.code}`);
        return error;
    }
    throw new Error(`Expected ${code}`);
}

export function expectLoweringError(source: string, code: string) {
    return expectDiagnostic(() => lower(source), code);
}

export function expectCompileError(source: string, code: string) {
    return expectDiagnostic(() => compileScore(source), code);
}

/** 只在布局期才抛出的错误，必须先单独跑完 lowering */
export function expectLayoutError(source: string, code: string) {
    const lowered = lower(source);
    return expectDiagnostic(() => layoutDocument(lowered, layoutContext), code);
}

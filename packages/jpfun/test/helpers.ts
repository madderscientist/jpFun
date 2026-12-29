import { deepStrictEqual, ok as assert, strictEqual } from "node:assert/strict";

import { CompilationError, ErrorDiagnostic } from "../src/diagnostic.js";
import { ASTBraceNode, type ASTNodeBase } from "../src/functions/ASTtypes.js";
import { defaultFunctions } from "../src/functions/default.js";
import { SymbolNode, symbols } from "../src/functions/symbol/index.js";
import { createLayoutResources } from "../src/layout/default.js";
import { layoutDocument, type DocumentLayoutResult } from "../src/layout/engine.js";
import {
    isLayoutAttachment, type AttachmentLayoutContext, type HorizontalSolver,
    type LayoutAttachment, type LayoutElement, type LayoutHost, type PlacedAttachment, type Rect,
} from "../src/layout/types.js";
import { LoweringContext } from "../src/lowering/loweringContext.js";
import type { LoweringResult } from "../src/lowering/types.js";
import { ParserContext } from "../src/parser/parserContext.js";
import { compileScore, lowerScore, parseGrammar, type CompileScoreOptions } from "../src/pipeline.js";
import { compilePlayback } from "../src/playback/compile.js";
import { performanceTimeToBpm } from "../src/playback/time.js";
import type { PlaybackPlan, PlaybackState } from "../src/playback/types.js";
import { paintLayout } from "../src/render/paint.js";
import { RecordingPainter, type RecordedPaintCommand } from "../src/render/recording.js";

export { assert };

/** 几何断言统一走这个容差，不要在用例里另写 1e-6 */
export function nearly(a: number, b: number) {
    return Math.abs(a - b) < 1e-6;
}

export function assertNear(actual: number, expected: number, message?: string) {
    assert(nearly(actual, expected), `${message ? message + " " : ""}期望约为 ${expected}，实际为 ${actual}`);
}

export function contains(outer: Rect, inner: Rect) {
    return outer.x <= inner.x
        && outer.y <= inner.y
        && outer.x + outer.w >= inner.x + inner.w
        && outer.y + outer.h >= inner.y + inner.h;
}

// ---- 编译与解析 ----

/** 成功场景统一检查诊断，避免只验证结果而漏掉警告 */
export function compileValid(source: string, options?: CompileScoreOptions) {
    const result = compileScore(source, options);
    deepStrictEqual(result.diagnostics, [], source);
    return result;
}

export function expectDiagnostics(source: string, ...codes: string[]) {
    const result = compileScore(source);
    deepStrictEqual(result.diagnostics.map(d => d.code), codes, source);
    return result;
}

export function parsedContext(source: string) {
    const grammar = parseGrammar(source);
    const ctx = new ParserContext(grammar);
    ctx.makeNodes(grammar.nodes);
    return ctx;
}

export function parse(source: string) {
    return new ASTBraceNode({ start: 0, end: source.length }, parsedContext(source).nodes);
}

export function astNodes(root: ASTNodeBase): ASTNodeBase[] {
    return [root, ...(root.children ?? []).flatMap(astNodes)];
}

export function createLowering() {
    return new LoweringContext();
}

export function lower(source: string) {
    return createLowering().lowerDocument(parse(source));
}

// ---- 播放 ----

export function playbackOf(score: string | LoweringResult) {
    return compilePlayback(typeof score === "string" ? lower(score) : score);
}

export function notesOf(score: string | LoweringResult) {
    return playedNotes(playbackOf(score));
}

export function pitchesOf(score: string | LoweringResult) {
    return notesOf(score).map(note => note.midi);
}

export function expectTempos(
    score: string | LoweringResult,
    expected: readonly (readonly number[])[],
    message = typeof score === "string" ? score : undefined,
) {
    const plan = playbackOf(score);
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
    strictEqual(calls, 0, source);
    const plan = compilePlayback(lowering);
    strictEqual(calls, 1, source);
    const programs = plan.events.filter(event => event.kind === "program-change");
    return { lowering, plan, notes: playedNotes(plan), programs };
}

/** 测试专用的事件配对视图；生产 API 仍只暴露 NoteOn/NoteOff */
export function playedNotes(plan: PlaybackPlan) {
    const ends = new Map(plan.events.filter(event => event.kind === "note-off").map(note => [note.noteId, note.at]));
    return plan.events.filter(event => event.kind === "note-on").map(note => {
        const end = ends.get(note.noteId);
        assert(end, `NoteOn ${note.noteId} 缺少 NoteOff`);
        return {
            ...note,
            start: note.at,
            end,
            duration: end.clone().sub(note.at),
            bpm: performanceTimeToBpm(plan.tempoMap, note.at.toNumber()),
        };
    });
}

// ---- 布局与绘制 ----

export const layoutContext = createLayoutResources(defaultFunctions);
export const anchorX = ({ box }: LayoutHost | LayoutElement) => box.x + box.anchor;
export const axisY = ({ box }: LayoutHost) => box.y + box.visualAxis;
export const emptyGeometry = () => ({ regions: [], paint() {} });

/** 在附件测量期读取上下文，绘制与占位均为空。 */
export function probe(
    spec: Omit<LayoutAttachment, "layer" | "createGeometry">,
    inspect?: (context: AttachmentLayoutContext) => void,
): LayoutAttachment {
    return {
        layer: "foreground", ...spec,
        createGeometry(context) {
            inspect?.(context);
            return emptyGeometry();
        },
    };
}

/** 每拍 24px，同时为相邻两列留出各轨所需的最小宽度。 */
export const proportionalSolver: HorizontalSolver = (columns, rows, X) => {
    const time = (i: number) => columns[i][0].time.t.toNumber();
    for (const [i, column] of columns.entries()) {
        const previous = columns[i - 1];
        let gap = previous ? (time(i) - time(i - 1)) * 24 : 0;
        for (let r = 0; r < rows; r++) {
            gap = Math.max(gap, (previous?.[r].WR ?? 0) + column[r].WL);
        }
        X[i] = (previous ? X[i - 1] : 0) + gap;
    }
    return true;
};

export function countMeasurements(lowered: LoweringResult, kind?: string) {
    let calls = 0;
    for (const attachment of lowered.attachments.filter(isLayoutAttachment)) {
        if (kind !== undefined && attachment.kind !== kind) continue;
        const measure = attachment.createGeometry.bind(attachment);
        attachment.createGeometry = context => {
            calls++;
            return measure(context);
        };
    }
    return () => calls;
}

export function layoutOf(source: string | DocumentLayoutResult, fontSize?: number) {
    if (typeof source !== "string") return source;
    return compileScore(source, { variables: fontSize === undefined ? undefined : { fontsize: fontSize } }).layout;
}

export function regionsOf(source: string | DocumentLayoutResult, kind: string) {
    return layoutOf(source).attachments.filter(item => item.kind === kind).flatMap(item => item.regions);
}

export function firstRegion(source: string | DocumentLayoutResult, kind: string) {
    const region = layoutOf(source).attachments.find(item => item.kind === kind)?.regions[0];
    assert(region, `缺少 ${kind} 的布局区域`);
    return region;
}

export function expectSameHostXs(actual: DocumentLayoutResult, expected: DocumentLayoutResult, message: string) {
    strictEqual(actual.hosts.length, expected.hosts.length, message);
    actual.hosts.forEach((host, i) => assertNear(host.box.x, expected.hosts[i].box.x, message));
}

/** 在第二次布局前保存第一次的结果，避免共享引用掩盖原地修改。 */
export function expectStableLayout(source: string) {
    const lowered = lower(source);
    const snapshot = () => {
        const { hosts, attachments } = layoutDocument(lowered, layoutContext);
        const [first] = attachments;
        return {
            boxes: hosts.map(host => ({ ...host.box })),
            regions: first.regions.map(region => ({ ...region })),
            commands: attachmentCommands(first),
        };
    };
    const first = snapshot();
    deepStrictEqual(snapshot(), first, source);
}

type DrawCommand = Exclude<RecordedPaintCommand, { kind: "begin-group" | "end-group" }>;

/** 只保留图元命令，分组结构由 svg-group 用例单独检查 */
export function recordCommands(source: string | DocumentLayoutResult) {
    const recording = new RecordingPainter();
    paintLayout(layoutOf(source), recording);
    return recording.commands.filter((command): command is DrawCommand =>
        command.kind !== "begin-group" && command.kind !== "end-group");
}

/** 两段源码画出的谱面相同，且都没有诊断 */
export function sameAs(source: string, expanded: string) {
    deepStrictEqual(recordCommands(compileValid(source).layout), recordCommands(compileValid(expanded).layout), source);
}

export function commandsOfKind<K extends DrawCommand["kind"]>(
    source: string | DocumentLayoutResult,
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

function expectFailure(run: () => unknown, code: string) {
    try {
        run();
    } catch (error) {
        const cause = error instanceof CompilationError ? error.cause : error;
        assert(cause instanceof ErrorDiagnostic, `Expected ${code}, got ${String(error)}`);
        strictEqual(cause.code, code);
        return { error, cause };
    }
    throw new Error(`Expected ${code}`);
}

export function expectDiagnostic(run: () => unknown, code: string) {
    return expectFailure(run, code).cause;
}

export function expectLoweringError(source: string, code: string) {
    return expectDiagnostic(() => lower(source), code);
}

export function expectCompileError(source: string | (() => unknown), code: string, options?: CompileScoreOptions) {
    const { error } = expectFailure(typeof source === "string" ? () => compileScore(source, options) : source, code);
    assert(error instanceof CompilationError);
    return error;
}

/** 只在布局期才抛出的错误，必须先单独跑完 lowering */
export function expectLayoutError(source: string, code: string) {
    const lowered = lower(source);
    return expectDiagnostic(() => layoutDocument(lowered, layoutContext), code);
}

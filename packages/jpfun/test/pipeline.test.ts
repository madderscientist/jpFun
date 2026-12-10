import { test } from "node:test";
import { deepStrictEqual } from "node:assert/strict";

import { preprocessSource } from "../src/parser/preprocess.js";
import { compileScore, lowerScore } from "../src/pipeline.js";
import { compilePlayback } from "../src/playback/compile.js";
import { assert, expectCompileError, expectDiagnostic, recordCommands } from "./helpers.js";

test("lowerScore 无需排版，同一份放不下的谱仍能生成完整播放计划", () => {
    const source = "@page(height=100px) 1 2";
    expectCompileError(source, "E_PAGE_OVERFLOW");
    const result = lowerScore(source);
    deepStrictEqual(result.diagnostics, []);
    assert(!("layout" in result), "lowerScore must not return a layout");
    const plan = compilePlayback(result.lowering);
    deepStrictEqual(plan.diagnostics, []);
    deepStrictEqual(plan.events.filter(event => event.kind === "note-on").map(event => event.midi), [60, 62]);
    deepStrictEqual(plan.durationSeconds, 1);
});

test("各阶段失败抛出的诊断附带中断前已收集的诊断", () => {
    const codesOf = (run: () => unknown, fatal: string) => {
        const error = expectDiagnostic(run, fatal);
        assert(error.diagnostics.at(-1) === error && Boolean(JSON.stringify(error)), "fatal diagnostic must come last and serialize");
        return error.diagnostics.map(item => item.code);
    };
    deepStrictEqual(codesOf(() => lowerScore("@tmepo(1) 1 2 @meter() @key()"), "E_MISSING_REQUIRED_ARG"),
        ["W_UNKNOWN_FUNCTION", "E_MISSING_REQUIRED_ARG"]);
    deepStrictEqual(codesOf(() => compileScore("@tmepo(1) @page(height=100px) 1 2"), "E_PAGE_OVERFLOW"),
        ["W_UNKNOWN_FUNCTION", "E_PAGE_OVERFLOW"]);
    const lowered = lowerScore("- 1").lowering;
    lowered.columns[1][0].emitPlayback = emitter => emitter.scaleFollowingBpm({}, 0);
    deepStrictEqual(codesOf(() => compilePlayback(lowered), "E_PLAYBACK_BPM_SCALE"),
        ["W_PLAYBACK_SUSTAIN_WITHOUT_TARGET", "E_PLAYBACK_BPM_SCALE"]);
});

test("lowerScore 保留预处理偏移和解析诊断，并尊重替换的函数表", () => {
    const source = "% comment\n@note(1)";
    const result = lowerScore(source, { functions: [] });
    deepStrictEqual(result.lineStarts, [0, 10]);
    deepStrictEqual(result.maskedSource, "         \n@note(1)");
    deepStrictEqual(result.ast.sourceSpan, { start: 0, end: source.length });
    deepStrictEqual(result.diagnostics.map(item => item.code), ["W_UNKNOWN_FUNCTION"]);
    assert(result.diagnostics === result.lowering.diagnostics, "parser and lowering must share diagnostics");
});

test("compileScore forwards root variables without mutating the input", () => {
    const variables = { fontsize: 30, font: "Ordinary", numberfont: "Digits", strict: false, custom: "kept" };
    const result = compileScore('@text("hello") 1 @set(font="Changed", custom="updated")', { variables });
    const texts = recordCommands(result.layout).filter(command => command.kind === "text");
    assert(texts.some(command => command.style.fontFamily === "Ordinary"), "ordinary font must be forwarded");
    assert(texts.some(command => command.style.fontFamily === "Digits" && command.style.fontSize === 30), "numeric font and px size must be forwarded");
    deepStrictEqual(variables, { fontsize: 30, font: "Ordinary", numberfont: "Digits", strict: false, custom: "kept" });
});

test("desugaring preserves wrappers, typed defaults and tie endpoints", () => {
    for (const source of [
        "N: @box({1 2}, padding=2px, stroke=2px, width=80px)",
        "N: @adjust({1 2}, dx=2px, dy=-1px, dw=3px, dh=4px)",
        "N: @set(fontsize=30, text.size=0.5em) 1 2",
        "N: 1@a 1@b @tie(a,b,height=12px)",
        "N: 1 1 @tie(height=12px)",
        "@set(note.acc=#) 1",
    ]) {
        const before = compileScore(source);
        const replacement = before.ast.toString(source);
        const after = compileScore(replacement);
        deepStrictEqual(after.diagnostics, [], replacement);
        assert(after.lowering.duration.equals(before.lowering.duration), "desugaring must preserve duration");
        deepStrictEqual(recordCommands(after.layout), recordCommands(before.layout));
        const notes = (result: typeof before) => compilePlayback(result.lowering).events
            .filter(event => event.kind === "note-on").map(event => [event.midi, event.at.toString()]);
        deepStrictEqual(notes(after), notes(before));
    }
});

test("compileScore 一次性返回可直接渲染的完整结果", () => {
    const source = "1 % comment\n2 | 3";
    const compiled = compileScore(source);
    assert(compiled.layout.objects.length === 4, "compileScore must return a directly renderable layout");
    assert(compiled.lowering.columns.length === 4, "compileScore must preserve the complete lowering result");
    assert(compiled.diagnostics.length === 0, "valid default pipeline input must not create diagnostics");
    assert(compiled.maskedSource === preprocessSource(source).maskedSource,
        "compileScore must expose the offset-preserving preprocessing result");
});

test("多声部跨行乐谱的轨道、歌词与连音线", () => {
    const compiled = compileScore(`@voices(
    @voice({1@a}, A),
    @voice({2}, B),
    @voice({3}, C, "春")
)
@br()
@voices(
    @voice({4@b}, A),
    @voice({5}, B),
    @voice({@stack({6},{7})}, C)
)
@tie(a,b)`);
    assert(compiled.layout.lineCount === 2, "the integration score must contain two systems");
    assert(
        new Set(compiled.layout.objects.map(object => object.track)).size === 4,
        "the integration score must contain three voice lanes plus one temporary stack lane",
    );
    assert(
        !compiled.layout.objects.some(object => object.track === compiled.lowering.rootTrack),
        "no voice may reuse the empty host track of a voices block",
    );
    const commands = recordCommands(compiled.layout);
    assert(
        commands.some(command => command.kind === "text" && command.text === "春"),
        "the integration score must render lyrics",
    );
    assert(
        commands.filter(command => command.kind === "path").length >= 2,
        "the integration score must render a cross-system tie",
    );
});

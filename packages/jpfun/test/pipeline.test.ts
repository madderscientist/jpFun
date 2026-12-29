import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import { analyzeScoreSyntax, compileScore, lowerScore, parseGrammar } from "../src/pipeline.js";
import { compilePlayback } from "../src/playback/compile.js";
import {
    assert, commandsOfKind, compileValid, expectCompileError, notesOf, playedNotes, recordCommands,
} from "./helpers.js";

test("lowerScore 无需排版，同一份放不下的谱仍能生成完整播放计划", () => {
    const source = "@page(height=100px) 1 2";
    expectCompileError(source, "E_PAGE_OVERFLOW");
    const result = lowerScore(source);
    deepStrictEqual(result.diagnostics, []);
    assert(!("layout" in result), "lowerScore must not return a layout");
    const plan = compilePlayback(result.lowering);
    deepStrictEqual(plan.diagnostics, []);
    deepStrictEqual(playedNotes(plan).map(note => note.midi), [60, 62]);
    strictEqual(plan.durationSeconds, 1);
});

test("编译中断的诊断列表以原始诊断结尾", () => {
    const expectFailure = (run: () => unknown, warning: string, fatal: string) => {
        const error = expectCompileError(run, fatal);
        strictEqual(error.diagnostics.at(-1), error.cause);
        strictEqual(String(error), String(error.cause));
        strictEqual(JSON.parse(JSON.stringify(error)).diagnostics.at(-1).code, fatal);
        deepStrictEqual(error.diagnostics.map(item => item.code), [warning, fatal]);
    };
    expectFailure(() => lowerScore("@tmepo(1) 1 2 @meter() @key()"), "W_UNKNOWN_FUNCTION", "E_MISSING_REQUIRED_ARG");
    expectFailure(() => compileScore("@tmepo(1) @page(height=100px) 1 2"), "W_UNKNOWN_FUNCTION", "E_PAGE_OVERFLOW");
    const lowered = lowerScore("- 1").lowering;
    lowered.columns[1][0].emitPlayback = emitter => emitter.scaleFollowingBpm({}, 0);
    expectFailure(() => compilePlayback(lowered), "W_PLAYBACK_SUSTAIN_WITHOUT_TARGET", "E_PLAYBACK_BPM_SCALE");
});

test("同一语法问题可以先恢复再中断，诊断列表只属于本次编译", () => {
    const grammar = parseGrammar("@set(m={@div(1, bad)}) @m() @set(strict=true) @m()");
    const [problem] = analyzeScoreSyntax(grammar).diagnostics;
    const first = expectCompileError(() => lowerScore(grammar), "E_EXPR_SYNTAX");
    const second = expectCompileError(() => lowerScore(grammar, { variables: { strict: true } }), "E_EXPR_SYNTAX");
    strictEqual(first.cause, problem);
    strictEqual(second.cause, problem);
    deepStrictEqual(first.diagnostics, [problem, problem]);
    deepStrictEqual(second.diagnostics, [problem]);
});

test("高亮收集所有分支的警告，编译只报告实际使用的语法节点", () => {
    const grammar = parseGrammar('@if(@show, {V{"\\u12"}:\nN: 1}, {1})\n{2');
    const { diagnostics } = analyzeScoreSyntax(grammar);
    deepStrictEqual(diagnostics.map(d => d.code), ["W_STRING_INVALID_UNICODE_ESCAPE", "W_UNMATCHED_BRACE"]);
    deepStrictEqual(lowerScore(grammar, { variables: { show: true } }).diagnostics, diagnostics);
    deepStrictEqual(lowerScore(grammar, { variables: { show: false } }).diagnostics, [diagnostics[1]]);
});

test("lowerScore 保留原文偏移和解析诊断，并尊重替换的函数表", () => {
    const source = "% comment\n@note(1)";
    const result = lowerScore(source, { functions: [] });
    deepStrictEqual(result.lineStarts, [0, 10]);
    strictEqual(result.maskedSource, `${" ".repeat(10)}@note(1)`);
    deepStrictEqual(result.ast.sourceSpan, { start: 0, end: source.length });
    deepStrictEqual(result.diagnostics.map(item => item.code), ["W_UNKNOWN_FUNCTION"]);
    strictEqual(result.diagnostics, result.lowering.diagnostics);
});

test("compileScore forwards root variables without mutating the input", () => {
    const variables = { fontsize: 30, font: "Ordinary", numberfont: "Digits", strict: false, custom: "kept" };
    const original = { ...variables };
    const { layout } = compileScore('@text("hello") 1 @set(font="Changed", custom="updated")', { variables });
    const styles = commandsOfKind(layout, "text").map(command => command.style);
    assert(styles.some(style => style.fontFamily === "Ordinary"));
    assert(styles.some(style => style.fontFamily === "Digits" && style.fontSize === 30));
    deepStrictEqual(variables, original);
});

test("desugaring preserves wrappers, typed defaults and tie endpoints", () => {
    for (const source of [
        "N: @box({1 2}, padding=2px, stroke=2px, width=80px)",
        "N: @adjust({1 2}, dx=2px, dy=-1px, dl=1px, dr=2px, dt=1px, db=4px)",
        "N: @set(fontsize=30, text.size=0.5em) 1 2",
        "N: 1@a 1@b @tie(a,b,height=12px)",
        "N: 1 1 @tie(height=12px)",
        "@set(note.acc=#) 1",
    ]) {
        const before = compileValid(source);
        const after = compileValid(before.ast.toString(source));
        const notes = (result: typeof before) => notesOf(result.lowering).map(note => [note.midi, note.at.toString()]);
        assert(after.lowering.duration.equals(before.lowering.duration), source);
        deepStrictEqual(recordCommands(after.layout), recordCommands(before.layout), source);
        deepStrictEqual(notes(after), notes(before), source);
    }
});

test("多声部跨行乐谱的轨道、歌词与连音线", () => {
    const { layout, lowering } = compileScore(`@voices(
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
    const tracks = new Set(layout.hosts.map(host => host.node.track));
    strictEqual(layout.lineCount, 2);
    strictEqual(tracks.size, 4, "三个声部和一条临时 stack 轨");
    assert(!tracks.has(lowering.rootTrack));
    const commands = recordCommands(layout);
    assert(commands.some(command => command.kind === "text" && command.text === "春"));
    assert(commands.filter(command => command.kind === "path").length >= 2, "跨行连音线");
});

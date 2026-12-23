import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";

import { WarningDiagnostic } from "../src/diagnostic.js";
import { ASTBraceNode, ASTFunctionNode } from "../src/functions/ASTtypes.js";
import { sizeOf } from "../src/functions/temporal.js";
import { layoutDocument } from "../src/layout/engine.js";
import { LoweringContext } from "../src/lowering/loweringContext.js";
import { compilePlayback } from "../src/playback/compile.js";
import { compileScore } from "../src/pipeline.js";
import {
    assert, attachmentCommands, compileValid, expectCompileError, layoutContext,
    lower, nearly, playedNotes,
} from "./helpers.js";

function gliss(source: string, noPitch = false) {
    const compiled = compileScore(source);
    deepStrictEqual(compiled.diagnostics.map(item => item.code), noPitch ? ["W_GLISS_NO_PITCH"] : [], source);
    if (noPitch) {
        const warning = compiled.diagnostics[0];
        assert(warning instanceof WarningDiagnostic, "missing pitch must produce a warning");
        assert(source.slice(warning.span.start, warning.span.end).startsWith("@gliss("), "warning must point at gliss");
    }
    const attachment = compiled.layout.attachments.filter(item => item.kind === "gliss").at(-1)!;
    const path = attachmentCommands(attachment).find(command => command.kind === "path");
    assert(path?.kind === "path", "gliss must paint a path");
    const [start, end] = path.commands;
    assert(start.op === "M" && end.op === "L", "gliss must start with a straight shaft");
    return { ...compiled, attachment, path, start, end };
}

test("gliss draws upward, downward and unison arrows between explicit labels", () => {
    for (const [notes, direction] of [["1@a 5@b", -1], ["5@a 1@b", 1], ["1@a 1@b", 0]] as const) {
        const { layout, start, end, path } = gliss(`${notes} @gliss(a,b)`);
        const [from, to] = layout.hosts;
        assert(start.x > from.box.x + from.box.w, "shaft must clear the source");
        assert(end.x < to.box.x, "arrowhead must clear the target");
        strictEqual(Math.sign(end.y - start.y), direction);
        strictEqual(path.commands.map(command => command.op).join(","), "M,L,M,L,L");
        assert(end.x - start.x >= sizeOf(from.node) * 0.6, "reserve a readable horizontal shaft");
    }
});

test("gliss uses the selected dash, searches its preceding pitch and clears dots and accidentals", () => {
    const { layout, start, end } = gliss("5 -@a - #1@b @gliss(a,b)");
    const [, from, laterDash, to] = layout.hosts;
    assert(start.x > from.box.x + from.box.w && start.x < laterDash.box.x,
        "the selected dash, not the last dash, determines the visual start");
    assert(end.x < to.box.x && end.y > start.y, "preceding pitch determines slope while clearing accidentals");
    const dotted = gliss("1.@a 5@b @gliss(a,b)");
    assert(dotted.start.x > dotted.layout.hosts[0].box.x + dotted.layout.hosts[0].box.w,
        "source dots must remain before the shaft");
});

test("gliss orders positional endpoints by time regardless of argument order", () => {
    for (const source of [
        "1@a 5@b", "5@a 1@b", "1@a 1@b", "5 -@a - #1@b", "@up(1@a,3) 5@b", "5 @grace(-@a,1) 2@b",
        "@stack({1@a 0}, {0 5@b})", "@stack({0 5@b}, {1@a 0})",
        "5 @br() -@a 2@b", "1@a @br() 5@b", "1@a 2 @br() 3 5@b",
    ]) {
        const forward = gliss(`${source} @gliss(a,b)`);
        const reverse = gliss(`${source} @gliss(b,a)`);
        deepStrictEqual(attachmentCommands(reverse.attachment), attachmentCommands(forward.attachment));
        deepStrictEqual(reverse.layout.hosts.map(node => node.box), forward.layout.hosts.map(node => node.box));
    }
});

test("gliss crosses tracks in either vertical direction on the same score line, even without pitches", () => {
    for (const [source, noPitch] of [
        ["@stack({1@a 0}, {0 5@b}) @gliss(a,b)", false],
        ["@stack({0 5@b}, {1@a 0}) @gliss(a,b)", false],
        // 无音高时同轨会退化为水平，跨轨仍保留各自的实际轴线
        ["@stack({0@a 0}, {0 5@b}) @gliss(a,b)", true],
    ] as const) {
        const { layout, start, end, attachment } = gliss(source, noPitch);
        const [from, to] = layout.hosts.filter(({ node }) => node.ast instanceof ASTFunctionNode
            && (node.ast.label === "a" || node.ast.label === "b")).sort((a, b) => a.node.t.compare(b.node.t));
        assert(from.node.track !== to.node.track, "fixture must cross tracks");
        assert(nearly(start.y, from.box.y + from.box.visualAxis) && nearly(end.y, to.box.y + to.box.visualAxis),
            "cross-track endpoints use their actual axes");
        assert(attachment.regions[0].w > 0 && attachment.regions[0].h > 0, "cross-track bounds must be finite");
        assert(layout.bounds.h < 500, "cross-track occupancy must not repeatedly push tracks apart");
    }
});

test("gliss geometry scales with fontsize and does not accumulate spacing on relayout", () => {
    const [small, large] = [20, 40].map(size => gliss(`@set(fontsize=${size}) 1@a 5@b @gliss(a,b)`).path);
    assert(nearly(large.style!.strokeWidth!, small.style!.strokeWidth! * 2), "stroke scales with font size");
    for (const source of ["1@a 5@b @gliss(a,b)", "5 -@a 2@b @gliss(b,a)"]) {
        const lowered = lower(source);
        const first = layoutDocument(lowered, layoutContext);
        const expected = attachmentCommands(first.attachments[0]);
        const second = layoutDocument(lowered, layoutContext);
        deepStrictEqual(attachmentCommands(second.attachments[0]), expected);
    }
});

test("gliss plays discrete chromatic steps from the marked note or dash", () => {
    const notes = (text: string) => playedNotes(compilePlayback(lower(text)))
        .map(note => [note.midi, note.start.toString(), note.end.toString()]);
    const pitches = (text: string) => playedNotes(compilePlayback(lower(text))).map(n => n.midi);

    deepStrictEqual(notes("1@a 3@b @gliss(a,b)"), [
        [60, "0", "1/4"], [61, "1/4", "1/2"], [62, "1/2", "3/4"], [63, "3/4", "1"], [64, "1", "2"],
    ]);
    const source = "1 -@a 3@b";
    const expectedDash = [
        [60, "0", "5/4"], [61, "5/4", "3/2"], [62, "3/2", "7/4"], [63, "7/4", "2"], [64, "2", "3"],
    ];
    deepStrictEqual(notes(`${source} @gliss(a,b)`), expectedDash);
    deepStrictEqual(notes(`${source} @gliss(b,a)`), expectedDash);
    deepStrictEqual(pitches("3@a 1@b @gliss(a,b)"), [64, 63, 62, 61, 60]);
    deepStrictEqual(pitches("1@a @br() 3@b @gliss(a,b)"), [60, 61, 62, 63, 64]);
    deepStrictEqual(notes("1@a 1@b @gliss(a,b)"), notes("1 1"));
    deepStrictEqual(notes("0@a 5@b @gliss(a,b)"), notes("0 5"));
    deepStrictEqual(notes("9@a 5@b @gliss(a,b)"), notes("9 5"));
    deepStrictEqual(pitches("1@a 2@b @ottava(a,b,1) @gliss(a,b)"), [72, 73, 74]);
    deepStrictEqual(pitches("|: 1@a 2@b @gliss(a,b) :|"), [60, 61, 62, 60, 61, 62]);
    deepStrictEqual(pitches("1@a 3@b @gliss(a,b) @gliss(a,b)"), [60, 61, 62, 63, 64]);
    deepStrictEqual(pitches("1@a ^ $prall 3@b @gliss(a,b)"), [60, 62, 60, 61, 62, 63, 64]);
    // Both wrappers act on the second note. The slide subdivides its last tremolo attack
    deepStrictEqual(notes("@tremolo({1 2@a}, n=1) 3@b @gliss(a,b)"), [
        [60, "0", "1/2"], [62, "1/2", "1"], [60, "1", "3/2"],
        [62, "3/2", "7/4"], [63, "7/4", "2"], [64, "2", "3"],
    ]);
});

test("gliss requires two positional labels and does not accept named or extra options", () => {
    for (const args of ["", "a", "from=a,to=b", "a=b,b=a", "a,to=b"]) {
        expectCompileError(`1@a 5@b @gliss(${args})`, "E_MISSING_REQUIRED_ARG");
    }
    for (const [extra, code] of [["play=true", "W_UNKNOWN_ARG"], ["style=straight", "W_UNKNOWN_ARG"], ["a", "W_TOO_MANY_POS_ARGS"]]) {
        deepStrictEqual(compileScore(`1@a 5@b @gliss(a,b,${extra})`).diagnostics.map(item => item.code), [code]);
    }
});

test("gliss searches only the endpoint's track without interpreting composite types", () => {
    const composite = gliss("@grace(5,1) -@a 2@b @gliss(a,b)", true);
    assert(nearly(composite.end.y, composite.start.y), "a preceding composite without resolvedMidi is not unpacked");
    const dashHost = gliss("5 @grace(-@a,1) 2@b @gliss(a,b)");
    assert(dashHost.end.y > dashHost.start.y, "search can find pitch before an endpoint's layout host");
    gliss("@stack({5 -@a 0}, {1 0 2@b}) @gliss(a,b)");
    gliss("@stack({0 -@a 0}, {1 0 2@b}) @gliss(a,b)", true);
    gliss("@stack({-@a 0}, {1 0 2@b}) @gliss(a,b)", true);
});

test("gliss searches preceding columns across lines, zero-time markers and time gaps", () => {
    for (const source of [
        "5 @br() -@a 2@b @gliss(a,b)",
        "5 - @br() - -@a 2@b @gliss(a,b)",
        "5 | - -@a 2@b @gliss(a,b)",
        "@stack({5},{1 0}) -@a 2@b @gliss(a,b)",
    ]) {
        const result = gliss(source);
        assert(result.end.y > result.start.y, "preceding pitch is used even without continuous sustain");
    }
    const changedKey = gliss("5 @key(C5) -@a 2@b @gliss(a,b)");
    assert(changedKey.end.y < changedKey.start.y, "the preceding resolved pitch is not reinterpreted in the new key");
});

test("gliss accepts arbitrary graphical endpoints and falls back horizontally without comparable pitches", () => {
    for (const [endpoints, noPitch] of [
        ["0@a 5@b", true],
        ["9@a 5@b", true],
        ["8@a 5@b", true],
        ["1@a -@b", false],
        ["{1^3}@a 5@b", true],
        ["1@a {5^3}@b", false],
        ["@meter(4,4) @rest(1)@a | 5@b 0 0 0", true],
        ["@adjust({0@a},dy=5px) 5@b", true],
        // 增时线向前找不到音高，或被休止隔断
        ["-@a 5@b", true],
        ["0 -@a 5@b", true],
        ["5 0 -@a 2@b", true],
        ["-@a -@b", true],
    ] as const) {
        const result = gliss(`${endpoints} @gliss(a,b)`, noPitch);
        assert(nearly(result.end.y, result.start.y), `incomparable pitches must give a horizontal shaft: ${endpoints}`);
    }
});

test("gliss warns once per attachment, including repeated geometry measurement and layout", () => {
    const source = "-@a 5@b @gliss(a,b)";
    const result = gliss(source, true);
    layoutDocument(result.lowering, layoutContext);
    layoutDocument(result.lowering, layoutContext);
    strictEqual(result.diagnostics.length, 1);
    const doubled = compileScore(`${source} @gliss(b,a)`);
    deepStrictEqual(doubled.diagnostics.map(item => item.code), ["W_GLISS_NO_PITCH", "W_GLISS_NO_PITCH"]);
});

test("gliss supports folded note labels, beams, boxes and explicit adjustments", () => {
    gliss("@set(div.autobeam=false) 1/@a 5/@b @beam(a,b) @gliss(a,b)");
    const plain = gliss("1@a 5@b @gliss(a,b)");
    const shifted = gliss("@adjust({1@a},dx=3px,dy=5px) 5@b @gliss(a,b)");
    assert(nearly(shifted.start.x - plain.start.x, 3) && nearly(shifted.start.y - plain.start.y, 5),
        "arrow follows source dx/dy");
    const relationShift = gliss("1@a 5@b @adjust({@gliss(a,b)},dx=3px,dy=5px)");
    assert(nearly(relationShift.start.x - plain.start.x, 3) && nearly(relationShift.end.y - plain.end.y, 5),
        "arrow accepts attachment dx/dy");
    strictEqual(compileValid("@box({1@a 5@b @gliss(a,b)})").layout.attachments.length, 2);
});

test("gliss leaves readable space on compact pages without stacking duplicate reservations", () => {
    for (const width of [60, 80, 130]) {
        const source = `@page(width=${width}px,left=5px,right=5px,fillRatio=2) 1@a 5@b @gliss(a,b)`;
        const single = gliss(source);
        const repeated = gliss(`${source} @gliss(a,b)`);
        assert(single.end.x - single.start.x >= sizeOf(single.layout.hosts[0].node) * 0.6,
            "the shaft remains readable on a narrow page");
        deepStrictEqual(repeated.start, single.start);
        deepStrictEqual(repeated.end, single.end);
    }
});

test("gliss distributes reservation across staggered multi-voice columns", () => {
    for (const [plainSrc, glissSrc] of [
        ["N: 1 2 3/\nN: 4/ 5 6", "N: 1 2 3/\nN: 4/ 5@a 6@b @gliss(a,b)"],
        ["N: 1/ @slide(2/, side=pre) 3//\nN: 4// 5/ 6/", "N: 1/ @slide(2/, side=pre) 3//\nN: 4// 5/@a 6/@b @gliss(a,b)"],
        [
            "N: 1 2 3/\nN: 4/ 5\n@br()\nN: 1/ 2/ 3/\nN: 4 6",
            "N: 1 2 3/\nN: 4/ 5@a\n@br()\nN: 1/ 2/ 3/\nN: 4 6@b\n@gliss(a,b)",
        ],
    ] as const) {
        const plain = compileValid(plainSrc).layout.hosts;
        const withGliss = gliss(glissSrc);
        assert(withGliss.layout.hosts.every((obj, i) => nearly(obj.box.x, plain[i].box.x)),
            `sufficient natural multi-voice span must not shift notes in other voices: ${glissSrc}`);
    }

    const plainTight = compileValid("N: 1/ 2/ 3//\nN: 4// 5/ 6/").layout.hosts;
    const tight = gliss("N: 1/ 2/ 3//\nN: 4// 5/@a 6/@b @gliss(a,b)").layout.hosts;
    const anchorOf = (objs: typeof tight, time: string) => {
        const obj = objs.find(item => item.box.w > 0 && item.node.t.toString() === time)!;
        return obj.box.x + obj.box.anchor;
    };
    const ratioOf = (objs: typeof tight) =>
        (anchorOf(objs, "1/2") - anchorOf(objs, "1/4")) / (anchorOf(objs, "3/4") - anchorOf(objs, "1/2"));
    assert(nearly(ratioOf(tight), ratioOf(plainTight)),
        "when stretching across intermediate columns, both sides must preserve the multi-voice gap ratio");

    const compressed = gliss("@page(width=130px,left=5px,right=5px,fillRatio=2)\nN: 1 2 3/\nN: 4/ 5@a 6@b @gliss(a,b)");
    assert(compressed.end.x - compressed.start.x >= sizeOf(compressed.layout.hosts[0].node) * 0.6,
        "multi-voice gliss keeps a readable rigid lower bound under compression");
});

test("gliss splits across lines into two segments with matching slope and final arrowhead", () => {
    for (const source of ["1@a @br() 5@b @gliss(a,b)", "1@a 2 @br() 3 5@b @gliss(a,b)"]) {
        const { layout, attachment } = gliss(source);
        strictEqual(attachment.regions.length, 2);
        // 每行一段，箭头画在末段
        const paths = attachmentCommands(attachment).filter(command => command.kind === "path");
        deepStrictEqual(paths.map(path => path.kind === "path" && path.commands.map(command => command.op).join(",")), ["M,L", "M,L,M,L,L"]);
        const [start0, end0, start1, end1] = paths.flatMap(path => path.kind === "path" ? path.commands : []) as { op: "M" | "L"; x: number; y: number }[];
        const slope0 = (end0.y - start0.y) / (end0.x - start0.x);
        const slope1 = (end1.y - start1.y) / (end1.x - start1.x);
        assert(slope0 < 0 && nearly(slope0, slope1), "both segments share the same slope");
        const line0 = layout.hosts.find(host => layout.lineOf(host.node) === 0)!;
        const line1 = layout.hosts.find(host => layout.lineOf(host.node) === 1)!;
        assert(nearly(end0.y - (line0.box.y + line0.box.visualAxis), start1.y - (line1.box.y + line1.box.visualAxis)),
            "vertical offset is continuous across the line break");
    }

    const voices = gliss("1@a @br()\n@voices(@voice({5@b 6}, A), @voice({1 2}, B))\n@gliss(a,b)");
    const brace = voices.layout.attachments.find(item => item.layer === "background")!.regions[0];
    const closing = attachmentCommands(voices.attachment).filter(command => command.kind === "path").at(-1)!;
    assert(closing.kind === "path" && closing.commands[0].op === "M" && closing.commands[0].x >= brace.x + brace.w,
        "closing gliss segment starts after the voices brace");
});

test("gliss rejects simultaneous time and overlapping endpoints and warns on unresolved endpoints", () => {
    expectCompileError("1@a 5@b @gliss(a,a)", "E_GLISS_ORDER");
    expectCompileError("@stack(1@a,5@b) @gliss(a,b)", "E_GLISS_ORDER");
    expectCompileError("@grace(5,{1@a 3@b @gliss(a,b)})", "E_GLISS_ORDER");
    expectCompileError("@adjust({1@a},dx=1000px) 5@b @gliss(a,b)", "E_GLISS_SPACE");

    // 端点 AST 在本轮 lowering 未产生可见 Temporal 时，与其余关系函数一致：记录 W_UNRESOLVED_ENDPOINT 并忽略
    const glissOnly = compileScore("1@a 5@b @gliss(a,b)").ast.children!.slice(-1);
    const lowered = new LoweringContext().lowerDocument(new ASTBraceNode({ start: 0, end: 0 }, glissOnly));
    strictEqual(lowered.attachments.length, 0);
    deepStrictEqual(lowered.diagnostics.map(item => item.code), ["W_UNRESOLVED_ENDPOINT"]);
    assert(lowered.diagnostics[0] instanceof WarningDiagnostic, "unresolved endpoint must emit a warning");
});

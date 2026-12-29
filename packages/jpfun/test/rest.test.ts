import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";

import { MERGE_KEY_ANCHOR } from "../src/functions/temporal.js";
import type { DocumentLayoutResult } from "../src/layout/engine.js";
import type { HorizontalSolver } from "../src/layout/types.js";
import type { LoweringResult } from "../src/lowering/types.js";
import { compilePlayback } from "../src/playback/compile.js";
import { renderLayoutPagesToSvg } from "../src/render/svg.js";
import {
    assert, assertNear, commandsOfKind, compileValid, expectCompileError, firstRegion,
    layoutOf, lower, notesOf, playedNotes, proportionalSolver, recordCommands, regionsOf,
} from "./helpers.js";

const restHosts = [
    ["@rest(2)", "rest"],
    ["@up(@rest(2), @bar())", "up"],
    ['@down("停", {"(" @rest(2) ")"})', "down"],
] as const;
const restsOf = (result: LoweringResult) => result.columns.flat().filter(node => node.kind === "rest");
const hiddenBoundaries = (result: LoweringResult) => result.columns.flat()
    .filter(node => node.mergeKey === MERGE_KEY_ANCHOR && !node.visual)
    .map(node => node.t.toString());
const barPositions = (source: string | DocumentLayoutResult) => layoutOf(source).hosts
    .filter(host => host.node.mergeKey === MERGE_KEY_ANCHOR).map(host => host.box.x);

test("整小节休止默认一小节，显示小节数并保留完整静音时长", () => {
    expectCompileError("@rest(2)", "E_REST_METER");
    for (const [args, count] of [["", 1], ["3", 3]] as const) {
        const { lowering, layout } = compileValid(`@meter(4,4) | @rest(${args}) |`);
        const plan = compilePlayback(lowering);
        const duration = count * 4;
        deepStrictEqual(restsOf(lowering).map(node => [node.t.toString(), node.T.toString()]), [["0", String(duration)]]);
        assert(commandsOfKind(layout, "text").some(command => command.text === String(count)));
        assert(lowering.duration.equals(duration) && plan.performanceDuration.equals(duration));
        strictEqual(playedNotes(plan).length, 0);
    }
});

test("rest-only columns insert a shared pause before other voices' notes", () => {
    const expected = ["8", "9", "10", "11"];
    const noteStarts = (result: LoweringResult) => result.columns.flat()
        .filter(node => node.kind === "note").map(node => node.t.toString());
    for (const [content, kind] of restHosts) {
        const result = lower(`@meter(4,4)\nN: | ${content} |\nN: | 1 2 3 4 |`);
        const restColumn = result.columns.find(column => column.some(node => node.kind === kind))!;
        strictEqual(restColumn.length, 1, "rest hosts must never merge with other voices' notes");
        deepStrictEqual(noteStarts(result), expected, content);
        deepStrictEqual(notesOf(result).map(note => note.start.toString()), expected, content);
        assert(result.duration.equals(12), content);
        assert(result.diagnostics.some(diagnostic => diagnostic.code === "W_METER_MISMATCH"),
            "the last virtual measure includes following notes without a separating bar");
    }
    const chord = lower('@meter(4,4)\nN: | @up(@rest(2),1) |\nN: | 1234 |');
    deepStrictEqual(noteStarts(chord), expected);
});

test("simultaneous rests add their maximum duration once and emit boundaries once", () => {
    for (const [content, kind] of restHosts) {
        const { lowering } = compileValid(`@set(strict=true) @meter(4,4)\nN: | ${content} |\nN: | @rest(3) |`);
        const column = lowering.columns.find(column => column.some(node => node.kind === kind))!;
        assert(column.every(node => node.t.equals(0)), "members of one rest column must start together");
        deepStrictEqual(column.map(node => node.T.toString()), ["8", "12"], content);
        assert(lowering.duration.equals(12), content);
        deepStrictEqual(hiddenBoundaries(lowering), ["4", "8"], content);
    }
});

test("same-time meter precedes a rest column regardless of voice order", () => {
    for (const voices of [
        "N: | @rest(2) |\nN: | @meter(3,4) @rest(1) |",
        "N: | @meter(3,4) @rest(1) |\nN: | @rest(2) |",
        "N: | @meter(3,4) @rest() |\nN: | @key(C) @meter(3,4) $p @rest(2) |",
    ]) {
        const { lowering } = compileValid(`@meter(4,4)\n${voices}`);
        assert(lowering.duration.equals(6), voices);
        deepStrictEqual(restsOf(lowering).map(node => node.T.toString()).sort(), ["3", "6"], voices);
    }
});

test("serial rests freeze onset meters and preserve exact fractional durations", () => {
    const result = compileValid("@meter(4,4) | @rest(2) | @meter(3,4) @rest(2) |").lowering;
    deepStrictEqual(restsOf(result).map(node => [node.t.toString(), node.T.toString()]), [["0", "8"], ["8", "6"]]);
    assert(result.duration.equals(14), "serial offsets must accumulate");
    const fractional = compileValid("@meter(5,6) | @rest(3) |").lowering;
    assert(fractional.duration.equals(10), "fractional measures must remain exact");
    deepStrictEqual(hiddenBoundaries(fractional), ["10/3", "20/3"]);
});

test("invisible boundaries preserve strict first and last measure validation", () => {
    const prefix = "@set(strict=true) @meter(4,4)";
    for (const content of ["1 @rest(2)", "@rest(2) 1234", "@rest(1) 1"]) {
        const { span } = expectCompileError(`${prefix} | ${content} |`, "E_METER_MISMATCH").cause;
        assert(span.start <= span.end, content);
    }
    compileValid(`${prefix} @rest(3)`);
    compileValid(`${prefix} 1 | @rest(2) |`);
});

test("plain and folded rests respect tempo and repeats without duplicate spans", () => {
    for (const [content] of restHosts) {
        const compiled = compileValid(`@tempo(60) @meter(4,4) |: ${content} :|`);
        const playback = compilePlayback(compiled.lowering);
        strictEqual(playedNotes(playback).length, 0, content);
        assert(playback.performanceDuration.equals(16), `${content}: the whole rest must repeat`);
        assertNear(playback.durationSeconds, 16, content);
    }
});

test("rest has fixed minimum graphical width, size-based anchor, thick bar and right clearance", () => {
    for (const size of [16, 32]) {
        const layout = layoutOf(`@meter(4,4) | @rest(3,width=80px,size=${size}px) |`);
        const { box } = layout.hosts.find(host => host.node.kind === "rest")!;
        strictEqual(box.anchor, size * 0.4);
        const commands = recordCommands(layout);
        const rects = commands.filter(command => command.kind === "rect")
            .filter(command => command.x >= box.x - 1e-6 && command.x + command.w <= box.x + box.w);
        strictEqual(rects.length, 3);
        const [bar, left, right] = rects;
        assertNear(bar.h, size * 0.24);
        assertNear(left.w, size * 0.12);
        const number = commands.filter(command => command.kind === "text").find(command => command.text === "3")!;
        assertNear(bar.y - number.y, size * 0.255);
        assertNear(left.x, box.x);
        const paintedRight = right.x + right.w;
        assert(paintedRight - box.x >= 80 - 1e-6, "width must reserve at least the requested graphical width");
        assertNear(box.x + box.w - paintedRight, size * 0.25);
        const [svg] = renderLayoutPagesToSvg(layout);
        assert(!svg.includes("NaN") && !svg.includes("Infinity") && svg.includes(">3</text>"), "SVG must draw one finite rest");
    }
});

test("rest keeps compact symmetric bar gaps and rejects invalid arguments or sustain", () => {
    for (const fillRatio of [0, 2]) {
        const layout = layoutOf(`@page(fillRatio=${fillRatio}) @meter(2,4) | @rest(20,width=80px,size=16px) |`);
        const { box } = layout.hosts.find(host => host.node.kind === "rest")!;
        const [left, right] = layout.hosts.filter(host => host.node.kind === "bar").map(host => host.box);
        assertNear(box.x - (left.x + left.w), 4, `fillRatio=${fillRatio}`);
        assertNear(right.x - (box.x + box.w - 16 * 0.25), 4, `fillRatio=${fillRatio}`);
    }

    for (const count of ["0", "-1", "1.5", "9007199254740992"]) {
        expectCompileError(`@meter(4,4) @rest(${count})`, "E_REST_COUNT");
    }
    expectCompileError("@meter(4,4) @rest(2,size=0px)", "E_REST_SIZE");
    expectCompileError("@meter(4,4) | @rest(2) | -", "E_REST_SUSTAIN");
    expectCompileError("@meter(4,4) | @rest(2) | @up(-,1)", "E_REST_SUSTAIN");
    expectCompileError("@meter(4,4) | @rest() | @up(@rest(), -) |", "E_REST_SUSTAIN");
    compileValid("@meter(2,4) | @rest(2) | @up(1,-) 2 |");
});

test("labeled rests preserve volta layout and composite wrappers propagate timing", () => {
    const compiled = compileValid(`@meter(4,4) |: 1234 | @rest(4)@a :| 5671 | @volta(a,a,1)`);
    const playback = compilePlayback(compiled.lowering);
    assert(playback.performanceDuration.equals(28), "rest must play only on the first pass");
    assert(commandsOfKind(compiled.layout, "text").some(command => command.text === "1."));

    for (const content of [
        '@up(@rest(2), @text(X))',
        '@up(@bar(), @rest(2))',
        '@grace(@rest(2), {1 2}, side=pre)',
        '@arp(@up(@rest(2), @text(X)))',
        '@up(@arp({@rest(2)^|}), 1)',
    ]) {
        const res = compileValid(`@set(strict=true) @meter(4,4) | ${content} | 1234 |`);
        assert(res.lowering.duration.equals(12), content);
        expectCompileError(`@set(strict=true) @meter(4,4) | 1 ${content} |`, "E_METER_MISMATCH");
        expectCompileError(`@meter(4,4) | ${content} | @up(-,1)`, "E_REST_SUSTAIN");
    }

    const chord = notesOf("@meter(4,4) @up(@rest(2), 1) 2");
    deepStrictEqual(chord.map(note => [note.start.toString(), note.end.toString()]), [["0", "8"], ["8", "9"]]);
    const secondary = lower("@meter(4,4) @up(1, @rest(2), @bar()) -");
    assert(secondary.columns.flat().find(node => node.kind === "up")!.T.equals(1) && secondary.duration.equals(2),
        "a non-host rest must not take over the fold's rhythm");
});

test("紧排的休止被休止上的长房子撑开，短标签不改变间距", () => {
    deepStrictEqual(barPositions("@meter(4,4) | @rest(1)@a | @volta(a,a,1) 1 2 3 4"), barPositions("@meter(4,4) | @rest(1) | 1 2 3 4"));
    for (const source of [
        "@meter(4,4) @box({| @rest(1)@a | @volta(a,a,1,2,3,4,5,6)},padding=5px) 1 2 3 4",
        "@meter(4,4) | @rest(1)@a | @rest(1)@b | @volta(a,b,1,2,3,4,5,6,7,8,9,10,11) 1 2 3 4",
    ]) {
        const layout = layoutOf(source);
        const after = layout.hosts.find(host => host.node.kind === "note")!.box;
        for (const { x, w } of [firstRegion(layout, "volta"), ...regionsOf(layout, "box")]) {
            assert(x + w <= after.x + 1e-6, `${source}: ${x + w} ${after.x}`);
        }
    }
});

test("紧排的间距由框架按自然物理距离锁定，求解算法只决定自由列", () => {
    const span = (solver?: HorizontalSolver) => {
        const bars = barPositions(compileValid("@meter(2,4) | @rest(20,width=80px) |", { solver }).layout);
        return bars.at(-1)! - bars.at(-2)!;
    };
    assertNear(span(proportionalSolver), span());
    compileValid("@meter(2,4) @box({1 | @rest(20,width=80px) | 2},padding=0px,stroke=0px,width=300px) 3", { solver: proportionalSolver });
});

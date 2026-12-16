import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";

import { ASTFunctionNode } from "../src/functions/ASTtypes.js";
import { MERGE_KEY_ANCHOR, type TemporalNodeBase } from "../src/functions/temporal.js";
import type { HorizontalSolver } from "../src/layout/types.js";
import { compilePlayback } from "../src/playback/compile.js";
import { renderLayoutPagesToSvg } from "../src/render/svg.js";
import {
    assert, compileValid, expectCompileError,
    layoutOf, lower, nearly, playedNotes, recordCommands,
} from "./helpers.js";

function named(node: TemporalNodeBase, name: string) {
    return node.ast instanceof ASTFunctionNode && node.ast.callName === name;
}

test("rest 保留完整休止时长且不产生可播放音符", () => {
    const compiled = compileValid("@meter(4,4) | @rest(3) |");
    const rests = compiled.lowering.columns.flat().filter(node => named(node, "rest"));
    strictEqual(rests.length, 1);
    assert(rests[0].t.equals(0) && rests[0].T.equals(12), "rest must retain one full-duration event");
    assert(compiled.lowering.duration.equals(12), "EOF must include the whole rest");
    const playback = compilePlayback(compiled.lowering);
    strictEqual(playedNotes(playback).length, 0);
    assert(playback.performanceDuration.equals(12), "hidden boundaries must not truncate silent playback");
});

test("default rest shows 1 and needs an explicit onset meter", () => {
    const compiled = compileValid("@meter(4,4) | @rest() |");
    assert(compiled.lowering.duration.equals(4), "default count must be one");
    assert(recordCommands(compiled.layout).some(command => command.kind === "text" && command.text === "1"),
        "single-measure rest must display 1");
    expectCompileError("@rest(2)", "E_REST_METER");
});

test("rest-only columns insert a shared pause before other voices' notes", () => {
    for (const [content, hostName] of [["@rest(2)", "rest"], ["@up(@rest(2), @text(X))", "up"]]) {
        const result = lower(`@meter(4,4)\nN: | ${content} |\nN: | 1 2 3 4 |`);
        const restColumn = result.columns.find(column => column.some(node => named(node, hostName)))!;
        strictEqual(restColumn.length, 1, "rest hosts must never merge with other voices' notes");
        const notes = result.columns.flat().filter(node => named(node, "note"));
        deepStrictEqual(notes.map(node => node.t.toString()), ["8", "9", "10", "11"]);
        assert(result.duration.equals(12), "shared pause must push subsequent music and the final endpoint");
        deepStrictEqual(playedNotes(compilePlayback(result)).map(note => note.start.toString()), ["8", "9", "10", "11"]);
        assert(result.diagnostics.some(diagnostic => diagnostic.code === "W_METER_MISMATCH"),
            "the last virtual measure includes following notes without a separating bar");
    }
    const chord = lower('@meter(4,4)\nN: | @up(@rest(2),1) |\nN: | 1234 |');
    deepStrictEqual(chord.columns.flat().filter(node => named(node, "note")).map(node => node.t.toString()), ["8", "9", "10", "11"]);
});

test("simultaneous rests add their maximum duration once and emit boundaries once", () => {
    for (const [content, hostName] of [["@rest(2)", "rest"], ["@up(@rest(2), @text(X))", "up"]]) {
        const compiled = compileValid(`@set(strict=true) @meter(4,4)\nN: | ${content} |\nN: | @rest(3) |`);
        const column = compiled.lowering.columns.find(column => column.some(node => named(node, hostName)))!;
        strictEqual(column.length, 2);
        assert(column.every(node => node.t.equals(0)), "members of one rest column must start together");
        deepStrictEqual(column.map(node => node.T.toString()), ["8", "12"]);
        assert(compiled.lowering.duration.equals(12), "durations must not be summed across voices");
        deepStrictEqual(compiled.lowering.columns.flat().filter(node => node.mergeKey === MERGE_KEY_ANCHOR && !node.visual)
            .map(node => node.t.toString()), ["4", "8"]);
    }
});

test("same-time meter precedes a rest column regardless of voice order", () => {
    for (const voices of [
        "N: | @rest(2) |\nN: | @meter(3,4) @rest(1) |",
        "N: | @meter(3,4) @rest(1) |\nN: | @rest(2) |",
    ]) {
        const compiled = compileValid(`@meter(4,4)\n${voices}`);
        assert(compiled.lowering.duration.equals(6), "all rests must use the actual onset meter");
        deepStrictEqual(compiled.lowering.columns.flat().filter(node => named(node, "rest"))
            .map(node => node.T.toString()).sort(), ["3", "6"]);
    }
});

test("serial rests freeze onset meters and preserve exact fractional durations", () => {
    const result = compileValid("@meter(4,4) | @rest(2) | @meter(3,4) @rest(2) |").lowering;
    deepStrictEqual(result.columns.flat().filter(node => named(node, "rest")).map(node => [node.t.toString(), node.T.toString()]),
        [["0", "8"], ["8", "6"]]);
    assert(result.duration.equals(14), "serial offsets must accumulate");
    const fractional = compileValid("@meter(5,6) | @rest(3) |").lowering;
    assert(fractional.duration.equals(10), "fractional measures must remain exact");
    deepStrictEqual(fractional.columns.flat().filter(node => node.mergeKey === MERGE_KEY_ANCHOR && !node.visual)
        .map(node => node.t.toString()), ["10/3", "20/3"]);
});

test("invisible boundaries preserve strict first and last measure validation", () => {
    for (const source of [
        "@set(strict=true) @meter(4,4) | 1 @rest(2) |",
        "@set(strict=true) @meter(4,4) | @rest(2) 1234 |",
        "@set(strict=true) @meter(4,4) | @rest(1) 1 |",
    ]) {
        const diagnostic = expectCompileError(source, "E_METER_MISMATCH");
        assert(diagnostic.span.start <= diagnostic.span.end, "virtual boundary diagnostics must have a valid source range");
    }
    compileValid("@set(strict=true) @meter(4,4) @rest(3)");
    compileValid("@set(strict=true) @meter(4,4) 1 | @rest(2) |");
});

test("plain and folded rests respect tempo and repeats without duplicate spans", () => {
    for (const content of ["@rest(2)", "@up(@rest(2), @text(X))"]) {
        const compiled = compileValid(`@tempo(60) @meter(4,4) |: ${content} :|`);
        const playback = compilePlayback(compiled.lowering);
        strictEqual(playedNotes(playback).length, 0, content);
        assert(playback.performanceDuration.equals(16), `${content}: the whole rest must repeat`);
        assert(nearly(playback.durationSeconds, 16), `${content}: tempo must apply to the whole silent interval`);
    }
});

test("rest has fixed minimum graphical width, size-based anchor, thick bar and right clearance", () => {
    for (const size of [16, 32]) {
        const layout = layoutOf(`@meter(4,4) | @rest(3,width=80px,size=${size}px) |`);
        const rest = layout.hosts.find(host => named(host.node, "rest"))!;
        strictEqual(rest.box.anchor, size * 0.4);
        const commands = recordCommands(layout);
        const rects = commands.filter(command => command.kind === "rect")
            .filter(command => command.x >= rest.box.x - 1e-6 && command.x + command.w <= rest.box.x + rest.box.w);
        strictEqual(rects.length, 3);
        const [bar, left, right] = rects;
        assert(nearly(bar.h, size * 0.24) && nearly(left.w, size * 0.12), "horizontal stroke must be twice the caps");
        const number = commands.filter(command => command.kind === "text").find(command => command.text === "3")!;
        assert(nearly(bar.y - number.y, size * 0.255), "the number must sit close to the horizontal stroke at every size");
        assert(nearly(left.x, rest.box.x), "painted left edge must match the box left edge");
        const paintedRight = right.x + right.w;
        assert(paintedRight - rest.box.x >= 80 - 1e-6, "width must reserve at least the requested graphical width");
        assert(nearly(rest.box.x + rest.box.w - paintedRight, size * 0.25), "right gap must be reserved in the ordinary box");
        const [svg] = renderLayoutPagesToSvg(layout);
        assert(!svg.includes("NaN") && !svg.includes("Infinity") && svg.includes(">3</text>"), "SVG must draw one finite rest");
    }
});

test("rest keeps compact symmetric bar gaps and rejects invalid arguments or sustain", () => {
    for (const fillRatio of [0, 2]) {
        const layout = layoutOf(`@page(fillRatio=${fillRatio}) @meter(2,4) | @rest(20,width=80px,size=16px) |`);
        const rest = layout.hosts.find(host => named(host.node, "rest"))!;
        const bars = layout.hosts.filter(host => named(host.node, "bar"));
        const leftGap = rest.box.x - (bars[0].box.x + bars[0].box.w);
        const rightGap = bars[1].box.x - (rest.box.x + rest.box.w - 16 * 0.25);
        assert(nearly(leftGap, 4) && nearly(rightGap, 4), `fillRatio=${fillRatio}`);
    }

    for (const count of ["0", "-1", "1.5", "9007199254740992"]) {
        expectCompileError(`@meter(4,4) @rest(${count})`, "E_REST_COUNT");
    }
    expectCompileError("@meter(4,4) @rest(2,size=0px)", "E_REST_SIZE");
    expectCompileError("@meter(4,4) | @rest(2) | -", "E_REST_SUSTAIN");
    expectCompileError("@meter(4,4) | @rest(2) | @up(-,1)", "E_REST_SUSTAIN");
    compileValid("@meter(2,4) | @rest(2) | @up(1,-) 2 |");
});

test("labeled rests preserve volta layout and composite wrappers propagate timing", () => {
    const compiled = compileValid(`@meter(4,4) |: 1234 | @rest(4)@a :| 5671 | @volta(a,a,1)`);
    const playback = compilePlayback(compiled.lowering);
    assert(playback.performanceDuration.equals(28), "rest must play only on the first pass");
    assert(recordCommands(compiled.layout).some(command => command.kind === "text" && command.text === "1."),
        "volta must retain its visible rest endpoint");

    for (const content of [
        '@up(@rest(2), @text(X))',
        '@grace(@rest(2), {1 2}, side=pre)',
        '@arp(@up(@rest(2), @text(X)))',
    ]) {
        const res = compileValid(`@set(strict=true) @meter(4,4) | ${content} | 1234 |`);
        assert(res.lowering.duration.equals(12), content);
        expectCompileError(`@set(strict=true) @meter(4,4) | 1 ${content} |`, "E_METER_MISMATCH");
        expectCompileError(`@meter(4,4) | ${content} | @up(-,1)`, "E_REST_SUSTAIN");
    }

    const chord = lower("@meter(4,4) @up(@rest(2), 1) 2");
    deepStrictEqual(playedNotes(compilePlayback(chord)).map(note => [note.start.toString(), note.end.toString()]), [["0", "8"], ["8", "9"]]);
    const secondary = lower("@meter(4,4) @up(1, @rest(2)) -");
    assert(secondary.columns.flat().find(node => named(node, "up"))!.T.equals(1) && secondary.duration.equals(2),
        "a non-host rest must not take over the fold's rhythm");
});

test("紧排的休止被休止上的长房子撑开，短标签不改变间距", () => {
    const bars = (source: string) => layoutOf(source).hosts.filter(host => host.node.mergeKey === MERGE_KEY_ANCHOR).map(host => host.box.x);
    deepStrictEqual(bars("@meter(4,4) | @rest(1)@a | @volta(a,a,1) 1 2 3 4"), bars("@meter(4,4) | @rest(1) | 1 2 3 4"));
    for (const source of [
        "@meter(4,4) @box({| @rest(1)@a | @volta(a,a,1,2,3,4,5,6)},padding=5px) 1 2 3 4",
        "@meter(4,4) | @rest(1)@a | @rest(1)@b | @volta(a,b,1,2,3,4,5,6,7,8,9,10,11) 1 2 3 4",
    ]) {
        const layout = layoutOf(source);
        const house = layout.attachments.find(item => item.kind === "volta")!.regions[0];
        const [frame] = layout.attachments.find(item => item.kind === "box")?.regions ?? [];
        const after = layout.hosts.find(host => host.node.kind === "note")!.box;
        assert(house.x + house.w <= after.x + 1e-6, `${source}: ${house.x + house.w} ${after.x}`);
        if (frame) assert(frame.x + frame.w <= after.x + 1e-6, `${source}: ${frame.x + frame.w} ${after.x}`);
    }
});

test("紧排的间距由框架按自然物理距离锁定，求解算法只决定自由列", () => {
    // 按时值等比排列的算法：若把紧排段交给它，二十小节的休止会被拉开
    const proportional: HorizontalSolver = (columns, rows, X) => {
        for (let c = 0; c < columns.length; c++) {
            let x = c > 0 ? X[c - 1] + (columns[c][0].time.t.toNumber() - columns[c - 1][0].time.t.toNumber()) * 24 : 0;
            for (let r = 0; r < rows; r++) x = Math.max(x, c > 0 ? X[c - 1] + columns[c - 1][r].WR + columns[c][r].WL : columns[c][r].WL);
            X[c] = x;
        }
        return true;
    };
    const span = (solver?: HorizontalSolver) => {
        const bars = compileValid("@meter(2,4) | @rest(20,width=80px) |", { solver }).layout.hosts
            .filter(host => host.node.mergeKey === MERGE_KEY_ANCHOR).map(host => host.box.x);
        return bars[bars.length - 1] - bars[bars.length - 2];
    };
    assert(nearly(span(proportional), span()), `${span(proportional)} ${span()}`);
    compileValid("@meter(2,4) @box({1 | @rest(20,width=80px) | 2},padding=0px,stroke=0px,width=300px) 3", { solver: proportional });
});

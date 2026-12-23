import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";

import { ASTFunctionNode, type SourceSpan } from "../src/functions/ASTtypes.js";
import { defaultFunctions } from "../src/functions/default.js";
import { compileScore, lowerScore } from "../src/pipeline.js";
import { compilePlayback } from "../src/playback/compile.js";
import {
    assert,
    attachmentCommands,
    expectCompileError,
    expectLoweringError,
    layoutOf,
    lower,
    nearly,
    playbackOf,
    playedNotes,
    playWithStateEdit,
} from "./helpers.js";
import { sizeOf, TemporalNodeBase } from "../src/functions/temporal.js";

function velocities(source: string, track?: number) {
    const notes = playedNotes(playbackOf(source));
    const selected = track === undefined ? notes : notes.filter(note => note.track === track);
    return selected.map(note => note.velocity);
}

function expectVelocities(cases: readonly (readonly [string, string])[]) {
    for (const [source, expected] of cases) strictEqual(velocities(source).join(" "), expected, source);
}

function hairpin(source: string) {
    const layout = layoutOf(source);
    const attachment = layout.attachments.find(item => item.sourceSpan?.start === source.indexOf("@dyn"));
    assert(attachment, "@dyn must produce a layout attachment");
    return { layout, attachment, lines: attachmentCommands(attachment).filter(command => command.kind === "line") };
}

test("dyn 按记谱时间线性变化，下一次显式写入结束渐变或保持", () => expectVelocities([
    ["1@a ^ $p 2 3 4@b 5 @dyn(a,b,24)", "49 57 65 73 73"],
    ["1@a ^ $p 2 3@b @dyn(b,a,24)", "49 61 73"],
    ["1@a ^ $f 2 3@b 4 @dyn(a,b,-24)", "96 84 72 72"],
    ["1@a 2@b @dyn(a,b,100)", "80 127"],
    ["1@a 2@b @dyn(a,b,-100)", "80 1"],
    ["1@a ^ $p 2 3 ^ $f 4@b 5 6 ^ $p @dyn(a,b,24)", "49 57 96 96 96 49"],
    ["1@a ^ $p 2 3 ^ $p 4@b 5 @dyn(a,b,24)", "49 57 49 49 49"],
    ["1@a ^ $p 2 ^ $accent 3 4@b 5 @dyn(a,b,24)", "49 77 65 73 73"],
    ["1@a ^ $p 2 3 ^ $f 4@b 5@c 6 @dyn(a,b,24) @dyn(b,c,-10)", "49 57 96 96 86 86"],
    ["1@a ^ $p 2 3 ^ $f 4@b ^ $p 5 @dyn(a,b,24)", "49 57 96 49 49"],
    ["1@a ^ $p 2 3@b 4 5 ^ $f @dyn(a,b,24)", "49 61 73 73 96"],
]));

test("dyn 的保持在下一个力度记号处结束，终点记号作为渐变目标", () => expectVelocities([
    // 同值重写也结束保持
    ["1@a ^ $p 2 3 4@b @dyn(a,b,32) | 5 ^ $p 6", "49 60 70 81 49 49"],
    // $p ^ 5 的 5 先于宿主记号取样，只有后面的 6 使用新力度
    ["1@a ^ $p 2 3 4@b @dyn(a,b,32) | $p ^ 5 6", "49 60 70 81 81 49"],
    ["1@a ^ $p 2 3 4@b ^ $f 5 @dyn(a,b,48)", "49 65 80 96 96"],
    ["1@a ^ $p 2 3 $f 4@b 5 @dyn(a,b,48)", "49 65 80 96 96"],
    // 目标渐变从此前保持后的实际力度出发
    ["1@a ^ $p 2@b 3@c 4 5@d ^ $p @dyn(a,b,32) @dyn(c,d,-32)", "49 81 81 65 49"],
    ["1@a ^ $p 2@b 3@c 4 5@d ^ $p @dyn(c,d,-32) @dyn(a,b,32)", "49 81 81 65 49"],
    // 起点取限幅后的可听力度
    ["1@a ^ $f 2@b 3@c 4 5@d ^ $p @dyn(a,b,80) @dyn(c,d,-40)", "96 127 127 88 49"],
    // 同刻多个记号以实际生效的为目标
    ["1@a ^ $p 2 3 4@b ^ $f ^ $p 5 @dyn(a,b,48)", "49 65 80 96 96"],
    // 后倚音里的 $mf 实际晚于 $f，无论两个成员按哪种顺序书写都以 80 为目标
    ["1@a ^ $p 2 @up({3 ^ $f}, @grace(5,{$mf 6},side=post))@b 7 @dyn(a,b,20)", "49 65 49 96 80 80"],
    ["1@a ^ $p 2 @up(@grace(5,{$mf 6},side=post), {3 ^ $f})@b 7 @dyn(a,b,20)", "49 65 96 96 80 80"],
    ["1@a 2@b @dyn(a,b,0.4999999)", "80 80"],
]));

test("dyn 的终点补差只计算一次，增时线前的音符细分不改变原来的起音力度", () => expectVelocities([
    ["1@a ^ $p 2 3 4@d ^ $f 5 @dyn(a,d,30) @dyn(a,d,30)", "49 65 80 96 96"],
    ["1@a ^ $p 2@b 3 4@d ^ $f 5 @dyn(b,d,20) @dyn(a,d,30)", "49 65 80 96 96"],
    // 终点前普通渐变已贡献 20，目标渐变再补 96 − 49 − 20 = 27
    ["1@a ^ $p 2@b 3 -@d 4@e ^ $f 5 @dyn(a,e,30) @dyn(b,d,20)", "49 56 73 96 96"],
    ["1@a ^ $p 2@b 3/ 3/ -@d 4@e ^ $f 5 @dyn(b,d,20) @dyn(a,e,30)", "49 56 73 81 96 96"],
    ["1@a ^ $p 2@b 3 4@d ^ $f 5@e @dyn(a,d,30) @dyn(b,e,30)", "49 58 77 96 96"],
]));

test("onPlaybackState 只执行一次，读到本刻渐变，写入后立即接管", () => {
    function check(source: string, atEdit: number, expected: number[]) {
        const { notes } = playWithStateEdit(source, {
            hold(state) {
                deepStrictEqual(state.velocity, atEdit, source);
                state.velocity = state.velocity;
            },
            boost(state) {
                deepStrictEqual(state.velocity, atEdit, source);
                state.velocity += 10;
            },
        });
        deepStrictEqual(notes.map(note => note.velocity), expected, source);
    }
    check("1@a ^ $p 2 3 ^ $hold 4@b 5 @dyn(a,b,24)", 65, [49, 57, 65, 65, 65]);
    check("1@a ^ $p 2 3 ^ $boost 4@b 5 @dyn(a,b,24)", 65, [49, 57, 75, 75, 75]);
    // 同刻起步的新渐变从插件刚写入的值开始。后续独立起点也应保留
    check("1@a ^ $p 2 3@c ^ $boost 4@b 5@d @dyn(a,b,24) @dyn(c,d,-10)", 65, [49, 57, 75, 70, 65]);
    check("1@a ^ $p 2 3 ^ $hold 4@b 5@c 6@d @dyn(b,d,-10) @dyn(a,c,32)", 65, [49, 57, 65, 65, 60, 55]);
    check("1@a ^ $mf 2 ^ $hold 3@b 4 5@d ^ $f @dyn(a,d,30) @dyn(b,d,10)", 84, [80, 84, 84, 90, 96]);
    // 固定终点可预知，插件读取的是线性插值，取整只在音符起音时发生
    check("1@a ^ $p 2 3 ^ $boost 4 5@b ^ $mf @dyn(a,b,24)", 64.5, [49, 57, 75, 75, 80]);
    check("1@a ^ $p 2 3 4@b ^ $boost 5 @dyn(a,b,24)", 73, [49, 57, 65, 83, 83]);
    check("@meter(4,4) 1@a ^ $p 2 @rest(1) 3 ^ $boost 4@b @dyn(a,b,28)", 73, [49, 53, 83, 83]);
    check("1>2@a ^ $boost 3 4@b 5 @dyn(a,b,24)", 80, [80, 90, 102, 114, 114]);
});

test("dyn 按固化后的最终时间判断端点", () => {
    strictEqual(velocities(`@meter(4,4) @rest(1)@a 1@b @dyn(a,b,20) 2`).join(" "), "100 100");
});

test("dyn 以增时线为端点，延续的音符保持起音力度", () => {
    for (const endpoints of ["a,b", "b,a"]) {
        const source = `1@a ^ $p 2 -@b 3 4 ^ $f @dyn(${endpoints},24)`;
        const notes = playedNotes(compilePlayback(lower(source)));
        assert(notes.map(note => note.velocity).join(" ") === "49 61 73 96",
            "a dash endpoint must retain the ramp until the next original velocity change");
        assert(notes[1].duration.equals(2), "the sustained note must keep its own onset velocity and duration");
        const { layout, lines } = hairpin(source);
        const end = layout.hosts.find(({ node }) => node.ast.sourceSpan.start === source.indexOf("-@b"))!;
        assert(nearly(lines[0].x2, end.box.x + end.box.w),
            "the visual endpoint must remain on the labeled dash");
    }
    expectVelocities([
        ["1@a ^ $p 2 ^ $f -@b 3 4 ^ $p @dyn(a,b,24)", "49 96 96 49"],
        ["1@a ^ $p 2 - ^ $mf 3@b 4 @dyn(a,b,24)", "49 57 80 80"],
        [`1 ^ $p -@a 2 -@b 3 @dyn(a,b,24)`, "49 61 73"],
    ]);
});

test("dyn 的增时线端点不借用其他声部的力度", () => {
    const source = `@stack({1@a ^ $p 2 -@b 3 4 ^ $f}, {5 ^ $f 6 7 1 2}) @dyn(a,b,24)`;
    const lowering = lower(source);
    const track = lowering.columns.flat().find(node => node.ast.sourceSpan.start === source.indexOf("-@b"))!.track;
    const plan = compilePlayback(lowering);
    const trackIndex = plan.tracks.indexOf(track);
    const notes = playedNotes(plan);
    assert(notes.filter(note => note.track === trackIndex).map(note => note.velocity).join(" ") === "49 61 73 96",
        "the endpoint baseline must come from its own track");
    assert(notes.filter(note => note.track !== trackIndex).every(note => note.velocity === 96),
        "other tracks must remain unchanged");
});

test("新轨继承分叉时的实际力度，后续独立取样", () => {
    const source = "1@a ^ $p 2 @stack({3 4@b}, {5 6}) @dyn(a,b,24)";
    deepStrictEqual(velocities(source, 0), [49, 57, 65, 73]);
    deepStrictEqual(velocities(source, 1), [65, 65]);
    const branched = "1@a ^ $p 2@b @stack({3 4 5}, {5@c 6 7@d ^ $f}) @dyn(a,b,24) @dyn(c,d,11)";
    deepStrictEqual(velocities(branched, 1), [73, 85, 96]);
    for (const mark of ["", "@tempo(120)", "@program(12)"]) {
        const score = `1@a ^ $p 2 @stack({3 ^ $f 4@b}, {${mark} 5 6}) @dyn(a,b,24)`;
        deepStrictEqual(velocities(score, 1), [65, 65], "主轨分叉后的力度写入只作用于主轨");
    }
});

test("dyn 在首音前的休止期间从本轨当前力度起步", () => {
    for (const [rests, expected] of [
        ["0@a | 0@b", 104],
        ["@rest(1)@a | @rest(1)@b", 104],
        ["$p @rest(1)@a | @rest(1)@b", 73],
    ] as const) {
        const plan = playbackOf(`@meter(1,4) | ${rests} | 1 | @dyn(b,a,24)`);
        deepStrictEqual(plan.diagnostics, []);
        deepStrictEqual(playedNotes(plan).map(note => note.velocity), [expected]);
    }
});

test("dyn 的渐变作用于读取本轨力度的自定义发音节点", () => {
    class Tone extends ASTFunctionNode {
        static override def = { name: "tone", description: "", details: "", args: [] };
        constructor(span: SourceSpan) { super(span, null); }
        override labelable() { return this; }
        override loweringEnter() {
            const node = new TemporalNodeBase();
            node.T.set(1);
            node.prepareLayout = () => {};
            node.emitPlayback = emitter => emitter.note({
                start: emitter.start, end: emitter.end, midi: 60, velocity: emitter.stateAt().velocity,
            });
            return [node];
        }
    }
    const { lowering } = lowerScore("@tone()@a @tone() @tone()@b @dyn(a,b,24)", {
        functions: [...defaultFunctions, Tone],
    });
    const plan = compilePlayback(lowering);
    deepStrictEqual(plan.diagnostics, []);
    deepStrictEqual(playedNotes(plan).map(note => note.velocity), [80, 92, 104]);
});

test("孤立增时线保留自身警告和渐变图形，渐变只影响本轨后续起音", () => {
    for (const [content, expected] of [
        ["-@a -@b", []],
        ["@stack({-@a -@b 1}, {5 6 7})", [[1, 80], [1, 80], [0, 104], [1, 80]]],
    ] as const) {
        const source = `${content} @dyn(a,b,24)`;
        const result = compileScore(source);
        const plan = compilePlayback(result.lowering);
        deepStrictEqual(result.diagnostics, []);
        deepStrictEqual(plan.diagnostics.map(item => item.code), [
            "W_PLAYBACK_SUSTAIN_WITHOUT_TARGET", "W_PLAYBACK_SUSTAIN_WITHOUT_TARGET",
        ]);
        const attachment = result.layout.attachments.find(item => item.sourceSpan?.start === source.indexOf("@dyn"))!;
        assert(attachmentCommands(attachment).filter(command => command.kind === "line").length === 2,
            "the dynamic marking must still be drawn");
        deepStrictEqual(playedNotes(plan).map(note => [note.track, note.velocity]), expected);
    }
    deepStrictEqual(velocities("-@a -@b ^ $f 1 @dyn(a,b,20)"), [96]);
});

test("dyn 覆盖折叠的和弦与倚音成员", () => {
    const chord = playedNotes(compilePlayback(lower(`1@a ^ 3 2 4@b ^ 6 @dyn(a,b,20)`)));
    for (const [start, velocity] of [[0, 80], [1, 90], [2, 100]]) {
        assert(chord.filter(note => note.start.equals(start)).every(note => note.velocity === velocity),
            `all chord members at ${start} must receive the same delta`);
    }

    const grace = playedNotes(compilePlayback(lower(`2>1@a 3 4@b @dyn(a,b,20)`)));
    assert(grace.filter(note => note.start.compare(1) < 0).every(note => note.velocity === 80)
        && grace.at(-1)?.velocity === 100, "grace and host members projected to the start must receive zero delta");
    // 同一宿主中，写入前后的倚音和正文按固化顺序分别取样
    expectVelocities([
        ["1@a {2 $p}>3@b 4 5 ^ $f @dyn(a,b,20)", "80 80 49 49 96"],
        ["1@a ^ $p 2 {3 $f}>4 5@b 6 @dyn(a,b,24)", "49 57 65 96 96 96"],
        // 同一记谱位置的改写按成员顺序生效，新渐变从最后一次改写后的值起步
        ["1>2@a ^ $p 3 4@b 5 @dyn(a,b,24)", "80 49 61 73 73"],
        ["1@a ^ $p 2 {3 $f}>4@b 5 6@c @dyn(a,b,24) @dyn(b,c,-20)", "49 73 49 96 86 76"],
        // 后倚音末尾的零时值记号与下一拍同时，但属于前一个宿主
        ["@grace(2,{1 $p},side=post)@a 3 4@b 5 @dyn(a,b,24)", "80 80 61 73 73"],
    ]);
});

test("dyn 在反复中重放同一曲线，多条声明按加法组合", () => expectVelocities([
    [`|: 1@a ^ $p 2 3@b :| @dyn(a,b,24)`, "49 61 73 49 61 73"],
    ["1@a ^ $p 2@b 3 4@c 5@d @dyn(a,c,30) @dyn(b,d,-15)", "49 59 64 69 64"],
    ["1@a ^ $p 2@b 3 4@c 5@d @dyn(b,d,-15) @dyn(a,c,30)", "49 59 64 69 64"],
    ["1@a ^ $p 2@b 3 ^ $p 4@c 5@d @dyn(a,c,30) @dyn(b,d,-15)", "49 59 49 49 49"],
    // 相反的两段渐变组合回原力度，且与声明顺序无关
    [`1@a 2@b 3@c 4 @dyn(a,b,20) @dyn(b,c,-20)`, "80 100 80 80"],
    [`1@a 2@b 3@c 4 @dyn(b,c,-20) @dyn(a,b,20)`, "80 100 80 80"],
]));

test("dyn 校验增量、音轨和时间跨度", () => {
    expectCompileError(`1@a 2@b @dyn(a,b,0)`, "E_DYN_INVALID_DELTA");
    expectLoweringError(`@stack({1@a 2}, {3@b 4}) @dyn(a,b,20)`, "E_DYN_CROSS_TRACK");
    expectLoweringError(`1@a ^ 3@b @dyn(a,b,20)`, "E_DYN_ZERO_SPAN");

    const clamped = compileScore(`1@a ^ $p 2 3@b @dyn(a,b,200)`);
    assert(clamped.diagnostics.some(item => item.code === "W_DYN_DELTA_CLAMPED"),
        "a finite delta outside the velocity range must be clamped with a warning");
    assert(playedNotes(compilePlayback(clamped.lowering))[1].velocity === 113,
        "the clamped delta must be used for interpolation");
});

test("dyn 的闭区间包含端点上的力度记号", () => {
    const clearance = (source: string) => {
        const { layout, attachment } = hairpin(source);
        const middle = layout.hosts.find(({ node }) => node.ast.sourceSpan.start === source.indexOf("2"));
        assert(middle, "the middle note must be visible");
        const region = attachment.regions[0];
        return middle.box.y - (region.y + region.h);
    };

    const plain = clearance(`1@a 2 3 4@b @dyn(a,b,24)`);
    const marked = clearance(`1@a ^ $p 2 3 4@b ^ $f @dyn(a,b,24)`);
    assert(marked > plain + 1, "p/f on endpoint columns must raise a closed-range hairpin");
});

test("dyn 避让中间高对象和先注册的 attachment", () => {
    const raisedSource = `1@a 2 ^ @tempo(120) 3@b @dyn(a,b,20)`;
    const raised = hairpin(raisedSource);
    const tempo = raised.layout.hosts.find(({ node }) => node.ast.sourceSpan.start === raisedSource.indexOf("2 ^"));
    assert(tempo, "the middle folded host must exist");
    assert(raised.attachment.regions[0].y + raised.attachment.regions[0].h <= tempo.box.y + 1e-6,
        "the hairpin must stay above a tall object in its closed interval");

    const nested = layoutOf(`@tuplet({1/@a 2/ 3/@b},2) @dyn(a,b,20)`);
    const [tuplet, dyn] = nested.attachments.map(item => item.regions[0]);
    assert(dyn.y + dyn.h <= tuplet.y + 1e-6,
        "a later dyn must clear an earlier overlapping tuplet");

    const stacked = layoutOf(`1@a 2@b @dyn(a,b,20) @dyn(a,b,30)`);
    const [inner, outer] = stacked.attachments;
    assert(inner.regions.length === 1 && attachmentCommands(inner).filter(command => command.kind === "line").length === 2,
        "a two-note dynamic range must draw one complete hairpin");
    assert(outer.regions[0].y + outer.regions[0].h <= inner.regions[0].y + 1e-6,
        "a later hairpin must be placed outside an earlier hairpin");
});

test("dyn 使用最终端点位置并跨行连续绘制", () => {
    const moved = hairpin(`@adjust({1@a}, dx=300px) 2 3@b @dyn(a,b,20)`);
    assert(moved.attachment.regions.length > 0 && moved.attachment.regions.every(region => region.w >= 0),
        "adjusted endpoints must not produce negative regions");
    assert(nearly(moved.lines[0].y1, moved.lines[1].y1)
        && Math.abs(moved.lines[0].y2 - moved.lines[1].y2) > 1,
    "a crescendo tip must remain attached to the start endpoint after its x position crosses the end");

    const source = `1@a 2 @br() 3 4@b @dyn(a,b,20)`;
    const split = hairpin(source);
    assert(split.attachment.regions.length === 2 && split.lines.length === 4,
        "a two-line ramp must produce two regions and two strokes per segment");
    const firstOpen = Math.abs(split.lines[0].y2 - split.lines[1].y2);
    const secondOpen = Math.abs(split.lines[2].y1 - split.lines[3].y1);
    assert(nearly(firstOpen, secondOpen), "the aperture must remain continuous across a line break");
    const page = split.layout.pages[0].bounds;
    assert(split.attachment.regions.every(region => region.x > page.x
        && region.x + region.w < page.x + page.w),
    "broken hairpins must stop at content edges instead of page edges");

    const middle = hairpin(`1@a @br() 2 3 @br() 4@b @dyn(a,b,20)`);
    const middleHosts = middle.layout.hosts.filter(host => middle.layout.lineOf(host.node) === 1);
    const middleEntry = middleHosts.find(host => !host.node.T.isZero());
    const middleRight = Math.max(...middleHosts.map(host => host.box.x + host.box.w));
    assert(middleEntry && nearly(middle.lines[2].x1, middleEntry.box.x - sizeOf(middleEntry.node) / 4)
        && nearly(middle.lines[2].x2, middleRight),
    "a middle segment may extend a quarter size left of its first timed host");
    // 中间行不锚定在任何节点上，平移其中的音符不带动它
    deepStrictEqual(hairpin(`1@a @br() @adjust({2}, dx=200px) 3 @br() 4@b @dyn(a,b,20)`).lines, middle.lines);

    const blank = hairpin(`1@a @br() @br() 2@b @dyn(a,b,20)`);
    assert(blank.attachment.regions.length === 2,
        "a hairpin must not invent a segment on an empty middle line");

    const voicesSource = `@stack({1@a @br() @text(Prefix) 2@b}, {3 4 @br() 5}) @dyn(a,b,20)`;
    const voices = hairpin(voicesSource);
    const endHost = voices.layout.hosts.find(host =>
        host.node.ast.sourceSpan.start === voicesSource.indexOf("2@b"));
    assert(endHost, "the end host must exist on the continued track");
    const firstTimedHost = voices.layout.hosts.find(host =>
        voices.layout.lineOf(host.node) === 1 && host.node.track === endHost.node.track && !host.node.T.isZero());
    const firstLineRight = Math.max(...voices.layout.hosts
        .filter(host => voices.layout.lineOf(host.node) === 0)
        .map(host => host.box.x + host.box.w));
    assert(firstTimedHost && nearly(voices.lines[0].x2, firstLineRight)
        && nearly(voices.lines[2].x1, firstTimedHost.box.x - sizeOf(firstTimedHost.node) / 4),
    "a broken hairpin must end at the system's visual right edge and resume a quarter size before the track's first timed host");
});

test("dyn 绘制单行楔形并申报上方占用", () => {
    const source = `1@a 2 3@b @dyn(a,b,20)`;
    const { layout, attachment, lines } = hairpin(source);
    const { hosts } = layout;
    assert(lines.length === 2 && nearly(lines[0].y1, lines[1].y1) && lines[1].y2 - lines[0].y2 > 0,
        "a crescendo must open from a closed tip with two strokes");
    assert(nearly(lines[0].x1, hosts[0].box.x)
        && nearly(lines[0].x2, hosts.at(-1)!.box.x + hosts.at(-1)!.box.w),
    "a hairpin must span the complete boxes of both endpoint hosts");
    assert(attachment.regions[0].y + attachment.regions[0].h < Math.min(...hosts.map(host => host.box.y)),
        "the hairpin must reserve space above the numbered notes");
});

import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";

import { Fraction } from "../src/fraction.js";
import { ASTNodeBase } from "../src/functions/ASTtypes.js";
import { layoutDocument } from "../src/layout/engine.js";
import { Track } from "../src/lowering/track.js";
import {
    anchorX, assert, assertNear, createLowering, expectDiagnostic, layoutContext, layoutOf, lower, parse,
    pitchesOf, playbackOf, playWithStateEdit,
} from "./helpers.js";

test("dot 与 div 的嵌套顺序不影响时值和计数", () => {
    for (const [source, numerator, denominator, div, dot] of [
        ["@div(@dot(1, 1), 2)", 3, 8, 2, 1],
        ["@dot(@div(1, 2), 1)", 3, 8, 2, 1],
        ["@div(@div(1, 1), 2)", 1, 8, 3, undefined],
        ["@dot(@dot(1, 1), 1)", 7, 4, undefined, 2],
        ["@dot(@div(@dot(@div(A2, 1), 2), 3), 1)", 15, 128, 4, 3],
    ] as const) {
        const temporal = lower(source).columns[0][0];
        assert(temporal.T.equals(numerator, denominator), `merged modifier duration: ${source}`);
        assert(temporal.addon?.["@div"] === div && temporal.addon?.["@dot"] === dot,
            `merged modifier counts: ${source}`);
    }
});

test("锚点等其他分支排完后才会合，列时间保持单调", () => {
    const columnTimes = (source: string) => lower(source).columns.map(column => column.t.toString());
    // 无锚点的分支排在小节线之前，小节线及其后的事件推到它结束之后
    deepStrictEqual(columnTimes("@stack({1 2 | 3 4}, {5 - - -})"), ["0", "1", "2", "3", "4", "4", "5"]);
    // 已越过最后一个锚点的分支同样如此
    deepStrictEqual(columnTimes("@stack({1 | 2 3 4 5}, {1 | 2 | 3})"), ["0", "1", "1", "2", "3", "4", "5", "5"]);
    // 都有锚点时仍会合：较早到达的分支整体后移
    deepStrictEqual(columnTimes("@stack({1 | 2}, {1 2 | 3})"), ["0", "1", "2", "2"]);
    // 内层并行的会合时刻向外传递，外层按它对齐
    deepStrictEqual(columnTimes("@stack({{1 2 | 3} & {5 - - -} 6}, {1 2 | 3 4 5 6})"),
        ["0", "1", "2", "3", "4", "4", "5", "6", "7"]);
});

test("带时值的锚点列作为分支结尾时，后续锚点也要等它结束", () => {
    const context = createLowering();
    const first = new Track();
    context.useTemporalObserver(() => ({
        onTemporal(node) { if (node.track === first) node.T.set(1); },
    }));
    const columns = context.trackedEvents(parse("| & {1 | | 2}"), new Fraction(), first);
    deepStrictEqual(columns.map(column => column.t.toString()), ["0", "1", "2", "2"]);
});

test("修饰作用域在推进时间前逐个更新事件", () => {
    const { columns: [[chord], [note]], duration } = lower(`@div({@up(@div(1,1),3) 2},1)`);
    assert(chord.T.equals(1, 4) && chord.addon?.["@div"] === 2,
        "an outer div must extend the count already applied inside up");
    assert(note.t.equals(1, 4) && note.T.equals(1, 2)
        && note.addon?.["@div"] === 1 && duration.equals(3, 4),
        "one group must keep independent modifier history for each event");
});

test("缺省合列键按创建顺序独占 [0, 1) 内的位置", () => {
    const keys = lower("@head()").columns.map(column => column.mergeKey);
    assert(keys.length > 1 && keys.every(key => key >= 0 && key < 1));
    for (let i = 1; i < keys.length; i++) assert(keys[i] > keys[i - 1]);
});

test("同类记号按列对齐，单轨多出的文字不占其他声部的音符列", () => {
    const { columns } = lower(`N: @program(40) "Solo" $p @tempo(90) @key(C) @meter(1,4) 1
N: @program(41) $f @tempo(90) @key(C) @meter(1,4) 2
N: 3`);
    deepStrictEqual(columns.map(c => c.map(n => n.kind)), [
        ["voice", "voice", "voice"], ["program", "program"], ["text"], ["symbol", "symbol"],
        ["tempo", "tempo"], ["key", "key"], ["meter", "meter"], ["note", "note", "note"],
    ]);
});

test("不同声部同刻的回跳只执行一次，同轨连写仍逐个执行", () => {
    const expected = [60, 64, 60, 64, 62, 65];
    deepStrictEqual(pitchesOf("@stack({1 $dc 2}, {3 $p $dc 4})"), expected);
    deepStrictEqual(pitchesOf("N: 1 $dc 2\nN: 3 4_$dc"), expected);
    deepStrictEqual(pitchesOf("N: 1 $ds 2\nN: 3 4^$ds"), expected);
    deepStrictEqual(pitchesOf("1 $dc $dc 2"), [60, 60, 60, 62]);
});

test("同刻先处理音色，再合并换行，声部名和谱头随正文进入新行", () => {
    const layout = layoutOf("@stack({1 @br() @voice(2,A)}, {3 @program(40) @br() 4}, {5 @voice(6,B)})");
    deepStrictEqual(layout.hosts.filter(h => h.node.kind === "voice").map(h => layout.lineOf(h.node)), [1, 1]);
    strictEqual(layoutOf('@stack({1 @br() 2}, {3 @head(center="A") 4})').lineCount, 2);
});

test("单轨的速度标记排在两轨的拍号和音符前", () => {
    const [tempo, meter1, meter2, note1, note2] = layoutOf("@stack({@tempo(120) @meter(1,4) 1}, {@meter(1,4) 3})").hosts;
    assert(tempo.box.x < meter1.box.x && meter1.box.x < note1.box.x);
    assertNear(anchorX(meter1), anchorX(meter2));
    assertNear(anchorX(note1), anchorX(note2));
});

const curves = '1@a ^ $p 2 3 ^ $edit 4 5@b 6 @dyn(a,b,32) @tempoCurve(a,b,"",-40)';

test("onPlaybackState 读取渐变中的力度，加 10 后只截断力度曲线", () => {
    const { notes } = playWithStateEdit(curves, state => {
        deepStrictEqual(state.velocity, 65);
        state.velocity += 10;
    });
    deepStrictEqual(notes.map(note => [note.velocity, note.bpm]), [
        [49, 120], [57, 110], [75, 100], [75, 90], [75, 80], [75, 80],
    ]);
});

test("onPlaybackState 写回瞬时 BPM 只截断速度曲线", () => {
    const { notes } = playWithStateEdit(curves, state => {
        deepStrictEqual(state.bpm, 100);
        state.bpm = state.bpm;
    });
    deepStrictEqual(notes.map(note => [note.velocity, note.bpm]), [
        [49, 120], [57, 110], [65, 100], [73, 100], [81, 100], [81, 100],
    ]);
});

test("状态回调读取的斜率已计入区间内的整小节休止", () => {
    const source = '@meter(2,4) 1@a $edit 2 | @rest(2) | 3@b 4 | @tempoCurve(b,a,"",-60)';
    playWithStateEdit(source, state => {
        deepStrictEqual(state.time, new Fraction(1));
        deepStrictEqual(state.bpm, 110);
    });
});

test("子轨继承分叉处的力度和音色，主轨同拍改写仅影响自身，子轨改速影响全谱", () => {
    const source = "@program(10) 1@a ^ $p 2 @stack({@program(20) 3 ^ $f 4@b}, {5 ^ $edit 6}) 7 @dyn(a,b,24)";
    const { notes, programs } = playWithStateEdit(source, state => {
        deepStrictEqual([state.velocity, state.program], [65, 10]);
        const current = state.stateAt(state.time, state.track);
        deepStrictEqual([current.velocity, current.program], [state.velocity, state.program]);
        state.bpm = 90;
    });
    deepStrictEqual(notes.map(note => [note.track, note.velocity, note.bpm]), [
        [0, 49, 120], [0, 57, 120], [0, 96, 90], [1, 65, 90], [0, 96, 90], [1, 65, 90], [0, 96, 90],
    ]);
    deepStrictEqual(programs.map(event => [event.track, event.program]), [[0, 10], [0, 20], [1, 10]]);
});

test("stateAt 预写的力度与音色分别受后续同属性写入截断", () => {
    for (const [third, velocities, expectedPrograms] of [
        ["3 ^ $f", [80, 80, 96, 96], [[0, 0], [3, 40]]],
        ["@program(10) 3", [80, 80, 80, 75], [[0, 0], [2, 10]]],
    ] as const) {
        const { notes, programs } = playWithStateEdit(`1 2 ^ $edit ${third} 4`, state => {
            const future = state.stateAt(state.time.clone().add(2));
            future.velocity = 75;
            future.program = 40;
            deepStrictEqual([state.velocity, state.program, future.velocity, future.program], [80, 0, 75, 40]);
        });
        deepStrictEqual(notes.map(note => note.velocity), velocities);
        deepStrictEqual(programs.map(event => [event.at.toNumber(), event.program]), expectedPrograms);
    }
});

test("后倚音的 stateAt 从借时起点生效，已过去的位置只读", () => {
    const lowering = lower("1<{$f 2} 3");
    const { score } = playbackOf(lowering);
    const start = new Fraction(7, 8);
    deepStrictEqual(score.stateAt(new Fraction()).velocity, 80);
    const snapshot = score.stateAt(start, lowering.rootTrack);
    deepStrictEqual(snapshot.velocity, 96);
    Reflect.set(snapshot, "velocity", 70);
    deepStrictEqual(score.stateAt(start).velocity, 96, "修改快照不能回写谱面状态");

    playWithStateEdit("1<{$edit 2} 3", state => {
        deepStrictEqual(state.time, start);
        const past = state.stateAt(new Fraction(), state.track);
        expectDiagnostic(() => { past.bpm = 100; }, "E_STATE_TIME");
        expectDiagnostic(() => { past.velocity = 70; }, "E_STATE_TIME");
        expectDiagnostic(() => { past.program = 40; }, "E_STATE_TIME");
    });
});

test("长音内预写的音色和拍号在两次访问中都按原位置生效", () => {
    const source = "@program(10) @program(20) @meter(2,4) |: 1 ^ $edit - :| 2 3";
    const { plan, programs } = playWithStateEdit(source, state => {
        const future = state.stateAt(new Fraction(1, 2));
        future.program = 40;
        future.timeSignature = { numerator: 3, denominator: 4 };
    });
    deepStrictEqual(programs.map(event => [event.at.toNumber(), event.program]), [[0, 20], [0.5, 40], [2, 20], [2.5, 40]]);
    const meters = plan.events.filter(event => event.kind === "time-signature");
    deepStrictEqual(meters.map(event => [event.at.toNumber(), event.numerator]), [[0, 2], [0.5, 3], [2, 2], [2.5, 3]]);
});

test("分叉前预写子轨只修改指定属性，全谱时钟由各声部共享", () => {
    const source = "@program(10) 1 ^ $edit @program(20) 2 @stack({3 4},{5 6})";
    const { notes, programs } = playWithStateEdit(source, state => {
        state.bpm = q => ({ seconds: q + q * q, bpm: 60 / (1 + 2 * q) });
        const child = state.track.groups[0].members[0];
        const time = new Fraction(3);
        const future = state.stateAt(time, child);
        time.add(1);
        future.velocity = 90;
        future.program = 42;
        future.bpm = 100;
        const main = state.stateAt(new Fraction(3));
        deepStrictEqual([main.bpm, main.velocity, main.program], [100, 80, 10]);
    });
    deepStrictEqual(notes.map(n => [n.track, n.bpm, n.velocity]), [
        [0, 60, 80], [0, 20, 80], [0, 12, 80], [1, 12, 80], [0, 100, 80], [1, 100, 90],
    ]);
    deepStrictEqual(programs.map(event => [event.track, event.program]), [[0, 10], [0, 20], [1, 20], [1, 42]]);
});

test("关系语法糖只吞并左侧的一个操作数", () => {
    const hosts = layoutOf(`1/ 2/ 3 4 | 5 & 6 1 2`).hosts;
    strictEqual(hosts.length, 9);
    assert(hosts[5].node.track !== hosts[6].node.track, "the & sugar must still create a branch lane");
    strictEqual(layoutOf(`1/ 2/ 3 4 | 5 ^ 6 1 2`).hosts.length, 8);
});

test("重复 lowering 同一棵 AST 不会残留上一轮的事件", () => {
    const repeatAst = parse(`@div({1 2}, 1)`);
    for (let i = 0; i < 2; i++) {
        const layout = layoutDocument(createLowering().lowerDocument(repeatAst), layoutContext);
        strictEqual(layout.hosts.length, 2);
        strictEqual(layout.attachments.length, 1);
    }
});

test("复用 LoweringContext 时每轮重新收集实际 Track 与诊断信息", () => {
    const context = createLowering();
    const first = context.lowerDocument(parse(`@adjust(@set(div.autobeam=false), dy=-4px) 1`));
    const second = context.lowerDocument(parse(`2`));

    assert(first.tracks.length === 1 && second.tracks.length === 1,
        "each lowering run must collect its own used tracks");
    assert(first.tracks[0] !== second.tracks[0],
        "a reused context must not retain the previous run's track registration");
    assert(first.diagnostics.length === 1 && second.diagnostics.length === 0,
        "a reused context must not carry diagnostics into the next lowering run");
});

test("deferFinalize executes in explicit order and resets on context reuse", () => {
    const calls: string[] = [];
    const firstAttachment = { sourceSpan: { start: 0, end: 1 } };
    const secondAttachment = { sourceSpan: { start: 1, end: 2 } };
    const context = createLowering();
    const ast = parse("1");
    const enter = ast.loweringEnter.bind(ast);
    ast.loweringEnter = (ctx, track) => {
        ctx.deferFinalize(() => calls.push("finalize:second"), 10);
        ctx.deferFinalize(result => {
            calls.push("finalize:consumer");
            deepStrictEqual(result.attachments, [firstAttachment, secondAttachment]);
        }, 0);
        ctx.deferFinalize(result => {
            calls.push("augment:first");
            result.attachments.push(firstAttachment);
        }, -5);
        ctx.deferFinalize(result => {
            calls.push("augment:second");
            result.attachments.push(secondAttachment);
        }, -5);
        return enter(ctx, track);
    };
    const result = context.lowerDocument(ast);
    deepStrictEqual(calls, [
        "augment:first", "augment:second",
        "finalize:consumer", "finalize:second",
    ]);
    assert(result.duration.equals(1), "postprocessing must not advance the time cursor");

    calls.length = 0;
    context.lowerDocument(parse("1"));
    deepStrictEqual(calls, []);
});

test("lowering groups observe inside out and resume after isolation", () => {
    const context = createLowering();
    const outer = new ASTNodeBase({ start: 0, end: 3 });
    const inner = new ASTNodeBase({ start: 0, end: 3 });
    const [leafAttachment, innerAttachment, outerAttachment] = [1, 2, 3].map(end => ({ sourceSpan: { start: 0, end } }));
    const calls: string[] = [];
    context.beginLoweringGroup(outer, {
        onTemporal(node) {
            calls.push("outer:temporal");
            assert(node.T.equals(1, 2), "outer observers must see inner modifications");
        },
        onAttachment(attachment) { calls.push(`outer:attachment:${attachment.sourceSpan!.end}`); },
    });
    context.beginLoweringGroup(inner, {
        onTemporal(node) {
            calls.push("inner:temporal");
            assert(context.getTemporalNodes(node.ast).includes(node), "events must be indexed before observers run");
            node.T.divPow2(1);
        },
        onAttachment(attachment) { calls.push(`inner:attachment:${attachment.sourceSpan!.end}`); },
    });
    const track = new Track();
    context.isolateFromLoweringGroups(() => {
        const isolated = context.trackedEvents(parse("3"), new Fraction(), track);
        assert(isolated[0][0].T.equals(1), "isolated events must not receive outer modifiers");
        context.addAttachment(leafAttachment);
    });
    deepStrictEqual(calls, []);

    const cursor = new Fraction();
    const columns = context.trackedEvents(parse("1 2"), cursor, track);
    assert(columns[1][0].t.equals(1, 2) && cursor.equals(1), "modified durations must drive cursor advancement");
    context.addAttachment(leafAttachment);
    context.endLoweringGroup(inner);
    context.addAttachment(innerAttachment);
    context.endLoweringGroup(outer);
    context.addAttachment(outerAttachment);
    deepStrictEqual(calls, [
        "inner:temporal", "outer:temporal", "inner:temporal", "outer:temporal",
        "inner:attachment:1", "outer:attachment:1", "outer:attachment:2",
    ]);
});

test("同 laneKey 的分组扩充成员时沿用创建时的分部归属", () => {
    const host = new Track();
    const measure = () => [];
    const group = host.group({ laneKey: "lane", samePart: true, measure }, 1);
    assert(host.group({ laneKey: "lane", measure }, 2) === group, "相同 laneKey 必须复用同一分组");
    assert(group.members.length === 2 && group.members.every(member => member.part === host.part && member.voiceRoot === member),
        "后扩充的成员必须与首批一样留在宿主分部、各成声部");
    const [a, b] = group.members;
    const priv = new Track(a);
    assert(host.within(host) && a.within(host) && priv.within(host) && priv.within(a), "within 含自身、分组分支与未入组私有子轨");
    assert(!host.within(a) && !a.within(b) && !a.within(new Track()), "反向、兄弟与异根轨不在子树内");
});

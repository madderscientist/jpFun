import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert/strict";

import { compilePlayback } from "../src/playback/compile.js";
import {
    performanceTimeToScoreTime,
    performanceTimeToSeconds,
    scoreTimeToSeconds,
    secondsToPerformanceTime,
    secondsToScoreTime,
} from "../src/playback/time.js";
import {
    assert, assertNear, expectDiagnostic, expectLoweringError, expectTempos, lower, nearly, notesOf,
    playbackOf, playedNotes,
} from "./helpers.js";

test("playback 从已固化 lowering 生成音符与速度计划", () => {
    const plan = playbackOf(`@tempo(90) @1(D4) 1 0 8 9`);
    const notes = playedNotes(plan);

    strictEqual(notes.length, 2, "休止符和占位符不发声，节拍记号应发打击音");
    const [note] = notes;
    strictEqual(note.midi, 62, "D4 调性的简谱 1");
    assert(note.start.equals(0) && note.duration.equals(1), "无演奏变换时演奏时间应等于乐谱时间");
    deepStrictEqual([note.velocity, note.track, note.bpm], [80, 0, 90]);

    deepStrictEqual(plan.tempoMap, [{ performance: 0, seconds: 0, bpm: 90 }], "起始定速应覆盖默认 120 BPM");
    assert(plan.performanceDuration.equals(4), "静音事件仍应推进整篇时间");
    assertNear(plan.durationSeconds, 8 / 3);
    assertNear(scoreTimeToSeconds(plan, 2), 4 / 3, "谱面位置应可换算为秒数，供点击谱面起播");
});

test("跨节点的变速、力度和移调随附件一起移除", () => {
    const score = lower(`1@a 2 3@b 4@c
        @tempoCurve(a,b,"",-20) @tempoCurve(b,c,"rit.",-10)
        @dyn(a,b,20) @dyn(b,c,10) @ottava(a,b) @ottava(b,c)`);
    const notes = () => notesOf(score).map(({ bpm, velocity, midi }) => [bpm, velocity, midi]);
    deepStrictEqual(notes(), [[120, 80, 72], [110, 90, 74], [100, 100, 88], [90, 110, 77]]);
    score.attachments.length = 0;
    deepStrictEqual(notes(), [[120, 80, 60], [120, 80, 62], [120, 80, 64], [120, 80, 65]]);
});

test("9/X 发布固定打击音并自然支持增时线", () => {
    for (const source of ["9- - 1", "X - - 1", "@note(X) - - 1"]) {
        const plan = playbackOf(source);
        const starts = plan.events.filter(event => event.kind === "note-on");
        const notes = playedNotes(plan);
        assert(starts.length === 2 && starts[0].percussion === true && starts[0].midi === 37,
            `${source} 应以固定打击键 37 起音`);
        assert(!("percussion" in starts[1]) && starts[0].track === starts[1].track,
            "普通音的对象形状与原声部归属应保持不变");
        assert(notes[0].duration.equals(3) && notes[1].start.equals(3),
            "两条增时线应延长 NoteOff，而不增加打击起音或移动后继音");
        deepStrictEqual(plan.diagnostics, [], source);
    }
    const silence = playbackOf("0 Z 8");
    assert(playedNotes(silence).length === 0 && silence.tracks.length === 0,
        "休止符和占位符必须保持静音");
    const repeated = playbackOf("|: 9 - :|");
    assert(playedNotes(repeated).length === 2 && repeated.diagnostics.length === 0,
        "每次反复应重新起音，增时线不应串到另一遍");
    const chord = notesOf("1^9 -");
    assert(chord.length === 2 && chord.every(note => note.duration.equals(2)),
        "混合和弦的旋律音和打击音应一起延长");
    const parallel = notesOf("@stack({9 -}, {9})");
    assert(parallel.length === 2 && parallel[0].duration.equals(2) && parallel[1].duration.equals(1),
        "不同声部的打击音不能互相延长");
});

test("tie 只合并同种类的同键号音符", () => {
    for (const source of ["C#2@a 9@b @tie(a,b)", "9@a C#2@b @tie(a,b)"]) {
        const notes = notesOf(source);
        assert(notes.length === 2 && notes.every(note => note.midi === 37 && note.duration.equals(1)),
            "普通音高 37 与打击键 37 不得被合并");
    }
    const tied = notesOf("9@a X@b @tie(a,b)");
    assert(tied.length === 1 && tied[0].duration.equals(2), "相同打击音仍可连音");
});

test("打击音保留力度而不参与音高装饰", () => {
    const [note] = notesOf("9 ^ $accent");
    assert(note?.percussion === true && note.velocity === 100, "打击音应接受重音力度");
    for (const symbol of ["tr", "prall", "mordent"]) {
        const starts = notesOf(`@1(D4) 9 ^ $${symbol}`);
        assert(starts.length === 1 && starts[0].percussion === true && starts[0].midi === 37,
            "调性和音高装饰不能改变打击键或产生派生音");
    }
});

function signaturesOf(plan: ReturnType<typeof playbackOf>) {
    return plan.events.filter(event => event.kind === "time-signature")
        .map(event => `${event.at}:${event.numerator}/${event.denominator}`);
}

test("拍号按实际播放访问发布且不参与速度积分", () => {
    const plan = playbackOf(`@tempo(90) @meter(3,4) |: 1 @meter(6,8) 2 :|`);
    deepStrictEqual(signaturesOf(plan), ["0:3/4", "1:6/8", "2:3/4", "3:6/8"]);
    deepStrictEqual(plan.events.filter(event => event.at.isZero()).map(event => event.kind),
        ["time-signature", "program-change", "note-on"], "起音前依次发布拍号和音色");
    assertNear(plan.durationSeconds, 8 / 3, "拍号事件不能改变 QN 到秒的速度积分");
});

test("跳转后恢复目标处的拍号且不重复发布", () => {
    deepStrictEqual(signaturesOf(playbackOf(`@meter(3,4) 1 2 3 | $segno 4 5 6 | @meter(2,4) 7 1' $ds`)),
        ["0:3/4", "6:2/4", "8:3/4", "11:2/4"]);
    deepStrictEqual(signaturesOf(playbackOf(`|: @meter(3,4) 1 2 3 | @meter(2,4) 4 5 :|`)),
        ["0:3/4", "3:2/4", "5:3/4", "8:2/4"]);
});

function programsOf(source: string) {
    return playbackOf(source).events.filter(event => event.kind === "program-change");
}

test("音色按音轨固化并在反复后恢复", () => {
    const programs = programsOf(`@program(10) |: 1 @program(20) 2 :|`);

    deepStrictEqual(programs.map(event => [event.at.toString(), event.track, event.program]),
        [["0", 0, 10], ["1", 0, 20], ["2", 0, 10], ["3", 0, 20]]);

    strictEqual(programsOf("1")[0]?.program, 0, "未声明音色时应在首音前明确使用 program 0");
    assert(!lower(`@program(10) 1`).columns[0][0].visual,
        "program 应进入时间列但不产生可见布局对象");
    for (const source of [`@program(-1)`, `@program(1.5)`, `@program(128)`]) {
        expectLoweringError(source, "E_PROGRAM_INVALID");
    }
});

test("折叠成员的后倚音先于宿主发布时，音色仍按实际起奏时间去重和恢复", () => {
    const programs = programsOf("1 ^ {2<{@program(40) 3}} @program(0) 4");
    deepStrictEqual(programs.map(event => [event.at.toString(), event.program]), [["0", 0], ["7/8", 40], ["1", 0]]);
});

test("播放只导出发声 Track 并压成连续编号，NoteOff 先于同刻 NoteOn", () => {
    const lowering = lower(`@stack({0}, {1 2})`);
    const plan = playbackOf(lowering);
    const notes = playedNotes(plan);
    strictEqual(lowering.tracks.length, 2);
    assert(plan.tracks.length === 1 && plan.tracks[0] === lowering.tracks[1]
        && notes.every(note => note.track === 0),
        "只含休止符的视觉 Track 不应占用播放通道，发声音轨应重新压成连续编号");
    const boundary = plan.events.filter(event => event.at.equals(1));
    deepStrictEqual(boundary.map(event => event.kind), ["note-off", "note-on"]);
});

test("head 的布局辅助 Track 不进入播放通道", () => {
    const lowering = lower(`H.title: A
H.signature: 1=C 4/4
H.tempo: 85
@br()
1`);
    const plan = playbackOf(lowering);
    const notes = playedNotes(plan);

    assert(lowering.tracks.length === 4, "head 应保留自己的视觉 Track 拓扑");
    assert(plan.tracks.length === 1 && plan.tracks[0] === lowering.rootTrack
        && notes.length === 1 && notes[0].track === 0,
        "head 的纯布局 Track 不应进入播放通道统计");
});

test("Track 保持 lowering 顺序，倚音和宿主按演奏时间排列", () => {
    const lowering = lower("@stack({0 1 2}, {3 2>4})");
    const plan = playbackOf(lowering);
    const notes = playedNotes(plan);

    assert(plan.tracks.length === 2
        && plan.tracks[0] === lowering.tracks[0]
        && plan.tracks[1] === lowering.tracks[1],
    "filtered playback tracks must preserve lowering order");
    deepStrictEqual(notes.map(note => [note.track, String(note.start)]),
        [[1, "0"], [0, "1"], [1, "1"], [1, "9/8"], [0, "2"]]);
});

test("emitter.stateAt 按成员读起音力度，按时间读该轨同刻编辑后的值", () => {
    const score = lower("@stack({1 ^ $f}, {$p ^ 5})");
    const [main, child] = score.timeOrder.filter(node => node.kind === "note");
    const emit = child.emitPlayback!.bind(child);
    child.emitPlayback = emitter => {
        deepStrictEqual([
            emitter.stateAt().velocity,
            emitter.stateAt(child.t).velocity,
            emitter.stateAt(main).velocity,
            emitter.stateAt(child.t, main.track).velocity,
        ], [80, 49, 96, 96]);
        emit(emitter);
    };
    deepStrictEqual(notesOf(score).map(note => note.velocity), [96, 80]);
});

test("同刻的力度记号也能按成员查询各自写入的值", () => {
    const score = lower("$p $f 1");
    const [p, f, note] = score.timeOrder;
    const emit = note.emitPlayback!.bind(note);
    note.emitPlayback = emitter => {
        deepStrictEqual([emitter.stateAt(p).velocity, emitter.stateAt(f).velocity, emitter.stateAt(p.t).velocity], [49, 96, 96]);
        emit(emitter);
    };
    deepStrictEqual(notesOf(score).map(note => note.velocity), [96]);
});

test("增时线延长同轨上一组发声音符", () => {
    const plan = playbackOf(`1 - - 2`);
    const notes = playedNotes(plan);
    assert(notes.length === 2 && notes[0].duration.equals(3) && notes[1].start.equals(3) && plan.diagnostics.length === 0,
        "两根增时线应把前音延长到三拍，不产生新 attack、不移动后继起点、不报诊断");

    const chord = notesOf("@up(1, 3) - 4");
    deepStrictEqual(chord.map(note => [note.midi, String(note.start), String(note.duration)]),
        [[64, "0", "2"], [60, "0", "2"], [65, "2", "1"]]);

    const parallel = notesOf(`@stack({1 -}, {3})`);
    const upper = parallel.find(note => note.midi === 60);
    const lowerNote = parallel.find(note => note.midi === 64);
    assert(upper?.duration.equals(2) && lowerNote?.duration.equals(1),
        "增时线只能延长自身 Track，不能串到同刻结束的另一声部");

    // 折叠体内部更早结束的成员不得把已有的组换掉
    const withGrace = notesOf(`{2>1}^3 -`);
    const top = withGrace.find(note => note.midi === 64);
    assert(top !== undefined && top.duration.equals(2),
        "和弦顶部应与宿主一起被延长，不能被中间的倚音顶掉");

    const trill = notesOf(`1^$tr -`);
    assert(trill.length === 16 && trill.every(note => note.duration.equals(1, 8))
        && trill[15].end.equals(2),
        "增时线应扩展同一个音符的完整时值，颤音必须连续填满两拍");
});

test("前后倚音在宿主时值内按发声顺序排程", () => {
    for (const [source, expected] of [
        // 八分前倚音从拍点借用 1/8 QN，宿主使用剩余时值，不移动后继乐谱事件
        ["2>1 3", "62@0:1/8 60@1/8:7/8 64@1:1"],
        // 后倚音先播放缩短后的宿主，再占宿主末尾的 1/8 QN
        ["1<2", "60@0:7/8 62@7/8:1/8"],
        ["{3 2}>1", "64@0:1/8 62@1/8:1/8 60@1/4:3/4"],
        ["{@text(A) 2 3/}>1//", "62@0:1/12 64@1/12:1/24 60@1/8:1/8"],
        ["{@text(A)}>1", "60@0:1"],
        ["1>2>3<4", "60@0:1/16 62@1/16:1/16 64@1/8:3/4 65@7/8:1/8"],
    ]) {
        const plan = playbackOf(source);
        deepStrictEqual(plan.diagnostics, [], source);
        deepStrictEqual(playedNotes(plan).map(note => `${note.midi}@${note.start}:${note.duration}`).join(" "), expected, source);
    }
});

test("多声部倚音同时起奏，借时按最长分支书写时值的四分之一计算，全部在宿主轨上发声", () => {
    const byMidi = (plan: ReturnType<typeof compilePlayback>) =>
        new Map(playedNotes(plan).map(note => [note.midi, note]));
    const plan = playbackOf(`{1 & {3 4}}>5`);
    const voices = byMidi(plan);
    const [main, upper, later, host] = [60, 64, 65, 67].map(midi => voices.get(midi)!);
    assert(main.start.equals(0) && upper.start.equals(0) && main.duration.equals(1, 8) && upper.duration.equals(1, 8),
        "simultaneous grace voices must start together on one local time scale");
    assert(later.start.equals(1, 8) && later.duration.equals(1, 8) && host.start.equals(1, 4) && host.duration.equals(3, 4),
        "the steal must quarter the whole block length and preserve the block's proportions");
    assert(plan.tracks.length === 1 && [main, upper, later].every(note => note.track === host.track),
        "every grace voice must play on the host track so exports gain no extra tracks");

    const sustained = byMidi(playbackOf(`1<{2 & 3} -`));
    assert(sustained.get(62)!.duration.equals(9, 8) && sustained.get(64)!.duration.equals(9, 8),
        "a following dash must sustain every voice that ends with the post grace");
});

test("tie 只合并同轨同音且连续的单音", () => {
    const tied = notesOf(`1@a 1@b 1@c @tie(a,b,c)`);
    assert(tied.length === 1 && tied[0].duration.equals(3) && tied[0].sourceSpans.length === 3,
        "连续同音 tie 链应合并成一个持续到最后端点、保留所有端点源码范围的 gesture");

    for (const source of [
        "1@a 0 1@b @tie(a,b)",
        "@stack({1@a}, {1@b}) @tie(a,b)",
    ]) {
        strictEqual(notesOf(source).length, 2, source);
    }

    const durations = (source: string) => notesOf(source).map(note => note.duration.toNumber());
    deepStrictEqual(durations("1@a 2@b 2@c @tie(a,b,c)"), [1, 2]);
    deepStrictEqual(durations("1@a 1@b 1@c @tie(c,b,a)"), [3]);
    deepStrictEqual(durations("1@a 1@b 1@c @tie(a,c,b)"), [1, 2]);
    // 倒写或省略标签时，每一遍仍各自延音。
    for (const tie of ["@tie(a,b)", "@tie(b,a)", "@tie(a)", "@tie(b)"]) {
        deepStrictEqual(durations(`|: 1@a 1@b :| ${tie}`), [2, 2], tie);
    }
    deepStrictEqual(durations("@slide({1 1@b}) @tie(b)"), [2]);

    // 已经当过代表的音之后又被吸收，重定向就串成了链，只穿透一层会静默丢音
    const crossed = notesOf(`1@a 1@b 1@c 1@d @tie(b,c) @tie(a,b) @tie(c,d)`);
    assert(crossed.length === 1 && crossed[0].duration.equals(4),
        `交叉声明的 tie 链也应合并成一个四拍 gesture，实际 ${crossed.length} 个音`);
});

test("tie 延续无修饰后继的装饰与断奏，有独立修饰的后继从自身起点生效", () => {
    const trill = notesOf(`1 ^ $tr 1 @tie()`);
    assert(trill.length === 16 && trill.every((note, i) =>
        note.midi === (i % 2 === 0 ? 60 : 62) && note.start.equals(i, 8)
        && note.duration.equals(1, 8) && note.sourceSpans.length === 2), "首音颤音铺满整条连音");

    const midTrill = notesOf(`1@a 1@b ^ $tr 1@c @tie(a,b,c)`);
    assert(midTrill.length === 16 && midTrill[0].start.equals(0) && midTrill[0].end.equals(9, 8)
        && midTrill[0].sourceSpans.length === 3
        && midTrill.slice(1).every((note, i) => note.start.equals(i + 9, 8) && note.duration.equals(1, 8)),
    "中段颤音从中段延续到链尾");

    const chain = notesOf("1@a 1@b ^ $accent 1@c ^ $accent @tie(b,c) @tie(a,b)");
    assert(chain.length === 1 && chain[0].duration.equals(3) && chain[0].sourceSpans.length === 3,
        "连续两次跨变换边界时，链头应接续到最后一音并保留全部来源");

    const prall = notesOf(`1 ^ $prall 1 @tie()`);
    assert(prall.length === 3 && prall.every(note => note.duration.equals(2, 3)) && prall[2].end.equals(2), "波音覆盖连音");
    const tailPrall = notesOf(`1 1 ^ $prall @tie()`);
    assert(tailPrall.length === 3 && tailPrall[0].end.equals(4, 3) && tailPrall[2].end.equals(2), "后段波音合并首音");

    for (const [source, end, spans] of [
        [`1 ^ $staccato 1 @tie()`, [1, 1], 2],
        [`1 1 ^ $staccato @tie()`, [3, 2], 2],
        [`1@a 1@b ^ $staccato 1@c @tie(a,b,c)`, [2, 1], 3],
    ] as const) {
        const notes = notesOf(source);
        assert(notes.length === 1 && notes[0].start.equals(0)
            && notes[0].end.equals(end[0], end[1]) && notes[0].sourceSpans.length === spans, "连音断奏时值");
    }
});

test("tie 对同音和弦成员一对一连接，重复或重叠声明复用既有配对", () => {
    const body = `{1@a ^ 1@b}@x {1@c ^ 1@d}@y`;
    for (const suffix of [
        `@tie(x,y)`,
        `@tie(x,y) @tie(x,y)`,
        `@tie(a,d) @tie(x,y)`,
        `@tie(x,y) @tie(a,d)`,
        `@tie(a,d) @tie(x,y) @tie(a,d) @tie(x,y)`,
    ]) {
        for (const repeated of [false, true]) {
            const plan = playbackOf(`${repeated ? `|: ${body} :|` : body} ${suffix}`);
            const notes = playedNotes(plan);
            assert(notes.length === (repeated ? 4 : 2) && notes.every(note => note.duration.equals(2)
                && note.sourceSpans.length === 2), "重叠声明应保留一对一连接，不能报错、丢音或重复合并来源");
            deepStrictEqual(plan.diagnostics, [], suffix);
        }
    }
});

test("秒数反查谱面位置时钳制到演奏计划边界", () => {
    const plan = playbackOf(`1 2`);
    assertNear(secondsToScoreTime(plan, -1), 0, "负秒数应钳制到谱面开头");
    assertNear(secondsToScoreTime(plan, plan.durationSeconds), 2, "计划终点应映射到谱面终点");
    assertNear(secondsToScoreTime(plan, plan.durationSeconds + 1), 2,
        "计划结束后的秒数不能继续外推谱面位置");

    const { tempoMap } = playbackOf(`1 @tempo(60) 2 3 @tempo(180) 4`);
    deepStrictEqual(tempoMap, [
        { performance: 0, seconds: 0, bpm: 120 },
        { performance: 1, seconds: 0.5, bpm: 60 },
        { performance: 3, seconds: 2.5, bpm: 180 },
    ], "每个速度段首应记录此前各段的累计耗时");
    for (const [performance, seconds] of [
        [-1, 0],
        [0, 0],
        [0.5, 0.25],
        [1, 0.5],
        [2, 1.5],
        [3, 2.5],
        [4.5, 3],
    ] as const) {
        assertNear(performanceTimeToSeconds(tempoMap, performance), seconds,
            `performance ${performance} 应换算为 ${seconds}s`);
        if (performance >= 0) {
            assertNear(secondsToPerformanceTime(tempoMap, seconds), performance,
                `${seconds}s 应反查为 performance ${performance}`);
        }
    }
    assert(nearly(performanceTimeToSeconds([], 2), 1) && nearly(secondsToPerformanceTime([], 1), 2),
        "空速度表应按默认 120 BPM 换算");
    assert(Number.isNaN(performanceTimeToSeconds(tempoMap, Number.NaN))
        && Number.isNaN(secondsToPerformanceTime(tempoMap, Number.NaN))
        && Number.isNaN(performanceTimeToScoreTime(plan.scoreMap, Number.NaN)),
    "NaN 输入应保持 NaN，不得越界抛错");

    const repeated = playbackOf(`1 |: 2 3 :| 4`);
    for (const [performance, score] of [[0.5, 0.5], [1, 1], [2.5, 2.5], [3, 1], [4.5, 2.5], [5.25, 3.25]] as const) {
        assertNear(performanceTimeToScoreTime(repeated.scoreMap, performance), score,
            `反复演奏位置 ${performance} 应映射到谱面 ${score}`);
    }
});

test("速度由记谱位置决定，复合节点 origin 支持关系连接，展开步数受预算保护", () => {
    const notes = notesOf(`@tempo(180) 1 |: 2 @tempo(60) 3 :| 4`);
    deepStrictEqual(notes.map(note => note.bpm), [180, 180, 60, 180, 60, 60]);

    const tiedFold = notesOf(`{1 ^ @text(A)}@a 1@b @tie(a,b)`);
    assert(tiedFold.length === 1 && tiedFold[0].duration.equals(2),
        "标注整个 Fold 时，成员事件应继承复合节点 origin");

    expectDiagnostic(() => compilePlayback(lower(`1`), { maxFlowSteps: 0 }), "E_PLAYBACK_FLOW_LIMIT");
    expectDiagnostic(() => compilePlayback(lower(`|: 1 2 :|`), { maxFlowSteps: 1 }), "E_PLAYBACK_FLOW_LIMIT");
});

test("推迟起奏的嵌套成员不把中途变更的速度切回旧记谱位置的值", () => {
    // 后倚音与前倚音宿主都晚于复合节点所在的记谱列起奏，不应重放列起点的旧 BPM
    expectTempos("@stack({1<2}, {1/ @tempo(60) 1/})", [[0, 120], [1 / 2, 60]]);
    expectTempos("@stack({1<2}, {1/ @tempo(60) 1/}) 1", [[0, 120], [1 / 2, 60]]);
    expectTempos("@stack({2>1}, {1//// @tempo(60) 1////})", [[0, 120], [1 / 16, 60]]);

    // 写在后倚音内部的 @tempo 应在该倚音自身的演奏起点生效，而不是提前影响同列其他声部
    expectTempos("@stack({1<{@tempo(60) 2}}, {3/ 4/})", [[0, 120], [7 / 8, 60]]);

    // 控制流跳到复合节点、增时线、整小节休止或仅含零时值标记的列时，均按目标列入口速度恢复
    expectTempos("@tempo(180) 1 |: 2>3 @tempo(60) 4 :|", [[0, 180], [2, 60], [3, 180], [4, 60]]);
    expectTempos("@tempo(180) |: 1 ^ {2<{@tempo(60) 3}} 4 :|", [[0, 180], [7 / 8, 60], [2, 180], [23 / 8, 60]]);
    expectTempos("|: @tempo(60) 1 @tempo(90) 2 :|", [[0, 60], [1, 90], [2, 60], [3, 90]]);
    expectTempos("@tempo(180) 1 $segno - @tempo(60) 2 $ds", [[0, 180], [2, 60], [3, 180], [4, 60]]);
    const midSustainJump = expectTempos("@tempo(180) @stack({1.}, {0 $segno}) 3 @tempo(60) 2 $ds",
        [[0, 180], [5 / 2, 60], [7 / 2, 180], [5, 60]]);
    assertNear(midSustainJump.durationSeconds, 10 / 3, "跳回无音符的标记列时，剩余半拍仍须按该列入口 180 BPM 积分");
    expectTempos("@tempo(180) @meter(4,4) |: @rest(2) | @tempo(60) 1 2 3 4 :|",
        [[0, 180], [8, 60], [12, 180], [20, 60]]);
});

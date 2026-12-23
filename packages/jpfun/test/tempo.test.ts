import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";

import { Fraction } from "../src/fraction.js";
import { ASTFunctionNode, type SourceSpan } from "../src/functions/ASTtypes.js";
import { defaultFunctions } from "../src/functions/default.js";
import { TemporalNodeBase } from "../src/functions/temporal.js";
import { layoutDocument } from "../src/layout/engine.js";
import type { LoweringContext } from "../src/lowering/loweringContext.js";
import { compileScore, lowerScore } from "../src/pipeline.js";
import { compilePlayback } from "../src/playback/compile.js";
import type { PlaybackState } from "../src/playback/types.js";
import { performanceTimeToBpm, performanceTimeToSeconds, secondsToPerformanceTime, secondsToScoreTime } from "../src/playback/time.js";
import {
    assert, attachmentCommands, commandsOfKind, compileValid, expectDiagnostic, expectLoweringError,
    expectTempos, layoutContext, lower, nearly, playbackOf, playedNotes, playWithStateEdit,
} from "./helpers.js";

test("tempo 忽略音符高度并与同轨文字对齐", () => {
    const commands = commandsOfKind(`@tempo(96) @text("96", size=1em)`, "text");
    const tempo = commands.find(command => command.text === "= 96");
    const text = commands.find(command => command.text === "96");
    assert(tempo && text && nearly(tempo.y, text.y),
        "tempo equals text and following plain text must share one baseline");
});

test("非正速度即使在严格模式下也只发警告，保留记号并沿用原速", () => {
    const res = compileScore("@set(strict=true) @tempo(96) 1 @tempo(0) 2 @tempo(-60) 3");
    deepStrictEqual(res.diagnostics.map(d => d.code), ["W_TEMPO_INVALID", "W_TEMPO_INVALID"]);
    deepStrictEqual(playedNotes(compilePlayback(res.lowering)).map(n => n.bpm), [96, 96, 96]);
});

test("tempoCurve 按文字推断固定 BPM 增量，显式 0 和空文字分别关闭播放和排版", () => {
    for (const [args, target] of [
        ['"rit."', 70], ['"*ACCEL*"', 110], ['"稍渐慢"', 80], ['"molto rit."', 50],
        ['"自由地"', 90], ['"rit.", 0', 90], ['"", -7.5', 82.5], [', 12', 102],
    ] as const) {
        const { lowering, layout } = compileValid(`@tempo(90) 1@a 2 3@b 4 @tempoCurve(a,b,${args})`);
        deepStrictEqual(compilePlayback(lowering).tempoMap.at(-1)?.bpm, target);
        deepStrictEqual(layout.attachments.map(a => a.kind), /^(?:""|,)/.test(args) ? [] : ["tempoCurve"]);
    }
});

test("tempoCurve 每行绘制粗体文字和基线虚线，续行加括号", () => {
    const { layout } = compileValid('1@a 2 3 4 @br() 5 6 7 1 @br() 2 3 4 5@b @tempoCurve(a,b,"rit.")');
    const commands = attachmentCommands(layout.attachments[0]);
    const labels = commands.filter(c => c.kind === "text");
    deepStrictEqual(labels.map(c => c.text), ["rit.", "(rit.)", "(rit.)"]);
    for (const label of labels) {
        const dashes = commands.filter(c => c.kind === "line" && nearly(c.y1, label.y) && c.y1 === c.y2 && c.x1 > label.x);
        assert(label.style.fontWeight === "bold" && dashes.length > 1, "每行文字右侧应有多段虚线");
    }
});

test("tempoCurve 等距控制点按起速取偏移，长音内积分与 seek 互逆", () => {
    const plan = expectTempos('1@a - - 2@b 3 @tempoCurve(b,a,"", -60, 0)', [[0, 120], [1.5, 60], [3, 120]]);
    assert(nearly(plan.durationSeconds, 3 * Math.log(2) + 1), "两段对称变速后恢复起速");
    for (const qn of [0, 0.125, 1, 1.5, 2.25, 3, 5, 6]) {
        const seconds = performanceTimeToSeconds(plan.tempoMap, qn);
        assert(nearly(secondsToPerformanceTime(plan.tempoMap, seconds), qn), `定位 ${qn}`);
    }
    const slow = playbackOf('1@a 2@b @tempoCurve(a,b,"",0.00000001)');
    assert(nearly(slow.durationSeconds, 1), "近似恒速时积分稳定");
});

test("反复裁剪保持曲线相位，延长记号缩放瞬时速度和实际耗时", () => {
    expectTempos('|: 1@a 2 :| 3@b @tempoCurve(a,b,"",-20)', [[0, 120], [2, 120], [4, 100]]);
    const repeated = playbackOf('1@a |: 2 3 :| 4@b @tempoCurve(a,b,"",-30)');
    deepStrictEqual(playedNotes(repeated).map(n => n.bpm), [120, 110, 100, 110, 100, 90]);
    deepStrictEqual(secondsToScoreTime(repeated, repeated.tempoMap[1].seconds), 1);
    expectTempos('1@a 2 $fine 3 4@b $dc @tempoCurve(a,b,"",-30)', [[0, 120], [3, 90], [4, 120], [6, 100]]);
    const { tempoMap } = playbackOf('1@a 2 ^ $fermata 3 4@b @tempoCurve(a,b,"",-30)');
    deepStrictEqual([1, 1.5, 2].map(qn => performanceTimeToBpm(tempoMap, qn)), [55, 52.5, 100]);
    assert(nearly(tempoMap[2].seconds - tempoMap[1].seconds, 12 * Math.log(1.1)), "延长区间耗时翻倍");
});

test("stateAt 区分同一有效速度下的不同基速和倍率，曲线内按查询位置取值", () => {
    const score = lower('1 ^ $fermata @tempo(60) 2 3@a ^ $fermata 4@b @tempoCurve(a,b,"",-20)');
    const note = score.timeOrder.find(node => node.kind === "note")!;
    const emit = note.emitPlayback!.bind(note);
    const samples: [number, string, number][] = [];
    note.emitPlayback = emitter => {
        emit(emitter);
        emitter.transform(emitter.notes.at(-1)!, context => {
            for (const time of [new Fraction(5, 2), new Fraction(1), new Fraction(), new Fraction(5, 2)]) {
                const state = context.stateAt(time);
                samples.push([state.bpm, state.bpmScale.toString(), state.effectiveBpm]);
                state.bpmScale.mul(3);
            }
        });
    };
    expectTempos(score, [[0, 60], [2, 30], [3, 40]]);
    deepStrictEqual(samples, [[50, "1/2", 25], [60, "1", 60], [120, "1/2", 60], [50, "1/2", 25]]);
});

test("分数倍率下 stateAt 直接读取原始基速", () => {
    const score = lower("@tempo(100) 1 ^ $fermata @tempo(90) 2 ^ $fermata");
    const key = {};
    const values: number[] = [];
    for (const symbol of score.timeOrder.filter(node => node.kind === "symbol")) {
        symbol.emitPlayback = emitter => {
            emitter.scaleFollowingBpm(key, 2, 3);
            emitter.affectFollowing((context, notes) => {
                values.push(context.stateAt(notes[0].start).bpm);
            });
        };
    }
    compilePlayback(score);
    deepStrictEqual(values, [100, 90]);
});

test("同一效果的等值分数只计一次，不同效果的相同比例分别生效", () => {
    const score = lower("1 ^ $fermata 2");
    const mark = score.timeOrder.find(node => node.kind === "symbol")!;
    mark.emitPlayback = emitter => {
        const first = {};
        emitter.scaleFollowingBpm(first, 1, 2);
        emitter.scaleFollowingBpm(first, 2, 4);
        emitter.scaleFollowingBpm({}, 1, 2);
    };
    expectTempos(score, [[0, 30], [1, 120]]);
});

test("定速截断余下的折点和保持值，后续独立编辑按谱面顺序执行", () => {
    for (const bpm of [110, 120]) {
        expectTempos(`1@a 2 ^ @tempo(${bpm}) 3 4@b @tempoCurve(a,b,"",-10,-20,-30)`, [[0, 120], [1, bpm]]);
    }
    const source = '1@a 2 @tempo(80) 3 4@c 5@b 6@d 7 @tempoCurve(c,d,"",20) @tempoCurve(a,b,"",-10,-20,-30,0)';
    deepStrictEqual(playedNotes(playbackOf(source)).map(n => n.bpm), [120, 110, 80, 80, 90, 100, 100]);
    expectTempos('1@a 2@b 3@c @tempoCurve(b,c,"",10) @tempoCurve(a,b,"",-30)', [[0, 120], [1, 90], [2, 100]]);
    expectTempos('1@a ^ @tempo(90) ^ @tempo(80) 2@b @tempoCurve(a,b,"",-20)', [[0, 90], [1, 70]]);
    for (const [mark, held] of [["", 100], ["@tempo(120)", 120]] as const) {
        const { tempoMap } = playbackOf(`1@a 2@b ${mark} |: 3 @tempo(80) 4 :| @tempoCurve(a,b,"rit.")`);
        deepStrictEqual(tempoMap.map(p => p.bpm), [120, 100, ...(mark ? [120] : []), 80, held, 80]);
    }
});

test("曲线在 Lowering 校验端点，每次播放编译独立诊断控制点和重叠并保留图形", () => {
    expectLoweringError('1@a @tempoCurve(a,a,"rit.")', "E_TEMPO_CURVE_ZERO_SPAN");
    expectLoweringError('@stack({1@a 2}, {3 4@b}) @tempoCurve(a,b,"rit.")', "E_TEMPO_CURVE_CROSS_TRACK");
    const result = compileScore('1@a 2@b 3@c @tempoCurve(a,c,"rit.",-120) @tempoCurve(a,c,"rit.") @tempoCurve(b,c,"accel.")');
    deepStrictEqual(result.layout.attachments.length, 3);
    for (let i = 0; i < 2; i++) {
        const plan = compilePlayback(result.lowering);
        deepStrictEqual(plan.diagnostics.map(d => d.code), ["W_TEMPO_CURVE_INVALID", "W_TEMPO_CURVE_OVERLAP"]);
        deepStrictEqual(plan.tempoMap.at(-1)?.bpm, 100);
    }
    deepStrictEqual(result.diagnostics, []);
    const flat = playbackOf('1@a 2@b 3 4 5@c @tempoCurve(a,c,"",0,-20) @tempoCurve(b,c,"",10)');
    deepStrictEqual(flat.diagnostics.map(d => d.code), ["W_TEMPO_CURVE_OVERLAP"]);
});

test("后倚音按借时位置截断。D.S. 跳入宿主中途后仍在同一谱面位置变速", () => {
    expectTempos('1<{2@a 3@b @tempoCurve(b,a,"",-10)} 4', [[0, 120], [3 / 4, 120], [7 / 8, 110]]);
    expectTempos('1@a 2<{@tempo(60) 3} 4 5@b @tempoCurve(a,b,"",-30,0)', [[0, 120], [1.5, 90], [1.875, 60]]);
    expectTempos('@stack({1@a 2@b}, {3<{@tempo(60) 4} 5}) |: 6 7 :| @tempoCurve(a,b,"rit.")',
        [[0, 120], [0.875, 60]]);
    const source = '@stack({1<{@tempo(60) 2} 3}, {4/ $segno 5/ 6}) 7 $ds 1@a 2@b';
    const prefix = [[0, 120], [0.875, 60], [3, 120], [3.375, 60]];
    expectTempos(source, prefix);
    expectTempos(source + ' @tempoCurve(a,b,"",-20)', [...prefix, [5.5, 60], [6.5, 40]]);
    expectTempos(source + ' @tempoCurve(a,b,"",-120)', prefix);
    const nested = '@stack({1<{2<{3 ^ @tempo(90) ^ @tempo(80)}}},{4/.. 7///// $segno 5//// 6/////}) $ds';
    expectTempos(nested, [[0, 120], [15 / 16, 90], [1, 120], [33 / 32, 90]]);
});

test("后倚音插件在借时起点读取另一轨的改速和本轨渐强，写入后只共享速度", () => {
    const source = "@stack({1@a 2<{$edit 3} 4@b}, {5 6/ @tempo(90) 7/ 1}) @dyn(a,b,32)";
    const { plan, notes } = playWithStateEdit(source, state => {
        const current = state.stateAt(state.time);
        deepStrictEqual([state.time.toString(), state.bpm, state.velocity], ["15/8", 90, 110]);
        deepStrictEqual([current.bpm, current.velocity], [90, 110]);
        state.bpm += 5;
        state.velocity += 10;
        deepStrictEqual([current.bpm, current.velocity], [95, 120]);
    });
    deepStrictEqual(plan.score.stateAt(new Fraction(1)).velocity, 96);
    const tail = notes.filter(note => note.start.compare(15, 8) >= 0);
    deepStrictEqual(tail.map(n => [n.track, n.bpm, n.velocity]), [[0, 95, 120], [0, 95, 120], [1, 95, 80]]);
});

test("跳过曲线起点仍能读取中间速度、保持值和同值重写，跳过的音符无需发布", () => {
    const score = lower('1@a 2@b 3@c 4@d @volta(a,b,2) @tempoCurve(a,d,"",-30)');
    for (const column of score.columns.slice(0, 2)) {
        column[0].emitPlayback = () => { throw new Error("被跳过的音符不能发布"); };
    }
    expectTempos(score, [[0, 100], [1, 90]]);
    expectTempos('1 2@a 3@b 4 @volta(a,b,2) @tempoCurve(a,b,"",-20)', [[0, 120], [1, 100]]);
    expectTempos('1@a 2@b ^ @tempo(120) 3 4@d @volta(b,b,2) @tempoCurve(a,d,"",-30)', [[0, 120], [1, 120]]);
});

test("Fine 余音按退出时的基础末速和当前倍率播放，谱面指针停止", () => {
    const plan = playbackOf('@stack({1},{3// $fine 4// 5//@a 6//@b}) $dc @tempoCurve(a,b,"",-60)');
    deepStrictEqual(plan.flowEnd.toNumber(), 1.25);
    deepStrictEqual(plan.performanceDuration.toNumber(), 2);
    assert(nearly(plan.durationSeconds - performanceTimeToSeconds(plan.tempoMap, 1), 0.5), "第二遍的余音保持原速");
    deepStrictEqual(secondsToScoreTime(plan, plan.durationSeconds), 0.25);
    const scaled = playbackOf('@stack({1 ^ $fermata},{3//@a $fine 4// 5//@b 6//}) $dc @tempoCurve(a,b,"",-60)');
    deepStrictEqual([1.25, 1.75, 2].map(qn => performanceTimeToBpm(scaled.tempoMap, qn)), [45, 45, 90]);
});

test("终点的零时值跳转沿用退出段末速，纯零时长谱读取起点", () => {
    const plan = playbackOf('1@a $segno $fine 2 3@b $ds @tempoCurve(a,b,"",-20)');
    deepStrictEqual(plan.tempoMap.at(-1)?.bpm, 100);
    assert(nearly(performanceTimeToSeconds(plan.tempoMap, 4) - plan.durationSeconds, 0.6), "末速外推");
    assert(plan.tempoMap.every((p, i, map) => !i || p.performance > map[i - 1].performance), "边界严格递增");
    expectTempos('1 @tempo(80) $fine @tempo(100) 2 $dc', [[0, 120], [1, 100], [2, 120]]);
    expectTempos("@tempo(100)", [[0, 100]]);
});

test("按实际访问写入演奏速度，下一次跳转或独立的谱面编辑接管", () => {
    const score = lower('1 |: 2 3 :| 4');
    const node = score.columns.flat().filter(n => n.kind === "note")[1];
    const emit = node.emitPlayback!.bind(node);
    node.emitPlayback = emitter => {
        emit(emitter);
        emitter.setTempo(emitter.start.clone().add(1, 2), emitter.start.equals(1) ? 90 : 110);
    };
    const first = expectTempos(score, [[0, 120], [1.5, 90], [3, 120], [3.5, 110]]);
    deepStrictEqual(compilePlayback(score), first);

    for (const bpm of [81, 115]) {
        const repeated = lower('|: 1@a 2 3 4@b :| @tempo(70) 5 @tempoCurve(a,b,"",-10,-20,-30)');
        const target = repeated.columns.find(column => !column[0].T.isZero())![0];
        target.emitPlayback = e => e.setTempo(e.start.clone().add(1, 2), bpm);
        expectTempos(repeated, [[0, 120], [0.5, bpm], [4, 120], [4.5, bpm], [8, 70]]);
    }
});

test("一次访问中预写的后续折点被同次覆写、独立定速或跳转清除", () => {
    for (const [source, expected] of [
        ["1 2 3 4", 80],
        ["1 @tempo(85) 2 3 4", 85],
        ["|: 1 :| 2 3 4", 120],
    ] as const) {
        const score = lower(source);
        const note = score.timeOrder.find(n => n.kind === "note")!;
        note.emitPlayback = emitter => {
            if (!emitter.start.isZero()) return;
            emitter.setTempo(emitter.start, q => ({ bpm: 60, seconds: q }));
            emitter.setTempo(new Fraction(2), 95);
            if (expected === 80) emitter.setTempo(new Fraction(1), 80);
        };
        expectTempos(score, [[0, 60], [1, expected]], source);
    }
});

function lowerWithPlugin(source: string, register: (ctx: LoweringContext) => TemporalNodeBase[] | void) {
    class Custom extends ASTFunctionNode {
        static override def = { name: "custom", description: "", details: "", args: [] };
        constructor(span: SourceSpan) { super(span, null); }
        override loweringEnter(ctx: LoweringContext) {
            return register(ctx) ?? [];
        }
    }
    return lowerScore(source, { functions: [...defaultFunctions, Custom] }).lowering;
}

function lowerWithEdit(source: string, at: Fraction, apply: (state: PlaybackState) => void) {
    return lowerWithPlugin("@custom() " + source, ctx => ctx.addAttachment({
        playbackSetup: (_, time) => time.edit(at, apply),
    }));
}

test("插件在空谱同刻先定速再编辑，分数拍快照以精确差值为起点", () => {
    const empty = lowerWithEdit("@tempo(90)", new Fraction(), state => { state.bpm += 10; });
    expectTempos(empty, [[0, 100]]);
    const score = lowerWithPlugin("@custom() 1 2", ctx => ctx.addAttachment({
        playbackSetup: (_, time) => {
            time.edit(new Fraction(1), state => {
                const old = state.clock;
                deepStrictEqual(old(0), { seconds: 0, bpm: 60 });
                state.bpm = old;
            });
            time.edit(new Fraction(2, 3), state => { state.bpm = 60; });
        },
    }));
    assert(nearly(compilePlayback(score).durationSeconds, 5 / 3), "分数拍的时钟切片");
});

test("节点定速按同刻成员顺序接管，多个附件共用的准备函数每轮编译只执行一次", () => {
    let preparations = 0;
    let updates = 0;
    function fixed(ctx: LoweringContext) {
        const mark = new TemporalNodeBase();
        const playbackSetup = () => { preparations++; };
        ctx.addAttachment({ playbackSetup });
        ctx.addAttachment({ playbackSetup });
        mark.onPlaybackState = state => {
            updates++;
            state.bpm = 90;
        };
        return [mark];
    }
    const score = lowerWithPlugin("|: @tempo(80) @custom() 1 :|", fixed);
    layoutDocument(score, layoutContext);
    deepStrictEqual([preparations, updates], [0, 0]);
    for (const node of score.timeOrder) Object.freeze(node);
    for (let run = 1; run <= 2; run++) {
        expectTempos(score, [[0, 90]]);
        deepStrictEqual([preparations, updates], [run, run]);
    }
    expectTempos(lowerWithPlugin("@custom() @tempo(80) 1", fixed), [[0, 80]]);
});

test("跨节点保留的速度视图不能回写已过去的位置", () => {
    const score = lowerWithPlugin("@custom() 1 2 3", ctx => ctx.addAttachment({
        playbackSetup: (_, time) => {
            let past: PlaybackState;
            time.edit(new Fraction(), state => { past = state.stateAt(state.time); });
            time.edit(new Fraction(2), state => {
                state.bpm = 75;
                expectDiagnostic(() => { past.bpm = 90; }, "E_STATE_TIME");
            });
        },
    }));
    expectTempos(score, [[0, 120], [2, 75]]);
});

test("新曲线覆盖此前预写的未来定速，后续保持曲线末速", () => {
    const score = lowerWithEdit('1 2@a 3 4@b 5 @tempoCurve(a,b,"",-20)', new Fraction(), state => {
        state.stateAt(new Fraction(4)).bpm = 60;
    });
    const plan = compilePlayback(score);
    deepStrictEqual(plan.diagnostics, []);
    deepStrictEqual(playedNotes(plan).map(note => note.bpm), [120, 120, 110, 100, 100]);
});

test("stateAt 绑定记谱位置，写回瞬时速度也会截断渐变", () => {
    const score = lowerWithEdit('1@a 2 3@b 4 @tempoCurve(a,b,"",-20)', new Fraction(1), current => {
        const at = current.time;
        const state = current.stateAt(at);
        const seconds = state.seconds;
        deepStrictEqual(state.bpm, 110);
        at.add(1);
        state.bpm = state.bpm;
        deepStrictEqual(current.stateAt(at).bpm, 110);
        state.bpm += 5;
        deepStrictEqual(state.bpm, 115);
        deepStrictEqual(state.seconds, seconds);
    });
    expectTempos(score, [[0, 120], [1, 115]]);
});

test("插件单独登记非线性时钟，跳入中段、倍率缩放、反查和重复编译", () => {
    const score = lowerWithEdit("1@a 2 ^ $fermata - 3 @volta(a,a,2)", new Fraction(), state => {
        state.bpm = q => ({ seconds: q + q * q, bpm: 60 / (1 + 2 * q) });
    });
    for (let i = 0; i < 2; i++) {
        const { tempoMap } = compilePlayback(score);
        deepStrictEqual(performanceTimeToSeconds(tempoMap, 1), 8);
        deepStrictEqual(performanceTimeToBpm(tempoMap, 1), 6);
        assert(nearly(secondsToPerformanceTime(tempoMap, 8), 1), "非线性时钟反查");
    }
    score.attachments = score.attachments.filter(item => !("kind" in item && item.kind === "volta"));
    const replay = compilePlayback(score);
    deepStrictEqual(performanceTimeToSeconds(replay.tempoMap, 1), 2);
});

test("拍内编辑可包装写入前的快照，保留未来折点和末速，按任意顺序查询", () => {
    const source = '1@a 2 3@b 4 @tempoCurve(a,b,"",-10,0)';
    const original = playbackOf(source);
    const score = lowerWithEdit(source, new Fraction(1, 2), state => {
        const before = state.clock;
        deepStrictEqual(state.bpm, 115);
        state.bpm = q => {
            const point = before(q);
            return { bpm: point.bpm * 2, seconds: point.seconds / 2 };
        };
    });
    const { tempoMap } = compilePlayback(score);
    const start = performanceTimeToSeconds(original.tempoMap, 0.5);
    for (const qn of [2.5, 0.5, 1, 2, 1.5, 0.75]) {
        const seconds = start + (performanceTimeToSeconds(original.tempoMap, qn) - start) / 2;
        assert(nearly(performanceTimeToSeconds(tempoMap, qn), seconds), "旧时钟的快照累计耗时");
        assert(nearly(secondsToPerformanceTime(tempoMap, seconds), qn), "快照时钟定位");
        deepStrictEqual(performanceTimeToBpm(tempoMap, qn), 2 * performanceTimeToBpm(original.tempoMap, qn));
    }
});

test("速度编辑拒绝无效起点、非正速度与不递增的时钟", () => {
    const negativeTime = lowerWithEdit("1", new Fraction(-1), state => { state.bpm = 90; });
    const zeroBpm = lowerWithEdit("1", new Fraction(), state => { state.bpm = 0; });
    expectDiagnostic(() => compilePlayback(negativeTime), "E_STATE_TIME");
    expectDiagnostic(() => compilePlayback(zeroBpm), "E_PLAYBACK_BPM");
    const score = lowerWithEdit("1", new Fraction(), state => {
        state.bpm = q => ({ bpm: 120, seconds: -q });
    });
    expectDiagnostic(() => compilePlayback(score), "E_PLAYBACK_BPM");
});
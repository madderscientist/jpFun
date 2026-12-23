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
import { performanceTimeToBpm, performanceTimeToSeconds, secondsToPerformanceTime } from "../src/playback/time.js";
import {
    assert, commandsOfKind, expectDiagnostic, expectTempos, layoutContext, lower, nearly, playedNotes, playWithStateEdit,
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

test("后倚音按借时位置截断。D.S. 跳入宿主中途后仍在同一谱面位置变速", () => {
    const source = '@stack({1<{@tempo(60) 2} 3}, {4/ $segno 5/ 6}) 7 $ds 1@a 2@b';
    const prefix = [[0, 120], [0.875, 60], [3, 120], [3.375, 60]];
    expectTempos(source, prefix);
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

test("终点的零时值跳转沿用退出段末速，纯零时长谱读取起点", () => {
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
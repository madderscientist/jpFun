import type { Diagnostic } from "../diagnostic.js";
import { Fraction } from "../fraction.js";
import { DEFAULT_PROGRAM, DEFAULT_VELOCITY, type TemporalNodeBase } from "../functions/temporal.js";
import type { Track } from "../lowering/track.js";
import type { LoweringResult } from "../lowering/types.js";
import type { SourceSpan } from "../parser/types.js";
import { clockFrom, tempoAt, tempoPoint, type Clock, type TempoPoint } from "./time.js";
import { checkWriteTime, Timeline, type TimePoint } from "./timeline.js";

export type TimeSignature = { readonly numerator: number; readonly denominator: number };
type VelocitySource = number | ((time: Fraction) => number);
type Edit = { apply: (state: PlaybackState) => void; span: SourceSpan };

class TrackState {
    readonly velocities = new Timeline<TimePoint<VelocitySource>>();
    readonly programs = new Timeline<TimePoint<number>>();
    readonly shifts = new Timeline<TimePoint<number>>();

    constructor(private readonly parent?: TrackState) {}

    velocity(at: Fraction): number {
        const value = this.velocities.at(at)?.value ?? this.parent?.velocity(at) ?? DEFAULT_VELOCITY;
        return typeof value === "number" ? value : value(at.clone());
    }

    program(at: Fraction): number {
        return this.programs.at(at)?.value ?? this.parent?.program(at) ?? DEFAULT_PROGRAM;
    }
}

/** 全谱共享速度和拍号，各轨独立记录力度、音色和移调 */
export class ScoreTimelines {
    readonly tempo = new Timeline<TempoPoint>();
    readonly signatures = new Timeline<TimePoint<TimeSignature | undefined>>();
    private readonly tracks = new Map<Track, TrackState>();
    private edit!: { at: Fraction; span: SourceSpan; firstBpm?: Fraction };
    #elapsed?: Clock;

    constructor(readonly root: Track) {
        this.fork(root, new Fraction());
    }

    lane(track: Track): TrackState {
        let lane = this.tracks.get(track);
        if (!lane) {
            lane = new TrackState(track.parent ? this.lane(track.parent) : undefined);
            this.tracks.set(track, lane);
        }
        return lane;
    }

    /** 只继承分叉处的实际值，保留已为子轨预写的点 */
    private fork(track: Track, at: Fraction) {
        const lane = this.lane(track);
        lane.velocities.start({ at, value: lane.velocity(at) });
        lane.programs.start({ at, value: lane.program(at) });
    }

    /** 先按谱面建立状态，再由各次演奏访问读取 */
    resolve(lowering: LoweringResult, diagnostics: Diagnostic[], visit: (node: TemporalNodeBase) => void) {
        const after = new Map<TemporalNodeBase, Edit[]>();
        const absolute: (Edit & { t: Fraction })[] = [];

        /** 节点编辑紧跟该成员，绝对时间编辑在同刻所有节点之后执行 */
        function edit(anchor: TemporalNodeBase | Fraction, apply: Edit["apply"], span?: SourceSpan) {
            if (anchor instanceof Fraction) {
                span ??= { start: 0, end: 0 };
                absolute.push({ t: checkWriteTime(anchor, span).clone(), apply, span });
                return;
            }
            const edits = after.get(anchor) ?? [];
            edits.push({ apply, span: span ?? anchor.ast.sourceSpan });
            after.set(anchor, edits);
        }

        const { timeOrder, forks, attachments } = lowering;
        const time = { edit, diagnostics };
        const setups = new Set(attachments.map(item => item.playbackSetup));
        for (const setup of setups) setup?.(lowering, time);

        const velocities: number[] = [];
        const resolveNode = (node: TemporalNodeBase) => {
            const children = forks.get(node);
            if (children) for (const child of children) this.fork(child, node.t);
            const { track } = node.rootHost;
            node.onPlaybackState?.(this.bind(node.t, track, node.ast.sourceSpan));
            // 同刻的成员可在不同力度记号之后起音，取样只属于这次编译
            velocities[node.order] = this.lane(track).velocity(node.t);
            const edits = after.get(node);
            if (edits) for (const { apply, span } of edits) apply(this.bind(node.t, track, span));
            visit(node);
        };

        // timeOrder 已按起点排列，只需把绝对时间编辑合入这一遍遍历
        let index = 0;
        for (const { t, apply, span } of absolute.sort((a, b) => a.t.compare(b.t))) {
            while (index < timeOrder.length && timeOrder[index].t.compare(t) <= 0) resolveNode(timeOrder[index++]);
            apply(this.bind(t, this.root, span));
        }
        for (; index < timeOrder.length; index++) resolveNode(timeOrder[index]);

        // 起音力度已取样。纯数值速度可以直接返回只读值，用户时钟仍按属性访问求值
        const hasClock = this.tempo.points.some(point => typeof point.value === "function");
        return (node: TemporalNodeBase) => {
            const velocity = velocities[node.order];
            const state = new PlaybackState(this, node.t, node.rootHost.track);
            if (hasClock || velocity === undefined) return this.read(state, velocity);
            const { bpm, seconds } = this.sampleClock(node.t);
            const { timeSignature, program, pitchShift } = state;
            return Object.freeze({ bpm, seconds, timeSignature, velocity, program, pitchShift });
        };
    }

    private bind(at: Fraction, track: Track, span: SourceSpan) {
        this.edit = { at, span };
        return new PlaybackState(this, at, track);
    }

    writeTime(at: Fraction) {
        return checkWriteTime(at, this.edit.span, this.edit.at);
    }

    setBpm(at: Fraction, value: number | Clock) {
        const { span, firstBpm } = this.edit;
        const point = tempoPoint(this.writeTime(at), value, span);
        const continuation = !!firstBpm && at.compare(firstBpm) > 0;
        this.tempo.set({ ...point, continuation });
        this.#elapsed = undefined;
        if (!continuation) this.edit.firstBpm = at;
    }

    /** 读取累计秒数时构建谱面时钟，连续查询共用同一份积分 */
    sampleClock(at: Fraction) {
        this.#elapsed ??= clockFrom(this.tempo.points, new Fraction());
        return this.#elapsed(at.toNumber());
    }

    /** 同一轨道的原始折点，供区间叠加和播放路线投影使用 */
    timeline(track = this.root) {
        const lane = this.lane(track);
        return {
            bpm: this.tempo.points,
            timeSignature: this.signatures.points,
            velocity: lane.velocities.points,
            program: lane.programs.points,
            pitchShift: lane.shifts.points,
        };
    }

    stateAt(time: Fraction, track = this.root) {
        return this.read(new PlaybackState(this, time.clone(), track));
    }

    /** 只读查询按需取值，读移调时无需执行力度函数或时钟 */
    private read(state: PlaybackState, onsetVelocity?: number) {
        return {
            get bpm() { return state.bpm; },
            get seconds() { return state.seconds; },
            get timeSignature() { return state.timeSignature; },
            get velocity() { return onsetVelocity ?? state.velocity; },
            get program() { return state.program; },
            get pitchShift() { return state.pitchShift; },
        };
    }
}

/** 绑定到一个谱面位置和音轨，赋值覆盖该属性从此处起的计划 */
export class PlaybackState {
    private readonly lane: TrackState;

    constructor(private readonly score: ScoreTimelines, private readonly at: Fraction, readonly track: Track) {
        this.lane = score.lane(track);
    }

    get time() { return this.at.clone(); }
    get timeline() { return this.score.timeline(this.track); }

    stateAt(time: Fraction, track = this.track) {
        return new PlaybackState(this.score, time.clone(), track);
    }

    get seconds() { return this.score.sampleClock(this.at).seconds; }
    get clock() { return clockFrom(this.score.tempo.points, this.at); }
    get bpm(): number { return tempoAt(this.score.tempo.at(this.at), this.at).bpm; }
    set bpm(value: number | Clock) { this.score.setBpm(this.at, value); }

    /** 当前可输出的拍号；尚无显式拍号或散板时为 undefined */
    get timeSignature() { return this.score.signatures.at(this.at)?.value; }
    set timeSignature(value: TimeSignature | undefined) {
        const signature = value && Object.freeze({ numerator: value.numerator, denominator: value.denominator });
        this.score.signatures.set({ at: this.score.writeTime(this.at), value: signature });
    }

    get velocity(): number { return this.lane.velocity(this.at); }
    set velocity(value: VelocitySource) {
        this.lane.velocities.set({ at: this.score.writeTime(this.at), value });
    }

    get program() { return this.lane.program(this.at); }
    set program(value: number) {
        this.lane.programs.set({ at: this.score.writeTime(this.at), value });
    }

    get pitchShift() { return this.lane.shifts.at(this.at)?.value ?? 0; }
    set pitchShift(value: number) {
        this.lane.shifts.set({ at: this.score.writeTime(this.at), value });
    }
}

import { ErrorDiagnostic } from "../diagnostic.js";
import { Fraction } from "../fraction.js";
import { DEFAULT_BPM } from "../functions/temporal.js";
import { boundaryIndex } from "../lowering/search.js";
import type { Track } from "../lowering/track.js";
import type { SourceSpan } from "../parser/types.js";
import type { ScoreTimelines, TimeSignature } from "./state.js";
import { nextIndex, stepAt, Timeline, type TimePoint } from "./timeline.js";
import type { PlaybackEvent } from "./event.js";
import type { PerformanceState, PlaybackPlan, PlaybackScorePoint, PlaybackTempoPoint } from "./types.js";

/** 段内纯函数。累计秒数从零开始，严格递增，其导数为 60 / bpm */
export type Clock = (qn: number) => {
    readonly seconds: number;
    readonly bpm: number;
};

/** 所有声部共享一条谱面时钟。折点和末速归属于写入它们的那次编辑 */
export interface TempoPoint extends TimePoint<number | Clock> {
    readonly sourceSpan: SourceSpan;
    /** 同一编辑写入的后续折点属于前段。新编辑或跳转可以整体截断它们 */
    readonly continuation?: boolean;
}

export function tempoPoint(at: Fraction, value: number | Clock, sourceSpan: SourceSpan): TempoPoint {
    const point = { at, value, sourceSpan };
    sampleTempo(point, 0);
    return point;
}

function sampleTempo({ value, sourceSpan }: TempoPoint, qn: number) {
    const sample = typeof value === "number" ? { bpm: value, seconds: qn * 60 / value } : value(qn);
    if (!Number.isFinite(sample.bpm) || sample.bpm <= 0 || !Number.isFinite(sample.seconds)
        || (qn === 0 ? sample.seconds !== 0 : sample.seconds <= 0)) {
        throw new ErrorDiagnostic("E_PLAYBACK_BPM", "时钟须返回有限正速度和从零递增的累计秒数", sourceSpan);
    }
    return sample;
}

interface Segment extends TempoPoint {
    /** 跳入一段的中途时，保留原时钟在演奏轴上的起点 */
    origin?: Fraction;
}
export type ScaleChange = { at: Fraction; factor: Fraction; delta: 1 | -1 };

const initial: Segment = { at: new Fraction(), value: DEFAULT_BPM, sourceSpan: { start: 0, end: 0 } };

/** 每次跳转先取落点的值，再依次取左闭右开区间内的变化 */
function project<T extends { at: Fraction }>(
    points: readonly T[], route: readonly PlaybackScorePoint[], end: Fraction | undefined,
    visit: (point: T | undefined, at: Fraction, shift?: Fraction) => void,
) {
    for (const [index, { performance, score }] of route.entries()) {
        const stop = route[index + 1]?.performance ?? end;
        // 先取精确差值，保证分数拍的原点为零，折点属于右段
        const shift = performance.clone().sub(score);
        let next = nextIndex(points, score);
        visit(points[next - 1], performance, shift);
        for (; next < points.length; next++) {
            const point = points[next];
            const at = point.at.clone().add(shift);
            if (stop && at.compare(stop) >= 0) break;
            visit(point, at);
        }
    }
}

/** 只发布实际变化的拍号和音色，包含回跳恢复与拍内预写 */
export function emitChanges(
    score: ScoreTimelines, route: readonly PlaybackScorePoint[], end: Fraction,
    trackIds: ReadonlyMap<Track, number>, events: PlaybackEvent[],
) {
    let signature: TimeSignature | undefined;
    project(score.signatures.points, route, end, (point, at) => {
        const value = point?.value;
        if (!value || (signature?.numerator === value.numerator && signature.denominator === value.denominator)) return;
        signature = value;
        events.push({ kind: "time-signature", at: at.clone(), ...value });
    });
    for (const [track, id] of trackIds) {
        let program: number | undefined;
        project(score.lane(track).programs.points, route, end, (point, at) => {
            if (!point || point.value === program) return;
            program = point.value;
            events.push({ kind: "program-change", at: at.clone(), track: id, program });
        });
    }
}

/** 一次编辑可以预排多个折点；按编辑起点排序，后写的编辑截断旧计划 */
function projectTempo(points: readonly TempoPoint[], route: readonly PlaybackScorePoint[], end: Fraction | undefined, edits: (readonly TempoPoint[])[]) {
    const line = new Timeline<Segment>();
    const groups: Segment[][] = [];
    project(points, route, end, (point = initial, at, shift) => {
        const segment = { at, value: point.value, sourceSpan: point.sourceSpan, origin: shift && point.at.clone().add(shift) };
        if (!edits.length) return line.set(segment);
        // 跳入曲线中途时，落点也开始一组新的编辑
        if (shift || !point.continuation) groups.push([]);
        groups.at(-1)!.push(segment);
    });

    // 同刻先写谱面，再按访问顺序写入。纯零时长谱保留起点
    for (const group of [...groups, ...edits].sort((a, b) => a[0].at.compare(b[0].at))) {
        for (const point of group) {
            if (end && !point.at.isZero() && point.at.compare(end) >= 0) break;
            line.set(point);
        }
    }
    // 余音只延续退出段的基础末速，倍率仍按各自区间结算
    const last = line.points.at(-1)!;
    if (end && typeof last.value === "function") line.set({ at: end, value: tempoAt(last, end).bpm, sourceSpan: last.sourceSpan });
    return line.points;
}

/** 取瞬时基速；给定倍率时从此处裁剪时钟，倍率只改变物理耗时，保留记谱相位 */
export function tempoAt(segment: Segment = initial, at: Fraction, scale?: number): Pick<PlaybackTempoPoint, "bpm" | "clock"> {
    if (typeof segment.value === "number") return { bpm: segment.value * (scale ?? 1) };
    const offset = at.clone().sub(segment.origin ?? segment.at).toNumber();
    const start = sampleTempo(segment, offset);
    if (scale === undefined) return start;
    return {
        bpm: start.bpm * scale,
        clock(qn) {
            const point = sampleTempo(segment, offset + qn);
            return { bpm: point.bpm * scale, seconds: (point.seconds - start.seconds) / scale };
        },
    };
}

/** 同刻的基速与倍率一起结算，每个演奏位置至多发布一个速度点 */
export function compileTempo(
    scoreTempo: readonly TempoPoint[],
    route: readonly PlaybackScorePoint[],
    flowEnd?: Fraction,
    edits: (readonly TempoPoint[])[] = [],
    scales: ScaleChange[] = [],
) {
    const bases = projectTempo(scoreTempo, route, flowEnd, edits);
    const boundaries = scales.length ? [...bases, ...scales].sort((a, b) => a.at.compare(b.at)) : bases;
    const tempoMap: PlaybackTempoPoint[] = [];
    // 即使有效速度相同，状态查询仍需区分原始基速和精确倍率
    const states: { at: Fraction; base: Segment; factor: Fraction }[] = [];
    const active = new Map<Fraction, number>();
    const scale = new Fraction(1);
    let base = initial;
    let lastAt = new Fraction();
    for (const [i, change] of boundaries.entries()) {
        const { at } = change;
        if ("value" in change) base = change;
        else {
            const before = active.get(change.factor) ?? 0;
            const after = before + change.delta;
            active.set(change.factor, after);
            if (before === 0 && after > 0) scale.mul(change.factor);
            else if (before > 0 && after === 0) scale.div(change.factor);
        }
        if (boundaries[i + 1]?.at.equals(at)) continue;

        const previous = states.at(-1);
        if (previous?.base === base && scale.equals(previous.factor)) continue;
        states.push({ at, base, factor: scale.equals(1) ? Fraction.ONE : scale.clone() });
        const last = tempoMap.at(-1);
        const segment = tempoAt(base, at, scale.toNumber());
        if (!Number.isFinite(segment.bpm) || segment.bpm <= 0) {
            throw new ErrorDiagnostic("E_PLAYBACK_BPM", "有效速度必须为有限正数", base.sourceSpan);
        }
        if (last && !last.clock && !segment.clock && last.bpm === segment.bpm) continue;
        const seconds = last ? read(last, at.clone().sub(lastAt).toNumber()).seconds : 0;
        if (last && (!Number.isFinite(seconds) || seconds <= last.seconds)) {
            throw new ErrorDiagnostic("E_PLAYBACK_BPM", "时钟的累计秒数必须严格递增", previous!.base.sourceSpan);
        }
        tempoMap.push({ performance: at.toNumber(), seconds, ...segment });
        lastAt = at;
    }

    function stateAt(time: Fraction): PerformanceState {
        const at = time.compare(0) < 0 ? new Fraction() : time;
        const { base, factor } = states[nextIndex(states, at) - 1];
        const { bpm } = tempoAt(base, at);
        return {
            bpm,
            get bpmScale() { return factor.clone(); },
            effectiveBpm: bpm * factor.toNumber(),
        };
    }
    return { tempoMap, stateAt };
}

/** 空速度表按默认速度从 0 开始 */
const DEFAULT_TEMPO: PlaybackTempoPoint = Object.freeze({ performance: 0, seconds: 0, bpm: DEFAULT_BPM });

/** 从指定位置重新计时的快照，后续写入不会改变它 */
export function clockFrom(points: readonly TempoPoint[], at: Fraction): Clock {
    const { tempoMap } = compileTempo(points, [{ performance: new Fraction(), score: at }]);
    return qn => readAt(tempoMap, qn);
}

function read(point: PlaybackTempoPoint, qn: number) {
    const sample = point.clock?.(qn);
    return {
        bpm: sample?.bpm ?? point.bpm,
        seconds: point.seconds + (sample?.seconds ?? qn * 60 / point.bpm),
    };
}

function readAt(tempoMap: readonly PlaybackTempoPoint[], performanceTime: number) {
    const target = Math.max(0, performanceTime);
    const point = stepAt(tempoMap, item => item.performance <= target) ?? DEFAULT_TEMPO;
    return read(point, target - point.performance);
}

/** 演奏位置的瞬时速度，含所有区间倍率 */
export function performanceTimeToBpm(tempoMap: readonly PlaybackTempoPoint[], performanceTime: number): number {
    if (Number.isNaN(performanceTime)) return NaN;
    return readAt(tempoMap, performanceTime).bpm;
}

/** 演奏 QN 换算为秒。负值按 0 处理，超过计划终点时按最后速度外推 */
export function performanceTimeToSeconds(tempoMap: readonly PlaybackTempoPoint[], performanceTime: number): number {
    return readAt(tempoMap, performanceTime).seconds;
}

/** 精确命中时直接返回边界，避免逆算舍入将播放指针送回跳转前 */
export function secondsToPerformanceTime(tempoMap: readonly PlaybackTempoPoint[], seconds: number): number {
    const target = Math.max(0, seconds);
    const next = boundaryIndex(tempoMap, item => item.seconds <= target);
    const point = tempoMap[next - 1] ?? DEFAULT_TEMPO;
    const elapsed = target - point.seconds;
    if (elapsed === 0) return point.performance;
    if (!point.clock) return point.performance + elapsed * point.bpm / 60;

    // 只要求时钟单调。在有限段内二分，最后一段总按恒速外推
    let low = 0;
    let high = tempoMap[next].performance - point.performance;
    for (let i = 0; i < 60; i++) {
        const middle = (low + high) / 2;
        const at = point.clock(middle).seconds;
        if (at === elapsed || middle === low || middle === high) return point.performance + middle;
        if (at < elapsed) low = middle;
        else high = middle;
    }
    return point.performance + (low + high) / 2;
}

/** 演奏进度换算为谱面进度 */
export function performanceTimeToScoreTime(scoreMap: readonly PlaybackScorePoint[], performanceTime: number): number {
    const target = Math.max(0, performanceTime);
    const point = stepAt(scoreMap, item => item.performance.toNumber() <= target);
    return point ? point.score.toNumber() + (target - point.performance.toNumber()) : target;
}

/**
 * 谱面位置换算为演奏时间，供“点击谱面从这里播放”使用
 *
 * 反复让同一个谱面位置对应多段演奏时间，这里取最早的一遍。
 */
export function scoreTimeToPerformanceTime(scoreMap: readonly PlaybackScorePoint[], scoreTime: number): number {
    const target = Math.max(0, scoreTime);
    let nextReachable: PlaybackScorePoint | undefined;
    for (let i = 0; i < scoreMap.length; i++) {
        const point = scoreMap[i];
        const score = point.score.toNumber();
        if (score > target) {
            if (!nextReachable || score < nextReachable.score.toNumber()) nextReachable = point;
            continue;
        }
        const next = scoreMap[i + 1];
        // 分数拍的右端点属于下一段，先以 Fraction 求出完整的记谱边界
        if (next && target >= point.score.clone().add(next.performance).sub(point.performance).toNumber()) continue;
        return point.performance.toNumber() + (target - score);
    }
    return nextReachable?.performance.toNumber() ?? target;
}

/** 播放秒数换算为谱面位置，尾音期间停留在演奏路线终点 */
export function secondsToScoreTime(plan: PlaybackPlan, seconds: number): number {
    const end = plan.flowEnd.toNumber();
    if (seconds >= plan.durationSeconds) return performanceTimeToScoreTime(plan.scoreMap, end);
    const target = Math.max(0, seconds);
    const performance = Math.min(secondsToPerformanceTime(plan.tempoMap, target), end);
    // 匀速反复可能没有对应的变速点。用秒数选取路线，避免逆算的舍入误差跨越跳转
    const point = stepAt(plan.scoreMap, item =>
        performanceTimeToSeconds(plan.tempoMap, item.performance.toNumber()) <= target);
    return point ? point.score.toNumber() + Math.max(0, performance - point.performance.toNumber()) : performance;
}

/** 点击谱面时定位最早的一遍，超过路线终点时钳制到该位置 */
export function scoreTimeToSeconds(plan: PlaybackPlan, scoreTime: number): number {
    const performance = Math.min(
        scoreTimeToPerformanceTime(plan.scoreMap, scoreTime),
        plan.flowEnd.toNumber(),
    );
    return performanceTimeToSeconds(plan.tempoMap, performance);
}
import { Diagnostic, ErrorDiagnostic, WarningDiagnostic } from "../diagnostic.js";
import { Fraction } from "../fraction.js";
import type { Track } from "../lowering/track.js";
import type { LoweringAttachment, LoweringResult } from "../lowering/types.js";
import type { TemporalNodeBase } from "../functions/temporal.js";
import type { SourceSpan } from "../parser/types.js";
import { ScoreTimelines } from "./state.js";
import { boundaryIndex, checkWriteTime, Timeline } from "./timeline.js";
import { comparePlaybackEvents, emitNotes, type SpanEffects } from "./event.js";
import { compileTempo, emitChanges, performanceTimeToSeconds, tempoPoint, type ScaleChange, type TempoPoint } from "./time.js";
import type {
    PlaybackColumnOf,
    PlaybackCursor, PlaybackFlow,
    PlaybackFlowHook,
    PlaybackNote,
    PlaybackOrigin,
    PlaybackPlan,
    PlaybackScorePoint,
    PlaybackSpan,
    PlaybackSpanInput,
    PlaybackTransform,
} from "./types.js";
import { isPlaybackRelation } from "./types.js";

/**
 * 按谱面顺序建立演奏状态和控制流索引，再展开实际访问的列顺序
 *
 * 核心只维护游标、到达次数和标记表，跳转规则全部由函数在自己的 `playbackFlow` 里写：
 * 反复线找最近的段起点标记，房子按本段已回跳过几次决定本遍演不演。
 * 路线只保存连续列的起止索引；游标计数和标记索引每次编译重新建立，不会回写 lowering
 */
function preparePlayback(lowering: LoweringResult, diagnostics: Diagnostic[], maxFlowSteps: number) {
    const { columns, attachments, rootTrack } = lowering;
    if (!Number.isSafeInteger(maxFlowSteps) || maxFlowSteps <= 0) {
        throw new ErrorDiagnostic(
            "E_PLAYBACK_FLOW_LIMIT",
            "maxFlowSteps 必须是正整数",
            columns[0]?.[0]?.ast.sourceSpan ?? { start: 0, end: 0 },
        );
    }

    const runs: [first: number, stop: number][] = [];
    // 折叠成员不单独占列，标记和关系端点都按宿主所在的列定位
    const resolveColumn: PlaybackColumnOf = (node, edge) => {
        const host = node.rootHost;
        const first = boundaryIndex(columns, column => column.t.compare(host.t) < 0);
        // 同刻可以有多列，只在这些列里按对象身份找宿主
        for (let index = first; index < columns.length && columns[index].t.equals(host.t); index++) {
            if (!columns[index].includes(host)) continue;
            if (edge !== "end" || host.T.isZero()) return index;
            // 一个被标签引用的事件，其完整时值覆盖了多个时间列；终点查询不包含结束时刻的列
            const finish = host.t.clone().add(host.T);
            return boundaryIndex(columns, column => column.t.compare(finish) < 0) - 1;
        }
    };

    // 收集流的控制信息，并直接按生效列建立索引
    const marked = new Map<string, number[]>(); // 用于查询最近的标签的列
    const hooksByColumn: { hook: PlaybackFlowHook; sourceSpan: SourceSpan }[][] = [];
    const validColumn = (index: number) => Number.isSafeInteger(index) && index >= 0 && index < columns.length;
    /** 校验控制流声明的范围，并将它登记到每个有效列 */
    const addHook = (owner: TemporalNodeBase | LoweringAttachment, sourceSpan: SourceSpan) => {
        const hook = (owner as Partial<PlaybackFlow>).playbackFlow?.(resolveColumn);
        if (!hook) return;
        const [from, to] = hook.range ?? [0, columns.length - 1];
        if (hook.range && (!validColumn(from) || !validColumn(to) || from > to)) {
            throw new ErrorDiagnostic(
                "E_PLAYBACK_FLOW_RANGE",
                "播放控制流范围 [{from}, {to}] 超出时间列边界",
                sourceSpan,
                { from, to },
            );
        }
        const registered = { hook, sourceSpan };
        // 预先按范围分发，执行时只检查当前列相关的声明。
        for (let at = from; at <= to; at++) {
            (hooksByColumn[at] ??= []).push(registered);
        }
    };
    const score = new ScoreTimelines(rootTrack);
    // timeOrder 保留了折叠成员，内部节点发布的控制流和标记也必须参与编译
    const stateOf = score.resolve(lowering, diagnostics, node => {
        addHook(node, node.ast.sourceSpan);
        const marks = node.playbackMarks?.();
        if (!marks?.length) return;
        const at = resolveColumn(node);
        if (at === undefined) return;
        for (const mark of marks) {
            const list = marked.get(mark);
            if (list) list.push(at);
            else marked.set(mark, [at]);
        }
    });
    // 附件通过同一个能力接口声明控制流，核心无需判断具体附件种类
    for (const attach of attachments) {
        addHook(attach, attach.sourceSpan ?? { start: 0, end: 0 });
    }
    const result = { score, stateOf, runs };
    // 如果没有任何控制流声明，直接按列顺序播放
    if (!hooksByColumn.length) {
        if (columns.length) runs.push([0, columns.length]);
        return result;
    }

    // 标记按记谱列排序，正向和反向查询都能找到指定方向上最近的一项
    for (const list of marked.values()) list.sort((a, b) => a - b);
    const visits = new Array<number>(columns.length).fill(0);
    let index = 0;
    const cursor: PlaybackCursor = {
        get column() { return index; },
        visits: column => visits[column] ?? 0,
        /** 查找严格位于 from 之前或之后的标记，排除起始列自身 */
        seek(mark, from, direction) {
            const list = marked.get(mark);
            if (!list) return undefined;
            if (direction > 0) return list[boundaryIndex(list, column => column <= from)];
            return list[boundaryIndex(list, column => column < from) - 1];
        },
    };

    const played = new Uint8Array(columns.length);
    let steps = 0;  // 防死循环
    // 先记录到达，再决定本列去留；跳过的列也算一次到达，但不会发布声音
    while (index < columns.length) {
        if (++steps > maxFlowSteps) {
            throw new ErrorDiagnostic(
                "E_PLAYBACK_FLOW_LIMIT",
                "播放控制流访问超过 {maxFlowSteps} 步；可通过 maxFlowSteps 提高展开预算",
                columns[index][0].ast.sourceSpan,
                { maxFlowSteps },
            );
        }
        visits[index]++;
        let jumpTo: number | undefined;
        // 同列多个跳转请求取最早目标；停止请求立即结束整个计划
        for (const { hook, sourceSpan } of hooksByColumn[index] ?? []) {
            const action = hook.run(cursor);
            if (!action) continue;
            // stop 提前结束时，后面的列不算“任何一遍都不会演奏”
            if (action.kind === "stop") return result;
            if (action.column !== columns.length && !validColumn(action.column)) {
                throw new ErrorDiagnostic(
                    "E_PLAYBACK_FLOW_JUMP",
                    "播放控制流跳转目标 {column} 超出时间列边界",
                    sourceSpan,
                    { column: action.column },
                );
            }
            // 取最小的跳转目标到最前面
            jumpTo = Math.min(jumpTo ?? Infinity, action.column);
        }
        if (jumpTo !== undefined) {
            index = jumpTo;
            continue;
        }
        // 记录最终的播放顺序，顺序经过的列只占一个区间
        played[index] = 1;
        const last = runs.at(-1);
        if (last?.[1] === index) last[1]++;
        else runs.push([index, index + 1]);
        index++;
    }
    // 正常走到文末才报告从未演奏的正时值列；换行、声部头、回跳小节线等零时值列不算未演奏
    let previousMissing = false;
    for (let index = 0; index < columns.length; index++) {
        const missing = !played[index] && columns[index].some(node => !node.T.isZero());
        if (missing && !previousMissing) {
            diagnostics.push(new WarningDiagnostic(
                "W_PLAYBACK_COLUMN_NEVER_PLAYED",
                "这里在任何一遍里都不会演奏",
                columns[index][0].ast.sourceSpan,
            ));
        }
        previousMissing = missing;
    }
    return result;
}

/** 沿展开后的路线同步发布音段，所有结构调整在返回前完成 */
function playRoute(lowering: LoweringResult, diagnostics: Diagnostic[], maxFlowSteps: number) {
    const { score, stateOf, runs } = preparePlayback(lowering, diagnostics, maxFlowSteps);
    // notes 是 spans 中有声对象的引用视图，结构修改只需维护同一份边界
    const spans: PlaybackSpan[] = [];
    const notes: PlaybackNote[] = [];
    const tempoEdits: (readonly TempoPoint[])[] = [];
    const factors = new Map<object, Fraction>();
    const effects = new Map<PlaybackSpan, SpanEffects>();
    const noTransforms: readonly PlaybackTransform[] = [];

    function transform(note: PlaybackNote, apply: PlaybackTransform) {
        const entry = effects.get(note);
        if (!entry?.transforms) {
            throw new ErrorDiagnostic("E_PLAYBACK_TRANSFORM_TARGET", "声音变换目标必须属于当前计划的已发布音段",
                note.sourceSpans?.[0] ?? { start: 0, end: 0 });
        }
        entry.transforms = [...entry.transforms, apply];
    }

    /** 为一次节点访问建立独立来源身份，收集区间、控制和各阶段的处理声明 */
    function play(
        node: TemporalNodeBase,
        following: SpanEffects = {},
        ancestors: readonly PlaybackOrigin[] = [],
    ) {
        if (!node.emitPlayback) return;
        // 折叠成员沿用正文事件的轨发声，倚音各声部的私有轨因此并入宿主轨
        const host = node.rootHost;
        const track = host.track;
        const { sourceSpan } = node.ast;
        const start = node.t.clone().add(shift);
        const duration = node.playDuration ?? host.T;
        // Fraction 和来源对象也可被原地修改，单独冻结外层 span 不足以保护共享数据
        const lineage = Object.freeze([...ancestors, Object.freeze({ node })]);
        // 当前目标使用进入时的效果快照；子节点序列按需复制，内部新增效果不会回灌外层
        const { transforms: inheritedTransforms = noTransforms, scales } = following;
        let children: SpanEffects | undefined;
        let tempo: Timeline<TempoPoint> | undefined;

        /** 复制可变的时间和源码位置，避免结构修改影响输入或另一遍访问 */
        function publishSpan<Input extends PlaybackSpanInput>(input: Input, transforms?: readonly PlaybackTransform[]) {
            const span = {
                ...input,
                start: input.start.clone(),
                end: input.end.clone(),
                track,
                origins: lineage,
                sourceSpans: Object.freeze([Object.freeze({ ...sourceSpan })]),
            };
            spans.push(span);
            effects.set(span, { transforms, scales });
            return span;
        }

        node.emitPlayback({
            spans, notes, diagnostics, transform,
            start,
            end: start.clone().add(duration),
            track,
            stateAt: (target = node, lane) => target instanceof Fraction
                ? score.stateAt(target, lane ?? track)
                : stateOf(target),
            span(input) { publishSpan(input); },
            /** 有声目标沿用已发布的区间对象，只额外登记声音变换 */
            note(input) { notes.push(publishSpan(input, inheritedTransforms)); },
            /** 延长原区间，并把当前访问携带的效果定位到新增部分 */
            extend(span) {
                const entry = effects.get(span);
                if (!entry || !span.end.equals(start) || duration.compare(0) <= 0) {
                    throw new ErrorDiagnostic("E_PLAYBACK_EXTEND_RANGE", "扩展必须接续当前计划内的区间且时值为正", sourceSpan);
                }
                span.end.add(duration);
                if (!entry.scales && !scales) return;

                const ratio = start.clone().sub(span.start).div(span.end.clone().sub(span.start));
                // 比例以总时长为分母；延长后重新标定，保持既有效果的实际起点不动
                const extended = (entry.scales ?? []).map(scale => scale.startRatio
                    ? { ...scale, startRatio: scale.startRatio.clone().mul(ratio) }
                    : scale);
                // 新效果从旧终点开始；保存比例后，后续整体结构缩放仍能同步移动它的起点
                for (const scale of scales ?? []) extended.push({ ...scale, startRatio: ratio });
                entry.scales = extended;
            },
            setTempo(at, value) {
                const point = tempoPoint(checkWriteTime(at, sourceSpan, start), value, sourceSpan);
                if (!tempo) {
                    tempo = new Timeline<TempoPoint>();
                    tempoEdits.push(tempo.points);
                }
                tempo.set(point);
            },
            /** 只登记效果身份和比例，范围等结构与连接确定后再计算 */
            scaleFollowingBpm(key, numerator, denominator = 1, options) {
                if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator)
                    || numerator <= 0 || denominator <= 0) {
                    throw new ErrorDiagnostic("E_PLAYBACK_BPM_SCALE", "速度比例必须是正有理数", sourceSpan);
                }
                // 同一 key 复用同一比例对象，比例相等的不同效果仍可分别计数
                let factor = factors.get(key);
                if (!factor) {
                    factor = new Fraction(numerator, denominator);
                    factors.set(key, factor);
                } else if (!factor.equals(numerator, denominator)) {
                    throw new ErrorDiagnostic("E_PLAYBACK_BPM_SCALE", "同一速度效果 key 必须使用固定比例", sourceSpan);
                }
                const scale = { factor, followConnections: options?.followConnections ?? false };
                following.scales = [...(following.scales ?? []), scale];
            },
            affectFollowing(transform) {
                following.transforms = [...(following.transforms ?? []), transform];
            },
            play: child => play(child, children ??= { ...following }, lineage),
        });
    }

    const scoreMap: PlaybackScorePoint[] = [];
    const flowEnd = new Fraction();
    const shift = new Fraction();   // performance = score + shift
    // 只用实际访问的列划分连续演奏区间，声音拖尾另计
    for (const [first, stop] of runs) {
        // 跳转时演奏进度连续，目标列开始新的记谱区间
        const start = lowering.columns[first].t;
        const boundary = lowering.columns[stop]?.t ?? lowering.duration;
        shift.copyFrom(flowEnd).sub(start);
        // 同一个演奏时刻指向后面最近的谱面时刻，零时长段只发布记号
        if (!boundary.equals(start)) scoreMap.push({ performance: flowEnd.clone(), score: start.clone() });

        // 同列各顶层访问共享演奏坐标，但分别建立自己的效果作用域
        for (let i = first; i < stop; i++) {
            for (const node of lowering.columns[i]) play(node);
        }
        flowEnd.copyFrom(boundary).add(shift);
    }

    // 落点立即遇到 Fine 时，路线止于上一段。空谱仍保留初始映射
    if (!scoreMap.length) scoreMap.push({ performance: new Fraction(), score: new Fraction().sub(shift) });
    const performanceEnd = flowEnd.clone();

    // 所有结构处理已完成；先校验最终边界，再冻结它们供连接和声音阶段共享
    for (const span of spans) {
        if (!Number.isFinite(span.start.toNumber()) || !Number.isFinite(span.end.toNumber())
            || span.start.compare(0) < 0 || span.end.compare(span.start) <= 0) {
            throw new ErrorDiagnostic("E_PLAYBACK_NOTE_RANGE", "音段必须具有非负起点和正时值",
                span.sourceSpans[0]);
        }
        if (span.end.compare(performanceEnd) > 0) performanceEnd.copyFrom(span.end);
        // 来源在发布时已经冻结，区间边界等结构处理结束再冻结
        Object.freeze(span.start);
        Object.freeze(span.end);
        Object.freeze(span);
    }

    /** 只建立一进一出的逻辑连接，保留两个音段各自的边界和修饰 */
    function connect(from: PlaybackNote, to: PlaybackNote) {
        const left = effects.get(from);
        const right = effects.get(to);
        if (!left?.transforms || !right?.transforms || !from.end.equals(to.start)) {
            throw new ErrorDiagnostic("E_PLAYBACK_CONNECTION", "音段连接必须属于当前计划且时间相接",
                from.sourceSpans[0]);
        }
        if (left.next) return left.next === to;
        if (right.previous) return false;
        left.next = to;
        right.previous = from;
        return true;
    }

    // 关系按最终结构匹配逻辑音段，此时还没有装饰音的实际 NoteOn/NoteOff
    const relationContext = { notes, diagnostics, connect };
    for (const attachment of lowering.attachments) {
        if (isPlaybackRelation(attachment)) attachment.applyPlayback(relationContext);
    }
    const scales = factors.size ? collectScales(effects) : [];
    return { score, scoreMap, flowEnd, performanceEnd, notes, effects, tempoEdits, scales };
}

/** 关系确定后，沿连音生效的倍率才有最终的结束位置 */
function collectScales(effects: ReadonlyMap<PlaybackSpan, SpanEffects>) {
    // 每条连音链只从尾端回溯一次，避免每个延长记号都走完整条后缀
    const scaleChanges: ScaleChange[] = [];
    for (const [tail, entry] of effects) {
        if (entry.next || (!entry.scales && !entry.previous)) continue;
        let span: PlaybackSpan | undefined = tail;
        while (span) {
            const effect: SpanEffects = effects.get(span)!;
            for (const { startRatio, factor, followConnections } of effect.scales ?? []) {
                const start = startRatio
                    ? span.start.clone().add(span.end.clone().sub(span.start).mul(startRatio))
                    : span.start;
                const end = followConnections ? tail.end : span.end;
                scaleChanges.push({ at: start, factor, delta: 1 }, { at: end, factor, delta: -1 });
            }
            span = effect.previous;
        }
    }

    return scaleChanges;
}

/**
 * 把 lowering 的时间流编译成完整的演奏计划
 *
 * 谱面演奏状态 -> 控制流展开 -> 音段结构 -> 连接及效果范围 -> 演奏时钟 -> 声音展开 -> 点事件
 * 失败时抛出中断编译的诊断，其 diagnostics 附带此前收集的诊断，不返回部分计划
 */
export function compilePlayback(lowering: LoweringResult, options?: { maxFlowSteps?: number }): PlaybackPlan {
    const diagnostics: Diagnostic[] = [];
    return Diagnostic.capture(diagnostics, () => {
        const route = playRoute(lowering, diagnostics, options?.maxFlowSteps ?? 1 << 16);
        const { score, scoreMap, flowEnd, performanceEnd } = route;
        const { tempoMap, stateAt } = compileTempo(score.tempo.points, scoreMap, flowEnd, route.tempoEdits, route.scales);
        const { events, tracks, trackIds } = emitNotes(lowering.tracks, route.notes, route.effects, { diagnostics, stateAt });
        emitChanges(score, scoreMap, flowEnd, trackIds, events);
        return {
            score,
            events: events.sort(comparePlaybackEvents),
            scoreMap,
            tempoMap,
            tracks,
            performanceDuration: performanceEnd,
            flowEnd,
            durationSeconds: performanceTimeToSeconds(tempoMap, performanceEnd.toNumber()),
            diagnostics,
        };
    });
}
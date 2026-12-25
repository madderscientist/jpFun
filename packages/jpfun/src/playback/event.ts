import { ErrorDiagnostic } from "../diagnostic.js";
import type { Fraction } from "../fraction.js";
import type { Track } from "../lowering/track.js";
import { noteMembers, type TemporalNodeBase } from "../functions/temporal.js";
import type { SourceSpan } from "../parser/types.js";
import type { PlaybackNote, PlaybackSpan, PlaybackTransform, PlaybackTransformContext } from "./types.js";

export type PlaybackNoteId = number;

export interface PlaybackTimeSignatureEvent {
    readonly kind: "time-signature";
    readonly at: Fraction;
    readonly numerator: number;
    readonly denominator: number;
}

export interface PlaybackProgramChangeEvent {
    readonly kind: "program-change";
    readonly at: Fraction;
    readonly track: number;
    readonly program: number;
}

export interface PlaybackNoteOnEvent {
    readonly kind: "note-on";
    readonly at: Fraction;
    readonly noteId: PlaybackNoteId;
    readonly track: number;
    readonly midi: number;
    readonly velocity: number;
    readonly percussion?: true;
    readonly sourceSpans: readonly SourceSpan[];
}

export interface PlaybackNoteOffEvent {
    readonly kind: "note-off";
    readonly at: Fraction;
    readonly noteId: PlaybackNoteId;
    readonly track: number;
    readonly midi: number;
}

export type PlaybackEvent =
    | PlaybackTimeSignatureEvent
    | PlaybackProgramChangeEvent
    | PlaybackNoteOnEvent
    | PlaybackNoteOffEvent;

/** 一次 `play(node)` 访问；对象身份区分同一节点在反复中的不同访问 */
export interface PlaybackOrigin {
    readonly node: TemporalNodeBase;
}

/** 播放目标。full 是借时后仍与宿主同轨、覆盖完整演奏区间的唯一主体 */
export function noteTarget(node: TemporalNodeBase) {
    const wrappers = new Set<TemporalNodeBase>();
    const members = noteMembers(node, wrappers);
    const [member] = members;
    const full = members.length === 1 && member.track === node.track && member.t.equals(node.t)
        && (member.playDuration ?? member.T).equals(node.playDuration ?? node.T) ? member : undefined;
    // 主体可以委托子项发音，包装器只认它直接代发的区间，避免误收附属音
    const sources = members.length > 1 ? new Set(members) : undefined;
    const owns = ({ origins }: PlaybackSpan) => wrappers.has(origins.at(-1)!.node)
        || origins.some(entry => sources ? sources.has(entry.node) : entry.node === member);
    return { node, members, wrappers, full, owns };
}

export type NoteTarget = ReturnType<typeof noteTarget>;

const EVENT_PRIORITY = {
    "time-signature": 0,
    "program-change": 1,
    "note-off": 2,
    "note-on": 3,
} satisfies Record<PlaybackEvent["kind"], number>;

/** 同刻先处理系统状态，再关音和开音；相同类别依赖稳定排序保持原发布次序 */
export function comparePlaybackEvents(left: PlaybackEvent, right: PlaybackEvent) {
    return left.at.compare(right.at) || EVENT_PRIORITY[left.kind] - EVENT_PRIORITY[right.kind];
}

/** 同轨同音才能连成一次发声，打击键和相同 MIDI 的旋律音分开处理 */
export function sameTrackAndPitch(a: PlaybackNote, b: PlaybackNote) {
    return a.track === b.track && a.midi === b.midi && a.percussion === b.percussion;
}

/** 结构阶段登记变换，连接阶段只补充前驱和后继，音段本身可以冻结 */
export interface SpanEffects {
    /** 有声音段都持有变换列表，无声区间只参与速度效果 */
    transforms?: readonly PlaybackTransform[];
    scales?: readonly {
        factor: Fraction;
        followConnections: boolean;
        /** 区间内的归一化起点；外层结构缩放时与区间一起移动 */
        startRatio?: Fraction;
    }[];
    previous?: PlaybackNote;
    next?: PlaybackNote;
}

/** 先在完整连音上展开奏法，再配对交界处的实际子音 */
export function emitNotes(
    trackOrder: readonly Track[],
    notes: readonly PlaybackNote[],
    effects: ReadonlyMap<PlaybackSpan, SpanEffects>,
    context: PlaybackTransformContext,
) {
    const canAbsorb = (from: PlaybackNote, to: PlaybackNote) =>
        sameTrackAndPitch(from, to) && effects.get(to)?.transforms?.length === 0;
    type LinkedNote = PlaybackNote & { id: number; sourceSpans: SourceSpan[] };
    const sounds: (PlaybackNote | undefined)[] = [];
    const groups = new Map<PlaybackNote, { sounds: LinkedNote[]; next?: PlaybackNote }>();

    // 后继无独立变换时直接并入前驱音段，使首段装饰与奏法覆盖连续连音；有新变换时从该处分段并在交界处合并同音
    for (const note of notes) {
        const { previous, transforms, next: following } = effects.get(note)!;
        if (previous && canAbsorb(previous, note)) continue;
        let next = following;
        let end = note.end;
        let merged: Readonly<SourceSpan>[] | undefined;
        while (next && canAbsorb(note, next)) {
            merged ??= [...note.sourceSpans];
            merged.push(...next.sourceSpans);
            end = next.end;
            next = effects.get(next)!.next;
        }

        const sourceSpans = merged ? Object.freeze(merged) : note.sourceSpans;
        if (!transforms?.length && !previous && !next) {
            sounds.push(merged ? { ...note, end, sourceSpans } : note);
            continue;
        }

        // 变换按登记顺序消费上一项的结果，每项对这个逻辑音段只执行一次
        let parts: PlaybackNote[] = [{ ...note, start: note.start.clone(), end: end.clone(), sourceSpans }];
        for (const transform of transforms ?? []) parts = transform(context, parts) ?? parts;

        // 各子音必须留在原区间内；同时收集整体起点，防止声音阶段延迟起音或返回空结果
        let startsHere = false;
        const group: LinkedNote[] = [];
        for (const part of parts) {
            if (!Number.isFinite(part.start.toNumber()) || !Number.isFinite(part.end.toNumber())
                || part.start.compare(note.start) < 0 || part.end.compare(end) > 0 || part.end.compare(part.start) <= 0) {
                throw new ErrorDiagnostic("E_PLAYBACK_TRANSFORM_RANGE", "声音展开必须位于原音段区间内且时值为正", note.sourceSpans[0]);
            }
            startsHere ||= part.start.equals(note.start);
            const sound = { ...part, start: part.start.clone(), end: part.end.clone() };
            // 只有跨段的子音要保留编号并累积来源
            if (previous || next) {
                group.push(Object.assign(sound, { id: sounds.length, sourceSpans: [...part.sourceSpans] }));
            }
            sounds.push(sound);
        }
        if (!startsHere) {
            throw new ErrorDiagnostic("E_PLAYBACK_TRANSFORM_RANGE", "声音展开必须保持原音段的起点", note.sourceSpans[0]);
        }
        if (group.length) groups.set(note, { sounds: group, next });
    }

    // 编译期音段直接引用 Track，输出时再分配连续编号
    // 保留各轨首次发声顺序，-1 表示等待分配轨道编号
    const trackIds = new Map<Track, number>();
    for (const sound of sounds) if (sound) trackIds.set(sound.track, -1);
    // 保留 lowering 的稳定轨道顺序，只过滤未实际发声的轨道
    // 可信扩展若替换成 lowering 之外的 Track，仍按首次 NoteOn 顺序追加
    const order = new Set([...trackOrder, ...trackIds.keys()]);
    const tracks = [...order].filter(track => trackIds.has(track));
    tracks.forEach((track, id) => trackIds.set(track, id));

    // 从每条链的头部往后配对，提前发布的后继也能接上
    for (const [note, first] of groups) {
        if (effects.get(note)!.previous) continue;
        let group = first;
        while (group.next) {
            const { start } = group.next;
            const next = groups.get(group.next)!;
            for (const tail of group.sounds) {
                if (!tail.end.equals(start)) continue;
                const index = next.sounds.findIndex(head => head.start.equals(start) && sameTrackAndPitch(tail, head));
                if (index < 0) continue;
                const head = next.sounds[index];
                tail.end = head.end;
                // 最终给存活链头汇总一次，避免沿长链反复复制来源后缀
                tail.sourceSpans.push(...head.sourceSpans);
                // 以链头替换已配对的子音，起点早于本边界，既不能重复认领又能继续延长
                next.sounds[index] = tail;
                sounds[head.id] = undefined;
            }
            group = next;
        }
    }

    const events: PlaybackEvent[] = [];
    for (const [noteId, sound] of sounds.entries()) {
        if (!sound) continue;
        const { start, end, midi, velocity, percussion, sourceSpans } = sound;
        const track = trackIds.get(sound.track)!;
        events.push(
            { kind: "note-on", at: start.clone(), noteId, track, midi, velocity, ...(percussion && { percussion }), sourceSpans },
            { kind: "note-off", at: end.clone(), noteId, track, midi },
        );
    }
    return { events, tracks, trackIds };
}
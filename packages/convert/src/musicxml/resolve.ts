import { quoteSourceString, tempoCurveDelta, type Fraction } from "jpfun";
import { lowerBoundAt, reportDiagnostic } from "./features.js";
import { canSplitAt, eventEnd, type Fragment } from "./rhythm.js";
import type {
    DirectionPoint, EndingPoint, EndingSpan, Lane, MusicEvent, MusicXmlDiagnostic, ParsedScore,
    Pitch, TempoPoint, WedgePoint, WedgeSpan,
} from "./model.js";

function compareEvents(a: MusicEvent, b: MusicEvent) {
    return a.start.compare(b.start) || a.order - b.order;
}

/** 省略 voice 才广播到同 staff；显式目标缺失时不得改写其他声部 */
function matchingLanes(lanes: readonly Lane[], { partId, staff, voice }: DirectionPoint["location"]) {
    return lanes.filter(lane => lane.partId === partId && lane.staff === staff && (!voice || lane.voice === voice));
}

interface TempoMark {
    direction: DirectionPoint;
    word: DirectionPoint["texts"][number];
    delta: number; // 0 表示恢复定速
    end?: Fraction;
    rejected?: boolean;
}

type TempoTarget = { at: Fraction; bpm?: number };

interface TempoGroup {
    at: Fraction;
    fixed?: ParsedScore["tempoChanges"][number];
    marks: TempoMark[];
    choice?: { mark: TempoMark; lane: Lane; end?: Fraction; target?: TempoTarget };
}

function consumeWord({ direction, word }: TempoMark) {
    direction.texts = direction.texts.filter(item => item !== word);
}

/**
 * 文字和延长线可分写在同刻的不同 direction 中，线的起止点按 part、staff、元素种类和编号配对
 * 同刻各谱表的文字都留作候选，等找到能承载两端的声部后再合并重复标记
 */
function collectTempoMarks(groups: Map<string, TempoGroup>, directions: readonly DirectionPoint[], diagnostics: MusicXmlDiagnostic[]) {
    for (const direction of directions) for (const word of direction.texts) {
        if (word.boxed) continue;
        const text = word.text.replace(/\s+/g, " ");
        const delta = tempoCurveDelta(text);
        if (!delta && !/^(?:a tempo|原速)\.?$/i.test(text)) continue;
        const key = direction.at.toString();
        const group = groups.get(key) ?? { at: direction.at, marks: [] };
        group.marks.push({ direction, word, delta });
        groups.set(key, group);
    }
    const active = new Map<string, { mark: TempoMark; location: MusicXmlDiagnostic["location"] }>();
    const lines = directions.filter(item => item.lines.length).sort((a, b) => a.at.compare(b.at));
    for (const direction of lines) for (const { element, type, number } of direction.lines) {
        const location = { ...direction.location, element };
        const key = `${location.partId}\0${location.staff}\0${element}\0${number}`;
        const previous = active.get(key);
        const marks = groups.get(direction.at.toString())?.marks ?? [];
        const mark = marks.find(item => item.delta && item.direction.location.partId === location.partId
            && item.direction.location.staff === location.staff && (item.direction === direction
                || !direction.texts.length && !item.direction.lines.some(line => line.type === "start")));
        if (type === "start") {
            if (previous) reportDiagnostic(diagnostics, "tempoStop", previous.location);
            active.delete(key);
            if (mark) {
                active.set(key, { mark, location });
                continue;
            }
        } else if (previous) {
            if (type === "stop") {
                previous.mark.end = direction.at;
                active.delete(key);
            } else if (mark && mark !== previous.mark && mark.delta === previous.mark.delta) {
                // 续行重写的术语属于原有曲线
                consumeWord(mark);
                marks.splice(marks.indexOf(mark), 1);
            }
            continue;
        }
        reportDiagnostic(diagnostics, "unsupported", location, element);
    }
    for (const { location } of active.values()) reportDiagnostic(diagnostics, "tempoStop", location);
    // 同刻优先使用明确写了延长线的候选
    for (const { marks } of groups.values()) marks.sort((a, b) => Number(b.end !== undefined) - Number(a.end !== undefined));
}

function placeTempo(score: ParsedScore, mark: TempoMark, following?: TempoTarget): TempoGroup["choice"] {
    const { at, location } = mark.direction;
    if (at.compare(0) < 0 || at.compare(score.end) >= 0) return;
    let limit = mark.end ?? score.end;
    if (following && following.at.compare(limit) < 0) limit = following.at;
    const candidates = mark.delta ? matchingLanes(score.lanes, location) : score.lanes;
    for (const lane of candidates) {
        if (!canSplitAt(lane, at)) continue;
        if (!mark.delta) return { mark, lane };
        const events = lane.origin?.events ?? lane.events;
        let end = limit;
        if (!mark.end) {
            const first = lowerBoundAt(events, at);
            for (let i = first; i < events.length && events[i].start.compare(end) < 0; i++) {
                const event = events[i];
                if (event.start.compare(at) > 0 && event.modifiers.some(item => item.name === "fermata")) {
                    end = event.start;
                    break;
                }
            }
            if (!following && end.equals(score.end)) {
                end = score.measureBoundaries.find(time => time.compare(at) > 0) ?? end;
            }
        }
        const target = following?.at.equals(end) ? following : undefined;
        // 曲末小节线无法承载标签。纯文字优先落在后续最后一个事件的起点，
        // 明确延伸到曲末的线还可用最后一拍的增时线或休止符，目标 BPM 仍取自原终点
        if (end.compare(score.end) >= 0) {
            const last = events.at(-1)?.start;
            end = score.end.clone().sub(1);
            if (last && last.compare(at) > 0 && (!mark.end || last.compare(end) > 0)) end = last;
        }
        if (at.compare(end) < 0 && canSplitAt(lane, end)) return { mark, lane, end, target };
    }
}

/** 同刻定速先行，a tempo 恢复最近的定速，方向一致的终点 BPM 用于计算实际增量 */
function tempoSequence(bpm: number, groups: TempoGroup[], terminal?: TempoPoint) {
    const tempoChanges: ParsedScore["tempoChanges"] = [];
    const tempoCurves: ParsedScore["tempoCurves"] = [];
    let retry = false;
    let original = bpm;
    for (let i = groups.length - 1; i >= 0; i--) {
        const { at, fixed, choice } = groups[i];
        if (fixed) {
            tempoChanges.push(fixed);
            original = fixed.bpm;
            bpm = original;
        }
        if (!choice) continue;
        const { mark, lane, end, target } = choice;
        if (!end) {
            if (bpm !== original) tempoChanges.push({ at, bpm: original, lane });
            bpm = original;
            continue;
        }
        // 无效段之后的起速尚待重算。下一处定速或恢复原速后，各段可以独立校验
        if (bpm <= 0) continue;
        const difference = (target?.bpm ?? bpm) - bpm;
        const delta = difference * mark.delta > 0 ? difference : undefined;
        bpm += delta ?? mark.delta;
        if (bpm <= 0) {
            mark.rejected = true;
            retry = true;
            continue;
        }
        tempoCurves.push({ lane, at, end, text: mark.word.text.replace(/\s+/g, " "), delta });
        if (delta !== undefined && target === terminal) terminal = undefined;
    }
    if (!retry) return { tempoChanges, tempoCurves, terminal };
}

/**
 * 先选定可写的定速，再从后往前确定变速区间，避免被舍弃的标记截断前一段
 * 最后按正序计算 BPM 增量。曲末定速只能作为曲线目标，未用到时报告无法附着
 */
function resolveTempos(score: ParsedScore, directions: DirectionPoint[], tempos: TempoPoint[], diagnostics: MusicXmlDiagnostic[]) {
    const times = new Map<string, TempoGroup>();
    let terminal: TempoPoint | undefined;
    for (const point of tempos.sort((a, b) => a.at.compare(b.at))) {
        const { at, bpm, location } = point;
        if (at.isZero()) continue;
        if (at.equals(score.end)) {
            terminal = point;
            continue;
        }
        const lane = at.compare(0) > 0 && at.compare(score.end) < 0 && score.lanes.find(item => canSplitAt(item, at));
        if (lane) times.set(at.toString(), { at, fixed: { at, bpm, lane }, marks: [] });
        else reportDiagnostic(diagnostics, "directionOutput", location);
    }

    collectTempoMarks(times, directions, diagnostics);
    const groups = [...times.values()].sort((a, b) => b.at.compare(a.at));
    for (;;) {
        let following: TempoTarget | undefined = terminal;
        for (const group of groups) {
            group.choice = undefined;
            for (const mark of group.marks) {
                if (mark.rejected) continue;
                group.choice = placeTempo(score, mark, following);
                if (group.choice) break;
            }
            if (group.fixed) following = group.fixed;
            else if (group.choice) following = { at: group.at };
        }
        // 起速取决于前一段。若目标无效，排除该候选后重新定位前一段的终点及目标 BPM
        const result = tempoSequence(score.tempo, groups, terminal);
        if (!result) continue;
        score.tempoChanges = result.tempoChanges;
        score.tempoCurves = result.tempoCurves;
        if (result.terminal) reportDiagnostic(diagnostics, "directionOutput", result.terminal.location);
        break;
    }
    for (const { marks, choice } of groups) for (const mark of marks) {
        if (!mark.delta) continue;
        if (mark.delta === choice?.mark.delta) consumeWord(mark);
        else if (mark.rejected) {
            reportDiagnostic(diagnostics, "tempoTarget", { ...mark.direction.location, element: "words" });
        } else if (!choice && matchingLanes(score.lanes, mark.direction.location).length) {
            reportDiagnostic(diagnostics, "tempoEndpoints", { ...mark.direction.location, element: "words" });
        }
    }
}

/** 所有 part 扫描结束后配对关系；此阶段只处理语义点，不读取 DOM 或推进游标 */
export function resolveSpans(wedgePoints: WedgePoint[], endingPoints: EndingPoint[], diagnostics: MusicXmlDiagnostic[]) {
    const wedges: WedgeSpan[] = [];
    const activeWedges = new Map<string, WedgePoint>();
    for (const point of wedgePoints.sort((left, right) => left.at.compare(right.at))) {
        const { partId, staff, voice = "" } = point.location;
        const key = `${partId}\0${staff}\0${voice}\0${point.number}`;
        const previous = activeWedges.get(key);
        if (point.type === "stop") {
            if (previous) wedges.push({ from: previous, end: point.at });
            else reportDiagnostic(diagnostics, "wedgeStart", point.location);
            activeWedges.delete(key);
        } else {
            if (previous) reportDiagnostic(diagnostics, "wedgeReplaced", previous.location);
            activeWedges.set(key, point);
        }
    }
    for (const point of activeWedges.values()) reportDiagnostic(diagnostics, "wedgeStop", point.location);

    const endings: EndingSpan[] = [];
    let activeEnding: EndingPoint | undefined;
    for (const point of endingPoints.sort((left, right) => left.at.compare(right.at))) {
        if (point.type === "start") {
            if (activeEnding) reportDiagnostic(diagnostics, "endingReplaced", activeEnding.location);
            activeEnding = point;
        } else if (activeEnding) {
            endings.push({ from: activeEnding, end: point.at, open: point.type === "discontinue" });
            activeEnding = undefined;
        } else reportDiagnostic(diagnostics, "endingStart", point.location);
    }
    if (activeEnding) reportDiagnostic(diagnostics, "endingStop", activeEnding.location);
    return { wedges, endings };
}

function restEvent(start: Fraction, duration: Fraction, order: number): MusicEvent {
    return {
        start, duration, order, rest: true, pitches: [], modifiers: [], slides: [], annotations: [],
        preGraces: [], postGraces: [], lyrics: new Map(),
    };
}

/** 为无起音的有效房子补休止端点，锚点不得覆盖已有长音 */
function anchorEndings(lanes: Lane[], endings: readonly EndingSpan[], directions: readonly DirectionPoint[], order: number) {
    const topLane = lanes[0];
    if (!topLane) return;
    for (const ending of endings) {
        if (ending.from.at.compare(ending.end) >= 0) continue;
        const direction = directions.find(item => item.at.compare(ending.from.at) >= 0 && item.at.compare(ending.end) < 0);
        const hostPartId = direction?.location.partId ?? topLane.partId;
        const hostStaff = direction?.location.staff ?? topLane.staff;
        const hostLanes = lanes.filter(lane => lane.partId === hostPartId && lane.staff === hostStaff);
        if (hostLanes.some(lane => lane.events.some(event =>
            event.start.compare(ending.from.at) >= 0 && event.start.compare(ending.end) < 0))) continue;

        let hostLane = hostLanes.find(lane => !lane.events.some(event =>
            event.start.compare(ending.end) < 0 && eventEnd(event).compare(ending.from.at) > 0));
        if (!hostLane) {
            const voices = hostLanes.map(lane => Number(lane.voice)).filter(Number.isFinite);
            hostLane = { partId: hostPartId, staff: hostStaff, voice: String(Math.max(0, ...voices) + 1), events: [] };
            lanes.push(hostLane);
        }
        hostLane.events.push(restEvent(ending.from.at, ending.end.clone().sub(ending.from.at), order++));
    }
}

/** 文字优先附到所在的持续音，否则取下一次起音，曲末取最后一个事件 */
function textHost(lanes: Lane[], at: Fraction) {
    let previous: MusicEvent | undefined;
    let next: MusicEvent | undefined;
    for (const { events, origin } of lanes) {
        const index = lowerBoundAt(events, at);
        // 异音色拆轨后每轨与原声部逐事件对应，跳过其他音轨发声时生成的占位休止
        const candidate = (i: number) => events[i]?.rest && origin && !origin.events[i].rest ? undefined : events[i];
        const before = candidate(index - 1);
        const after = candidate(index);
        if (before && eventEnd(before).compare(at) > 0) return before;
        if (before && (!previous || compareEvents(before, previous) > 0)) previous = before;
        if (after && (!next || compareEvents(after, next) < 0)) next = after;
    }
    return next ?? previous;
}

/** 已生成曲线的文字由曲线显示，其他文字只附着一次，力度可广播到同谱表的多个声部 */
export function resolveDirections(score: ParsedScore, directions: DirectionPoint[], tempos: TempoPoint[], diagnostics: MusicXmlDiagnostic[]) {
    resolveTempos(score, directions, tempos, diagnostics);
    for (const { location, at, placement, dynamic, texts } of directions) {
        const targets = matchingLanes(score.lanes, location);
        if (dynamic) {
            const mark = { at, name: dynamic, placement, location: { ...location, element: "dynamics" } };
            if (!targets.length) reportDiagnostic(diagnostics, "dynamicHost", mark.location, dynamic);
            for (const lane of targets) (lane.dynamics ??= []).push(mark);
        }
        if (!texts.length) continue;
        const target = textHost(targets, at);
        for (const annotation of texts) {
            if (target) target.annotations.push({ ...annotation, placement });
            else reportDiagnostic(diagnostics, "textHost",
                { ...location, element: annotation.boxed ? "rehearsal" : "words" }, quoteSourceString(annotation.text));
        }
    }
}

/** 拆分重叠事件，所有派生 lane 继承原有的声部身份 */
function splitOverlappingLanes(lanes: readonly Lane[]) {
    return lanes.flatMap(lane => {
        const parallel: Lane[] = [];
        for (const event of lane.events.sort(compareEvents)) {
            const target = parallel.find(candidate => eventEnd(candidate.events.at(-1)!).compare(event.start) <= 0);
            if (target) target.events.push(event);
            else parallel.push({ ...lane, events: [event] });
        }
        return parallel.length ? parallel : [lane];
    });
}

/** 同一事件里的端点依次来自前倚音、主音和后倚音 */
function eventPitches(event: MusicEvent) {
    return event.preGraces.length || event.postGraces.length
        ? [...event.preGraces.flat(), ...event.pitches, ...event.postGraces.flat()]
        : event.pitches;
}

/**
 * program 作用于整条音轨。同一和弦内音色冲突时按乐器 id 分轨，
 * 乐器中途换音色、从和弦转入独奏或交换主副音时，连音仍在原轨上延续
 */
function splitChordPrograms(lane: Lane) {
    const instruments = new Set<string>();
    for (const event of lane.events) {
        for (const pitch of eventPitches(event)) {
            if ((pitch.instrument.program ?? 0) === (event.program ?? 0)) continue;
            instruments.add(event.pitches[0]?.instrument.id ?? "");
            instruments.add(pitch.instrument.id);
        }
    }
    if (!instruments.size) return [lane];

    return Array.from(instruments, (id, index) => {
        const events = lane.events.map(event => {
            const primary = event.pitches[0]?.instrument.id ?? "";
            const host = instruments.has(primary) ? primary === id : index === 0;
            const owns = (pitch: Pitch) => instruments.has(pitch.instrument.id) ? pitch.instrument.id === id : host;
            const pitches = event.pitches.filter(owns);
            // 各轨保留相同的起止位置和连音比例，空缺的倚音列用倚休止同步借时，歌词只写一次
            const member = host ? { ...event } : restEvent(event.start, event.duration, event.order);
            member.timeModification = event.timeModification;
            member.preGraces = event.preGraces.map(group => group.filter(owns));
            member.postGraces = event.postGraces.map(group => group.filter(owns));
            member.pitches = pitches;
            member.rest = !pitches.length;
            if (event.arpeggio && pitches.length && pitches.length < event.pitches.length) {
                // @arp 按整个和弦的槽位错开起奏，保留空槽才能同时维持琶音间距和各音色的连音
                const slots = event.pitches.map(pitch => owns(pitch) ? pitch : undefined);
                member.arpeggio = { ...event.arpeggio, slots };
            }
            const first = pitches[0] ?? eventPitches(member)[0];
            if (first) {
                member.program = first.instrument.program ?? 0;
                member.modifiers = event.modifiers;
                member.slides = event.slides;
            }
            return member;
        });
        return { ...lane, events, origin: lane };
    });
}

/**
 * 先给空房子补休止锚点，序号接续 XML 原有事件，再按起音时间排序并拆分重叠声部
 * 连音成员在各声部内按时间连续后，才能为含多种音色的和弦补齐平行声部
 * resolveDirections 随后在最终的 lane 上选择变速端点、广播力度并为文字选择单个宿主
 */
export function resolveVoices(lanes: Lane[], endings: readonly EndingSpan[], directions: readonly DirectionPoint[], nextOrder: number) {
    anchorEndings(lanes, endings, directions, nextOrder);
    return splitOverlappingLanes(lanes).flatMap(splitChordPrograms);
}

type Fragments = ReadonlyMap<Lane, Fragment[]>;

export interface Relations {
    labels: Map<Pitch | Fragment, string>;
    after: Map<MusicEvent, string[]>;
    footer: string[];
}

/** 单音的音高和首片共享标签，和弦成员则可以独立标注 */
function label({ labels }: Relations, target: Pitch | Fragment) {
    if ("start" in target && target.event?.start.equals(target.start) && target.event.pitches.length === 1) {
        target = target.event.pitches[0];
    }
    const name = labels.get(target) ?? `mx${labels.size}`;
    labels.set(target, name);
    return name;
}

function fragmentAt(parts: Fragment[], at: Fraction) {
    const part = parts[lowerBoundAt(parts, at)];
    if (!part?.start.equals(at)) throw new RangeError(`Missing MusicXML fragment at ${at}`);
    return part;
}

interface PitchPoint {
    lane: Lane;
    event: MusicEvent;
    pitch: Pitch;
}

/** 各记号只收集自己的端点。同一和弦拆轨后按原始成员顺序排序，让同编号的滑音能先停后起 */
function pitchPoints(lanes: Lane[], matches: (pitch: Pitch) => boolean) {
    const points: PitchPoint[] = [];
    for (const lane of lanes) for (const event of lane.events) {
        for (const pitch of eventPitches(event)) if (matches(pitch)) points.push({ lane, event, pitch });
    }
    return points.sort((a, b) => compareEvents(a.event, b.event) || a.pitch.order - b.pitch.order);
}

function linkPitches(out: Relations, name: string, from: PitchPoint, to: PitchPoint) {
    const source = `@${name}(${label(out, from.pitch)}, ${label(out, to.pitch)})`;
    // 跨声部关系在文末写出，确保两个端点都已声明
    if (from.lane !== to.lane) out.footer.push(source);
    else {
        const after = out.after.get(to.event) ?? [];
        after.push(source);
        out.after.set(to.event, after);
    }
}

function resolveTies(score: ParsedScore, out: Relations, diagnostics: MusicXmlDiagnostic[]) {
    const { lanes, endings } = score;
    const active = new Map<string, PitchPoint[]>();
    const unmatched = new Set<Pitch>();
    // 各房子可以接续同一个前音。回跳分支独立消费端点，末个顺接分支将连音延续到房子外
    const branches = endings.filter(({ end }, index) =>
        score.bars.get(end.toString())?.token.includes(":|") || endings[index + 1]?.from.at.equals(end));
    const branch = new Map<string, PitchPoint[]>();
    let index = 0;
    for (const point of pitchPoints(lanes, pitch => pitch.tieStart || pitch.tieStop)) {
        const { event, pitch } = point;
        // 起音点和房子都按时间排列，跳过已结束的分支，包括同刻的空房子
        while (index < branches.length && event.start.compare(branches[index].end) >= 0) {
            branch.clear();
            index++;
        }
        const ending = branches[index];
        const local = ending && event.start.compare(ending.from.at) >= 0 ? branch : active;
        const { partId, staff, voice } = pitch.location;
        const key = `${partId}\0${staff}\0${voice}\0${pitch.step}\0${pitch.alter}\0${pitch.octave}`;
        // 同音齐奏按乐器区分，房子只消费自己分支上的候选
        const candidates = local.get(key) ?? active.get(key)?.slice() ?? [];
        if (pitch.tieStop) {
            const match = candidates.length === 1 ? 0 : candidates.findIndex(p => p.pitch.instrument.id === pitch.instrument.id);
            const previous = candidates[match];
            if (previous) {
                candidates.splice(match, 1);
                unmatched.delete(previous.pitch);
                linkPitches(out, "tie", previous, point);
            } else reportDiagnostic(diagnostics, "tieStart", pitch.location);
        }
        if (pitch.tieStart) {
            candidates.push(point);
            unmatched.add(pitch);
        }
        local.set(key, candidates);
    }
    for (const pitch of unmatched) reportDiagnostic(diagnostics, "tieStop", pitch.location);
}

function resolveGlissandi(score: ParsedScore, out: Relations, diagnostics: MusicXmlDiagnostic[]) {
    const points = pitchPoints(score.lanes, pitch => !!pitch.glissandi?.length);
    const active = new Map<string, { point: PitchPoint; location: MusicXmlDiagnostic["location"] }>();
    for (const point of points) for (const mark of point.pitch.glissandi ?? []) {
        const { pitch, event } = point;
        const location = { ...pitch.location, element: mark.kind };
        const key = `${pitch.location.partId}\0${mark.kind}\0${mark.number}`;
        const previous = active.get(key);
        if (mark.type === "start") {
            if (previous) reportDiagnostic(diagnostics, "glissReplaced", previous.location);
            active.set(key, { point, location });
            continue;
        }
        active.delete(key);
        if (!previous) reportDiagnostic(diagnostics, "glissStart", location);
        else if (previous.point.event.start.equals(event.start)) reportDiagnostic(diagnostics, "glissEndpoints", location);
        else linkPitches(out, "gliss", previous.point, point);
    }
    for (const { location } of active.values()) reportDiagnostic(diagnostics, "glissStop", location);
}

/**
 * 楔形线取原声部区间内的首末发声事件，跳过休止和增时线
 * 异音色拆轨后，端点处静音的声部用对应休止符承载标签，所有成员共用原来的力度斜率
 */
function resolveWedges(score: ParsedScore, fragments: Fragments, out: Relations, diagnostics: MusicXmlDiagnostic[]) {
    if (!score.wedges.length) return;
    const groups = new Map<Lane, Lane[]>();
    for (const lane of score.lanes) {
        const origin = lane.origin ?? lane;
        const group = groups.get(origin) ?? [];
        group.push(lane);
        groups.set(origin, group);
    }
    const origins = [...groups.keys()];
    for (const wedge of score.wedges) {
        const targets = matchingLanes(origins, wedge.from.location);
        if (!targets.length) reportDiagnostic(diagnostics, "wedgeVoice", wedge.from.location);
        for (const origin of targets) {
            const location = { ...wedge.from.location, voice: origin.voice };
            let from: MusicEvent | undefined;
            let to: MusicEvent | undefined;
            for (const event of origin.events) {
                if (event.start.compare(wedge.end) >= 0) break;
                if (event.rest || !event.pitches.length || eventEnd(event).compare(wedge.from.at) <= 0) continue;
                from ??= event;
                to = event;
            }
            if (!from || !to || from === to) {
                reportDiagnostic(diagnostics, "wedgeEndpoints", location);
                continue;
            }
            const delta = wedge.from.type === "crescendo" ? 24 : -24;
            reportDiagnostic(diagnostics, "wedge", location, delta);
            for (const lane of groups.get(origin)!) {
                const parts = fragments.get(lane)!;
                const start = label(out, fragmentAt(parts, from.start));
                const end = label(out, fragmentAt(parts, to.start));
                out.footer.push(`@dyn(${start}, ${end}, ${delta})`);
            }
        }
    }
}

/** 变速端点取精确时刻，长音内部和空档中的标签分别落在切出的增时线和休止符上 */
function resolveTempoCurves(score: ParsedScore, fragments: Fragments, out: Relations) {
    for (const curve of score.tempoCurves) {
        const parts = fragments.get(curve.lane)!;
        const from = label(out, fragmentAt(parts, curve.at));
        const to = label(out, fragmentAt(parts, curve.end));
        const delta = curve.delta === undefined ? "" : `, ${curve.delta}`;
        out.footer.push(`@tempoCurve(${from}, ${to}, ${quoteSourceString(curve.text)}${delta})`);
    }
}

/** 房子覆盖实际输出区间，包含补休、增时线和合并后的多小节休止 */
function resolveEndings(endings: EndingSpan[], fragments: Fragments, out: Relations, diagnostics: MusicXmlDiagnostic[]) {
    for (const ending of endings) {
        let first: Fragment | undefined;
        let last: Fragment | undefined;
        for (const parts of fragments.values()) {
            const start = lowerBoundAt(parts, ending.from.at);
            const stop = lowerBoundAt(parts, ending.end);
            if (start >= stop) continue;
            if (!first || parts[start].start.compare(first.start) < 0) first = parts[start];
            if (!last || parts[stop - 1].start.compare(last.start) > 0) last = parts[stop - 1];
        }
        if (!first || !last) {
            reportDiagnostic(diagnostics, "endingEndpoints", ending.from.location);
            continue;
        }
        const from = label(out, first);
        const to = label(out, last);
        const open = ending.open ? `, open=${to}` : "";
        out.footer.push(`@volta(${from}, ${to}, ${ending.from.passes.join(", ")}${open})`);
    }
}

/**
 * 在时值切分和多小节休止合并完成后分配标签，各记号按自身语义选择音高或片段
 * 同一 lane 内的 tie、gliss 紧跟终点事件的末片，其余跨声部关系和区间记号写在文末
 */
export function resolveRelations(score: ParsedScore, fragments: Fragments, diagnostics: MusicXmlDiagnostic[]) {
    const out: Relations = { labels: new Map(), after: new Map(), footer: [] };
    resolveTies(score, out, diagnostics);
    resolveGlissandi(score, out, diagnostics);
    resolveWedges(score, fragments, out, diagnostics);
    resolveTempoCurves(score, fragments, out);
    resolveEndings(score.endings, fragments, out, diagnostics);
    return out;
}
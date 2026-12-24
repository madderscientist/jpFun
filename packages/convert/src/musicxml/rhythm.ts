import { Fraction } from "jpfun";
import { latestAt, lowerBoundAt, reportDiagnostic } from "./features.js";
import type { Lane, MusicEvent, MusicXmlDiagnostic, ParsedScore } from "./model.js";

/**
 * 每个片段对应一个可标记的音符、增时线或休止符
 * 同一事件切出的片段共享 event，只有 start 与事件起点相同的首片写出起音和歌词
 * start 是全谱绝对起点，written 是写入 jpFun 的书面时值，连音组内按 written × normal / actual 推进时间
 */
export interface Fragment {
    start: Fraction;
    written: Fraction;
    suffix: string;
    event?: MusicEvent;
    restCount?: number;
    tupletStart?: number;
    tupletEnd?: boolean;
}

export function eventEnd(event: MusicEvent) {
    return event.start.clone().add(event.duration);
}

function writtenDuration(duration: Fraction, event?: MusicEvent) {
    const ratio = event?.timeModification;
    return ratio ? duration.mul(ratio.actual, ratio.normal) : duration;
}

function binary(duration: Fraction) {
    return Number.isInteger(Math.log2(duration.denominator));
}

function hasTimedHead(event: MusicEvent) {
    return event.preGraces.length > 0 || event.postGraces.length > 0 || arpeggioSteps(event) > 0;
}

function arpeggioSteps({ arpeggio, pitches }: MusicEvent) {
    return arpeggio ? (arpeggio.slots ?? pitches).length - 1 : 0;
}

/**
 * 把书面时值从大到小拆成二进制片段，用 / 表示减时，首片可用附点吸收后续相邻位
 * 连音组已按 actual/normal 还原书面时值，此时分母必须是 2 的幂才能精确写出
 */
function* durationParts(start: Fraction, end: Fraction, event?: MusicEvent) {
    const ratio = event?.timeModification;
    const duration = writtenDuration(end.clone().sub(start), event);
    if (!binary(duration)) throw new RangeError(`MusicXML duration ${duration} requires a tuplet that jpFun cannot infer`);
    // 原长音的首片为一个四分音符，切分后用附点延长它会改变倚音借时和琶音间距
    const preserveHead = event && event.start.equals(start) && hasTimedHead(event)
        && duration.compare(1) >= 0 && writtenDuration(event.duration.clone(), event).compare(2) >= 0;
    const { numerator, denominator } = duration;
    let left = numerator;
    while (left > 0) {
        const power = Math.max(0, Math.log2(denominator) - Math.floor(Math.log2(left)));
        let unit = denominator / 2 ** power;
        const before = left;
        left -= unit;
        let dots = 0;
        if (!preserveHead && before === numerator && numerator < 2 * denominator) {
            while (unit > 1 && left >= unit / 2) {
                unit /= 2;
                left -= unit;
                dots++;
            }
        }
        const written = new Fraction(before - left, denominator);
        yield { start, written, event, suffix: "/".repeat(power) + ".".repeat(dots) };
        // 两个控制点之间可能还要拆出多个记号，按每个记号在原谱中的实际时值推进起点
        if (left) start = start.clone().add(ratio ? written.clone().mul(ratio.normal, ratio.actual) : written);
    }
}

/**
 * jpFun 的前倚音每列默认借 1/8 QN，最多借首片的一半。琶音每个间隔为 1/8 QN，
 * 总延迟最多占借时后剩余时值的一半。两项都要保持，后倚音还依赖首片的结束位置
 * 先按实际时值求下限，再按连音比例换算，向上取能用单个记号写出的时值
 */
function minimumHead(event: MusicEvent, end: Fraction) {
    const head = durationParts(event.start, end, event).next().value!.written;
    if (event.postGraces.length) return head;
    const grace = event.preGraces.length;
    const steps = arpeggioSteps(event);
    const required = writtenDuration(new Fraction(Math.max(2 * grace, grace + 2 * steps), 8), event);
    if (required.compare(head) >= 0) return head;

    // 从不超过下限的最大二进制时值开始加附点。例如 5/8 会拆成 1/2 和 1/8，首片下限要上取到 3/4
    const unit = new Fraction(1);
    while (unit.compare(required) > 0) unit.divPow2();
    const minimum = unit.clone();
    while (minimum.compare(required) < 0) minimum.add(unit.divPow2());
    return minimum;
}

/** 已由小节线、换行或调拍号切出的首片是控制点共用的基准，后续标记可复用其末端 */
function prepareTimedHeads(lane: Lane, cuts: Fraction[]) {
    let next = 0;
    for (const event of lane.events) {
        if (!hasTimedHead(event)) continue;
        while (next < cuts.length && cuts[next].compare(event.start) <= 0) next++;
        const end = eventEnd(event);
        const cut = cuts[next];
        event.minHead = minimumHead(event, cut && cut.compare(end) < 0 ? cut : end);
    }
}

/** 连音组按书面时值判定，控制点切分和整组补足最短单位共用首片下限 */
export function canSplitAt(lane: Lane, at: Fraction, required = false) {
    const index = lowerBoundAt(lane.events, at);
    if (lane.events[index]?.start.equals(at)) return true;
    const event = lane.events[index - 1];
    if (!event || eventEnd(event).compare(at) <= 0) return binary(at);
    const offset = writtenDuration(at.clone().sub(event.start), event);
    return binary(offset) && (required || !event.minHead || offset.compare(event.minHead) >= 0);
}

/**
 * 小节线和换行是全谱边界，调拍号优先放到可以保持起奏的声部
 * 必须缩短首片时，同一和弦的音色轨共用强制切点以保持同步，调拍号只写在选中的声部
 */
export function prepareRhythm(score: ParsedScore, barsPerLine: number) {
    const lineBreaks = score.lineBreaks.length ? score.lineBreaks
        : score.measureBoundaries.filter((_, index) => (index + 1) % barsPerLine === 0);
    const breaks = new Set(lineBreaks.map(at => at.toString()));
    const common = [...score.bars.values()].map(bar => bar.at).concat(lineBreaks).sort((a, b) => a.compare(b));
    const boundaries = new Map<Lane, Fraction[]>();
    for (const lane of score.lanes) {
        boundaries.set(lane, common);
        prepareTimedHeads(lane, common);
    }

    const signatures = new Map<string, Lane>();
    for (const { at } of [...score.keys, ...score.meters]) {
        const key = at.toString();
        if (at.isZero() || signatures.has(key) || !score.lanes.length) continue;
        const safe = score.lanes.find(lane => canSplitAt(lane, at));
        const host = safe ?? score.lanes.find(lane => canSplitAt(lane, at, true));
        if (!host) throw new RangeError(`MusicXML signature at ${at} cannot be represented by jpFun`);
        signatures.set(key, host);
        // 安全切点由调拍号本身登记，只有强制切分才会改变首片下限
        if (safe) continue;
        for (const lane of score.lanes) {
            if (lane !== host && (!host.origin || host.origin !== lane.origin)) continue;
            const times = boundaries.get(lane)!;
            if (times === common) boundaries.set(lane, [...common, at]);
            else times.push(at);
        }
    }
    for (const [lane, times] of boundaries) {
        if (times !== common) prepareTimedHeads(lane, times.sort((a, b) => a.compare(b)));
    }
    return { breaks, boundaries, signatures };
}

/**
 * jpFun 用组内最短的书面时值作单位，书面总时值除以它得到 actual，实际总时值除以它得到 normal
 * 控制点切分和附点合并都会改变最短单位，因此要等整组片段展开后再计算比例
 */
function finishTuplet(parts: Fragment[], first: number, end: Fraction, breaks: Set<string>) {
    const head = parts[first];
    const { actual, normal } = head.event!.timeModification!;
    const length = end.clone().sub(head.start);
    let shortest = head.written;
    let denominator = length.denominator;
    for (let i = first; i < parts.length; i++) {
        const part = parts[i];
        if (i !== first) breaks.delete(part.start.toString());
        if (part.written.compare(shortest) < 0) shortest = part.written;
        denominator = Math.max(denominator, part.written.denominator);
    }
    const units = length.clone().div(shortest);
    if (units.denominator !== 1 || units.clone().mul(actual, normal).denominator !== 1) {
        // 分母都是 2 的幂，取最大分母的倒数作单位，各片段的书面时值和全组实际时值都是它的整数倍
        // 从可拆的最短片段末尾单独取出这个单位。若会影响倚音或琶音，尝试更小的单位
        if (!binary(length)) throw new RangeError("MusicXML tuplet ratio cannot be represented by jpFun");
        let splitIndex = -1;
        let unit = new Fraction();
        for (let i = first; i < parts.length; i++) {
            const part = parts[i];
            const min = part.event?.start.equals(part.start) ? part.event.minHead : undefined;
            const space = part.written.clone().sub(min ?? 0);
            if (space.compare(0) <= 0) continue;
            const candidate = new Fraction(1, denominator);
            while (candidate.compare(space) > 0) candidate.divPow2();
            if (candidate.compare(unit) > 0 || candidate.equals(unit) && part.written.compare(parts[splitIndex].written) < 0) {
                unit = candidate;
                splitIndex = i;
            }
        }
        if (splitIndex < 0) throw new RangeError("MusicXML tuplet cannot be split without changing its ornament timing");
        const part = parts[splitIndex];
        const stop = parts[splitIndex + 1]?.start ?? end;
        const cut = stop.clone().sub(unit.clone().mul(normal, actual));
        parts.splice(splitIndex, 1, ...durationParts(part.start, cut, part.event), ...durationParts(cut, stop, part.event));
        units.copyFrom(length).div(unit);
    }
    parts[first].tupletStart = units.numerator;
    parts.at(-1)!.tupletEnd = true;
}

function tupletEnd(events: readonly MusicEvent[], first: number) {
    const { actual, normal, start } = events[first].timeModification!;
    const continues = (index: number) => {
        const previous = events[index - 1];
        const ratio = events[index]?.timeModification;
        return ratio && !ratio.start && !previous.timeModification?.stop
            && ratio.actual === actual && ratio.normal === normal
            && eventEnd(previous).equals(events[index].start);
    };
    let shortest = events[first].duration;
    let next = first + 1;
    while (continues(next)) {
        // 省略连音括线时，长音可能占多个单位。只在下一组至少还有两个成员时提前分组
        if (!start && next > first + 1 && continues(next + 1)) {
            const elapsed = events[next].start.clone().sub(events[first].start);
            if (binary(elapsed) && (next - first >= actual || elapsed.equals(shortest.clone().mul(actual)))) break;
        }
        if (events[next].duration.compare(shortest) < 0) shortest = events[next].duration;
        next++;
    }
    if (next === first + 1) throw new RangeError("MusicXML tuplet group must contain at least two consecutive events");
    return next;
}

type MultipleRest = { start: Fraction; end: Fraction; count: number };
type Controls = ReadonlyMap<Lane, ReadonlyMap<string, { at: Fraction }>>;

/** @rest 占据全谱时间，所有声部必须同步休止，内部也不能有需要保留的位置 */
function multipleRests(score: ParsedScore, controls: Controls, diagnostics: MusicXmlDiagnostic[]) {
    const accepted = new Map<string, MultipleRest>();
    for (const rest of score.multipleRests) {
        const { start, end, count } = rest;
        const key = start.toString();
        if (accepted.get(key)?.count === count) continue;
        if (!end) {
            reportDiagnostic(diagnostics, "multipleRest", rest.location);
            continue;
        }
        const inside = (at: Fraction) => at.compare(start) > 0 && at.compare(end) < 0;
        const meter = latestAt(score.meters, start)!;
        const length = new Fraction(meter.numerator * 4, meter.denominator);
        const safe = end.clone().sub(start).equals(length.clone().mul(count))
            && ![...accepted.values()].some(other => start.compare(other.end) < 0 && end.compare(other.start) > 0)
            && ![...score.bars.values()].some(bar => bar.token !== "|" && inside(bar.at))
            && score.lanes.length > 0 && score.lanes.every(lane => {
                for (const point of controls.get(lane)!.values()) if (inside(point.at)) return false;
                const first = lowerBoundAt(lane.events, start);
                for (let i = 0; i < count; i++) {
                    const event = lane.events[first + i];
                    if (!event?.rest || event.pitches.length || event.timeModification || event.arpeggio || event.minHead || event.slides.length
                        || event.modifiers.length || event.annotations.length || event.lyrics.size
                        || !event.start.equals(start.clone().add(length.clone().mul(i))) || !event.duration.equals(length)) return false;
                }
                return true;
            });
        if (safe) accepted.set(key, { start, end, count });
        else reportDiagnostic(diagnostics, "multipleRest", rest.location);
    }
    return accepted;
}

/**
 * 按时间顺序合并事件边界与切分点。空档、普通音符和连音组成员共用 appendTo
 * 每个切分点只消费一次，恰好位于事件末尾的控制由下一个片段承载
 */
function buildLane(events: MusicEvent[], end: Fraction, cuts: Fraction[], rests: Map<string, MultipleRest>, breaks: Set<string>) {
    const parts: Fragment[] = [];
    let cursor = new Fraction();
    let nextCut = 0;
    const appendTo = (stop: Fraction, event?: MusicEvent) => {
        while (cursor.compare(stop) < 0) {
            while (nextCut < cuts.length && cuts[nextCut].compare(cursor) <= 0) nextCut++;
            const cut = cuts[nextCut];
            const at = cut && cut.compare(stop) < 0 ? cut : stop;
            for (const part of durationParts(cursor, at, event)) parts.push(part);
            cursor = at;
        }
    };
    for (let i = 0; i < events.length;) {
        const event = events[i];
        appendTo(event.start);
        const rest = rests.get(event.start.toString());
        if (rest) {
            cursor = rest.end;
            parts.push({ start: event.start, written: cursor.clone().sub(event.start), event, suffix: "", restCount: rest.count });
            i += rest.count;
            continue;
        }

        const first = parts.length;
        const next = event.timeModification ? tupletEnd(events, i) : i + 1;
        for (; i < next; i++) {
            appendTo(eventEnd(events[i]), events[i]);
        }
        if (event.timeModification) finishTuplet(parts, first, cursor, breaks);
    }
    appendTo(end);
    return parts;
}

/**
 * 显式换行优先于 barsPerLine。各 lane 共用小节线和换行位置，另按各自的控制点切分
 * 连音组可以跨小节，保留组内小节线并为所有声部取消组内换行。多小节休止整体输出
 */
export function buildFragments(score: ParsedScore, controls: Controls, rhythm: ReturnType<typeof prepareRhythm>, diagnostics: MusicXmlDiagnostic[]) {
    const { breaks, boundaries } = rhythm;
    const rests = multipleRests(score, controls, diagnostics);
    const fragments = new Map<Lane, Fragment[]>();
    for (const lane of score.lanes) {
        const cuts = boundaries.get(lane)!.slice();
        for (const point of controls.get(lane)!.values()) cuts.push(point.at);
        cuts.sort((a, b) => a.compare(b));
        fragments.set(lane, buildLane(lane.events, score.end, cuts, rests, breaks));
    }
    return { fragments, breaks };
}

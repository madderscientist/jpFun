/**
 * MusicXML -> jpFun 的转换流水线
 *
 * 1. parseScore 将 score-partwise 和 score-timewise 统一为每个 part 的小节序列，
 *    用 Fraction 记录全谱绝对时间，按 part、staff、voice 组织音符并拆分重叠声部
 * 2. prepareRhythm 确定结构切点和倚音、琶音的首片时值下限，resolveDirections 再选择速度端点
 *    collectControls 将调号、拍号、速度、力度、音色和反复记号定位到各条 lane，
 *    同时保留变速线和反复房子需要的切分位置
 * 3. buildFragments 把普通音符、连音组和空档统一展开成可标注的片段，
 *    检查多小节休止能否合并，并确定各声部共用的换行位置
 * 4. resolveRelations 在片段确定后绑定连音、滑音、渐强渐弱、变速和房子的端点，
 *    让多条关系可以共用同一个音高、增时线或休止符上的标签
 * 5. renderScore 按系统写出各声部的 N: 和 L:，拼接谱头和文末关系
 *
 * 调用方负责 .mxl 解压、字符解码和 XML 解析
 * 转换器只要求根元素实现 MusicXmlElement 接口，具体 XML 解析器由调用方选择
 */
import { Fraction } from "jpfun";
import {
    child, children, descendants, nameOf, number, text,
    type MusicXmlElement,
} from "./dom.js";
import {
    MusicXmlReader, SOUND_REPEATS, acceptTuplets, directionDynamic, directionTexts, endingPasses, latestAt,
    mergeArpeggio, metronomeBpm, noteArpeggio, noteGlissandi, noteLyrics, noteModifiers, parsePitch,
    parseTimeSignature, partMeasures, placementOf, readInstrument, readTransposition, reportDiagnostic, scoreMetadata,
    timeModification, transposePitch,
} from "./features.js";
import { forStaff, resolveConcertKeys, type PartKeys } from "./keys.js";
import type {
    DirectionPoint, EndingPoint, Lane, MeasureLocation, MeterPoint, MusicXmlDiagnostic,
    ParsedScore, Pitch, RepeatPoint, TempoPoint, WedgePoint,
} from "./model.js";
import type { PitchMode } from "../source.js";
import { resolveDirections, resolveRelations, resolveSpans, resolveVoices } from "./resolve.js";
import { buildFragments, prepareRhythm } from "./rhythm.js";
import { collectControls, renderScore } from "./render.js";

export type { MusicXmlElement, MusicXmlNode } from "./dom.js";
export type { MusicXmlDiagnostic } from "./model.js";

export interface MusicXmlToJpFunOptions {
    pitchMode?: PitchMode;
    barsPerLine?: number;
}

function setBar(bars: ParsedScore["bars"], at: Fraction, token: string) {
    const key = at.toString();
    const current = bars.get(key)?.token;
    if (!current || current === "|") {
        bars.set(key, { at, token });
    } else if (current === "|:" && token.startsWith(":|")) {
        bars.set(key, { at, token: token === ":|" ? ":|:" : `${token} |:` });
    } else if (token === "|:" && current.includes(":|")) {
        bars.set(key, { at, token: current === ":|" ? ":|:" : `${current} |:` });
    } else if (token === "|||" && !current.includes("|:") && !current.includes(":|")) {
        bars.set(key, { at, token });
    }
}

type Instrument = ReturnType<typeof readInstrument>;
type InstrumentChange = { at: Fraction; id: string; instrument: Instrument };
type PartInstruments = { fallback?: Instrument; byId: Map<string, Instrument> };

interface TimedNote {
    tag: "note";
    item: MusicXmlElement;
    measureLocation: MeasureLocation;
    start: Fraction;
    duration: Fraction;
    chord: boolean;
    grace?: MusicXmlElement;
    order: number;
}

interface TimedDirection {
    tag: "direction" | "sound";
    item: MusicXmlElement;
    sound?: MusicXmlElement;
    measureLocation: MeasureLocation;
    at: Fraction;
}

type PartItem = TimedNote | TimedDirection | { tag: "harmony"; measureLocation: MeasureLocation };

function readPartList(root: MusicXmlElement) {
    const partNames = new Map<string, string>();
    const instrumentsByPart = new Map<string, PartInstruments>();
    const partList = child(root, "part-list");
    if (partList) for (const scorePart of children(partList, "score-part")) {
        const partId = scorePart.getAttribute("id") ?? "";
        partNames.set(partId, text(scorePart, "part-name"));
        const byId = new Map<string, Instrument>();
        let fallback: Instrument | undefined;
        // 一个 part 可声明多个 instrument，首个定义同时作为无 id note 的回退
        for (const midi of children(scorePart, "midi-instrument")) {
            const instrument = readInstrument(midi);
            fallback ??= instrument;
            byId.set(midi.getAttribute("id") ?? "", instrument);
        }
        instrumentsByPart.set(partId, { fallback, byId });
    }
    return { partNames, instrumentsByPart };
}

/**
 * backup 或负 offset 可以让后读到的乐器变更作用于先读到的音符
 * 收齐整个 part 后按乐器 id 合并局部修改，同刻按 XML 顺序覆盖
 * 每个音符用起音时刻的同一份状态判断打击乐通道和 program
 */
function instrumentLookup(initial: PartInstruments | undefined, changes: InstrumentChange[]) {
    const timelines = new Map<string, (Instrument & { at: Fraction })[]>();
    const initialFor = (id: string) => initial?.byId.get(id) ?? initial?.fallback;
    for (const { at, id, instrument } of changes.sort((a, b) => a.at.compare(b.at))) {
        const points = timelines.get(id) ?? [];
        points.push({ ...(points.at(-1) ?? initialFor(id)), ...instrument, at });
        timelines.set(id, points);
    }
    const defaultId = initial?.byId.keys().next().value ?? "";
    return (note: MusicXmlElement, at: Fraction) => {
        const id = child(note, "instrument")?.getAttribute("id") || defaultId;
        const points = timelines.get(id);
        const state = (points && latestAt(points, at)) ?? initialFor(id);
        return { id, channel: state?.channel, program: state?.program };
    };
}

function readKeyAttributes(item: MusicXmlElement, at: Fraction, measureLocation: MeasureLocation, partKey: PartKeys) {
    for (const transpose of children(item, "transpose")) {
        partKey.transpositions.push({
            ...readTransposition(transpose, at),
            location: { ...measureLocation, element: "transpose", staff: transpose.getAttribute("number") || undefined },
        });
    }
    const staffCount = child(item, "staves") ? number(item, "staves") : NaN;
    // 只记录允许的编号上限，谱表本身由音符和带编号的 key 决定
    if (Number.isSafeInteger(staffCount) && staffCount >= 0) partKey.staffCounts.push({ at, count: staffCount });
    for (const key of children(item, "key")) {
        const fifths = number(key, "fifths", 0);
        if (!Number.isSafeInteger(fifths)) throw new RangeError("MusicXML fifths must be an integer");
        if (Math.abs(fifths) > 7) throw new RangeError("jpFun supports MusicXML key signatures from -7 to 7 fifths");
        const mode = text(key, "mode").toLowerCase() || "major";
        const staff = key.getAttribute("number") || undefined;
        if (staff) partKey.staves.add(staff);
        partKey.declarations.push({
            at, fifths, mode: mode === "ionian" ? "major" : mode === "aeolian" ? "minor" : mode,
            hidden: key.getAttribute("print-object") === "no",
            location: { ...measureLocation, element: "key", staff },
        });
    }
}

/** 和弦与倚音依赖原始文档顺序，乐器与移调则按每个音符的实际起点查询 */
function readPartItems(
    items: readonly PartItem[], partKey: PartKeys,
    instrumentAt: ReturnType<typeof instrumentLookup>, recordDirection: (entry: TimedDirection) => void,
    diagnostics: MusicXmlDiagnostic[],
) {
    const lanes = new Map<string, Lane>();
    const pendingGraces = new Map<Lane, Pitch[][]>();
    const pitches = new Map<Pitch, Fraction>();
    for (const entry of items) {
        if (entry.tag === "harmony") {
            reportDiagnostic(diagnostics, "unsupported", { ...entry.measureLocation, element: entry.tag }, entry.tag);
            continue;
        }
        if (entry.tag !== "note") {
            recordDirection(entry);
            continue;
        }
        const { item, measureLocation, start, duration, chord, grace, order } = entry;
        const voice = text(item, "voice") || "1";
        const staff = text(item, "staff") || "1";
        partKey.staves.add(staff);
        const location = { ...measureLocation, element: "note", staff, voice };
        const marks = children(item, "notations").flatMap(container => children(container));
        const notations = marks.length ? new MusicXmlReader(marks) : undefined;
        const instrument = instrumentAt(item, start);
        const pitch = parsePitch(item, location, order, instrument, notations);
        const rest = child(item, "rest") !== undefined;
        if (!pitch && !rest) {
            throw new TypeError("MusicXML note must contain pitch, unpitched, or rest");
        }
        if (instrument.channel === 10) {
            reportDiagnostic(diagnostics, "percussion", location);
            continue;
        }
        noteGlissandi(notations, pitch, diagnostics);
        if (pitch) {
            if (child(item, "pitch")) pitches.set(pitch, start);
            else reportDiagnostic(diagnostics, "displayPitch", { ...location, element: "unpitched" });
        }
        // lane 在首次遇到可保留事件时创建，纯打击乐轨不会留下空 lane
        const laneKey = `${staff}\0${voice}`;
        let lane = lanes.get(laneKey);
        if (!lane) {
            lane = { partId: measureLocation.partId, staff, voice, events: [] };
            lanes.set(laneKey, lane);
        }
        const previousEvent = lane.events.at(-1);
        if (grace) {
            if (!pitch) {
                reportDiagnostic(diagnostics, "gracePitch", { ...location, element: "grace" });
                continue;
            }
            notations?.report(diagnostics, location);
            // 后倚音挂到前一事件，前倚音暂存到下一次真实起音
            const stealTimePrevious = grace.getAttribute("steal-time-previous");
            const host = stealTimePrevious ? previousEvent : undefined;
            if (stealTimePrevious && !host) reportDiagnostic(diagnostics, "afterGrace", { ...location, element: "grace" });
            const groups = host?.postGraces ?? pendingGraces.get(lane) ?? [];
            if (chord && groups.length) groups.at(-1)!.push(pitch);
            else groups.push([pitch]);
            if (!host) pendingGraces.set(lane, groups);
            continue;
        }

        let event = chord ? previousEvent : undefined;
        const lyrics = noteLyrics(item);
        const { modifiers, slides } = noteModifiers(notations, diagnostics, location);
        const arpeggio = noteArpeggio(notations, location);
        const tuplets = notations?.readAll("tuplet");
        // chord 成员只有起点和时值都一致时才合并到前一事件
        if (!event || !event.start.equals(start) || !event.duration.equals(duration) || event.rest) {
            event = {
                start, duration, order, pitches: [], rest, modifiers, lyrics, arpeggio, slides,
                program: instrument.program,
                annotations: [],
                preGraces: pendingGraces.get(lane) ?? [],
                postGraces: [],
                timeModification: timeModification(item, tuplets),
            };
            pendingGraces.delete(lane);
            lane.events.push(event);
        } else {
            event.arpeggio = mergeArpeggio(event.arpeggio, arpeggio);
            for (const slide of slides) {
                if (!event.slides.some(item => item.side === slide.side && item.direction === slide.direction)) {
                    event.slides.push(slide);
                }
            }
            for (const modifier of modifiers) {
                if (!event.modifiers.some(item => item.name === modifier.name && item.placement === modifier.placement)) {
                    event.modifiers.push(modifier);
                }
            }
            for (const [verse, words] of lyrics) {
                if (words && !event.lyrics.has(verse)) event.lyrics.set(verse, words);
            }
        }
        acceptTuplets(notations, tuplets, event.timeModification);
        notations?.report(diagnostics, location);
        if (pitch) event.pitches.push(pitch);
    }
    for (const groups of pendingGraces.values()) for (const group of groups) for (const pitch of group) {
        pitches.delete(pitch);
        reportDiagnostic(diagnostics, "graceHost", { ...pitch.location, element: "grace" });
    }
    const shifts = new Map<string, typeof partKey.transpositions>();
    if (partKey.transpositions.length) for (const staff of partKey.staves) shifts.set(staff, forStaff(partKey.transpositions, staff));
    for (const [pitch, at] of pitches) {
        const staff = pitch.location.staff;
        partKey.pitchedStaves.add(staff);
        const timeline = shifts.get(staff);
        const change = timeline && latestAt(timeline, at);
        if (change) transposePitch(pitch, change);
    }
    return lanes.values();
}

/**
 * 每个 part 独立推进游标，以第一个 part 的小节结束时刻对齐全谱
 * 先按 XML 顺序定位音符和方向记号，再由 readPartItems 按原顺序组装和弦与倚音
 * 这样既能查询完整的乐器和移调时间线，又能保留相邻音符之间的关系
 */
function parseScore(root: MusicXmlElement, diagnostics: MusicXmlDiagnostic[]) {
    const { partNames, instrumentsByPart } = readPartList(root);
    const metadata = scoreMetadata(root);

    // 先收集按时间定位的原始语义；关系端点在所有 part 解析完后统一配对
    const lanes: Lane[] = [];
    const meters = new Map<string, MeterPoint>();
    const partKeys: PartKeys[] = [];
    const tempos = new Map<string, TempoPoint>();
    const repeats = new Map<string, RepeatPoint>();
    const directions: DirectionPoint[] = [];
    const wedgePoints: WedgePoint[] = [];
    const endingPoints = new Map<string, EndingPoint>();
    const bars: ParsedScore["bars"] = new Map();
    const measureBoundaries: Fraction[] = [];
    const lineBreaks: Fraction[] = [];
    const multipleRests: ParsedScore["multipleRests"] = [];
    let scoreEnd = new Fraction();
    let order = 0;

    const recordRepeat = (point: RepeatPoint) => {
        const key = `${point.at}\0${point.symbol}`;
        if (!repeats.has(key)) repeats.set(key, point);
    };

    // 小节线样式、反复次数、房子端点和跳转标记共用同一个绝对时刻
    function recordBarline(barline: MusicXmlElement, at: Fraction, measureLocation: MeasureLocation) {
        const repeatElement = child(barline, "repeat");
        const repeat = repeatElement?.getAttribute("direction");
        if (repeat === "forward") setBar(bars, at, "|:");
        else if (repeat === "backward") {
            const timesValue = repeatElement?.getAttribute("times");
            const times = timesValue ? Number(timesValue) : 2;
            if (!Number.isSafeInteger(times) || times < 2) throw new RangeError("MusicXML repeat times must be an integer of at least 2");
            setBar(bars, at, new Array(times - 1).fill(":|").join(" "));
        } else if (text(barline, "bar-style") === "light-heavy") setBar(bars, at, "|||");
        const ending = child(barline, "ending");
        const endingType = ending?.getAttribute("type");
        if (ending && (endingType === "start" || endingType === "stop" || endingType === "discontinue")) {
            const passes = endingPasses(ending.getAttribute("number") ?? "");
            if (passes.length > 0) endingPoints.set(`${at}\0${endingType}\0${passes.join(",")}`, {
                location: { ...measureLocation, element: "ending" },
                at,
                type: endingType,
                passes,
            });
        }
        for (const tag of ["segno", "coda"] as const) {
            const mark = child(barline, tag);
            if (mark) recordRepeat({
                at,
                symbol: tag,
                placement: placementOf(mark),
                location: { ...measureLocation, element: tag },
            });
        }
    }

    // 独立的 sound 和 direction 内的 sound 共用速度与跳转规则
    // 优先采用 sound 的 tempo，metronome 换算出的四分音符 BPM 与最终值一致时才算保留
    function recordDirection({ tag, item, sound, measureLocation, at }: TimedDirection) {
        const tempo = sound?.getAttribute("tempo");
        const reader = tag === "direction" ? new MusicXmlReader([...descendants(item)]) : undefined;
        const metronome = reader?.read("metronome");
        const markedBpm = metronomeBpm(metronome);
        const bpm = tempo ? Number(tempo) : markedBpm;
        if (bpm !== undefined) {
            if (!Number.isFinite(bpm) || bpm <= 0) throw new RangeError("MusicXML tempo must be positive and finite");
            const timeKey = at.toString();
            const previous = tempos.get(timeKey);
            if (previous && previous.bpm !== bpm) {
                reportDiagnostic(diagnostics, "tempoReplaced", previous.location, previous.bpm);
            }
            const element = markedBpm === bpm ? "metronome" : "sound";
            tempos.set(timeKey, { at, bpm, location: { ...measureLocation, element } });
            if (element === "metronome") reader?.accept(metronome);
        }
        const placement = placementOf(item);
        if (reader) {
            const staff = text(item, "staff") || "1";
            const voice = text(item, "voice") || undefined;
            const location = { ...measureLocation, element: tag, staff, voice };
            const dynamics = reader.read("dynamics");
            const dynamic = directionDynamic(dynamics, diagnostics, location);
            reader.accept(dynamics);
            const { texts, repeats: dirRepeats, lines } = directionTexts(reader, placement, location);
            for (const repeat of dirRepeats) recordRepeat({ ...repeat, at });
            if (dynamic || texts.length || lines.length) directions.push({ location, at, placement, dynamic, texts, lines });
            const wedge = reader.read("wedge");
            const wedgeType = wedge?.getAttribute("type");
            if (wedgeType === "crescendo" || wedgeType === "diminuendo" || wedgeType === "stop") {
                wedgePoints.push({
                    location: { ...location, element: "wedge" },
                    at,
                    number: wedge?.getAttribute("number") || "1",
                    type: wedgeType,
                });
                reader.accept(wedge);
            }
            for (const directionType of children(item, "direction-type")) {
                reader.report(diagnostics, location, directionType);
            }
        }
        // 读取 <sound> 上的反复与跳转属性
        if (sound) for (const [attr, symbol] of SOUND_REPEATS) {
            const value = sound.getAttribute(attr)?.trim().toLowerCase();
            if (value && value !== "no") recordRepeat({ at, symbol, placement, location: { ...measureLocation, element: "sound" } });
        }
    }

    // 谱面顺序由 part-list 决定；正文中未登记的 part 按出现顺序排在其后
    const measuresByPart = partMeasures(root);
    const ids = new Set([...partNames.keys(), ...measuresByPart.keys()]);
    const partOrder = new Map([...ids].filter(id => measuresByPart.has(id)).map((id, index) => [id, index]));
    // 第一 part 决定全谱小节边界，其他 part 必须落在同一时间框架内
    const controlPartId = partOrder.keys().next().value;
    const controlMeasureEnds: Fraction[] = [];
    // 每个 part 独立解析，最终事件统一落到从乐谱开头计算的绝对时间
    for (const partId of partOrder.keys()) {
        const measures = measuresByPart.get(partId)!;
        let divisions = 1;
        let partTime = new Fraction();
        let activeMeter = { numerator: 4, denominator: 4 };
        const partKey: PartKeys = {
            staves: new Set(["1"]), pitchedStaves: new Set(), staffCounts: [], measures: [], declarations: [], transpositions: [],
        };
        const items: PartItem[] = [];
        const instrumentChanges: InstrumentChange[] = [];
        const firstRest = multipleRests.length;
        for (let measureIndex = 0; measureIndex < measures.length; measureIndex++) {
            const { body: measure, container: measureContainer } = measures[measureIndex];
            const measureLocation = {
                partId, measureIndex: measureIndex + 1,
                measureNumber: measureContainer.getAttribute("number") ?? undefined,
            };
            // 游标始终保存全谱绝对时间，每次移动都创建新的 Fraction
            partKey.measures.push({ at: partTime, location: measureLocation });
            let cursor = partTime;
            let measureEnd = partTime;
            let chordStart: Fraction | undefined;
            const implicit = measureContainer.getAttribute("implicit") === "yes";
            if (!implicit && measureIndex > 0) {
                setBar(bars, partTime, "|");
                if (partId === controlPartId) measureBoundaries.push(partTime);
            }
            const print = child(measure, "print") ?? (measureContainer === measure ? undefined : child(measureContainer, "print"));
            if (print?.getAttribute("new-system") === "yes" || print?.getAttribute("new-page") === "yes") {
                if (!partTime.isZero()) lineBreaks.push(partTime);
            }
            const barlines: MusicXmlElement[] = [];
            for (const item of children(measure)) {
                const tag = nameOf(item);
                // attributes 从当前游标位置起更新 divisions、拍号、调号和移调
                if (tag === "attributes") {
                    readKeyAttributes(item, cursor, measureLocation, partKey);
                    if (child(item, "divisions")) divisions = number(item, "divisions");
                    if (!Number.isSafeInteger(divisions) || divisions <= 0) throw new RangeError("MusicXML divisions must be a positive integer");
                    const time = child(item, "time");
                    if (time) {
                        activeMeter = parseTimeSignature(time);
                        meters.set(cursor.toString(), { at: cursor, ...activeMeter });
                    }
                    for (const style of children(item, "measure-style")) {
                        if (!child(style, "multiple-rest")) continue;
                        const count = number(style, "multiple-rest");
                        if (!Number.isSafeInteger(count) || count <= 0 || count > 0xffffffff) {
                            throw new RangeError("MusicXML multiple-rest must be a positive integer in 1..4294967295");
                        }
                        multipleRests.push({
                            location: { ...measureLocation, element: "multiple-rest",
                                staff: style.getAttribute("number") || undefined },
                            start: cursor,
                            count,
                        });
                    }
                    continue;
                }
                // backup 和 forward 用于交错书写多个 voice，只移动游标并结束当前和弦
                // 由时值展开阶段按各 lane 的实际空档补休止，避免在别的声部重复补休
                if (tag === "backup" || tag === "forward") {
                    chordStart = undefined;
                    const duration = number(item, "duration");
                    cursor = cursor.clone().add(tag === "backup" ? -duration : duration, divisions);
                    if (cursor.compare(partTime) < 0) throw new RangeError("MusicXML backup moves before the measure start");
                    if (cursor.compare(measureEnd) > 0) measureEnd = cursor;
                    continue;
                }
                if (tag === "direction" || tag === "sound") {
                    const at = tag === "direction" ? cursor.clone().add(number(item, "offset", 0), divisions) : cursor;
                    const sound = tag === "sound" ? item : child(item, "sound");
                    if (sound) for (const midi of children(sound, "midi-instrument")) {
                        instrumentChanges.push({ at, id: midi.getAttribute("id") ?? "", instrument: readInstrument(midi) });
                    }
                    items.push({ tag, item, sound, measureLocation, at });
                    continue;
                }
                if (tag === "barline") {
                    if (item.getAttribute("location") === "middle") recordBarline(item, cursor, measureLocation);
                    else barlines.push(item);
                    continue;
                }
                if (tag !== "note") {
                    if (tag === "harmony") items.push({ tag, measureLocation });
                    continue;
                }
                // 先定位所有音符，打击乐也参与游标与小节长度计算
                const chord = child(item, "chord") !== undefined;
                const grace = child(item, "grace");
                const start = chord && chordStart ? chordStart : cursor;
                if (!chord) chordStart = start;
                const duration = grace ? new Fraction() : new Fraction(number(item, "duration"), divisions);
                items.push({ tag, item, measureLocation, start, duration, chord, grace, order: order++ });
                if (grace) continue;
                if (duration.compare(0) <= 0) throw new RangeError("MusicXML non-grace notes require a positive duration");
                const end = start.clone().add(duration);
                if (!chord) cursor = end;
                if (end.compare(measureEnd) > 0) measureEnd = end;
            }

            // backup 后的最终游标可能早于其他声部的末音，按各声部最远的结束位置计算实际长度
            // 首小节和 implicit 小节允许弱起，普通小节至少占满当前拍号长度
            const controlEnd = controlMeasureEnds[measureIndex];
            if (controlEnd) {
                if (measureEnd.compare(controlEnd) > 0) {
                    throw new RangeError(`MusicXML part ${partId} exceeds the controlling measure duration`);
                }
                measureEnd = controlEnd;
            } else if (!implicit && measureIndex > 0) {
                const expected = partTime.clone().add(activeMeter.numerator * 4, activeMeter.denominator);
                if (measureEnd.compare(expected) < 0) measureEnd = expected;
            }
            if (partId === controlPartId) controlMeasureEnds.push(measureEnd);
            // 左右小节线依赖最终小节长度，中间小节线已在顺序扫描时处理
            for (const barline of barlines) {
                recordBarline(barline, barline.getAttribute("location") === "left" ? partTime : measureEnd, measureLocation);
            }
            partTime = measureEnd;
        }
        if (scoreEnd.compare(partTime) < 0) scoreEnd = partTime;
        for (const rest of multipleRests.slice(firstRest)) {
            const endIndex = rest.location.measureIndex - 1 + rest.count;
            rest.end = endIndex === measures.length ? partTime : partKey.measures[endIndex]?.at;
        }
        // backup 可让 XML 顺序晚于乐谱时间；同刻多次声明时保留最后读到的
        for (const points of [partKey.staffCounts, partKey.transpositions, partKey.declarations]) {
            points.sort((left, right) => left.at.compare(right.at));
        }
        partKeys.push(partKey);
        const instrumentAt = instrumentLookup(instrumentsByPart.get(partId), instrumentChanges);
        lanes.push(...readPartItems(items, partKey, instrumentAt, recordDirection, diagnostics));
        setBar(bars, partTime, "|||");
    }

    const keys = resolveConcertKeys(partKeys, diagnostics);
    const { wedges, endings } = resolveSpans(wedgePoints, [...endingPoints.values()], diagnostics);
    // 只有房子没有音符时也要保留一条 lane 承载生成的端点
    if (endings.length > 0 && lanes.length === 0 && controlPartId !== undefined) {
        lanes.push({ partId: controlPartId, staff: "1", voice: "1", events: [] });
    }
    // 用 jpFun 默认值补齐零时刻的谱头，保留稍后才出现的第一处显式变化
    if (!meters.has("0")) meters.set("0", { at: new Fraction(), numerator: 4, denominator: 4 });
    if (!keys[0]?.at.isZero()) keys.unshift({ at: new Fraction(), fifths: 0, mode: "major" });
    // 输出顺序保持原 part 次序，再按 staff 和 voice 排列
    const score: ParsedScore = {
        ...metadata,
        partNames,
        lanes: resolveVoices(lanes, endings, directions, order).sort((left, right) =>
            partOrder.get(left.partId)! - partOrder.get(right.partId)!
            || Number(left.staff) - Number(right.staff)
            || Number(left.voice) - Number(right.voice)),
        meters: [...meters.values()].sort((left, right) => left.at.compare(right.at)),
        keys,
        tempo: tempos.get("0")?.bpm ?? 120,
        tempoChanges: [],
        tempoCurves: [],
        repeats: [...repeats.values()].sort((left, right) => left.at.compare(right.at)),
        wedges,
        endings,
        bars,
        measureBoundaries,
        lineBreaks,
        multipleRests,
        end: scoreEnd,
    };
    return { score, directions, tempos: [...tempos.values()] };
}

/** 将解析好的 MusicXML 根元素同步转换为 jpFun 源码，并报告未保留或近似转换的语义 */
export function musicXmlToJpFun(root: MusicXmlElement, options: MusicXmlToJpFunOptions = {}) {
    if (!root || root.nodeType !== 1) throw new TypeError("MusicXML root must be an element");
    const pitchMode = options.pitchMode ?? "absolute";
    const barsPerLine = options.barsPerLine ?? 4;
    if (pitchMode !== "relative" && pitchMode !== "absolute") throw new TypeError("pitchMode must be relative or absolute");
    if (!Number.isSafeInteger(barsPerLine) || barsPerLine <= 0) throw new RangeError("barsPerLine must be a positive integer");
    const diagnostics: MusicXmlDiagnostic[] = [];
    const { score, directions, tempos } = parseScore(root, diagnostics);
    const rhythm = prepareRhythm(score, barsPerLine);
    resolveDirections(score, directions, tempos, diagnostics);
    const { keys, controls } = collectControls(score, rhythm.signatures, diagnostics);
    const { fragments, breaks } = buildFragments(score, controls, rhythm, diagnostics);
    const relations = resolveRelations(score, fragments, diagnostics);
    const script = renderScore(score, { pitchMode, keys, controls, fragments, breaks, relations }, diagnostics);
    return { script, diagnostics };
}

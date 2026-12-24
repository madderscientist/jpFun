import {
    child, children, nameOf, number, text,
    type MusicXmlElement,
} from "./dom.js";
import type {
    Arpeggio, DirectionPoint, MusicEvent, MusicXmlDiagnostic, ParsedScore, Pitch, RepeatPoint, RepeatSymbol,
} from "./model.js";
import { NoteNameMap, SHARP_NOTE_NAMES, type Fraction } from "jpfun";

/** 统一两种 MusicXML 根结构中的小节内容与外层小节容器 */
interface MeasureSource {
    body: MusicXmlElement;
    container: MusicXmlElement;
}

const DYNAMIC_NAME = /^(?:p+|f+|mp|mf)$/;
const MAX_ENDING_PASS = 256;
export const SOUND_REPEATS: readonly [string, RepeatSymbol][] = [
    ["segno", "segno"],
    ["coda", "coda"],
    ["dacapo", "dc"],
    ["dalsegno", "ds"],
    ["fine", "fine"],
    ["tocoda", "tocoda"],
];

/** 识别 <words> 中的标准反复跳转与终止术语 */
function repeatWordSymbol(value: string): RepeatSymbol | undefined {
    const normalized = value.trim().replace(/\s+/g, " ");
    if (/^(?:d\.\s*c\.?|da\s+capo)(?:\s+al\s+(?:fine|coda)\.?)?$/i.test(normalized)) return "dc";
    if (/^(?:d\.\s*s\.?|dal\s+segno)(?:\s+al\s+(?:fine|coda)\.?)?$/i.test(normalized)) return "ds";
    if (/^fine\.?$/i.test(normalized)) return "fine";
    if (/^(?:to\s+coda|al\s+coda)\.?$/i.test(normalized)) return "tocoda";
    return undefined;
}

const DIAGNOSTICS = {
    percussion: ["PERCUSSION_SKIPPED", "MIDI channel 10 percussion note was omitted."],
    displayPitch: ["APPROXIMATED", "Unpitched note was converted to a melodic note using its display pitch."],
    afterGrace: ["APPROXIMATED", "After-grace note has no preceding event and was treated as a before-grace note."],
    wedge: ["APPROXIMATED", "Wedge was mapped to note onsets with a fixed velocity change of {value}."],
    unsupported: ["UNSUPPORTED_ELEMENT", "MusicXML <{value}> was omitted."],
    gracePitch: ["UNATTACHED_CONTENT", "Grace note without a pitch was omitted."],
    graceHost: ["UNATTACHED_CONTENT", "Before-grace note has no following event and was omitted."],
    dynamicHost: ["UNATTACHED_CONTENT", "Dynamic {value} has no target voice and was omitted."],
    directionOutput: ["UNATTACHED_CONTENT", "Direction mark has no generated output position and was omitted."],
    tempoReplaced: ["UNATTACHED_CONTENT", "Tempo {value} was replaced by a different tempo at the same time and was omitted."],
    tempoStop: ["UNRESOLVED_RELATION", "Tempo line has no matching stop. Only the tempo words were used."],
    tempoEndpoints: ["UNRESOLVED_RELATION", "Could not place both ends of the tempo change. Its words were retained as text."],
    tempoTarget: ["UNRESOLVED_RELATION", "The tempo change would reach a non-positive BPM. Its words were retained as text."],
    keyConflict: ["APPROXIMATED", "Conflicting concert key signature; the key from part {value} was retained."],
    arpeggioOutput: ["UNSUPPORTED_ELEMENT", "Arpeggiate mark requires at least two pitches in one event and was omitted."],
    multipleRest: ["APPROXIMATED", "Multiple-rest grouping could not be preserved without discarding musical content; individual rests were retained."],
    textHost: ["UNATTACHED_CONTENT", "Text {value} has no target event and was omitted."],
    wedgeStart: ["UNRESOLVED_RELATION", "Wedge stop has no matching start and was omitted."],
    wedgeReplaced: ["UNRESOLVED_RELATION", "Wedge start was replaced before a matching stop and was omitted."],
    wedgeStop: ["UNRESOLVED_RELATION", "Wedge start has no matching stop and was omitted."],
    wedgeVoice: ["UNRESOLVED_RELATION", "Wedge has no target voice and was omitted."],
    wedgeEndpoints: ["UNRESOLVED_RELATION", "Wedge has no two distinct note onsets to use as endpoints and was omitted."],
    endingStart: ["UNRESOLVED_RELATION", "Ending stop has no matching start and was omitted."],
    endingReplaced: ["UNRESOLVED_RELATION", "Ending start was replaced before a matching stop and was omitted."],
    endingStop: ["UNRESOLVED_RELATION", "Ending start has no matching stop and was omitted."],
    endingEndpoints: ["UNRESOLVED_RELATION", "Ending has no event endpoints in its interval and was omitted."],
    tieStart: ["UNRESOLVED_RELATION", "Tie stop has no matching start and was omitted."],
    tieStop: ["UNRESOLVED_RELATION", "Tie start has no matching stop in any ending branch and was omitted."],
    glissStart: ["UNRESOLVED_RELATION", "Glissando stop has no matching start and was omitted."],
    glissStop: ["UNRESOLVED_RELATION", "Glissando start has no matching stop and was omitted."],
    glissReplaced: ["UNRESOLVED_RELATION", "Glissando start was replaced before a matching stop and was omitted."],
    glissEndpoints: ["UNRESOLVED_RELATION", "Glissando endpoints are simultaneous and were omitted."],
    glissStyle: ["APPROXIMATED", "MusicXML <{value}> was converted to a straight glissando arrow."],
    symbolStyle: ["APPROXIMATED", "MusicXML <{value}> was mapped to the default symbol shape."],
} as const;

export function reportDiagnostic(
    diagnostics: MusicXmlDiagnostic[], issue: keyof typeof DIAGNOSTICS,
    location: MusicXmlDiagnostic["location"], value: string | number = "",
) {
    const [kind, message] = DIAGNOSTICS[issue];
    diagnostics.push({ code: `W_MUSICXML_${kind}`, severity: "warning",
        message: message.replace("{value}", () => String(value)), location });
}

/** 查询不改变覆盖状态；解析结果写入语义模型后显式确认，未确认项按 XML 顺序报告 */
export class MusicXmlReader {
    private readonly accepted = new Set<MusicXmlElement>();
    constructor(private readonly elements: readonly MusicXmlElement[]) {}

    read(name: string) {
        return this.elements.find(element => nameOf(element) === name);
    }

    readAll(name: string) {
        return this.elements.filter(element => nameOf(element) === name);
    }

    accept(element: MusicXmlElement | undefined) {
        if (element) this.accepted.add(element);
    }

    report(diagnostics: MusicXmlDiagnostic[], location: MusicXmlDiagnostic["location"], parent?: MusicXmlElement) {
        for (const element of parent ? children(parent) : this.elements) {
            if (this.accepted.has(element)) continue;
            const name = nameOf(element);
            reportDiagnostic(diagnostics, "unsupported", { ...location, element: name }, name);
        }
    }
}

/** 读取上下方位置，非法或缺失值回落到调用方默认值 */
export function placementOf(element: MusicXmlElement, fallback: "above" | "below" = "above") {
    const placement = element.getAttribute("placement");
    return placement === "above" || placement === "below" ? placement : fallback;
}

/** 将 score-partwise 和 score-timewise 统一为每个 part 的小节序列 */
export function partMeasures(root: MusicXmlElement) {
    const result = new Map<string, MeasureSource[]>();
    const rootName = nameOf(root);
    if (rootName === "score-partwise") {
        for (const part of children(root, "part")) result.set(
            part.getAttribute("id") ?? "",
            children(part, "measure").map(measure => ({ body: measure, container: measure })),
        );
        return result;
    }
    if (rootName === "score-timewise") {
        for (const measure of children(root, "measure")) {
            for (const part of children(measure, "part")) {
                const id = part.getAttribute("id") ?? "";
                const list = result.get(id) ?? [];
                list.push({ body: part, container: measure });
                result.set(id, list);
            }
        } return result;
    }
    throw new TypeError(`Unsupported MusicXML root <${rootName}>`);
}

/** 校验 MIDI 乐器字段，并将一基 program 转为内部零基编号 */
export function readInstrument(midi: MusicXmlElement) {
    const instrument: { channel?: number; program?: number } = {};
    if (child(midi, "midi-channel")) {
        instrument.channel = number(midi, "midi-channel");
        if (!Number.isSafeInteger(instrument.channel) || instrument.channel < 1 || instrument.channel > 16) {
            throw new RangeError("MusicXML midi-channel must be an integer in 1..16");
        }
    }
    if (child(midi, "midi-program")) {
        instrument.program = number(midi, "midi-program") - 1;
        if (!Number.isSafeInteger(instrument.program) || instrument.program < 0 || instrument.program > 127) {
            throw new RangeError("MusicXML midi-program must be an integer in 1..128");
        }
    }
    return instrument;
}

/** 文档元数据不参与时间推进；仅完整的页面声明覆盖默认页面 */
export function scoreMetadata(root: MusicXmlElement): Pick<ParsedScore, "title" | "subtitle" | "creator" | "page"> {
    const credits = children(root, "credit");
    const credit = (type: string) => {
        const item = credits.find(value => text(value, "credit-type") === type);
        return item ? text(item, "credit-words") : "";
    };
    const workTitle = text(child(root, "work"), "work-title");
    const title = text(root, "movement-title")
        || (workTitle !== "Untitled Score" && workTitle !== "未命名乐谱" ? workTitle : "")
        || credit("title");
    const subtitle = credit("subtitle");
    const identification = child(root, "identification");
    const creators = identification ? children(identification, "creator") : [];
    const creator = credit("composer") || text(creators.find(item => item.getAttribute("type") === "composer") ?? creators[0]);
    let page: ParsedScore["page"];
    const defaults = child(root, "defaults");
    const scaling = defaults && child(defaults, "scaling");
    const pageLayout = defaults && child(defaults, "page-layout");
    if (scaling && pageLayout && child(pageLayout, "page-width") && child(pageLayout, "page-height")) {
        const pixelsPerTenth = number(scaling, "millimeters") / number(scaling, "tenths") * 96 / 25.4;
        const marginList = children(pageLayout, "page-margins");
        const margins = marginList.find(item => item.getAttribute("type") === "odd") ?? marginList[0];
        if (Number.isFinite(pixelsPerTenth) && pixelsPerTenth > 0) {
            const margin = (side: string, fallback: number) =>
                margins ? number(margins, `${side}-margin`, fallback / pixelsPerTenth) * pixelsPerTenth : fallback;
            page = {
                width: number(pageLayout, "page-width") * pixelsPerTenth,
                height: number(pageLayout, "page-height") * pixelsPerTenth,
                top: margin("top", 48), bottom: margin("bottom", 48),
                left: margin("left", 40), right: margin("right", 40),
            };
        }
    }
    return { title, subtitle, creator, page };
}

/** 解析书面音高及该和弦成员自己的 tie 起止标记 */
export function parsePitch(
    note: MusicXmlElement, location: Pitch["location"], order: number,
    instrument: Pitch["instrument"], notations?: MusicXmlReader,
): Pitch | null {
    const tied = notations?.readAll("tied");
    const pitched = child(note, "pitch");
    const pitch = pitched ?? child(note, "unpitched");
    if (!pitch) return null;
    const step = text(pitch, pitched ? "step" : "display-step").toUpperCase();
    const alter = pitched ? number(pitch, "alter", 0) : 0;
    const octave = number(pitch, pitched ? "octave" : "display-octave");
    if (!/^[A-G]$/.test(step) || !Number.isInteger(alter) || !Number.isInteger(octave)) {
        throw new RangeError("jpFun requires MusicXML pitches with integer step alterations and octaves");
    }
    const ties = children(note, "tie");
    const tieTypes = new Set(ties.map(tie => tie.getAttribute("type")));
    if (tied) for (const tie of tied) {
        const type = tie.getAttribute("type") ?? "";
        tieTypes.add(type);
        if (type === "start" || type === "stop" || type === "continue") notations?.accept(tie);
    }
    return {
        location: { ...location, element: ties.length ? "tie" : tied?.length ? "tied" : nameOf(note) },
        order, instrument,
        step,
        alter,
        octave,
        tieStart: tieTypes.has("start") || tieTypes.has("continue"),
        tieStop: tieTypes.has("stop") || tieTypes.has("continue"),
    };
}

function partitionPoint<T>(items: readonly T[], before: (item: T) => boolean) {
    let low = 0;
    let high = items.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (before(items[middle])) low = middle + 1;
        else high = middle;
    }
    return low;
}

export function lowerBoundAt(items: readonly { start: Fraction }[], at: Fraction) {
    return partitionPoint(items, item => item.start.compare(at) < 0);
}

/** 按时间排序的序列中最后一项 at <= 查询时间，同刻多项时取最后一项 */
export function latestAt<T extends { at: Fraction }>(items: readonly T[], at: Fraction): T | undefined {
    return items[partitionPoint(items, item => item.at.compare(at) <= 0) - 1];
}

export function readTransposition(element: MusicXmlElement, at: Fraction) {
    const chromatic = number(element, "chromatic");
    const diatonic = child(element, "diatonic") ? number(element, "diatonic") : undefined;
    const octaves = number(element, "octave-change", 0);
    if (![chromatic, octaves, diatonic ?? 0].every(Number.isSafeInteger) || child(element, "double")) {
        throw new RangeError("jpFun requires integer MusicXML transposition without octave doubling");
    }
    return { at, chromatic, diatonic, octaves };
}

export function transposePitch(pitch: Pitch, { chromatic, diatonic, octaves }: ReturnType<typeof readTransposition>) {
    const midi = (pitch.octave + 1) * 12 + NoteNameMap[pitch.step] + pitch.alter + chromatic + octaves * 12;
    if (diatonic === undefined) {
        const spelling = SHARP_NOTE_NAMES[((midi % 12) + 12) % 12];
        pitch.step = spelling[0];
        pitch.alter = spelling.length - 1;
        pitch.octave = Math.floor(midi / 12) - 1;
    } else {
        const letters = "CDEFGAB";
        const degree = pitch.octave * 7 + letters.indexOf(pitch.step) + diatonic + octaves * 7;
        pitch.step = letters[((degree % 7) + 7) % 7];
        pitch.octave = Math.floor(degree / 7);
        pitch.alter = midi - (pitch.octave + 1) * 12 - NoteNameMap[pitch.step];
    }
}

const MODIFIERS = {
    articulations: [
        ["accent", "accent"], ["staccato", "staccato"], ["tenuto", "tenuto"],
        ["strong-accent", "marcato"], ["staccatissimo", "staccato"],
    ],
    ornaments: [
        ["trill-mark", "tr"], ["mordent", "mordent"], ["inverted-mordent", "prall"],
        ["turn", "turn"], ["inverted-turn", "iturn"],
    ],
} as const;

const SLIDES = [
    ["scoop", "pre", "up"], ["plop", "pre", "down"],
    ["doit", "post", "up"], ["falloff", "post", "down"],
] as const;

/** 将支持的延长、奏法与装饰音记号转成 jpFun 修饰符 */
export function noteModifiers(notations: MusicXmlReader | undefined, diagnostics: MusicXmlDiagnostic[], location: MusicXmlDiagnostic["location"]) {
    const modifiers: MusicEvent["modifiers"] = [];
    const slides: MusicEvent["slides"] = [];
    if (!notations) return { modifiers, slides };
    const fermata = notations.read("fermata");
    if (fermata) {
        modifiers.push({ name: "fermata", placement: placementOf(fermata, fermata.getAttribute("type") === "inverted" ? "below" : "above") });
        notations.accept(fermata);
    }
    for (const group of ["articulations", "ornaments"] as const) {
        const container = notations.read(group);
        if (!container) continue;
        for (const [tag, name] of MODIFIERS[group]) {
            const mark = child(container, tag);
            if (!mark) continue;
            modifiers.push({ name, placement: placementOf(mark) });
            notations.accept(mark);
            if (tag === "strong-accent" && mark.getAttribute("type") === "down"
                || (tag === "turn" || tag === "inverted-turn") && mark.getAttribute("slash") === "yes") {
                reportDiagnostic(diagnostics, "symbolStyle", { ...location, element: tag }, tag);
            }
        }
        if (group === "articulations") for (const [tag, side, direction] of SLIDES) {
            for (const articulation of children(container, tag)) {
                slides.push({ side, direction });
                notations.accept(articulation);
                if (articulation.getAttribute("line-shape") === "curved"
                    || articulation.getAttribute("line-type") === "wavy") {
                    reportDiagnostic(diagnostics, "glissStyle", { ...location, element: tag }, tag);
                }
            }
        }
        notations.report(diagnostics, location, container);
        notations.accept(container);
    }
    return { modifiers, slides };
}

/** 双音 slide 与 glissando 均是标签关系；与 articulations 下的单音滑音区别处理 */
export function noteGlissandi(notations: MusicXmlReader | undefined, pitch: Pitch | null, diagnostics: MusicXmlDiagnostic[]) {
    if (!notations || !pitch) return;
    for (const kind of ["slide", "glissando"] as const) {
        for (const element of notations.readAll(kind)) {
            const type = element.getAttribute("type");
            if (type !== "start" && type !== "stop") continue;
            (pitch.glissandi ??= []).push({ kind, type, number: element.getAttribute("number") || "1" });
            notations.accept(element);
            if (type === "start" && (kind === "glissando" && element.getAttribute("line-type") !== "solid"
                || element.getAttribute("line-type") === "wavy" || text(element))) {
                reportDiagnostic(diagnostics, "glissStyle", { ...pitch.location, element: kind }, kind);
            }
        }
    }
}

/** 无箭头不覆盖显式方向，两个相反的显式方向不能属于同一和弦 */
export function mergeArpeggio(current?: Arpeggio, next?: Arpeggio) {
    if (!next || next.direction === "none") return current ?? next;
    if (current && current.direction !== "none" && current.direction !== next.direction) {
        throw new RangeError("Conflicting MusicXML arpeggiate directions in one chord");
    }
    return next;
}

/** 读取和弦成员上的琶音方向；none 表示无箭头但仍按自下而上演奏 */
export function noteArpeggio(notations: MusicXmlReader | undefined, location: Pitch["location"]): Arpeggio | undefined {
    if (!notations) return undefined;
    let result: Arpeggio | undefined;
    for (const arpeggiate of notations.readAll("arpeggiate")) {
        const value = arpeggiate.getAttribute("direction") || "none";
        if (value !== "none" && value !== "up" && value !== "down") {
            throw new RangeError(`Unsupported MusicXML arpeggiate direction: ${value}`);
        }
        result = mergeArpeggio(result, { direction: value, location: { ...location, element: "arpeggiate" } });
        notations.accept(arpeggiate);
    }
    return result;
}

/** 解析 tuplet 的实际音数与正常音数，并保留显式组边界 */
export function timeModification(note: MusicXmlElement, tuplets: readonly MusicXmlElement[] | undefined) {
    const modification = child(note, "time-modification");
    if (!modification) return undefined;
    const actual = number(modification, "actual-notes");
    const normal = number(modification, "normal-notes");
    if (!Number.isSafeInteger(actual) || actual < 2 || !Number.isSafeInteger(normal) || normal <= 0) {
        throw new RangeError("MusicXML time-modification requires positive integer actual-notes and normal-notes");
    }
    return {
        actual,
        normal,
        start: tuplets?.some(item => item.getAttribute("type") === "start") ?? false,
        stop: tuplets?.some(item => item.getAttribute("type") === "stop") ?? false,
    };
}

/** 和弦成员可重复声明同一边界；仅确认最终事件确实持有的节奏标记 */
export function acceptTuplets(notations: MusicXmlReader | undefined, tuplets: readonly MusicXmlElement[] | undefined, rhythm: MusicEvent["timeModification"]) {
    if (!notations || !tuplets || !rhythm) return;
    for (const tuplet of tuplets) {
        const type = tuplet.getAttribute("type");
        if ((type === "start" || type === "stop") && rhythm[type]) notations.accept(tuplet);
    }
}

/** 按 verse 收集歌词并用尾部连字符保留音节延续 */
export function noteLyrics(note: MusicXmlElement) {
    const result = new Map<string, string>();
    for (const lyric of children(note, "lyric")) {
        const verse = lyric.getAttribute("number") || lyric.getAttribute("name") || "1";
        const words = children(lyric)
            .filter(item => ["text", "elision"].includes(nameOf(item)))
            .map(item => nameOf(item) === "elision" ? "~" : text(item))
            .join("");
        const syllabic = text(lyric, "syllabic");
        result.set(verse, words && (syllabic === "begin" || syllabic === "middle") ? `${words}-` : words);
    }
    return result;
}

/** 返回 dynamics 中首个受支持的力度记号 */
export function directionDynamic(dynamics: MusicXmlElement | undefined, diagnostics: MusicXmlDiagnostic[], location: MusicXmlDiagnostic["location"]) {
    if (!dynamics) return undefined;
    let dynamic: string | undefined;
    for (const element of children(dynamics)) {
        const name = nameOf(element);
        if (!dynamic && DYNAMIC_NAME.test(name)) dynamic = name;
        else reportDiagnostic(diagnostics, "unsupported", { ...location, element: name }, name);
    }
    return dynamic;
}

/**
 * 收集排练标记、反复记号、普通文字与延长线，忽略空白文字
 * 只有 words 参与反复和变速术语识别，rehearsal 即使同名也保留排练方框
 */
export function directionTexts(
    direction: MusicXmlReader,
    defaultPlacement: "above" | "below",
    location: MusicXmlDiagnostic["location"],
) {
    const texts: DirectionPoint["texts"] = [];
    const lines: DirectionPoint["lines"] = [];
    const repeats: Omit<RepeatPoint, "at">[] = [];
    for (const element of ["segno", "coda", "rehearsal", "words"] as const) {
        for (const node of direction.readAll(element)) {
            const value = text(node);
            const symbol = element === "segno" || element === "coda" ? element
                : element === "words" ? repeatWordSymbol(value) : undefined;
            if (symbol) repeats.push({ symbol, placement: placementOf(node, defaultPlacement), location: { ...location, element } });
            else if (value) texts.push({ text: value, boxed: element === "rehearsal" });
            direction.accept(node);
        }
    }
    for (const element of ["dashes", "bracket"] as const) {
        for (const node of direction.readAll(element)) {
            const type = node.getAttribute("type");
            if (type !== "start" && type !== "continue" && type !== "stop") continue;
            lines.push({ element, type, number: node.getAttribute("number") || "1" });
            direction.accept(node);
        }
    }
    return { texts, repeats, lines };
}

const QUARTER_LENGTHS: Record<string, number> = {
    maxima: 32, long: 16, breve: 8, whole: 4, half: 2, quarter: 1,
    eighth: 0.5, "16th": 0.25, "32nd": 0.125, "64th": 0.0625,
    "128th": 0.03125, "256th": 0.015625, "512th": 0.0078125, "1024th": 0.00390625,
};

/** 将 metronome 的拍单位和附点折算成四分音符 BPM */
export function metronomeBpm(metronome: MusicXmlElement | undefined) {
    if (!metronome) return undefined;
    // 两种拍单位之间的等式可以省略 per-minute，播放速度由同刻的 sound 提供
    const value = text(metronome, "per-minute");
    if (!value) return undefined;
    const perMinute = Number(value);
    const length = QUARTER_LENGTHS[text(metronome, "beat-unit")];
    if (!Number.isFinite(perMinute) || length === undefined) return undefined;
    const dots = children(metronome, "beat-unit-dot").length;
    return perMinute * (length * (2 - 0.5 ** dots));
}

/** 将单一或复合拍号归一成一个等值分数 */
export function parseTimeSignature(time: MusicXmlElement) {
    const pairs: { beats: number; beatType: number }[] = [];
    let beats: number | undefined;
    // beats 与紧随其后的 beat-type 组成一组，多个组表示复合拍号
    for (const item of children(time)) {
        const tag = nameOf(item);
        if (tag === "beats") {
            beats = text(item).split("+").reduce((sum, value) => sum + Number(value), 0);
        } else if (tag === "beat-type" && beats !== undefined) {
            pairs.push({ beats, beatType: Number(text(item)) });
            beats = undefined;
        }
    }
    if (pairs.length === 0 || pairs.some(pair => !Number.isSafeInteger(pair.beats) || pair.beats <= 0
        || !Number.isSafeInteger(pair.beatType) || pair.beatType <= 0)) {
        throw new RangeError("MusicXML time signature must contain positive integer beats/beat-type pairs");
    }
    const gcd = (left: number, right: number): number => right === 0 ? left : gcd(right, left % right);
    const denominator = pairs.reduce((result, pair) => result / gcd(result, pair.beatType) * pair.beatType, 1);
    const numerator = pairs.reduce((sum, pair) => sum + pair.beats * denominator / pair.beatType, 0);
    if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator)) {
        throw new RangeError("MusicXML time signature exceeds the supported integer range");
    }
    return { numerator, denominator };
}

/** 展开逗号分隔的遍数与闭区间范围，并返回升序去重结果 */
export function endingPasses(value: string) {
    const result = new Set<number>();
    for (const part of value.split(/\s*,\s*/)) {
        const match = part.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
        if (!match) throw new RangeError("MusicXML ending number must contain positive integers or ascending ranges");
        const from = Number(match[1]);
        const to = Number(match[2] ?? match[1]);
        if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)
            || from < 1 || to < from || to > MAX_ENDING_PASS) {
            throw new RangeError(`MusicXML ending passes must be ascending integers in 1..${MAX_ENDING_PASS}`);
        }
        for (let pass = from; pass <= to; pass++) result.add(pass);
    }
    return [...result].sort((left, right) => left - right);
}
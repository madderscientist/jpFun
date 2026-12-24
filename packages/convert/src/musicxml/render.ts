import { NoteNameMap, quoteSourceString, type Fraction } from "jpfun";
import { attachAbove, renderAbsolutePitch, renderHead, renderRelativePitch, renderSystems, type PitchMode } from "../source.js";
import { latestAt, reportDiagnostic } from "./features.js";
import type { KeyPoint, Lane, MusicEvent, MusicXmlDiagnostic, ParsedScore, Pitch } from "./model.js";
import type { Relations } from "./resolve.js";
import { canSplitAt, type Fragment } from "./rhythm.js";

// 两表均按五度圈排列，零升降号时各调式的主音依次为 F、C、G、D、A、E、B
const MODES = ["lydian", "major", "mixolydian", "dorian", "minor", "phrygian", "locrian"];
const TONICS = ["Fb", "Cb", "Gb", "Db", "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#", "G#", "D#", "A#", "E#", "B#"];

function renderKey({ at, fifths, mode }: KeyPoint) {
    const degree = MODES.indexOf(mode);
    if (degree < 0) throw new RangeError(`Unsupported MusicXML mode ${mode}`);
    const tonic = TONICS[7 + fifths + degree];
    const alter = tonic[1] === "#" ? 1 : tonic[1] === "b" ? -1 : 0;
    return { at, tonic, midi: 60 + NoteNameMap[tonic[0]] + alter };
}
type RenderKey = ReturnType<typeof renderKey>;

function lyricToken(value: string) {
    const continuation = value.endsWith("-");
    const body = continuation ? value.slice(0, -1) : value;
    const escaped = body.replace(/[\\{}@\-*_^]/g, "\\$&") + (continuation ? "-" : "");
    // 花括号让会被歌词词法拆分的一个 XML lyric 仍只占一个歌词槽
    const grouped = /\s/.test(body) || value.length > 1 && /\P{ASCII}/u.test(value);
    return grouped ? `{${escaped}}` : escaped;
}

/** octave=0 等有歧义的情况回退到显式 note */
function pitchSource(pitch: Pitch, key?: RenderKey) {
    if (key) {
        const midi = (pitch.octave + 1) * 12 + NoteNameMap[pitch.step] + pitch.alter;
        return renderRelativePitch(midi - key.midi);
    }
    const accidental = pitch.alter > 0 ? "#".repeat(pitch.alter) : "b".repeat(-pitch.alter);
    return renderAbsolutePitch(pitch.step, accidental, pitch.octave);
}

/** 起音片段组合和弦、倚音、奏法和文字，力度等带时间位置的控制由 renderVoice 按片段附着 */
function eventSource(event: MusicEvent, suffix: string, notation: Notation, diagnostics: MusicXmlDiagnostic[]) {
    const key = notation.pitchMode === "relative" ? latestAt(notation.keys, event.start) : undefined;
    function chord(slots: (Pitch | undefined)[], duration = "") {
        if (!slots.length) return `0${duration}`;
        const members = slots.map((pitch, index) => {
            const token = pitch ? pitchSource(pitch, key) : "0";
            const label = pitch && notation.relations.labels.get(pitch);
            // 减时线和附点必须写在标签前，否则词法分析会把紧随标签的 / 和 . 读入标签名
            return `${token}${index === 0 ? duration : ""}${label ? `@${label}` : ""}`;
        });
        return members.length === 1 ? members[0] : `{${members.join(" ^ ")}}`;
    }

    const slots = event.arpeggio?.slots ?? event.pitches;
    let source = event.rest ? `0${suffix}` : chord(slots, suffix);
    if (event.arpeggio) {
        if (slots.length >= 2) {
            source = event.arpeggio.direction === "none"
                ? `@arp(${source})`
                : `@arp(${source}, direction=${event.arpeggio.direction})`;
        } else reportDiagnostic(diagnostics, "arpeggioOutput", event.arpeggio.location);
    }

    for (const slide of event.slides) {
        source = `@slide(${source}, side=${slide.side}, direction=${slide.direction})`;
    }
    const graceSource = (groups: Pitch[][]) => groups.map(group => chord(group)).join(" ");
    if (event.preGraces.length) source = `{{${graceSource(event.preGraces)}} > ${source}}`;
    if (event.postGraces.length) source = `{${source} < {${graceSource(event.postGraces)}}}`;
    for (const modifier of event.modifiers) {
        source = `{${source} ${modifier.placement === "below" ? "_" : "^"} $${modifier.name}}`;
    }
    for (const annotation of event.annotations) {
        const text = quoteSourceString(annotation.text);
        source = `{${source} ${annotation.placement === "below" ? "_" : "^"} ${annotation.boxed ? `@box(${text})` : text}}`;
    }
    return source;
}

interface Marks {
    above: string[];
    below: string[];
}

interface Control extends Marks {
    at: Fraction;
    program?: number;
    bar?: Marks;
}

/**
 * 初始调号、拍号和速度写入谱头。中途变化复用确定结构切点及速度端点时选定的 lane
 * 变速和房子端点即使只有标签也要登记，避免切分时错过该位置或合并休止时将它吞掉
 */
export function collectControls(score: ParsedScore, signatures: ReadonlyMap<string, Lane>, diagnostics: MusicXmlDiagnostic[]) {
    const keys = score.keys.map(renderKey);
    const controls = new Map(score.lanes.map(lane => [lane, new Map<string, Control>()]));
    const point = (lane: Lane, at: Fraction) => {
        const timeline = controls.get(lane)!;
        const key = at.toString();
        let control = timeline.get(key);
        if (!control) {
            control = { at, above: [], below: [] };
            timeline.set(key, control);
        }
        return control;
    };
    if (signatures.size) {
        for (const key of keys.slice(1)) {
            point(signatures.get(key.at.toString())!, key.at).above.push(`@1(${key.tonic}4)`);
        }
        for (const meter of score.meters.slice(1)) {
            point(signatures.get(meter.at.toString())!, meter.at).above.push(`@meter(${meter.numerator}, ${meter.denominator})`);
        }
    }
    for (const { lane, at, bpm } of score.tempoChanges) point(lane, at).above.push(`@tempo(${bpm})`);
    for (const { lane, at, end } of score.tempoCurves) {
        point(lane, at);
        point(lane, end);
    }
    const omitted = new Set<MusicXmlDiagnostic["location"]>();
    for (const item of score.repeats) {
        const onBar = item.symbol !== "segno" && item.symbol !== "coda";
        const position = item.at.compare(score.end);
        const lane = score.lanes.find(candidate => canSplitAt(candidate, item.at));
        if (!lane || item.at.compare(0) < 0 || position > 0 || (!onBar && position === 0)) {
            omitted.add(item.location);
            continue;
        }
        const control = point(lane, item.at);
        const marks = onBar ? (control.bar ??= { above: [], below: [] }) : control;
        marks[item.placement].push(`$${item.symbol}`);
    }
    for (const lane of score.lanes) {
        for (const ending of score.endings) {
            for (const at of [ending.from.at, ending.end]) {
                if (canSplitAt(lane, at)) point(lane, at);
            }
        }
        for (const item of lane.dynamics ?? []) {
            if (item.at.compare(0) < 0 || item.at.compare(score.end) >= 0 || !canSplitAt(lane, item.at)) {
                omitted.add(item.location);
                continue;
            }
            point(lane, item.at)[item.placement].push(`$${item.name}`);
        }
        // 同一 lane 只在音色实际变化的起点写出 program
        let program: number | undefined;
        for (const event of lane.events) {
            if (event.program !== undefined && event.program !== program) {
                program = event.program;
                point(lane, event.start).program = program;
            }
        }
    }
    for (const location of omitted) reportDiagnostic(diagnostics, "directionOutput", location);
    return { keys, controls };
}

function attachMarks(source: string, marks?: Marks) {
    if (!marks) return source;
    source = attachAbove(source, marks.above);
    for (const below of marks.below) source = `{${source} _ ${below}}`;
    return source;
}

function writeBar(tokens: string[], bar?: string, marks?: Marks) {
    if (!bar) {
        if (marks) tokens.push(...marks.above, ...marks.below);
    } else if (marks) {
        const [head, ...tail] = bar.split(" ");
        tokens.push(attachMarks(head, marks), ...tail);
    } else tokens.push(bar);
}

interface Notation {
    pitchMode: PitchMode;
    keys: RenderKey[];
    controls: Map<Lane, Map<string, Control>>;
    fragments: Map<Lane, Fragment[]>;
    breaks: Set<string>;
    relations: Relations;
}

function renderVoice(score: ParsedScore, lane: Lane, partName: string, notation: Notation, diagnostics: MusicXmlDiagnostic[]) {
    const { breaks, relations } = notation;
    const parts = notation.fragments.get(lane)!;
    const controls = notation.controls.get(lane)!;
    const systems: string[] = [];
    const notes: string[] = [];
    const verses = new Set<string>();
    for (const event of lane.events) for (const verse of event.lyrics.keys()) verses.add(verse);
    const lyrics = [...verses].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .map(verse => ({ verse, words: [] as string[] }));

    function finishSystem() {
        const name = systems.length === 0 && partName ? `(${quoteSourceString(partName)})` : "";
        const lines = [`N${name}: { ${notes.join(" ")} }`];
        for (const { words } of lyrics) {
            lines.push(`L: ${quoteSourceString(words.join(" "))}`);
            words.length = 0;
        }
        systems.push(lines.join("\n"));
        notes.length = 0;
    }

    let tuplet: { notes: string[]; normal: number } | undefined;
    for (const [index, part] of parts.entries()) {
        const key = part.start.toString();
        const control = controls.get(key);
        const bar = score.bars.get(key)?.token;
        writeBar(tuplet?.notes ?? notes, part.start.isZero() && bar === "|" ? undefined : bar, control?.bar);
        if (breaks.has(key)) finishSystem();
        if (part.tupletStart) tuplet = { notes: [], normal: part.tupletStart };
        const tokens = tuplet?.notes ?? notes;
        if (control?.program !== undefined) tokens.push(`@program(${control.program})`);

        // 续片用增时线或休止符承载中途的控制，避免再次起音或重复写出倚音
        const event = part.event;
        const onset = event?.start.equals(part.start) ? event : undefined;
        let source: string;
        if (part.restCount) source = `@rest(${part.restCount})`;
        else {
            // 音符、增时线和普通休止各占一个歌词槽，只有首片取词，其余用 @ 占位
            // 合并后的 @rest 没有歌词槽
            for (const { verse, words } of lyrics) {
                const value = onset?.lyrics.get(verse);
                words.push(value ? lyricToken(value) : "@");
            }
            if (onset) source = eventSource(onset, part.suffix, notation, diagnostics);
            else {
                // 后倚音在主音之外的音色轨上时，增时线接续的是末列倚音
                const lastGrace = event?.postGraces.at(-1);
                const sounding = lastGrace ? lastGrace.length > 0 : event && !event.rest;
                source = (sounding ? "-" : "0") + part.suffix;
            }
        }
        const label = relations.labels.get(part);
        if (label) source += `@${label}`;
        tokens.push(attachMarks(source, control));
        if (event && parts[index + 1]?.event !== event) tokens.push(...relations.after.get(event) ?? []);
        if (tuplet && part.tupletEnd) {
            notes.push(`@tuplet({${tuplet.notes.join(" ")}}, ${tuplet.normal})`);
            tuplet = undefined;
        }
    }
    const end = score.end.toString();
    writeBar(notes, score.bars.get(end)?.token, controls.get(end)?.bar);
    finishSystem();
    return systems;
}

/** 先逐 lane 写出各系统的谱行和歌词，再按系统汇集所有声部的 N: 和 L:，最后追加文末关系 */
export function renderScore(score: ParsedScore, notation: Notation, diagnostics: MusicXmlDiagnostic[]) {
    const { keys, relations } = notation;
    const voices = score.lanes.map((lane, index) => {
        const name = score.lanes[index - 1]?.partId === lane.partId ? "" : score.partNames.get(lane.partId) ?? lane.partId;
        return renderVoice(score, lane, name, notation, diagnostics);
    });

    const page = score.page
        ? `@page(width=${score.page.width}px, height=${score.page.height}px, top=${score.page.top}px, bottom=${score.page.bottom}px, left=${score.page.left}px, right=${score.page.right}px)\n`
        : "";
    const head = renderHead({
        title: score.title,
        subtitle: score.subtitle,
        author: score.creator,
        key: `${keys[0].tonic}4`,
        meter: [score.meters[0].numerator, score.meters[0].denominator],
        tempo: score.tempo,
    });
    const footer = relations.footer.length ? `\n${relations.footer.join(" ")}` : "";
    return `${page}${head}\n\n${renderSystems(voices)}${footer}`;
}

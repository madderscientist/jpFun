import { getLayoutBounds } from "../../layout/host.js";
import { padSide, spanBudget, widenSpan } from "../../layout/horizontal.js";
import { reserveSide } from "../../layout/model.js";
import type {
    AttachmentLayoutContext,
    LineView,
    LayoutAttachment,
    LayoutHost,
    LayoutContext,
    LayoutRegion,
} from "../../layout/types.js";
import type { Track } from "../../lowering/track.js";
import { quoteSourceString } from "../../parser/parse-utils/string-utils.js";
import type { SourceSpan } from "../../parser/types.js";
import {
    appendRun,
    markdownToggles,
    paintRichLine,
    prepareRichLine,
    scanMarkdown,
    type PreparedRichLine,
    type RichTextRun,
} from "../../render/text.js";
import type { Painter, TextMeasurer, TextStyle } from "../../render/types.js";
import type { TemporalNodeBase } from "../temporal.js";
import type { VoiceNameTemporal } from "./voice.js";

const WHITESPACE_RE = /\s/;

/** 歌词与歌词行名称相对声部字号的字号 */
export const LYRIC_SIZE_RATIO = 0.88;

// 分词跟后面的标点，按单个字符查（includes）
export const LYRIC_OPENING_PUNCTUATION = "（([［｛〈《「『【〔〖〘〚‘“⒈⒉⒊⒋⒌";
// 不发声的标点；位于歌词槽首尾时只渲染，不占位，也不参与对齐中心计算
export const LYRIC_SILENT_PUNCTUATION = `${LYRIC_OPENING_PUNCTUATION}，。！？；：、,.!?;:）)]］｝〉》」』】〕〗〙〛’”"'…—–`;

/** 歌词行名称与歌词正文共用同一个基础样式 */
export function lyricNameStyle(size: number, fontFamily: string): TextStyle {
    return {
        fontFamily,
        fontSize: size * LYRIC_SIZE_RATIO,
        fill: "#000",
    };
}

function measureLyricToken(runs: readonly RichTextRun[], style: TextStyle, measurer: TextMeasurer) {
    const richLine = prepareRichLine(runs, style, measurer);
    const plain = runs.length === 1 ? runs[0].text : runs.map(r => r.text).join("");
    let start = 0;
    let end = plain.length;
    while (start < end && LYRIC_SILENT_PUNCTUATION.includes(plain[start])) start++;
    while (end > start && LYRIC_SILENT_PUNCTUATION.includes(plain[end - 1])) end--;
    if (plain.length && start === 0 && end === plain.length) return { richLine, prefixWidth: 0, bodyWidth: richLine.w };

    const rangeWidth = (from: number, to: number) => {
        let w = 0, pos = 0;
        for (const run of richLine.runs) {
            const runEnd = pos + run.text.length;
            const a = Math.max(from, pos), b = Math.min(to, runEnd);
            if (a < b) {
                w += a === pos && b === runEnd
                    ? run.w
                    : measurer.measureText(run.text.slice(a - pos, b - pos), run.style).w;
            }
            pos = runEnd;
        }
        return w;
    };
    return { richLine, prefixWidth: rangeWidth(0, start), bodyWidth: rangeWidth(start, end) };
}

export type LyricSlot = RichTextRun[] | null;

function lyricLeftPortX(target: LayoutHost): number {
    return target.ports["body.left"]?.x ?? 0;
}

/**
 * 把歌词拆成与音符一一对应的富文本槽位，同时支持跨槽或槽内的 Markdown 样式（`**`、`*`、`_`、`^`）。
 * 例如 `hello world` 拆成 `hello`、`world`，`hel-lo` 拆成 `hel-`、`lo`；
 * `你好吗` 默认逐字拆分，`你 @ 好` 中的 `@` 留出一个空槽，
 * `{你好} 啊` 把 `你好` 放在同一个槽位，`{a@@}` 则左对齐并覆盖三个槽位（后续槽记为 `null`）。
 */
export function parseLyric(value: string, offsets?: readonly number[], tokenSpans?: (SourceSpan | undefined)[]): LyricSlot[] {
    let closeBraces = 0;
    for (let i = 0; i < value.length; i++) {
        if (value[i] === "\\") i++;
        else if (value[i] === "}") closeBraces++;
    }

    const result: LyricSlot[] = [];
    let pending: RichTextRun[] = [];
    let lastToken: RichTextRun[] | undefined;
    let lastSpan: SourceSpan | undefined;
    let tokStart = -1, tokEnd = 0, keepRuns = 0, keepLen = 0, span = 0;
    let hasBody = false, grouped = false;

    const mark = (from: number, to: number) => { if (tokStart < 0) tokStart = from; tokEnd = to; };
    const add = (text: string, mask: number, from: number, to: number) => {
        appendRun(pending, text, mask);
        mark(from, to);
        hasBody = true;
    };
    const flush = (force = false) => {
        if (!force && !hasBody) return;
        if (tokenSpans && offsets && tokStart >= 0) {
            tokenSpans[result.length] = lastSpan = { start: offsets[tokStart], end: offsets[tokEnd] };
        }
        result.push(lastToken = pending);
        pending = [];
        tokStart = -1;
        hasBody = false;
    };

    scanMarkdown(value, (ch, mask, escaped, from, to) => {
        if (!escaped && ch === "}") closeBraces--;
        if (grouped) {
            if (!escaped && ch === "}") {
                mark(from, to);
                if (span) {
                    pending.length = keepRuns;
                    if (keepRuns) pending[keepRuns - 1].text = pending[keepRuns - 1].text.slice(0, keepLen);
                }
                if (!keepRuns && span) { while (span--) result.push([]); tokStart = -1; }
                else { flush(true); while (span--) result.push(null); }
                keepRuns = keepLen = span = 0;
                grouped = false;
            } else if (!escaped && (ch === "@" || WHITESPACE_RE.test(ch))) {
                if (ch === "@") span++;
                add(ch, mask, from, to);
            } else {
                add(ch, mask, from, to);
                keepRuns = pending.length;
                keepLen = pending[keepRuns - 1].text.length;
                span = 0;
            }
        } else if (!escaped && ch === "{" && closeBraces > 0) {
            flush();
            mark(from, to);
            grouped = true;
        } else if (escaped) {
            add(ch, mask, from, to);
        } else if (WHITESPACE_RE.test(ch)) {
            flush();
        } else if (ch === "-") {
            const shouldFlush = hasBody;
            add(ch, mask, from, to);
            if (shouldFlush) flush();
        } else if (ch === "@") {
            if (hasBody) { add(ch, mask, from, to); flush(); }
            result.push([]);
            lastToken = lastSpan = undefined;
        } else if (LYRIC_OPENING_PUNCTUATION.includes(ch)) {
            flush();
            mark(from, to);
            appendRun(pending, ch, mask);
        } else if (LYRIC_SILENT_PUNCTUATION.includes(ch)) {
            if (pending.length > 0 || !lastToken?.length) { mark(from, to); appendRun(pending, ch, mask); }
            else { appendRun(lastToken, ch, mask); if (lastSpan && offsets) lastSpan.end = offsets[to]; }
        } else if (ch.charCodeAt(0) > 0x7F) {
            flush();
            add(ch, mask, from, to);
            flush();
        } else {
            add(ch, mask, from, to);
        }
    }, "\\*_{}@-^");

    flush();
    if (pending.length > 0) {
        if (lastToken?.length) {
            for (const run of pending) appendRun(lastToken, run.text, run.mask);
            if (lastSpan && offsets) lastSpan.end = offsets[tokEnd];
        } else {
            if (tokenSpans && offsets && tokStart >= 0) {
                tokenSpans[result.length] = { start: offsets[tokStart], end: offsets[tokEnd] };
            }
            result.push(pending);
        }
    }
    return result;
}

export function serializeLyric(tokens: readonly (readonly RichTextRun[] | null)[]): string {
    return quoteSourceString(tokens.flatMap((runs, i) => {
        if (runs === null) return [];
        if (runs.length === 0) return "@";
        let span = 0, mask = 0, inner = "";
        while (tokens[i + 1 + span] === null) span++;
        for (const run of runs) {
            inner += markdownToggles(mask ^ run.mask) + run.text.replace(/[\\{}@\-*_^]/g, "\\$&");
            mask = run.mask;
        }
        return `{${inner}${markdownToggles(mask)}${"@".repeat(span)}}`;
    }).join(" "));
}

/** 一个声部的歌词：lowering 冻结的目标节点、声部名与背景框 */
export interface VoiceLyrics {
    readonly nodes: readonly TemporalNodeBase[];
    readonly nameHost: VoiceNameTemporal;
    readonly frames: readonly LayoutAttachment[];
}

/** 本轮的歌词目标与各行测量结果，全声部共用一份：词按目标的先后分配，不论目标在哪条轨；slots 是各轨的目标下标按谱面行分组 */
interface LyricsLayout {
    targets: LayoutHost[];
    rows: (ReturnType<typeof measureLyricToken> | undefined)[][];
    slots: Map<Track, Map<number, number[]>>;
}

function layoutOf(lyrics: VoiceLyrics, context: LayoutContext) {
    const { nodes, nameHost } = lyrics;
    return context.scratch<LyricsLayout>(lyrics, () => {
        const targets = nodes.map(context.hostOf).filter(host => host.ports["lyric"]);
        const { lyrics, size, font } = nameHost.ast;
        const style = lyricNameStyle(size, font);
        const rows = lyrics.map(({ tokens }) => tokens.slice(0, targets.length)
            .map(runs => runs?.length ? measureLyricToken(runs, style, context.textMeasurer) : undefined));
        const slots = new Map<Track, Map<number, number[]>>();
        targets.forEach(({ node }, index) => {
            let lines = slots.get(node.track);
            if (!lines) slots.set(node.track, lines = new Map());
            const line = context.lineOf(node);
            const list = lines.get(line);
            if (list) list.push(index);
            else lines.set(line, [index]);
        });
        return { targets, rows, slots };
    });
}

/** 歌词每条轨各成一个附件：各轨的词排在各自的行下，互不牵连；与其他轨共用一行时排在整行已有的占用之下 */
export function lyricsAttachments(lyrics: VoiceLyrics): VoiceLyricsAttachment[] {
    return [...new Set(lyrics.nodes.map(node => node.track))].map(track => new VoiceLyricsAttachment(lyrics, track));
}

export class VoiceLyricsAttachment implements LayoutAttachment {
    readonly kind = "lyrics";
    layer = "foreground" as const;
    /** 包住本轨内容的背景框：跨轨的框使歌词的框架上提到它们的公共轨，歌词随之排到框外 */
    private readonly frames: readonly LayoutAttachment[];

    get sourceSpan() { return this.lyrics.nameHost.ast.sourceSpan; }

    constructor(private readonly lyrics: VoiceLyrics, private readonly track: Track) {
        this.frames = lyrics.frames.filter(frame => frame.endPoints?.some(node => node.track === track));
    }

    /**
     * 歌词排在本轨的目标音符与背景框之下；歌词行名称跟着声部名所在轨的那一份，各词行都没有名称、名称不可见、或它那一行没有本轨的目标时没有，
     * 声部名因此只在画出歌词行名称时才读。本轨既没有词也没有歌词行名称时（如 ""、只有空槽 @）本轮不画，什么都不读
     */
    reads(_lines: readonly LineView[], context: LayoutContext) {
        const { nameHost } = this.lyrics;
        const slots = this.slotsOf(context);
        const named = nameHost.visual && nameHost.track === this.track && slots.has(context.lineOf(nameHost))
            && nameHost.ast.lyrics.some(lyric => lyric.name);
        const { targets, rows } = layoutOf(this.lyrics, context);
        const own = [...slots.values()].flat();
        if (!named && !rows.some(row => own.some(i => row[i]))) return [];
        return [...own.map(i => targets[i].node), ...this.frames, ...named ? [nameHost] : []];
    }

    prepareHorizontal(lines: readonly LineView[], context: LayoutContext) {
        const { targets, rows } = layoutOf(this.lyrics, context);
        const own = [...this.slotsOf(context).values()].flat();
        this.lyrics.nameHost.ast.lyrics.forEach(({ tokens }, row) => {
            const measured = rows[row];
            for (const i of own) {
                if (!measured[i]?.richLine.w) continue;
                const first = targets[i];
                const { bodyWidth, prefixWidth, richLine } = measured[i]!;
                // 词画在首音符上，两侧墨迹都记在它上面；悬挂在词身外的标点不推开邻居，只是墨迹，让包住它的框容下
                const suffix = richLine.w - prefixWidth - bodyWidth;
                const line = context.lineOf(first.node);
                const view = lines[line];
                if (tokens[i + 1] !== null) {
                    // 只扩大求解占用；视觉盒和端口不动，音符内部几何因此保持原位。
                    view?.registerHorizontalLayoutHook([first.node, first.node], ({ columns, start, ink }) => {
                        const element = columns[start].find(item => item.time === first.node);
                        if (!element) return;
                        const lyricOffset = first.ports["lyric"].x - first.box.anchor;
                        const left = bodyWidth / 2 - lyricOffset, right = bodyWidth / 2 + lyricOffset;
                        ink(element, "L", left + prefixWidth);
                        ink(element, "R", right + suffix);
                        if (!bodyWidth) return;
                        padSide(element, "L", left);
                        padSide(element, "R", right);
                    });
                    continue;
                }
                // 词延续到其后的空槽，不论它们在哪条轨；本轨在同一行的最后一个是词尾
                let end = i;
                for (let j = i + 1; tokens[j] === null; j++) {
                    if (targets[j]?.node.track === this.track && context.lineOf(targets[j].node) === line) end = j;
                }
                const leftExtent = first.box.anchor - lyricLeftPortX(first);
                const rightSpan = Math.max(0, bodyWidth - leftExtent);
                // 跨槽词从首音符 body.left 向右延伸 rightSpan，扣去不承担的段（见 spanBudget）后按承担的段此刻的自然距离与末音右侧的自然伸展分配：
                // 1. 词未超过自然宽度（扣去末音右侧的 margin）时，各段的占用按比例撑到分得的距离，自然间距不变；
                // 2. 词超过自然宽度时，scale > 1 按原距离等比撑开各段，各段的自然距离恰为撑开后的距离，末音右侧保留 keep 的弹性间隙
                view?.registerHorizontalLayoutHook([first.node, targets[end].node], input => {
                    const { columns, start, end, fixed, gaps, distance, widen, ink } = input;
                    const row = columns[start].findIndex(item => item.time === first.node);
                    if (row < 0) return;
                    const head = columns[start][row], tail = columns[end][row];
                    ink(head, "L", leftExtent + prefixWidth);
                    ink(head, "R", bodyWidth - leftExtent + suffix);
                    if (!bodyWidth) return;
                    padSide(head, "L", leftExtent);
                    if (fixed[end] === 1) {
                        // 词跨入了锁定区间（推迟到它之后），末音推不开下一列：词尾只能伸到下一列在本行的占用之前，其余由锁定之前的段承担
                        const next = columns[end + 1][row], room = distance(end) - gaps[end + 1] - next.WL;
                        return widenSpan(input, start, end, rightSpan - room, rightSpan - room + next.margin_L);
                    }
                    const { need, weights, total } = spanBudget(input, rightSpan, start, end);
                    if (need <= 0) return;
                    const natural = tail.WR + tail.margin_R, all = total + natural;
                    const keep = Math.max(0, Math.min(tail.margin_R, need - (all - tail.margin_R)));
                    const scale = all > 0 ? (need + keep) / all : 0;
                    for (let c = start; c < end; c++) widen(c, weights[c - start] * scale);
                    // 词尾之外留下 keep 的弹性余量：末音右侧的自然伸展同样按 scale 撑开
                    const reach = all > 0 ? natural * scale - keep : need;
                    reserveSide(tail, "R", reach, reach + keep);
                });
            }
        });
    }

    /** 本轨各谱面行上的目标下标，按谱面顺序 */
    private slotsOf(context: LayoutContext): ReadonlyMap<number, readonly number[]> {
        return layoutOf(this.lyrics, context).slots.get(this.track) ?? new Map();
    }

    /** 每个词一个区域，与它的排版文本一一对应 */
    createGeometry(context: AttachmentLayoutContext) {
        const { regions, texts } = this.prepareGeometry(context);
        return {
            regions,
            paint(painter: Painter) {
                texts.forEach((text, i) => paintRichLine(painter, text, regions[i].x, regions[i].y + text.baseline));
            },
        };
    }

    private prepareGeometry(context: AttachmentLayoutContext) {
        const { line } = context;
        const { nameHost } = this.lyrics;
        const { ast } = nameHost;
        const { lyrics, size, font, lyricGap, lyricRowGap } = ast;
        const { targets, rows } = layoutOf(this.lyrics, context);
        const style = lyricNameStyle(size, font);
        const rowAdvance = style.fontSize + lyricRowGap;
        const baselineOffset = context.textMeasurer.measureText("M", style).baseline + lyricGap;

        // 本轨在这一行的每个目标连同它各行的词覆盖的横向范围
        const own = (this.slotsOf(context).get(line) ?? []).map(index => {
            const target = targets[index];
            const { x, w } = getLayoutBounds(target);
            return { target, index, left: x, right: x + w };
        });
        // 歌词行名称与声部名共用左侧那一列，因此只出现在声部名所在的那一行
        const labelBox = nameHost.visual && nameHost.track === this.track && context.lineOf(nameHost) === line && own.length
            ? context.hostOf(nameHost).box : undefined;
        // 先相对基线排好每个词，基线定下后整体下移
        const regions: LayoutRegion[] = [];
        const texts: PreparedRichLine[] = [];
        const add = (text: PreparedRichLine, x: number, y: number, sourceSpan?: SourceSpan) => {
            texts.push(text);
            regions.push({ x, y: y - text.baseline, w: text.w, h: text.h, sourceSpan });
        };
        lyrics.forEach((lyric, row) => {
            const y = baselineOffset + row * rowAdvance;
            for (const slot of own) {
                const { target, index } = slot;
                const word = rows[row][index];
                if (!word) continue;
                const { richLine } = word;
                const x = target.box.x + (lyric.tokens[index + 1] === null
                    ? lyricLeftPortX(target) - word.prefixWidth
                    : target.ports["lyric"].x - word.bodyWidth / 2 - word.prefixWidth);
                slot.left = Math.min(slot.left, x);
                slot.right = Math.max(slot.right, x + richLine.w);
                add(richLine, x, y, ast.lyricTokenSpan(row, index));
            }
            if (!lyric.name || !labelBox) return;
            const richLine = prepareRichLine(lyric.name, style, context.textMeasurer);
            add(richLine, labelBox.x + labelBox.anchor - richLine.w, y);
        });

        // 词排成一条直线，让开框架内此前在它们上方的一切：本轨目标、读到的背景框、同一行先测量的内容（含其他声部的歌词）。
        // 目标按谱面顺序排列，相交的区间合并成一次查询；查询落空（目标平移到了空处）的区间不参与，都落空时退到本轨所在行的下沿
        let baseline = -Infinity;
        const lower = (span: { left: number; right: number }) => {
            const bottom = context.getRangeExtents(span)?.bottom;
            if (bottom !== undefined) baseline = Math.max(baseline, bottom);
        };
        let span: { left: number; right: number } | undefined;
        for (const { left, right } of own) {
            if (span && left < span.right) {
                span.left = Math.min(span.left, left);
                span.right = Math.max(span.right, right);
                continue;
            }
            if (span) lower(span);
            span = { left, right };
        }
        if (span) lower(span);
        if (baseline === -Infinity) baseline = context.getRangeExtents(undefined, this.track)?.bottom ?? context.getVisualAxis(this.track);
        for (const region of regions) region.y += baseline;
        return { regions, texts };
    }
}
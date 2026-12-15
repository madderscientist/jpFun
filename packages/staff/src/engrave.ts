import { pathBounds, type Painter, type PathCommand, type Rect } from "jpfun";
import { ENGRAVING } from "./bravura.js";
import { glyphAnchor, glyphBox, glyphPath, type GlyphName } from "./glyph.js";
import { CLEFS, keyPositions, type Clef } from "./pitch.js";
import type { Bar, Body, Chord, Head, Item, KeyChange, Meter, MultiRest, Rest } from "./model.js";

const {
    stemThickness: STEM,
    legerLineThickness: LEDGER,
    legerLineExtension: LEDGER_EXTENSION,
    thinBarlineThickness: THIN,
    thickBarlineThickness: THICK,
    barlineSeparation: BAR_GAP,
    repeatBarlineDotSeparation: DOT_GAP,
} = ENGRAVING;

/** 未连梁的符干长度，从符头中心量起 */
const STEM_LENGTH = 3.5;
/** Bravura 琶音波纹的步进宽度，取自字体元数据 */
const WIGGLE_ADVANCE = 1.02;
const WIGGLE_DOWN_ADVANCE = 2.064;

/** 符干的几何：x 为左缘，base 为符头端，tip 为缺省的末端，均以间距为单位 */
interface Stem {
    readonly x: number;
    readonly base: number;
    readonly tip: number;
    readonly down: boolean;
    readonly beams: number; // 时值需要的符尾或连梁数
    readonly scale: number; // 倚音按字号缩小
}

/**
 * 以间距为单位的局部图形：x 相对列锚点，y 相对中线并向下
 *
 * 横向边界恒含锚点；纵向只含真实墨迹，空墨迹的 top > bottom
 */
export class Ink {
    /** 全部是填充路径，绘制时平移到 (x, y) 并按间距与 scale 缩放 */
    readonly shapes: { path: readonly PathCommand[]; x: number; y: number; scale: number; color?: string }[] = [];
    left = 0;
    right = 0;
    top = Infinity;
    bottom = -Infinity;
    /** 符头的横向范围，供主体端口使用 */
    head: readonly [number, number] = [0, 0];
    /** 和弦各符头的矩形，与 Chord.heads 一一对应 */
    readonly heads: Rect[] = [];
    stem?: Stem;

    glyph(name: GlyphName, x: number, y: number, color?: string, scale = 1) {
        const { left, top, right, bottom } = glyphBox(name);
        this.shapes.push({ path: glyphPath(name), x, y, scale, color });
        this.include(x + left * scale, y + top * scale, x + right * scale, y + bottom * scale);
        return x + right * scale;
    }

    rect(x: number, y: number, w: number, h: number) {
        this.path([{ op: "M", x, y }, { op: "L", x: x + w, y }, { op: "L", x: x + w, y: y + h }, { op: "L", x, y: y + h }, { op: "Z" }]);
    }

    path(path: readonly PathCommand[]) {
        const { x, y, w, h } = pathBounds(path);
        this.shapes.push({ path, x: 0, y: 0, scale: 1 });
        this.include(x, y, x + w, y + h);
    }

    include(left: number, top: number, right: number, bottom: number) {
        this.left = Math.min(this.left, left);
        this.top = Math.min(this.top, top);
        this.right = Math.max(this.right, right);
        this.bottom = Math.max(this.bottom, bottom);
    }

    /** 并入另一块墨迹，横向平移 dx */
    add(other: Ink, dx: number) {
        for (const shape of other.shapes) this.shapes.push({ ...shape, x: shape.x + dx });
        if (other.top <= other.bottom) this.include(other.left + dx, other.top, other.right + dx, other.bottom);
    }

    paint(painter: Painter, x: number, y: number, space: number) {
        for (const shape of this.shapes) {
            const scale = space * shape.scale;
            painter.drawPath(shape.path, { fill: shape.color ?? "#000" },
                { x: x + shape.x * space, y: y + shape.y * space, scaleX: scale, scaleY: scale });
        }
    }
}

/** 两端收尖的弧带：外弧峰高 height，中部厚度取 SMuFL 的延音线中部厚度；sign 为 -1 时向上拱 */
export function arc(length: number, y0: number, y1: number, sign: number, height: number): PathCommand[] {
    // 控制点位于四分之一处的对称三次曲线，峰高是控制点偏移的 3/4
    const outer = sign * height / 0.75;
    const inner = sign * (height - ENGRAVING.tieMidpointThickness) / 0.75;
    const [a, b] = [length / 4, length * 3 / 4];
    return [
        { op: "M", x: 0, y: y0 },
        { op: "C", cx1: a, cy1: y0 + outer, cx2: b, cy2: y1 + outer, x: length, y: y1 },
        { op: "C", cx1: b, cy1: y1 + inner, cx2: a, cy2: y0 + inner, x: 0, y: y0 },
        { op: "Z" },
    ];
}

/**
 * 主体墨迹，调号拍号变更排在小节线之后、其余主体之前
 * 没有主体时变更从锚点起；主体由别处绘制时（折叠体包着倚音等）变更止于 before
 */
export function engrave({ body, change }: Item, clef: Clef, before?: number): Ink {
    const ink = body ? engraveBody(body) : new Ink();
    if (change) {
        const signs = new Ink();
        const end = signature(signs, 0, clef, change.key, change.meter);
        ink.add(signs, body?.kind === "bar" ? ink.right + 0.5 : body ? ink.left - end : (before ?? end) - end);
    }
    return ink;
}

function engraveBody(body: Body): Ink {
    switch (body.kind) {
        case "chord": return engraveChord(body);
        case "rest": return engraveRest(body);
        case "bar": return engraveBar(body);
        case "multirest": return engraveMultiRest(body);
    }
}

const ACCIDENTALS: GlyphName[] = ["accidentalDoubleFlat", "accidentalFlat", "accidentalNatural", "accidentalSharp", "accidentalDoubleSharp"];
const FLAGS = ["8th", "16th", "32nd", "64th", "128th", "256th"] as const;
const RESTS: GlyphName[] = ["restWhole", "restHalf", "restQuarter", "rest8th", "rest16th", "rest32nd", "rest64th", "rest128th", "rest256th"];

/** 相邻升降号之间的间隙 */
const ACCIDENTAL_GAP = 0.08;

/** 升降号的字形：超过两个时在单升降之后接重升降，如三升写作 ♯𝄪 */
function accidentalGlyphs(alter: number): GlyphName[] {
    const sign = Math.sign(alter), count = Math.abs(alter);
    return [...count % 2 || !count ? [ACCIDENTALS[2 + sign]] : [], ...Array<GlyphName>(count >> 1).fill(ACCIDENTALS[2 + 2 * sign])];
}

function engraveChord({ heads, duration: { log, dots }, down, beam, scale: s, grace }: Chord): Ink {
    const ink = new Ink();
    // 打击记号没有音高，画成叉形符头；宽度与符干锚点取最低的符头
    const glyphOf = ({ alter }: Head): GlyphName => alter === undefined ? log >= 1 ? "noteheadXHalf" : "noteheadXBlack"
        : log >= 2 ? "noteheadWhole" : log >= 1 ? "noteheadHalf" : "noteheadBlack";
    const name = glyphOf(heads[0]);
    const width = glyphBox(name).width * s;
    const stemmed = log < 2;
    const up = !stemmed || !down;

    // 二度音错开到符干另一侧：符干向上时自下而上，向下时自上而下
    const xs = heads.map(() => -width / 2);
    const shift = width - (stemmed ? STEM * s : 0);
    for (let k = 1; k < heads.length; k++) {
        const [i, j] = up ? [k, k - 1] : [heads.length - 1 - k, heads.length - k];
        if (Math.abs(heads[i].position - heads[j].position) <= 1 && xs[j] === -width / 2) xs[i] += up ? shift : -shift;
    }
    const lefts = Math.min(...xs);
    const rights = Math.max(...xs) + width;
    ink.head = [lefts, rights];

    const highest = heads.at(-1)!.position;
    const lowest = heads[0].position;
    const ledger = (position: number) => {
        const covered = xs.filter((_, i) => position > 0 ? heads[i].position >= position : heads[i].position <= position);
        const left = Math.min(...covered) - LEDGER_EXTENSION * s;
        ink.rect(left, -position / 2 - LEDGER / 2, Math.max(...covered) + width + LEDGER_EXTENSION * s - left, LEDGER);
    };
    for (let position = 6; position <= highest; position += 2) ledger(position);
    for (let position = -6; position >= lowest; position -= 2) ledger(position);
    heads.forEach((head, i) => {
        const y = -head.position / 2;
        ink.glyph(glyphOf(head), xs[i], y, head.color, s);
        ink.heads.push({ x: xs[i], y: y - s / 2, w: width, h: s });
    });

    // 升降号自上而下贪心分列，纵向不相交的可以共用一列
    type Accidental = { names: GlyphName[]; y: number; top: number; bottom: number; width: number; color?: string };
    const columns: { width: number; members: Accidental[] }[] = [];
    for (const head of [...heads].reverse()) {
        if (head.accidental === undefined) continue;
        const names = accidentalGlyphs(head.accidental);
        const boxes = names.map(name => glyphBox(name));
        const y = -head.position / 2;
        const member: Accidental = {
            names, y, color: head.color,
            top: y + Math.min(...boxes.map(box => box.top)) * s,
            bottom: y + Math.max(...boxes.map(box => box.bottom)) * s,
            width: (boxes.reduce((sum, box) => sum + box.width, 0) + ACCIDENTAL_GAP * (names.length - 1)) * s,
        };
        let column = columns.find(column => column.members.every(other => other.bottom <= member.top + 0.1 || member.bottom <= other.top + 0.1));
        if (!column) columns.push(column = { width: 0, members: [] });
        column.members.push(member);
        column.width = Math.max(column.width, member.width);
    }
    let right = lefts - 0.2 * s;
    for (const column of columns) {
        for (const { names, y, width, color } of column.members) {
            let x = right - width;
            for (const name of names) {
                ink.glyph(name, x, y, color, s);
                x += (glyphBox(name).width + ACCIDENTAL_GAP) * s;
            }
        }
        right -= column.width + 0.12 * s;
    }

    if (stemmed) {
        const anchor = glyphAnchor(name, down ? "stemDownNW" : "stemUpSE");
        const x = -width / 2 + anchor[0] * s - (down ? 0 : STEM * s);
        const base = (down ? -highest : -lowest) / 2 + anchor[1] * s;
        // 远离谱表的音符，符干至少伸到中线；倚音不受此限
        const tip = down ? Math.max(-lowest / 2 + STEM_LENGTH * s, grace ? -Infinity : 0)
            : Math.min(-highest / 2 - STEM_LENGTH * s, grace ? Infinity : 0);
        ink.stem = { x, base, tip, down, beams: Math.max(0, -log), scale: s };
        if (beam) ink.include(x, Math.min(base, tip), x + STEM * s, Math.max(base, tip));
        else paintStem(ink, ink.stem, undefined, grace);
    }

    if (dots) {
        let x = rights + 0.35 * s;
        // 向上的符尾会伸到符头右上方，附点让到符尾之后
        if (ink.stem && !down && !beam && ink.stem.beams) x = Math.max(x, ink.right + 0.2 * s);
        const used = new Set<number>();
        for (const head of [...heads].reverse()) {
            let position = head.position % 2 === 0 ? head.position + 1 : head.position;
            while (used.has(position)) position -= 2;
            used.add(position);
            for (let i = 0; i < dots; i++) ink.glyph("augmentationDot", x + i * 0.65 * s, -position / 2, head.color, s);
        }
    }
    return ink;
}

/**
 * 符干画到连梁 beam 处；未连梁时画到缺省末端并挂符尾，符尾锚点给出符干要延长到的位置
 * slash 是单个倚音穿过符干与符尾的斜线
 */
export function paintStem(ink: Ink, { x, base, tip, down, beams, scale }: Stem, beam?: number, slash = false) {
    let end = beam ?? tip;
    if (beam === undefined && beams) {
        const flag: GlyphName = `flag${FLAGS[Math.min(beams, FLAGS.length) - 1]}${down ? "Down" : "Up"}`;
        ink.glyph(flag, x, end, undefined, scale);
        const extend = end + glyphAnchor(flag, down ? "stemDownSW" : "stemUpNW")[1] * scale;
        end = down ? Math.max(end, extend) : Math.min(end, extend);
        if (slash) {
            const [y0, y1] = [tip + 1.6 * scale, tip + 0.4 * scale];
            const t = STEM * scale;
            ink.path([
                { op: "M", x: x - 0.6 * scale, y: y0 }, { op: "L", x: x + 1.1 * scale, y: y1 },
                { op: "L", x: x + 1.1 * scale, y: y1 + t }, { op: "L", x: x - 0.6 * scale, y: y0 + t }, { op: "Z" },
            ]);
        }
    }
    ink.rect(x, Math.min(base, end), STEM * scale, Math.abs(end - base));
}

function engraveRest({ duration, hidden }: Rest): Ink {
    const ink = new Ink();
    const name = RESTS[duration ? Math.max(0, Math.min(RESTS.length - 1, 2 - duration.log)) : 0];
    const width = glyphBox(name).width;
    if (hidden) {
        ink.include(-width / 2, 0, width / 2, 0);
        return ink;
    }
    // 全休止符挂在第四线下，其余以中线为原点
    const right = ink.glyph(name, -width / 2, name === "restWhole" ? -1 : 0);
    for (let i = 0; i < (duration?.dots ?? 0); i++) ink.glyph("augmentationDot", right + 0.35 + i * 0.65, -0.5);
    ink.head = [ink.left, ink.right];
    return ink;
}

function engraveBar({ type }: Bar): Ink {
    const ink = new Ink();
    const parts = ([
        [THIN], [THIN, THIN], [THIN, THICK], [THICK, THIN, "dots"],
        ["dots", THIN, THICK], ["dots", THIN, THICK, THIN, "dots"],
    ] as (number | "dots")[][])[type] ?? [THIN];
    // 反复线以粗线为锚，其余以整组中心为锚，与简谱小节线一致
    const anchorIndex = parts.findIndex(part => part === THICK && type >= 3);
    const shapes: { x: number; w: number; dots: boolean }[] = [];
    let x = 0;
    for (const [i, part] of parts.entries()) {
        if (i) x += part === "dots" || parts[i - 1] === "dots" ? DOT_GAP : BAR_GAP;
        const w = part === "dots" ? glyphBox("augmentationDot").width : part;
        shapes.push({ x, w, dots: part === "dots" });
        x += w;
    }
    const anchor = anchorIndex >= 0 ? shapes[anchorIndex].x + shapes[anchorIndex].w / 2 : x / 2;
    for (const shape of shapes) {
        if (!shape.dots) ink.rect(shape.x - anchor, -2, shape.w, 4);
        else for (const y of [-0.5, 0.5]) ink.glyph("augmentationDot", shape.x - anchor, y);
    }
    ink.head = [ink.left, ink.right];
    return ink;
}

function engraveMultiRest({ count, width }: MultiRest): Ink {
    const ink = new Ink();
    const w = Math.max(width, 4);
    ink.rect(-w / 2, -0.5, w, 1);
    ink.rect(-w / 2, -1, THIN, 2);
    ink.rect(w / 2 - THIN, -1, THIN, 2);
    digits(ink, String(count), 0, -3);
    ink.head = [-w / 2, w / 2];
    return ink;
}

/** 琶音波纹竖在和弦左侧，自外侧符头再各伸出半格；自下而上铺满，箭头按方向加在首尾 */
export function arpeggiate(ink: Ink, direction: "" | "up" | "down") {
    if (!ink.heads.length) return;
    const top = Math.min(...ink.heads.map(head => head.y)) - 0.5;
    const bottom = Math.max(...ink.heads.map(head => head.y + head.h)) + 0.5;
    const wiggle = new Ink();
    const lead = direction === "down" ? WIGGLE_DOWN_ADVANCE : 0;
    const tail = direction === "up" ? -glyphBox("wiggleArpeggiatoUpArrow").top : 0;
    let at = 0;
    const put = (name: GlyphName, advance: number) => {
        wiggle.glyph(name, 0, bottom - at);
        at += advance;
    };
    if (lead) put("wiggleArpeggiatoDownArrow", lead);
    const count = Math.max(1, Math.ceil((bottom - top - lead - tail) / WIGGLE_ADVANCE));
    for (let i = 0; i < count; i++) put("wiggleArpeggiatoUp", WIGGLE_ADVANCE);
    if (tail) put("wiggleArpeggiatoUpArrow", 0);
    ink.add(wiggle, ink.left - 0.2 - wiggle.right);
}

const digitNames = (text: string) => [...text].map(digit => `timeSig${digit}` as GlyphName);
const digitsWidth = (text: string) => digitNames(text).reduce((sum, name) => sum + glyphBox(name).right, 0);

/** 以 center 为中心排一串拍号数字 */
function digits(ink: Ink, text: string, center: number, y: number) {
    let x = center - digitsWidth(text) / 2;
    for (const name of digitNames(text)) x = ink.glyph(name, x, y);
}

/**
 * 从 x 起依次排还原号、调号与拍号，返回含尾部留白的末端；缺省的部分不变，不写
 * 与原调号同向时只还原多出的部分，变向或回到 C 大调时全部还原
 */
function signature(ink: Ink, x: number, clef: Clef, key?: KeyChange, meter?: Meter) {
    const { from = 0, to = 0 } = key ?? {};
    const cancel = Math.sign(from) === Math.sign(to) ? keyPositions(from, clef).slice(Math.abs(to)) : keyPositions(from, clef);
    const parts: [GlyphName, number[]][] = [
        ["accidentalNatural", cancel],
        [to > 0 ? "accidentalSharp" : "accidentalFlat", keyPositions(to, clef)],
    ];
    for (const [name, positions] of parts) {
        if (!positions.length) continue;
        for (const position of positions) x = ink.glyph(name, x, -position / 2) + ACCIDENTAL_GAP;
        x += 0.5;
    }
    if (meter) {
        const [numerator, denominator] = [String(meter.numerator), String(meter.denominator)];
        const width = Math.max(digitsWidth(numerator), digitsWidth(denominator));
        digits(ink, numerator, x + width / 2, -1);
        digits(ink, denominator, x + width / 2, 1);
        x += width + 0.5;
    }
    return x;
}

/** 行首：谱号、调号与可选的拍号，right 含到首个音符的留白 */
export function engravePrefix(clef: Clef, fifths: number, meter?: Meter): Ink {
    const ink = new Ink();
    const x = ink.glyph(CLEFS[clef].glyph, 0.5, -CLEFS[clef].position / 2) + 0.8;
    ink.right = signature(ink, x, clef, { from: 0, to: fifths }, meter) + 0.5;
    return ink;
}

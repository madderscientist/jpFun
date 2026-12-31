import {
    VoiceNameTemporal,
    type AttachmentGeometry,
    type AttachmentLayoutContext,
    type AttachmentPainter,
    type AttachmentRead,
    type Extent,
    type LineView,
    type LayoutAttachment,
    type LayoutHost,
    type LayoutRange,
    type LayoutRegion,
    type TemporalNodeBase,
    type Track,
} from "jpfun";
import { ENGRAVING } from "./bravura.js";
import { Ink, arc, engravePrefix, paintStem } from "./engrave.js";
import type { Chord, Slur, Staff, StaffModel, Tie } from "./model.js";
import type { Engraved } from "./painters.js";

const { stemThickness: STEM, beamThickness: BEAM, beamSpacing, staffLineThickness: LINE } = ENGRAVING;
const BEAM_STEP = BEAM + beamSpacing;
/** 单独一个音的短连梁长度 */
const BEAMLET = 1.1;

/** 落位只需边界与画法，连梁和连音线还需要刻印节点的符头与符干 */
type Mark = Pick<Ink, "left" | "right" | "top" | "bottom" | "paint">;
/** 墨迹的落点：x、y 为局部原点的像素坐标，space 是局部单位对应的像素数 */
export interface Placed<T extends Mark = Mark> { readonly ink: T; readonly x: number; readonly y: number; readonly space: number }
/** 横坐标为像素，纵坐标为相对中线的间距 */
interface Point { x: number; y: number }

/** 五线谱墨迹画在哪里：谱面元素自己的主体上，或叠在简谱上方的谱表里 */
export interface Placement {
    /** 刻印节点（StaffModel.items 的键）的墨迹与落点 */
    place(node: TemporalNodeBase, context: AttachmentLayoutContext): Placed<Ink>;
    /** 谱表在正在测量的这一行的中线 */
    middle(staff: Staff, context: AttachmentLayoutContext): number;
    /** 主体是否占着谱表，默认谱表所在声部的正文都占着谱表 */
    occupies?(host: LayoutHost): boolean;
}

/** 整体平移同时作用于命中区域和绘制，叠谱时 dy 是谱表中线 */
export function geometry(pieces: readonly Placed[], dy = 0): AttachmentGeometry {
    const regions: LayoutRegion[] = [];
    for (const { ink, x, y, space } of pieces) {
        if (ink.top > ink.bottom) continue;
        regions.push({
            x: x + ink.left * space,
            y: y + dy + ink.top * space,
            w: (ink.right - ink.left) * space,
            h: (ink.bottom - ink.top) * space,
        });
    }
    return { regions, paint(painter) { for (const { ink, x, y, space } of pieces) ink.paint(painter, x, y + dy, space); } };
}

const isName = (host: LayoutHost) => host.node instanceof VoiceNameTemporal;

/**
 * 谱线与行首记号、连梁、延音线、圆滑线的画法，墨迹按 placement 落位；每次只画正在测量的谱面行（context.line）上的墨迹
 *
 * 跨行的延音线与圆滑线拆成行尾段、中间行的整行段与末行行首记号之后的一段，谱表的起止由各行的声部名与刻印节点决定
 */
export function engraving(model: StaffModel, { place, middle, occupies }: Placement) {
    const chordOf = (node: TemporalNodeBase) => model.items.get(node)!.body as Chord;

    // 连梁按首末音的高差倾斜，不超过一个间距；中间音更靠外时放平，再整体平移到每根符干都够长、且不缩进中线以内（倚音与分声部除外）
    // 坐标以首音的中线为准，dy 是各音中线（可被 @adjust 移动）相对它的偏移
    // 依赖横向位置，@adjust 平移主体后附件会重测，因此每次现算
    const beamOf = (group: readonly TemporalNodeBase[], context: AttachmentLayoutContext) => {
        const placed = group.map(node => place(node, context));
        const first = placed[0];
        const { space } = first;
        const stems = placed.map(({ ink }) => ink.stem!);
        const origin = first.x + stems[0].x * space;
        const u = placed.map(({ x }, i) => (x + stems[i].x * space - origin) / space);
        const dy = placed.map(({ y }) => (y - first.y) / space);
        const chords = group.map(chordOf);
        const { down } = chords[0];
        const free = chords[0].grace || chords.some(chord => chord.voice !== undefined);
        const sign = down ? 1 : -1;
        const n = group.length - 1;
        const refs = chords.map(({ heads }, i) => dy[i] - (down ? heads[0] : heads.at(-1)!).position / 2);
        const outward = (a: number, b: number) => sign * (a - b) > 0;
        const flat = refs.some((ref, i) => i > 0 && i < n && outward(ref, refs[0]) && outward(ref, refs[n]));
        const slope = flat || !u[n] ? 0 : Math.max(-1, Math.min(1, refs[n] - refs[0])) / u[n];
        let offset = -sign * Infinity;
        for (let i = 0; i <= n; i++) {
            const tip = refs[i] + sign * (3.25 + Math.max(0, stems[i].beams - 2) * BEAM_STEP) * stems[i].scale;
            if (outward(tip - slope * u[i], offset)) offset = tip - slope * u[i];
            if (!free && outward(dy[i] - slope * u[i], offset)) offset = dy[i] - slope * u[i];
        }
        return { first, stems, u, dy, down, space, y: (x: number) => offset + slope * x };
    };

    const tipOf = (node: TemporalNodeBase, context: AttachmentLayoutContext) => {
        const group = chordOf(node).beam;
        if (!group) return;
        const { u, dy, y } = beamOf(group, context);
        const i = group.indexOf(node);
        return y(u[i]) - dy[i];
    };

    function beam(group: readonly TemporalNodeBase[], context: AttachmentLayoutContext): Placed {
        const { first, stems, u, dy, down, space, y } = beamOf(group, context);
        const ink = new Ink();
        let levels = 0;
        for (let i = 0; i < stems.length; i++) {
            paintStem(ink, { ...stems[i], x: u[i], base: stems[i].base + dy[i] }, y(u[i]));
            levels = Math.max(levels, stems[i].beams);
        }
        const s = stems[0].scale;
        const n = stems.length - 1;
        for (let level = 0; level < levels; level++) {
            // 连梁外缘在 y，各层向符头方向叠放
            const shift = (down ? -level * BEAM_STEP - BEAM : level * BEAM_STEP) * s;
            for (let i = 0; i <= n; i++) {
                if (stems[i].beams <= level) continue;
                let j = i;
                while (j < n && stems[j + 1].beams > level) j++;
                const stem = STEM * s;
                const [left, right] = i < j ? [u[i], u[j] + stem] : i === 0 ? [u[i], u[i] + BEAMLET * s] : [u[i] + stem - BEAMLET * s, u[i] + stem];
                ink.path([
                    { op: "M", x: left, y: y(left) + shift },
                    { op: "L", x: right, y: y(right) + shift },
                    { op: "L", x: right, y: y(right) + shift + BEAM * s },
                    { op: "L", x: left, y: y(left) + shift + BEAM * s },
                    { op: "Z" },
                ]);
                i = j;
            }
        }
        return { ...first, ink, x: first.x + stems[0].x * space };
    }

    // 行首记号在横排前刻好以预留宽度，同时记下行首的声部名；每套谱表的附件共用，每行只刻一次
    const systems = new Map<number, { inks: ReadonlyMap<Staff, Ink>; names: readonly LayoutHost[]; frame?: { start: number; end: number } }>();
    /**
     * 谱表从连谱号细线起，只有声部名时从名称右侧起，否则从页边距起；止于最右的刻印墨迹。
     * 起止是这一行系统的横向结构，同一系统的谱表共用：首次测量时按布局位置取一次，后置平移不伸缩谱线
     */
    const frameOf = (context: AttachmentLayoutContext) => {
        const { line } = context;
        const system = systems.get(line)!;
        if (system.frame) return system.frame;
        const brace = system.names.find(({ ports }) => ports["system.left"]);
        let start = brace ? brace.box.x + brace.ports["system.left"].x : context.pageOfLine(line).marginLeft;
        if (!brace) for (const { box } of system.names) start = Math.max(start, box.x + box.w);
        let end = start;
        for (const node of model.nodesOn(line)) {
            const { ink, x, space } = place(node, context);
            if (ink.top <= ink.bottom) end = Math.max(end, x + ink.right * space);
        }
        return system.frame = { start, end };
    };

    /**
     * 从 a 到 b 的连线在本行的一段追加到 out，draw 得到这一段的端点与它所在谱表的中线 y。端点的纵坐标相对各自的中线。
     * 同一行直连；跨行时拆成行尾段、中间行从行首记号之后到谱表末端的整行段与末行行首记号之后的一段，各段保持自己端点的高度。
     * 行尾段至少一个间距长，末音之后没有谱面时也看得出延续
     */
    function span(
        out: Placed[],
        context: AttachmentLayoutContext,
        a: TemporalNodeBase,
        b: TemporalNodeBase,
        p: Point,
        q: Point,
        draw: (p: Point, q: Point, y: number) => Ink | undefined,
    ) {
        const { line } = context;
        const la = context.lineOf(a);
        const lb = context.lineOf(b);
        const pa = place(a, context);
        const { space } = pa;
        const segment = (p: Point, q: Point, y: number) => {
            const ink = draw(p, q, y);
            if (ink) out.push({ ink, x: p.x, y, space });
        };
        if (la === lb) {
            const { y } = place(b, context);
            return segment(p, { x: q.x, y: q.y + (y - pa.y) / space }, pa.y);
        }
        const system = systems.get(line);
        if (!system) return;
        const { start, end } = frameOf(context);
        /** 谱表在本行的行首记号之后 */
        const entry = (node: TemporalNodeBase) => {
            const prefix = system.inks.get(model.staffOf(node.track)!);
            return prefix && start + (prefix.right - 0.5) * space;
        };
        if (line === la) return segment(p, { x: Math.max(end, p.x + space), y: p.y }, pa.y);
        const x = entry(line === lb ? b : a);
        if (x === undefined) return;
        if (line === lb) segment({ x, y: q.y }, q, place(b, context).y);
        else segment({ x, y: p.y }, { x: end, y: p.y }, middle(model.staffOf(a.track)!, context));
    }

    function curve(p: Point, q: Point, space: number, above: boolean, height: number) {
        const length = (q.x - p.x) / space;
        if (length <= 0) return;
        const ink = new Ink();
        ink.path(arc(length, p.y, q.y, above ? -1 : 1, height));
        return ink;
    }

    /** 延音线连接同音的符头，单音背向符干，和弦上半向上、下半向下；分声部时上方声部向上，下方向下，看两端任一 */
    function ties(list: readonly Tie[], context: AttachmentLayoutContext, out: Placed[] = []) {
        for (const { from, to, heads: tied } of list) {
            const a = place(from, context);
            const b = place(to, context);
            const { space } = a;
            const { heads, down, scale, voice: fromVoice } = chordOf(from);
            const voice = fromVoice ?? chordOf(to).voice;
            const start = a.x + (a.ink.head[1] + 0.15 * scale) * space;
            const end = b.x + (b.ink.head[0] - 0.15 * scale) * space;
            for (const i of tied) {
                const above = voice !== undefined ? voice === 0 : heads.length === 1 ? down : i >= heads.length / 2;
                const y = -heads[i].position / 2 + (above ? -0.4 : 0.4);
                span(out, context, from, to, { x: start, y }, { x: end, y }, (p, q) =>
                    curve(p, q, space, above, Math.min(1, 0.3 + 0.05 * (q.x - p.x) / space)));
            }
        }
        return out;
    }

    /** 圆滑线端点：符干朝向弧线一侧时靠近符干末端，否则在外侧符头中央 */
    const slurEnd = (node: TemporalNodeBase, { heads }: Chord, above: boolean, context: AttachmentLayoutContext): Point => {
        const { ink, x, space } = place(node, context);
        const { stem } = ink;
        const sign = above ? -1 : 1;
        if (stem && stem.down !== above) {
            return { x: x + (stem.x + STEM * stem.scale / 2) * space, y: (tipOf(node, context) ?? stem.tip) + sign * 0.5 };
        }
        return { x: x + (ink.head[0] + ink.head[1]) / 2 * space, y: -(above ? heads.at(-1)! : heads[0]).position / 2 + sign * 0.8 };
    };

    /** 节点在本域这一行所在的列：成员落到包着它的复合体；不在本域（如子域测量时的块外主体）时为 -1 */
    const columnIn = (view: LineView, node: TemporalNodeBase) => {
        for (let column: TemporalNodeBase | undefined = node; column; column = column.foldedInto) {
            const index = view.columnOf(column);
            if (index >= 0) return index;
        }
        return -1;
    };

    /** 圆滑线在 line 行要越过的刻印节点：两端之间的列上同一声部的（跨行时末行取末端的声部），只看本域 */
    function* obstacles({ from, to }: Slur, line: number, view: LineView | undefined, lineOf: (node: TemporalNodeBase) => number) {
        if (!view) return;
        const la = lineOf(from), lb = lineOf(to);
        const root = (la < line && lb === line ? to : from).track.voiceRoot;
        const first = line === la ? columnIn(view, from) : 0;
        const last = line === lb ? columnIn(view, to) : Infinity;
        for (const other of model.nodesOn(line)) {
            if (other.track.voiceRoot !== root) continue;
            const column = columnIn(view, other);
            if (column >= 0 && column >= first && column <= last) yield other;
        }
    }

    /** 圆滑线读到的节点：两端、两端的连梁组（端点靠近符干末端）与各行要越过的节点；追加到 out */
    function slurReads(slur: Slur, lines: readonly LineView[], lineOf: (node: TemporalNodeBase) => number, out: AttachmentRead[] = []) {
        const { from, to } = slur;
        out.push(from, to, ...chordOf(from).beam ?? [], ...chordOf(to).beam ?? []);
        const first = lineOf(from), last = lineOf(to);
        for (let line = first; line <= last; line++) {
            out.push(...obstacles(slur, line, lines[line], lineOf));
            // 跨行的各段止于行首行尾
            if (first < last) out.push({ line, track: (line === last ? to : from).track });
        }
        return out;
    }

    /**
     * 圆滑线在符干都朝上时画在下方，否则画在上方，分声部时同延音线；端点靠近符干末端或外侧符头，
     * 弧高越过两端之间同一声部的和弦
     */
    function slurs(list: readonly Slur[], context: AttachmentLayoutContext, out: Placed[] = []) {
        const { line } = context;
        for (const slur of list) {
            const { from, to } = slur;
            const first = chordOf(from);
            const last = chordOf(to);
            const voice = first.voice ?? last.voice;
            const above = voice !== undefined ? voice === 0 : first.down || last.down;
            const p = slurEnd(from, first, above, context);
            const q = slurEnd(to, last, above, context);
            const { space } = place(from, context);
            span(out, context, from, to, p, q, (p, q, y) => {
                let height = Math.min(2, 0.5 + 0.08 * (q.x - p.x) / space);
                for (const other of obstacles(slur, line, context.lines[line], context.lineOf)) {
                    const { ink, x, y: middle } = place(other, context);
                    if (!ink.heads || x <= p.x || x >= q.x) continue;
                    const dy = (middle - y) / space;
                    const f = (x - p.x) / (q.x - p.x);
                    const chord = p.y + (q.y - p.y) * f;
                    const rise = above ? chord - (ink.top + dy - 0.4) : ink.bottom + dy + 0.4 - chord;
                    // 对称三次弧在 f 处的拱起是峰高的 4f(1-f) 倍
                    if (rise > 0) height = Math.max(height, rise / (4 * f * (1 - f)));
                }
                return curve(p, q, space, above, Math.min(height, 4));
            });
        }
        return out;
    }

    const inBody = (host: LayoutHost) =>
        host.box.w > 0 && !isName(host) && !model.absorbed.has(host.node) && !!model.staffOf(host.node.track);

    /** 从声部名右沿（或左墙）量到首个占谱列，把缺的宽度补在简谱正文之前 */
    function reservePrefix(view: LineView, names: number, lead: number, width: number) {
        const node = (c: number) => view.columns[c][0].node;
        // 两端紧邻时，跨过这道间隔的框要计入行首记号的全宽
        if (lead === names + 1) {
            view.registerHorizontalLayoutHook([node(lead), node(lead)], ({ separate }) => separate(lead, width));
            return;
        }
        // 跨入的定宽框先结算。起点是左墙时，整行的框都可以先结算
        const range: LayoutRange = names < 0 ? [node(0), node(view.columns.length - 1)] : [node(names), node(lead)];
        view.registerHorizontalLayoutHook(range, ({ edge, gap, distance, mode, separate }) => {
            let gapAt = -1;
            for (let c = lead; c > names; c--) {
                if (mode(c - 1) === "locked") continue;
                gapAt = c;
                if (c === names + 1 || !view.columns[c - 1].some(inBody)) break;
            }
            if (gapAt < 0) return;
            const origin = names < 0 ? gap(0) + Math.max(0, edge(0, "L")) : -Math.max(0, edge(names, "R"));
            // 同一处的间隔取最大值，算已有空间时扣掉它
            let room = origin - Math.max(0, edge(lead, "L")) - gap(gapAt);
            for (let c = Math.max(0, names); c < lead; c++) room += distance(c);
            separate(gapAt, width - Math.max(0, room));
        });
    }

    return {
        beam,
        ties,
        slurs,
        slurReads,
        /**
         * 行首记号占用谱表上首个有内容的列左侧，声部名（或左墙）与该列之间的空列可以与它重叠
         * 声部从行中开始时，它们的名称不在行首
         */
        prefixes(lines: readonly LineView[]) {
            for (const view of lines) {
                const prefix = model.prefixes.get(view.index);
                if (!prefix || systems.has(view.index)) continue;
                const inks = new Map<Staff, Ink>();
                let width = 0;
                for (const track of view.trackRuns.keys()) {
                    const staff = model.staffOn(track, view.index);
                    if (!staff || inks.has(staff)) continue;
                    const ink = engravePrefix(staff.clef, prefix.fifths, prefix.meter);
                    inks.set(staff, ink);
                    width = Math.max(width, ink.right * staff.space);
                }
                const lead = view.columns.findIndex(column => column.some(occupies ?? inBody));
                const names = lead > 0 ? view.columns.findIndex((column, c) => c < lead && column.some(isName)) : -1;
                systems.set(view.index, { inks, names: names < 0 ? [] : view.columns[names].filter(isName) });
                if (lead >= 0) reservePrefix(view, names, lead, width);
            }
        },
        /** 一套谱表在本行的谱线与行首记号，谱线在前 */
        staves(context: AttachmentLayoutContext, staff: Staff): Placed[] {
            const prefix = systems.get(context.line)?.inks.get(staff);
            if (!prefix) return [];
            const { space } = staff;
            const { start, end } = frameOf(context);
            const ink = new Ink();
            for (let i = -2; i <= 2; i++) ink.rect(0, i - LINE / 2, (end - start) / space, LINE);
            const y = middle(staff, context);
            return [{ ink, x: start, y, space }, { ink: prefix, x: start, y, space }];
        },
    };
}

/**
 * 五线谱记谱法的谱线、行首记号与连梁、延音线、圆滑线：墨迹落在谱面元素自己的主体上
 *
 * 连梁与连音线沿用简谱附件的身份与测量顺序，只换画法；跨小节或跨行拆出的延音线由记谱法自己的附件绘制
 */
export function staffRelations(model: StaffModel) {
    const { beam, ties, slurs, slurReads, prefixes, staves } = engraving(model, {
        place(node, { hostOf }) {
            const { box, data } = hostOf(node) as LayoutHost<Engraved>;
            return { ink: data.ink, x: box.x + box.anchor, y: box.y + box.visualAxis, space: data.space };
        },
        middle: ({ track }, context) => context.getVisualAxis(track),
    });

    /** 每套谱表的谱线与行首记号贯穿它在各谱面行上所在的行，不随音符平移 */
    const systems = new Map(model.staves.map((staff): [Staff, LayoutAttachment] => [staff, {
        kind: "staff",
        layer: "background",
        reads: lines => lines.flatMap(view => model.drawsOn(staff, view) ? [{ line: view.index, track: staff.track, through: true }] : []),
        prepareHorizontal: prefixes,
        createGeometry: context => geometry(staves(context, staff)),
    }]));

    /** 跨小节线或跨行拆分出的延音线，各以两端为端点 */
    const splits = (model.ties.get(null) ?? []).map((tie): LayoutAttachment => ({
        kind: "tie",
        layer: "foreground",
        endPoints: [tie.from, tie.to],
        createGeometry: context => geometry(ties([tie], context)),
    }));

    return {
        attachments: [...systems.values(), ...splits],
        /** 谱身就是谱表在本行的谱线，中线在谱表所在行的轴上 */
        staffExtent(track: Track, context: AttachmentLayoutContext): Extent | undefined {
            const staff = model.staffOn(track, context.line);
            if (!staff || !model.drawsOn(staff, context.lines[context.line])) return undefined;
            const middle = context.getVisualAxis(staff.track);
            return { top: middle + staff.extent.top, bottom: middle + staff.extent.bottom };
        },
        relation(attachment: LayoutAttachment): AttachmentPainter | undefined {
            // 端点不全在同一行谱上时仍画简谱
            const staves = new Set(attachment.endPoints?.map(node => model.staffOf(node.track)));
            if (staves.size !== 1 || staves.has(undefined)) return;
            // 音符的时值已由符尾表达，拆不出五线谱连梁的简谱连梁不再画
            if (attachment.kind === "beam") {
                const groups = model.beams.get(attachment) ?? [];
                return {
                    // 沿用简谱连梁收紧相邻弹簧的横排；读的是刻印出的各组，不是简谱连梁的端点
                    prepareHorizontal: attachment.prepareHorizontal?.bind(attachment),
                    reads: () => groups.flat(),
                    createGeometry(context) {
                        const pieces: Placed[] = [];
                        for (const group of groups) if (context.lineOf(group[0]) === context.line) pieces.push(beam(group, context));
                        return geometry(pieces);
                    },
                };
            }
            // 有一段不连接同一谱表上音符的连音线（如连到休止、文字）整条仍画简谱
            const tied = model.ties.get(attachment);
            const slurred = model.slurs.get(attachment);
            if (attachment.kind === "tie" && (tied || slurred) && !model.partial.has(attachment)) return {
                reads: (lines, { lineOf }) => {
                    const out: AttachmentRead[] = [];
                    for (const { from, to } of tied ?? []) {
                        out.push(from, to);
                        const first = lineOf(from), last = lineOf(to);
                        for (let line = first; first < last && line <= last; line++) out.push({ line, track: (line === last ? to : from).track });
                    }
                    for (const slur of slurred ?? []) slurReads(slur, lines, lineOf, out);
                    return out;
                },
                createGeometry(context) {
                    const { line, lineOf } = context;
                    const here = ({ from, to }: Slur) => lineOf(from) <= line && line <= lineOf(to);
                    const pieces = ties(tied?.filter(here) ?? [], context);
                    return geometry(slurs(slurred?.filter(here) ?? [], context, pieces));
                },
            };
        },
    };
}
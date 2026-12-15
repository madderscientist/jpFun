import {
    VoiceNameTemporal,
    type AttachmentGeometry,
    type AttachmentLayoutContext,
    type AttachmentPainter,
    type LayoutAttachment,
    type LayoutHost,
    type LayoutPrepareContext,
    type TemporalNodeBase,
    type Track,
} from "jpfun";
import { ENGRAVING } from "./bravura.js";
import { Ink, arc, engravePrefix, paintStem } from "./engrave.js";
import type { Chord, Slur, Staff, Tie } from "./model.js";
import type { Engraved, Score } from "./painters.js";

const { stemThickness: STEM, beamThickness: BEAM, beamSpacing, staffLineThickness: LINE } = ENGRAVING;
const BEAM_STEP = BEAM + beamSpacing;
/** 单独一个音的短连梁长度 */
const BEAMLET = 1.1;

/** 一块墨迹的落点：x 为像素，y 为所在谱表中线 */
interface Piece { ink: Ink; x: number; y: number; space: number; line: number; track: Track }
/** 横坐标为像素，纵坐标为相对中线的间距 */
interface Point { x: number; y: number }

function geometry(pieces: readonly Piece[]): AttachmentGeometry {
    const regions = pieces.filter(({ ink }) => ink.top <= ink.bottom).map(({ ink, x, y, space, line, track }) => ({
        x: x + ink.left * space,
        y: y + ink.top * space,
        w: (ink.right - ink.left) * space,
        h: (ink.bottom - ink.top) * space,
        line,
        track,
    }));
    return { regions, paint(painter) { for (const { ink, x, y, space } of pieces) ink.paint(painter, x, y, space); } };
}

const engraved = (host: LayoutHost) => host.data as Engraved;
const isName = (host: LayoutHost) => host.node instanceof VoiceNameTemporal;
const anchorX = ({ box }: LayoutHost) => box.x + box.anchor;
const middle = ({ box }: LayoutHost) => box.y + box.visualAxis;

/** 主体中刻有符头的墨迹：倚音、琶音与包着它们的折叠体看成员；含谱面元素的复合体都由五线谱绘制 */
function headsOf(host: LayoutHost): LayoutHost[] {
    const data = host.data as Partial<Engraved> | undefined;
    return !(data?.ink instanceof Ink) ? [] : data.ink.heads.length ? [host] : data.members!.flatMap(headsOf);
}

/**
 * 谱线、行首记号与五线谱的连梁、延音线、圆滑线
 *
 * 连梁与连音线沿用简谱附件的身份与测量顺序，只换画法；跨小节或跨行拆出的延音线由记谱法自己的附件绘制
 */
export function staffRelations(score: Score) {
    const chordOf = (node: TemporalNodeBase, context: LayoutPrepareContext) =>
        score.model(context.lineOf).items.get(node)!.body as Chord;

    // 连梁按首末音的高差倾斜，不超过一个间距；中间音更靠外时放平，再整体平移到每根符干都够长、且不缩进中线以内（倚音除外）
    // 坐标以首音的中线为准，dy 是各音中线（可被 @adjust 移动）相对它的偏移
    // 依赖横向位置，@adjust 平移主体后附件会重测，因此每次现算
    const beamOf = (group: readonly TemporalNodeBase[], context: LayoutPrepareContext) => {
        const hosts = group.map(context.hostOf);
        const { space } = engraved(hosts[0]);
        const stems = hosts.map(host => engraved(host).ink.stem!);
        const origin = anchorX(hosts[0]) + stems[0].x * space;
        const u = hosts.map((host, i) => (anchorX(host) + stems[i].x * space - origin) / space);
        const dy = hosts.map(host => (middle(host) - middle(hosts[0])) / space);
        const chords = group.map(node => chordOf(node, context));
        const { down, grace } = chords[0];
        const sign = down ? 1 : -1;
        const n = group.length - 1;
        const refs = chords.map(({ heads }, i) => dy[i] - (down ? heads[0] : heads.at(-1)!).position / 2);
        const outward = (a: number, b: number) => sign * (a - b) > 0;
        const flat = refs.slice(1, -1).some(ref => outward(ref, refs[0]) && outward(ref, refs[n]));
        const slope = flat || !u[n] ? 0 : Math.max(-1, Math.min(1, refs[n] - refs[0])) / u[n];
        let offset = -sign * Infinity;
        stems.forEach((stem, i) => {
            const tip = refs[i] + sign * (3.25 + Math.max(0, stem.beams - 2) * BEAM_STEP) * stem.scale;
            for (const candidate of grace ? [tip] : [tip, dy[i]]) {
                if (outward(candidate - slope * u[i], offset)) offset = candidate - slope * u[i];
            }
        });
        return { hosts, stems, u, dy, down, space, y: (x: number) => offset + slope * x };
    };

    const tipOf = (node: TemporalNodeBase, context: LayoutPrepareContext) => {
        const group = chordOf(node, context).beam;
        if (!group) return;
        const { u, dy, y } = beamOf(group, context);
        const i = group.indexOf(node);
        return y(u[i]) - dy[i];
    };

    function beam(group: readonly TemporalNodeBase[], context: AttachmentLayoutContext): Piece {
        const { hosts, stems, u, dy, down, space, y } = beamOf(group, context);
        const ink = new Ink();
        stems.forEach((stem, i) => paintStem(ink, { ...stem, x: u[i], base: stem.base + dy[i] }, y(u[i])));
        const s = stems[0].scale;
        const n = stems.length - 1;
        const levels = Math.max(...stems.map(stem => stem.beams));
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
        const [first] = hosts;
        return { ink, x: anchorX(first) + stems[0].x * space, y: middle(first), space, line: context.lineOf(group[0]), track: first.track };
    }

    // 行首记号在横排前刻好以预留宽度，同时记下行首的声部名
    const systems = new Map<number, { inks: ReadonlyMap<Staff, Ink>; names: readonly LayoutHost[] }>();
    /** 谱表从连谱号细线起，只有声部名时从名称右侧起，否则从页边距起；止于最右的五线谱主体 */
    const frameOf = (line: number, context: AttachmentLayoutContext) => {
        const { names } = systems.get(line)!;
        const brace = names.find(({ ports }) => ports["bar.number"]);
        const start = brace ? brace.box.x + brace.ports["bar.number"].x
            : Math.max(context.pageOfLine(line).marginLeft, ...names.map(({ box }) => box.x + box.w));
        let end = start;
        for (const [track, run] of context.lines[line].trackRuns) {
            if (score.staffOf(track)?.track === track) for (const { box } of run) end = Math.max(end, box.x + box.w);
        }
        return { start, end };
    };

    /**
     * 端点的纵坐标相对各自主体的中线。同一行直连；跨行时拆成行尾段与下一行行首记号之后的一段，各段保持自己端点的高度
     * 行尾段至少一个间距长，末音之后没有谱面时也看得出延续
     */
    function span(context: AttachmentLayoutContext, [a, b]: LayoutHost[], p: Point, q: Point, draw: (p: Point, q: Point, host: LayoutHost) => Ink | undefined): Piece[] {
        const [la, lb] = [a, b].map(host => context.lineOf(host.node));
        const { space } = score.staffOf(a.track)!;
        const segments: [Point, Point, LayoutHost, number][] = [];
        if (la === lb) segments.push([p, { x: q.x, y: q.y + (middle(b) - middle(a)) / space }, a, la]);
        else {
            if (systems.has(la)) segments.push([p, { x: Math.max(frameOf(la, context).end, p.x + space), y: p.y }, a, la]);
            const prefix = systems.get(lb)?.inks.get(score.staffOf(b.track)!);
            if (prefix) segments.push([{ x: frameOf(lb, context).start + (prefix.right - 0.5) * space, y: q.y }, q, b, lb]);
        }
        return segments.flatMap(([p, q, host, line]) => {
            const ink = draw(p, q, host);
            return ink ? [{ ink, x: p.x, y: middle(host), space, line, track: host.track }] : [];
        });
    }

    function curve(p: Point, q: Point, space: number, above: boolean, height: number) {
        const length = (q.x - p.x) / space;
        if (length <= 0) return;
        const ink = new Ink();
        ink.path(arc(length, p.y, q.y, above ? -1 : 1, height));
        return ink;
    }

    /** 延音线连接同音的符头，单音背向符干，和弦上半向上、下半向下 */
    function ties(list: readonly Tie[], context: AttachmentLayoutContext) {
        return list.flatMap(({ from, to, heads: tied }) => {
            const hosts = [from, to].map(context.hostOf);
            const { space } = engraved(hosts[0]);
            const { heads, down, scale } = chordOf(from, context);
            const start = anchorX(hosts[0]) + (engraved(hosts[0]).ink.head[1] + 0.15 * scale) * space;
            const end = anchorX(hosts[1]) + (engraved(hosts[1]).ink.head[0] - 0.15 * scale) * space;
            return tied.flatMap(i => {
                const above = heads.length === 1 ? down : i >= heads.length / 2;
                const y = -heads[i].position / 2 + (above ? -0.4 : 0.4);
                return span(context, hosts, { x: start, y }, { x: end, y }, (p, q) =>
                    curve(p, q, space, above, Math.min(1, 0.3 + 0.05 * (q.x - p.x) / space)));
            });
        });
    }

    /** 圆滑线在符干都朝上时画在下方，否则画在上方；端点靠近符干末端或外侧符头，弧高越过两端之间的和弦 */
    function slurs(list: readonly Slur[], context: AttachmentLayoutContext) {
        return list.flatMap(({ from, to }) => {
            const hosts = [from, to].map(context.hostOf);
            const chords = [from, to].map(node => chordOf(node, context));
            const above = chords[0].down || chords[1].down;
            const sign = above ? -1 : 1;
            const [p, q] = hosts.map((host, i): Point => {
                const { ink, space } = engraved(host);
                const { stem } = ink;
                if (stem && stem.down !== above) {
                    return { x: anchorX(host) + (stem.x + STEM * stem.scale / 2) * space, y: (tipOf(i ? to : from, context) ?? stem.tip) + sign * 0.5 };
                }
                const { heads } = chords[i];
                return { x: anchorX(host) + (ink.head[0] + ink.head[1]) / 2 * space, y: -(above ? heads.at(-1)! : heads[0]).position / 2 + sign * 0.8 };
            });
            return span(context, hosts, p, q, (p, q, host) => {
                const { space } = engraved(host);
                let height = Math.min(2, 0.5 + 0.08 * (q.x - p.x) / space);
                const obstacles = (context.lines[context.lineOf(host.node)].trackRuns.get(host.track) ?? []).flatMap(headsOf);
                for (const other of obstacles) {
                    const x = anchorX(other);
                    if (x <= p.x || x >= q.x) continue;
                    const { ink } = engraved(other);
                    const dy = (middle(other) - middle(host)) / space;
                    const f = (x - p.x) / (q.x - p.x);
                    const line = p.y + (q.y - p.y) * f;
                    const rise = above ? line - (ink.top + dy - 0.4) : ink.bottom + dy + 0.4 - line;
                    // 对称三次弧在 f 处的拱起是峰高的 4f(1-f) 倍
                    if (rise > 0) height = Math.max(height, rise / (4 * f * (1 - f)));
                }
                return curve(p, q, space, above, Math.min(height, 4));
            });
        });
    }

    const model = (context: LayoutPrepareContext) => score.model(context.lineOf);

    /**
     * 谱线与行首记号：行首记号占用谱表上首个有内容的列左侧，声部名（或左墙）与该列之间的空列可以与它重叠
     * 声部从行中开始时，它们的名称不在行首
     */
    const system: LayoutAttachment = {
        kind: "staff",
        layer: "background",
        prepareHorizontal(lines, context) {
            for (const view of lines) {
                const prefix = model(context).prefixes.get(view.index);
                if (!prefix) continue;
                const inks = new Map<Staff, Ink>();
                for (const track of view.trackRuns.keys()) {
                    const staff = score.staffOf(track);
                    if (staff?.track === track) inks.set(staff, engravePrefix(staff.clef, prefix.fifths, prefix.meter));
                }
                const lead = view.columns.findIndex(column => column.some(host => host.box.w > 0 && !isName(host) && score.staffOf(host.track)));
                const names = view.columns.findIndex((column, c) => c < lead && column.some(isName));
                systems.set(view.index, { inks, names: names < 0 ? [] : view.columns[names].filter(isName) });
                if (lead < 0) continue;
                const width = Math.max(...[...inks].map(([staff, ink]) => ink.right * staff.space));
                const { node } = view.columns[lead][0];
                view.registerHorizontalLayoutHook(node, node, ({ columns, start }) => {
                    let room = 0;
                    for (let c = names + 1; c < start; c++) room += Math.max(...columns[c].map(element => element.WL + element.WR));
                    if (width > room) for (const element of columns[start]) element.WL += width - room;
                });
            }
        },
        createGeometry(context) {
            const pieces: Piece[] = [];
            for (const [line, { inks }] of systems) {
                const { start, end } = frameOf(line, context);
                for (const [{ track, space }, prefix] of inks) {
                    const ink = new Ink();
                    for (let i = -2; i <= 2; i++) ink.rect(0, i - LINE / 2, (end - start) / space, LINE);
                    const y = context.getVisualAxis(line, track);
                    pieces.push({ ink, x: start, y, space, line, track }, { ink: prefix, x: start, y, space, line, track });
                }
            }
            return geometry(pieces);
        },
    };

    /** 跨小节线或跨行拆分出的延音线 */
    const splits: LayoutAttachment = {
        kind: "tie",
        layer: "foreground",
        createGeometry: context => geometry(ties(model(context).ties.get(null) ?? [], context)),
    };

    return {
        attachments: [system, splits],
        relation(attachment: LayoutAttachment): AttachmentPainter | undefined {
            // 端点不全在同一行谱上时仍画简谱
            const staves = new Set(attachment.endPoints?.map(node => score.staffOf(node.track)));
            if (staves.size !== 1 || staves.has(undefined)) return;
            if (attachment.kind === "beam") return {
                // 简谱连梁的横排约束与校验照旧
                prepareHorizontal: attachment.prepareHorizontal?.bind(attachment),
                createGeometry: context => geometry((model(context).beams.get(attachment) ?? []).map(group => beam(group, context))),
            };
            if (attachment.kind === "tie") return {
                createGeometry: context => geometry([
                    ...ties(model(context).ties.get(attachment) ?? [], context),
                    ...slurs(model(context).slurs.get(attachment) ?? [], context),
                ]),
            };
        },
    };
}

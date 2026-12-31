import {
    DynAttachment,
    paintRichLine,
    paintVisual,
    reserveHost,
    TextNode,
    TranslatingPainter,
    VoiceNameTemporal,
    type AttachmentLayoutContext,
    type HostPainter,
    type LayoutAttachment,
    type LayoutHost,
    type LineView,
    type NotationFactory,
    type Painter,
    type PreparedRichLine,
    type Rect,
    type TemporalNodeBase,
} from "jpfun";
import type { Ink } from "./engrave.js";
import { buildModel, byLine, isFold, isGrace, isWrapper, rootOf, type Slur, type Staff } from "./model.js";
import { GRACE_GAP, inkOf } from "./painters.js";
import { engraving, geometry, type Placed, type Placement } from "./relations.js";

/** 简谱主体与附件已经按像素排好，沿用横坐标和画法，谱外记号避开横向范围内已有的墨迹 */
function placeMark(
    pieces: Placed[], staff: Staff, side: "middle" | "up" | "down",
    box: Rect, paint: (painter: Painter) => void,
) {
    let y = -box.h / 2;
    if (side !== "middle") {
        const up = side === "up";
        let edge = up ? staff.extent.top : staff.extent.bottom;
        for (const piece of pieces) {
            const { ink, x, space } = piece;
            if (x + ink.right * space <= box.x || x + ink.left * space >= box.x + box.w) continue;
            edge = up ? Math.min(edge, piece.y + ink.top * space) : Math.max(edge, piece.y + ink.bottom * space);
        }
        const gap = staff.size * 0.1;
        y = up ? edge - gap - box.h : edge + gap;
    }
    const ink: Placed["ink"] = {
        left: 0, right: box.w, top: 0, bottom: box.h,
        paint(painter, x, y) { paint(new TranslatingPainter(painter, x - box.x, y - box.y)); },
    };
    pieces.push({ ink, x: box.x, y, space: 1 });
}

/** 谱表中线相对最上方声部轴的高度，每块墨迹与正下方的简谱和附件至少相隔 1.5 个间距 */
function staffHeight(pieces: readonly Placed[], context: AttachmentLayoutContext, top: number, space: number) {
    let middle = Infinity;
    for (const { ink, x, y, space: scale } of pieces) {
        if (ink.top > ink.bottom) continue;
        const under = context.getRangeExtents({ left: x + ink.left * scale, right: x + ink.right * scale });
        middle = Math.min(middle, (under?.top ?? top) - y - ink.bottom * scale);
    }
    return middle - top - 1.5 * space;
}

/** 声部名上移到五线谱绘制时，原主体只保留横向占位与排版好的文本，不再画在简谱行 */
const voiceNameHolder: HostPainter<PreparedRichLine | null> = {
    prepareLayout(host, context) {
        (host.node as VoiceNameTemporal).prepareLayout(host, context);
        host.box.h = 0;
        host.box.visualAxis = 0;
    },
};

/**
 * 简线谱对照：`compileScore(source, { notation: staffOverJianpu })`
 *
 * 简谱照常排版，每个分部在首个声部上方加一套五线谱，音符与简谱同列对齐。
 * 每套五线谱是一个叠加附件（Notation.overlays），准备时按墨迹撑开刻印节点和所在折叠体的占用
 * 它读自己的声部，框架是这些声部所在的行，同一框架里的简谱附件（框、连音、连音线、八度号、力度等）先于它测量，
 * 每行整体落在它们的上沿之上，越出主体的部分由纵向求解让出；跨出这套谱表的附件与房子、小节号等整行的附件在它之后测量，排在它之上
 */
export const staffOverJianpu: NotationFactory = (lowering, { lineOf }) => {
    const model = buildModel(lowering, lineOf);
    const { staffOf } = model;
    const inks = new Map<TemporalNodeBase, Ink>();
    // 独立占列的文字和刻印节点一起占用谱表
    const columnNodes = lowering.columns.flat();
    const texts = columnNodes.filter(node => node.ast instanceof TextNode && model.staffOn(node.track, lineOf(node)));
    const dynamics = lowering.attachments.filter(attachment => attachment instanceof DynAttachment);
    const columns = new Set(texts);
    const folds = new Map<TemporalNodeBase, TemporalNodeBase>();
    for (const [node, item] of model.items) {
        inks.set(node, inkOf(node, item, staffOf(node.track)!.clef));
        if (!item.body) continue;
        columns.add(node.rootHost);
        // 简谱只给折叠体的首行留宽，其他行伸出的五线谱墨迹由整个折叠体预留
        let root = rootOf(node);
        while (isWrapper(root)) root = root.host;
        if (isFold(root)) folds.set(root, node);
    }
    // 墨迹的锚点在简谱主体盒内的横坐标：符头对齐数字，整小节休止的横杠居中（简谱的锚点在它左侧的数字处）
    const anchorOf = (node: TemporalNodeBase, { box }: LayoutHost) => model.items.get(node)!.body?.kind === "multirest" ? box.w / 2 : box.anchor;
    const graceOffsets = new Map<TemporalNodeBase, number>();
    // 墨迹先落在中线为 0 的谱表上，测量时再整体平移
    const place: Placement["place"] = (node, { hostOf }) => {
        const host = hostOf(node);
        let x = host.box.x + anchorOf(node, host);
        for (let part: TemporalNodeBase | undefined = node; part; part = part.foldedInto) x += graceOffsets.get(part) ?? 0;
        return { ink: inks.get(node)!, x, y: 0, space: staffOf(node.track)!.space };
    };
    const { beam, ties, slurs, prefixes, staves } = engraving(model, { place, middle: () => 0, occupies: host => columns.has(host.node) });

    /** 各套谱表在各行的谱表中线相对最上方声部轴的高度，首次测量时定下 */
    const heights = new Map<Staff, number[]>();
    /** 谱表在这一行画出时有主体的声部，不画时为空：跨行的附件经过本分部缺席或只有文字的行时，这一行没有谱表 */
    const voicesOn = (staff: Staff, view: LineView) => model.drawsOn(staff, view) ? staff.voices.filter(voice => view.trackRuns.has(voice)) : [];
    /** 谱表在这一行的声部里最上方的轴 */
    const topOf = (staff: Staff, context: AttachmentLayoutContext) => {
        let top: number | undefined;
        for (const voice of voicesOn(staff, context.lines[context.line])) top = Math.min(top ?? Infinity, context.getVisualAxis(voice));
        return top;
    };
    // 按谱表和谱面行取要画的内容，保留各组在原谱中的次序
    const beamGroups = [...model.beams.values()].flat();
    const allTies = [...model.ties.values()].flat();
    const allSlurs = [...model.slurs.values()].flat();
    const overlays = model.staves.map((staff): LayoutAttachment => {
        const on = (node: TemporalNodeBase) => staffOf(node.track) === staff;
        const linksByLine = <T extends Slur>(list: readonly T[]) => byLine(
            list.filter(link => on(link.from)), link => lineOf(link.from), link => lineOf(link.to),
        );
        const nodes = [...inks.keys()].filter(on);
        const containers = [...folds.keys()].filter(node => on(node) && !inks.has(node));
        const labels = texts.filter(on);
        const ramps = dynamics.filter(dyn => on(dyn.endPoints[0]));
        const textsOn = byLine(labels, lineOf);
        const rampsOn = byLine(ramps, dyn => lineOf(dyn.endPoints[0]), dyn => lineOf(dyn.endPoints[1]));
        const beamsOn = byLine(beamGroups.filter(group => on(group[0])), group => lineOf(group[0]));
        const tiesOn = linksByLine(allTies);
        const slursOn = linksByLine(allSlurs);
        const measured: number[] = [];
        heights.set(staff, measured);
        return {
            kind: "staff",
            layer: "background",
            endPoints: [...nodes, ...containers],
            // 读刻印节点、行内文字和力度渐变，每个在场声部再读首个主体，供 topOf 取轴
            reads: lines => [
                ...lines.flatMap(view => {
                    const voices = voicesOn(staff, view);
                    return voices.length ? [{ line: view.index, track: staff.track, through: true }, ...voices.map(voice => view.trackRuns.get(voice)![0].node)] : [];
                }),
                ...nodes, ...labels, ...ramps,
            ],
            // 墨迹比简谱宽时撑开它的列
            reserve(host) {
                const { node, box } = host;
                const owner = folds.get(node);
                const x = anchorOf(owner ?? node, host);
                // 折叠体自身还可能写有调号或拍号
                const own = inks.get(node);
                const ink = owner ? inks.get(owner)! : own!;
                let left = x + Math.min(ink.left, own?.left ?? 0) * staff.space;
                let right = x + Math.max(ink.right, own?.right ?? 0) * staff.space;
                // 简谱里上下叠放的倚音块在五线谱上共用一条中线，整块向外让开和弦与前一块
                function fitGraces(parent: LayoutHost, start: number) {
                    for (const { host: child, x } of parent.members ?? []) {
                        const at = start + x;
                        if (!isGrace(parent.node) || child.node !== parent.node) {
                            fitGraces(child, at);
                            continue;
                        }
                        const gap = GRACE_GAP * staff.space;
                        const pre = parent.node.ast.side === "pre";
                        const target = pre ? Math.min(at, left - gap - child.box.w) : Math.max(at, right + gap);
                        if (pre) left = target;
                        else right = target + child.box.w;
                        for (const member of parent.node.graces) graceOffsets.set(member, target - at);
                    }
                }
                if (owner) fitGraces(host, 0);
                reserveHost(host, { left: box.anchor - left, right: right - box.anchor });
            },
            prepareHorizontal: prefixes,
            createGeometry(context) {
                const { line } = context;
                const top = topOf(staff, context);
                if (top === undefined) return { regions: [], paint() {} };
                const pieces = staves(context, staff);
                for (const node of model.nodesOn(line)) if (on(node)) pieces.push(place(node, context));
                for (const node of textsOn(line)) {
                    const host = context.hostOf(node);
                    placeMark(pieces, staff, "middle", host.box, painter => paintVisual(painter, host));
                }
                for (const group of beamsOn(line)) pieces.push(beam(group, context));
                ties(tiesOn(line), context, pieces);
                slurs(slursOn(line), context, pieces);
                // 沿用简谱这一段的横向范围和开口，按谱表已有墨迹重新定高度
                for (const dyn of rampsOn(line)) {
                    const segment = context.geometryOf(dyn);
                    if (segment?.regions.length) placeMark(pieces, staff, dyn.ast.side, segment.regions[0], segment.paint);
                }
                // 首次测量定下整套谱表的高度，后置平移只移动各自的墨迹
                const height = measured[line] ??= staffHeight(pieces, context, top, staff.space);
                return geometry(pieces, top + height);
            },
        };
    });
    // 本行画有五线谱的主轨声部名上移到五线谱垂直居中；纯文字行或 @stack 子轨的名称留在原行
    const movedNames = new Set<VoiceNameTemporal>();
    for (const node of columnNodes) {
        if (!(node instanceof VoiceNameTemporal) || !node.visual || !node.ast.name) continue;
        const line = lineOf(node);
        const staff = model.staffOn(node.track, line);
        const staffOverlay = staff && node.track === staff.track ? overlays[model.staves.indexOf(staff)] : undefined;
        if (!staffOverlay) continue;
        movedNames.add(node);
        overlays.push({
            kind: "voice",
            layer: "foreground",
            sourceSpan: node.ast.sourceSpan,
            reads: () => [node, staffOverlay],
            createGeometry(context) {
                if (context.line !== line) return { regions: [], paint() {} };
                const lines = context.geometryOf(staffOverlay)?.regions[0];
                const host = context.hostOf(node) as LayoutHost<PreparedRichLine | null>;
                const name = host.data;
                if (!lines || !name) return { regions: [], paint() {} };
                const x = host.box.x + host.box.anchor;
                const y = lines.y + (lines.h - name.h) / 2;
                return {
                    regions: [{ x: x - name.w, y, w: name.w, h: name.h }],
                    paint(painter) { paintRichLine(painter, name, x, y + name.baseline); },
                };
            },
        });
    }
    return {
        host: node => movedNames.has(node as VoiceNameTemporal) ? voiceNameHolder : undefined,
        overlays,
        // 谱身从叠在上方的谱线到简谱的字身；reads 跨出谱表框架的附件（连谱号、小节号）在谱表之后测量，高度此时已定。
        // 谱表这一行画出、高度却还没定，是读者留在了谱表的框架里：首测与重测会看到不同的谱身，直接报错
        staffExtent(track, context) {
            const staff = model.staffOn(track, context.line);
            if (!staff) return undefined;
            const top = topOf(staff, context);
            if (top === undefined) return undefined;
            const height = heights.get(staff)![context.line];
            if (height === undefined) throw new Error("Staff extent is read before its staff is measured; its reads must reach beyond the staff's frame");
            return { top: top + height + staff.extent.top, bottom: context.getVisualAxis(track) + staff.size / 2 };
        },
    };
};
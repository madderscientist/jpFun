import {
    paintRichLine,
    reserveHost,
    VoiceNameTemporal,
    type AttachmentLayoutContext,
    type HostPainter,
    type LayoutAttachment,
    type LayoutHost,
    type LineView,
    type NotationFactory,
    type PreparedRichLine,
    type TemporalNodeBase,
} from "jpfun";
import type { Ink } from "./engrave.js";
import { buildModel, isFold, isGrace, isWrapper, rootOf, type Staff } from "./model.js";
import { GRACE_GAP, inkOf } from "./painters.js";
import { engraving, geometry, staffLines, type Placement } from "./relations.js";

/** 谱表墨迹与正下方简谱的最小间隙，以间距为单位 */
const GAP = 1.5;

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
    // 简谱的列只在刻有谱面元素时占着谱表，调号拍号与文字之类可以与行首记号上下错开
    const columns = new Set<TemporalNodeBase>();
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
    const { beams, ties, slurs, prefixes, staves } = engraving(model, { place, middle: () => 0, occupies: host => columns.has(host.node) });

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
    const overlays = model.staves.map((staff): LayoutAttachment => {
        const on = (node: TemporalNodeBase) => staffOf(node.track) === staff;
        const nodes = [...inks.keys()].filter(on);
        const containers = [...folds.keys()].filter(node => on(node) && !inks.has(node));
        const groups = [...model.beams.values()].flat().filter(group => on(group[0]));
        const tied = [...model.ties.values()].flat().filter(({ from }) => on(from));
        const slurred = [...model.slurs.values()].flat().filter(({ from }) => on(from));
        const measured: number[] = [];
        heights.set(staff, measured);
        return {
            kind: "staff",
            layer: "background",
            endPoints: [...nodes, ...containers],
            // 每行贯穿谱表所在的行，读刻印节点与在场的每个声部（没有刻印节点的声部读它的首个主体），topOf 因此看得见它们
            reads: lines => [
                ...lines.flatMap(view => {
                    const voices = voicesOn(staff, view);
                    return voices.length ? [{ line: view.index, track: staff.track, through: true }, ...voices.map(voice => view.trackRuns.get(voice)![0].node)] : [];
                }),
                ...nodes,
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
                const top = topOf(staff, context);
                if (top === undefined) return { regions: [], paint() {} };
                const pieces = staves(context, staff);
                for (const node of model.lines.get(context.line) ?? []) if (on(node)) pieces.push(place(node, context));
                beams(groups, context, pieces);
                ties(tied, context, pieces);
                slurs(slurred, context, pieces);
                // 谱表叠在框架里的全部简谱之上（含 @stack 的分支与先测量的简谱附件），每块墨迹都与正下方的简谱隔开 GAP；
                // 正下方什么也没有时落在最上方声部的轴上。高度是排版的决定，首次测量时按布局位置取一次，后置平移只移动符头
                let height = measured[context.line];
                if (height === undefined) {
                    let middle = Infinity;
                    for (const { ink, x, y, space } of pieces) {
                        if (ink.top > ink.bottom) continue;
                        const under = context.getRangeExtents({ left: x + ink.left * space, right: x + ink.right * space });
                        middle = Math.min(middle, (under?.top ?? top) - y - (ink.bottom + GAP) * space);
                    }
                    height = measured[context.line] = middle - top;
                }
                return geometry(pieces.map(piece => ({ ...piece, y: piece.y + top + height })));
            },
        };
    });
    // 本行画有五线谱的主轨声部名上移到五线谱垂直居中；纯文字行或 @stack 子轨的名称留在原行
    const movedNames = new Set<VoiceNameTemporal>();
    for (const node of lowering.columns.flat()) {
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
                const [lines] = context.regionsOf(staffOverlay) ?? [];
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
            if (!staff || !voicesOn(staff, context.lines[context.line]).length) return undefined;
            const height = heights.get(staff)![context.line];
            if (height === undefined) throw new Error("Staff extent is read before its staff is measured; its reads must reach beyond the staff's frame");
            return { top: staffLines(staff, topOf(staff, context)! + height).top, bottom: context.getVisualAxis(track) + staff.size / 2 };
        },
    };
};
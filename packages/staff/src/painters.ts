import {
    BarNode,
    DashNode,
    NoteNode,
    RestNode,
    functionAddonKey,
    getLayoutBounds,
    liftHost,
    noteMembers,
    paintVisual,
    reserveHost,
    sizeOf,
    unionLayoutBoxes,
    type FoldTemporal,
    type GraceTemporal,
    type HostPainter,
    type LayoutHost,
    type LayoutPrepareContext,
    type TemporalNodeBase,
} from "jpfun";
import { Ink, arpeggiate, engrave } from "./engrave.js";
import type { Clef } from "./pitch.js";
import {
    innerOf, isArpeggio, isBranch, isFold, isGrace, isLeaf, isWrapper, rootOf, visitWrappers,
    type Item, type Staff, type StaffModel,
} from "./model.js";

/** 琶音只跨它包住的符头，同一和弦可以有多组琶音 */
export function inkOf(node: TemporalNodeBase, item: Item, clef: Clef, before?: number) {
    const ink = engrave(item, clef, before);
    if (ink.heads) visitWrappers(rootOf(node), wrapper => {
        if (isArpeggio(wrapper)) arpeggiate(ink, wrapper.ast.direction, noteMembers(wrapper));
    });
    return ink;
}

/**
 * 五线谱主体的画法私有状态：墨迹以间距为单位，原点在锚点与中线
 * painted 是需要成员自己绘制的部分；成员的位置由 `LayoutHost.members` 交给引擎同步
 */
export interface Engraved {
    readonly ink: Ink;
    readonly space: number;
    readonly painted: readonly LayoutHost[];
}

/** 复合体成员相对本盒左上角的位置 */
type Member = { host: LayoutHost; x: number; y: number };

/** 把相对谱表锚点与中线的坐标换算到成员所属的盒内 */
function attach(host: LayoutHost, members: Member[]) {
    for (const member of members) {
        member.x += host.box.anchor;
        member.y += host.box.visualAxis;
    }
    host.members = members;
}

/** 倚音与宿主的间隙，以间距为单位 */
export const GRACE_GAP = 0.4;
const DIV = functionAddonKey("div");
const DOT = functionAddonKey("dot");

/**
 * 五线谱接管的全部主体共用一个画法：盒子的视觉轴就是谱表中线
 *
 * 音符、休止、小节线与调号拍号刻成墨迹；和弦、倚音与琶音复合体接管成员的排版，成员只占位、由本盒统一绘制。
 * 画法随排版结果存活，不捕获本轮状态：本轮的模型由记谱法工厂以画法为键放进 scratch
 */
export const staffPainter: HostPainter<Engraved> = Object.freeze<HostPainter<Engraved>>({
    prepareLayout(host, context) {
        // 并列分支的成员已由和弦定位，仍经 prepareHost 处理框、微调与附件预留
        if (host.members) return;
        const model = context.scratch<StaffModel>(staffPainter, () => { throw new Error("Staff painter is used without its notation"); });
        const { node, addon } = host;
        // 时值由符头与符尾表达，不再生成减时线与附点；addon 与节点共享，换成副本
        if (addon && (DIV in addon || DOT in addon)) {
            const { [DIV]: _div, [DOT]: _dot, ...rest } = addon;
            host.addon = rest;
        }
        const staff = model.staffOf(node.track)!;
        prepareStaff(host, model.items.get(node) ?? {}, staff, context);
        // 纯留白把整个谱表计入本轨的占用，不进入内容边界；倚音块内的成员不需要
        if (!staff.voices.includes(node.track)) return;
        const { top, bottom } = staff.extent;
        reserveHost(host, { top: -top, bottom });
    },
    // 并入墨迹的和弦成员只占位，没有 data
    prepareHorizontal(host, line, context) {
        if (!isWrapper(host.node)) return host.node.prepareHorizontal?.(host, line, context);
        const inner = context.hostOf(host.node.host);
        inner.painter.prepareHorizontal?.(inner, line, context);
    },
    paint({ box, data: { ink, space, painted } }, painter) {
        ink.paint(painter, box.x + box.anchor, box.y + box.visualAxis, space);
        for (const member of painted) paintVisual(painter, member);
    },
});

/**
 * 和弦里的音符落在各自的符头上，其余谱面元素占整块墨迹，供关系函数定位
 * 单一复合分支的端口与弹簧随主体上提，并列分支在共同的和弦中定位
 */
function prepareStaff(host: LayoutHost<Engraved>, item: Item, { clef, space }: Staff, context: LayoutPrepareContext) {
    const { node, box, ports } = host;
    const fold = isFold(node) ? node : undefined;
    const inner = innerOf(node);
    const base = inner && context.hostOf(inner);
    const baseWidth = base ? context.prepareHost(base) : 0;
    const ink = inkOf(node, item, clef, base && -base.box.anchor / space);
    // 先以锚点与中线为原点
    let left = ink.left * space, right = ink.right * space;
    let lo = ink.top * space, hi = ink.bottom * space;
    if (lo > hi && !isWrapper(node)) lo = hi = 0;
    const members: Member[] = [];
    const painted: LayoutHost[] = [];
    const place = (host: LayoutHost, x: number, y: number) => members.push({ host, x, y });

    function include(x: number, y: number, w: number, h: number) {
        left = Math.min(left, x);
        right = Math.max(right, x + w);
        lo = Math.min(lo, y);
        hi = Math.max(hi, y + h);
    }

    // 同锚点同中线，计入主体自身的横向约束与尺寸微调
    function placeBase(member: LayoutHost, width: number) {
        const { x, anchor, visualAxis } = member.box;
        place(member, -anchor, -visualAxis);
        const { y, h } = getLayoutBounds(member, true);
        include(-x - anchor, y - visualAxis, width, h);
    }
    if (base) {
        placeBase(base, baseWidth);
        painted.push(base);
    }
    // 倚音块按子域排好，中线对齐宿主。完整占位由子域决定，内容只包住实际排出的部分
    function placeGraces(grace: GraceTemporal) {
        const block = grace.layoutGraces(context);
        const { w, h, visualAxis } = block.box;
        const pre = grace.ast.side === "pre";
        const x = pre ? left - GRACE_GAP * space - w : right + GRACE_GAP * space;
        const bounds = getLayoutBounds(block, true);
        include(x, bounds.y - visualAxis, w, bounds.h);
        reserveHost(host, { top: visualAxis, bottom: h - visualAxis });
        place(block, x, -visualAxis);
        for (const child of block.members!) painted.push(child.host);
    }
    // 已刻入谱身的成员固定在原位，同排标注沿它的轴贴在整组墨迹两侧
    const bodyLeft = left, bodyRight = right;
    function layoutMarks(group: FoldTemporal, items: readonly TemporalNodeBase[]) {
        const marks = items.filter(item => !isLeaf(item));
        if (!marks.length) return;
        const row = group.layoutRow(marks, context);
        for (const mark of marks) painted.push(context.hostOf(mark));
        return row;
    }
    function placeSides(group: FoldTemporal, { items, main }: FoldTemporal["rows"][number], axis: number, start = bodyLeft, end = bodyRight) {
        if (items.length === 1) return;
        const at = items.indexOf(main);
        for (const before of [true, false]) {
            const row = layoutMarks(group, before ? items.slice(0, at) : items.slice(at + 1));
            if (!row) continue;
            const bounds = getLayoutBounds(row);
            const x = before ? start - bounds.w : end, y = axis - row.box.visualAxis;
            include(x, y + bounds.y, bounds.w, bounds.h);
            place(row, x + row.box.x, y);
        }
    }
    function placeLeaf(leaf: TemporalNodeBase) {
        const rect = ink.heads?.get(leaf) ?? { x: ink.left, y: ink.top, w: ink.right - ink.left, h: ink.bottom - ink.top };
        const member = context.hostOf(leaf);
        member.box.w = Math.max(0, rect.w) * space;
        member.box.h = Math.max(0, rect.h) * space;
        member.box.anchor = member.box.w / 2;
        member.box.visualAxis = member.box.h / 2;
        const y = Number.isFinite(rect.y) ? rect.y * space : 0;
        place(member, rect.x * space, y);
        return y + member.box.visualAxis;
    }
    function placeLeaves(group: FoldTemporal) {
        for (const row of group.rows) for (const leaf of row.items) {
            if (!isLeaf(leaf)) continue;
            const axis = placeLeaf(leaf);
            if (leaf === row.main && !leaf.T.isZero()) placeSides(group, row, axis);
        }
    }
    // 并入同一份墨迹的分支共享符头坐标，仍保留各自的成员盒和倚音子域
    function placeBranch(part: TemporalNodeBase): number {
        if (isLeaf(part)) return placeLeaf(part);
        const start = members.length;
        let axis: number | undefined;
        if (isFold(part)) {
            placeLeaves(part);
            placeRows(part);
        } else if (isWrapper(part)) {
            axis = placeBranch(part.host);
            if (isGrace(part)) placeGraces(part);
        }
        const branch = context.hostOf(part);
        const children = members.splice(start);
        unionLayoutBoxes(branch.box, children.map(({ host, x, y }) => ({ ...host.box, x, y })));
        const { x, y, h } = branch.box;
        Object.assign(branch.box, { x: 0, y: 0, anchor: -x, visualAxis: -y });
        attach(branch, children);
        placeBase(branch, context.prepareHost(branch));
        return axis ?? y + h / 2;
    }
    function placeRows(group: FoldTemporal) {
        for (const [i, row] of group.rows.entries()) {
            if (isBranch(row.main)) {
                const axis = row.main === inner ? 0 : placeBranch(row.main);
                placeSides(group, row, axis, left, right);
                continue;
            }
            if (isLeaf(row.main) && !row.main.T.isZero()) continue;
            const member = layoutMarks(group, row.items);
            if (!member) continue;
            const bounds = getLayoutBounds(member);
            const edge = group.memberTop(i, bounds.h, Math.min(lo, -2 * space), Math.max(hi, 2 * space));
            include(0, edge, 0, bounds.h);
            place(member, -member.box.anchor, edge - bounds.y);
        }
    }
    // 绘制和弦的主体一并定位外层交给它的符头，遇到并列分支或倚音子域即止
    for (let part = base ? undefined : node; part; part = part.foldedInto) {
        if (isFold(part)) placeLeaves(part);
        if (!part.foldedInto || innerOf(part.foldedInto) !== part) break;
    }
    if (fold) placeRows(fold);
    if (isGrace(node)) placeGraces(node);

    box.w = right - left;
    box.anchor = -left;
    box.h = hi - lo;
    box.visualAxis = -lo;
    attach(host, members);
    host.data = { ink, space, painted };
    if (base) return liftHost(host, base, members[0]);
    ports["body.left"] = { x: box.anchor + ink.head[0] * space, y: box.visualAxis };
    ports["body.right"] = { x: box.anchor + ink.head[1] * space, y: box.visualAxis };
    // 与简谱相同的歌词目标：音符与增时线
    const rhythm = fold?.rhythm ?? node;
    const leaf = fold ? noteMembers(rhythm)[0] ?? rhythm : node;
    const { ast } = leaf;
    if (ast instanceof NoteNode || ast instanceof DashNode) {
        ports["lyric"] = { x: box.anchor, y: box.visualAxis + Math.max(ink.bottom, 2) * space };
    }
    // 小节线两侧留出固定间隙，整小节休止抵消时长缩放，与简谱一致；多小节休止右侧的间隙留在盒内
    if (ast instanceof BarNode) host.springConfig.alpha_L = host.springConfig.alpha_R = 128;
    else if (ast instanceof RestNode) {
        const alpha = 6 / Math.sqrt(host.node.T.toNumber());
        host.springConfig.alpha_L = host.springConfig.alpha_R = alpha;
        box.w += sizeOf(leaf) * 0.25;
    }
}

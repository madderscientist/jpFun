import {
    BarNode,
    DashNode,
    NoteNode,
    RestNode,
    functionAddonKey,
    getLayoutBounds,
    liftHost,
    paintVisual,
    reserveHost,
    sizeOf,
    type FoldTemporal,
    type GraceTemporal,
    type HostPainter,
    type LayoutHost,
    type LayoutPrepareContext,
    type TemporalNodeBase,
} from "jpfun";
import { Ink, arpeggiate, engrave } from "./engrave.js";
import type { Clef } from "./pitch.js";
import { innerOf, isArpeggio, isFold, isGrace, isLeaf, ownerOf, type Item, type Staff, type StaffModel } from "./model.js";

/** 节点的五线谱墨迹；琶音画在它包着的和弦上，中间可以隔着以这个和弦为主体的折叠体，如 @arp({{1 ^ 3} _ $p}) */
export function inkOf(node: TemporalNodeBase, item: Item, clef: Clef, before?: number) {
    const ink = engrave(item, clef, before);
    let body = node;
    let wrapper = node.foldedInto;
    while (isFold(wrapper) && innerOf(wrapper) === body) [body, wrapper] = [wrapper, wrapper.foldedInto];
    if (isArpeggio(wrapper)) arpeggiate(ink, wrapper.ast.direction);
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

/** 倚音与宿主的间隙，以间距为单位 */
const GRACE_GAP = 0.4;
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
        const model = context.scratch<StaffModel>(staffPainter, () => { throw new Error("Staff painter is used without its notation"); });
        const { node, addon } = host;
        // 时值由符头与符尾表达，不再生成减时线与附点；addon 与节点共享，换成副本
        if (addon && (DIV in addon || DOT in addon)) {
            const { [DIV]: _div, [DOT]: _dot, ...rest } = addon;
            host.addon = rest;
        }
        const staff = model.staffOf(node.track)!;
        if (isGrace(node)) prepareGrace(host, node, staff.space, context);
        else if (isArpeggio(node)) {
            const inner = context.hostOf(node.host);
            const width = context.prepareHost(inner);
            const { x, anchor, visualAxis } = inner.box;
            // 成员盒顶在准备期为 0，内容框含尺寸增减
            const { y, h } = getLayoutBounds(inner, true);
            Object.assign(host.box, { w: width, h, anchor: x + anchor, visualAxis: visualAxis - y });
            wrap(host, [{ host: inner, x, y: -y }], staff.space);
        } else prepareStaff(host, model.items.get(node) ?? {}, staff, context);
        // 纯留白把整个谱表计入本轨的占用，不进入内容边界；倚音块内的成员不需要
        if (!staff.voices.includes(node.track)) return;
        const { top, bottom } = staff.extent;
        reserveHost(host, { top: -top, bottom });
    },
    // 并入墨迹的和弦成员不经准备，没有 data
    prepareHorizontal(host, line, context) {
        if (isFold(host.node)) return host.node.prepareHorizontal(host, line, context);
        const first = host.members?.[0]?.host;
        if (first) first.painter.prepareHorizontal?.(first, line, context);
        else host.node.prepareHorizontal?.(host, line, context);
    },
    paint({ box, data: { ink, space, painted } }, painter) {
        ink.paint(painter, box.x + box.anchor, box.y + box.visualAxis, space);
        for (const member of painted) paintVisual(painter, member);
    },
});

/**
 * 叶节点与折叠体：本盒横向等于墨迹，纵向再包含叠在谱表上下的标注成员
 * 折叠体包着倚音、琶音或另一个和弦时以它为主体，与本盒同锚点同中线，端口与弹簧随之上提
 * 本盒和弦里的音符（含外层折叠体并入的）落在各自的符头上，其余谱面元素占整块墨迹，供关系函数定位
 */
function prepareStaff(host: LayoutHost<Engraved>, item: Item, { clef, space }: Staff, context: LayoutPrepareContext) {
    const { node, box, ports } = host;
    const fold = isFold(node) ? node : undefined;
    const inner = fold && innerOf(fold);
    const base = inner && context.hostOf(inner);
    const baseWidth = base ? context.prepareHost(base) : 0;
    const ink = inkOf(node, item, clef, base && -base.box.anchor / space);
    const [top, bottom] = ink.top <= ink.bottom ? [ink.top * space, ink.bottom * space] : [0, 0];
    // 先以锚点与中线为原点
    let left = ink.left * space, right = ink.right * space, lo = top, hi = bottom;
    const members: Member[] = [];
    const painted: LayoutHost[] = [];
    const place = (host: LayoutHost, x: number, y: number) => members.push({ host, x, y });

    if (base) {
        const { x, anchor, visualAxis } = base.box;
        place(base, -anchor, -visualAxis);
        painted.push(base);
        // 取局部横排的占位，含主体自身的横向约束与尺寸微调
        const reach = x + anchor;
        const { y, h } = getLayoutBounds(base, true);
        [left, right, lo, hi] = [Math.min(left, -reach), Math.max(right, baseWidth - reach), Math.min(lo, y - visualAxis), Math.max(hi, y + h - visualAxis)];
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
    function placeSides(group: FoldTemporal, { items, main }: FoldTemporal["rows"][number], axis: number) {
        if (items.length === 1) return;
        const at = items.indexOf(main);
        for (const before of [true, false]) {
            const row = layoutMarks(group, before ? items.slice(0, at) : items.slice(at + 1));
            if (!row) continue;
            const bounds = getLayoutBounds(row);
            const x = before ? bodyLeft - bounds.w : bodyRight, y = axis - row.box.visualAxis;
            left = Math.min(left, x);
            right = Math.max(right, x + bounds.w);
            lo = Math.min(lo, y + bounds.y);
            hi = Math.max(hi, y + bounds.y + bounds.h);
            place(row, x + row.box.x, y);
        }
    }
    const heads = item.body?.kind === "chord" ? item.body.heads : [];
    for (let outer: TemporalNodeBase | undefined = node; outer; outer = outer.foldedInto) {
        if (!isFold(outer) || ownerOf(outer) !== node) continue;
        for (const row of outer.rows) for (const leaf of row.items) {
            if (!isLeaf(leaf)) continue;
            const k = heads.findIndex(head => head.note === leaf);
            const rect = k >= 0 ? ink.heads[k] : { x: ink.left, y: ink.top, w: ink.right - ink.left, h: ink.bottom - ink.top };
            const member = context.hostOf(leaf);
            member.box.w = Math.max(0, rect.w) * space;
            member.box.h = Math.max(0, rect.h) * space;
            member.box.anchor = member.box.w / 2;
            member.box.visualAxis = member.box.h / 2;
            const y = Number.isFinite(rect.y) ? rect.y * space : 0;
            place(member, rect.x * space, y);
            if (leaf === row.main && !leaf.T.isZero()) placeSides(outer, row, y + member.box.visualAxis);
        }
    }
    for (let i = 0; fold && i < fold.rows.length; i++) {
        const row = fold.rows[i];
        if (row.main === inner) {
            placeSides(fold, row, 0);
            continue;
        }
        if (isLeaf(row.main) && !row.main.T.isZero()) continue;
        const member = layoutMarks(fold, row.items);
        if (!member) continue;
        const bounds = getLayoutBounds(member);
        const edge = fold.memberTop(i, bounds.h, Math.min(lo, -2 * space), Math.max(hi, 2 * space));
        lo = Math.min(lo, edge);
        hi = Math.max(hi, edge + bounds.h);
        place(member, -member.box.anchor, edge - bounds.y);
    }

    box.w = right - left;
    box.anchor = -left;
    box.h = hi - lo;
    box.visualAxis = -lo;
    for (const member of members) {
        member.x += box.anchor;
        member.y += box.visualAxis;
    }
    host.members = members;
    host.data = { ink, space, painted };
    if (base) return liftHost(host, base, members[0]);
    ports["body.left"] = { x: box.anchor + ink.head[0] * space, y: box.visualAxis };
    ports["body.right"] = { x: box.anchor + ink.head[1] * space, y: box.visualAxis };
    // 与简谱相同的歌词目标：音符与增时线
    const leaf = fold?.rhythm ?? node;
    const { ast } = leaf;
    if (ast instanceof NoteNode || ast instanceof DashNode) {
        ports["lyric"] = { x: box.anchor, y: box.visualAxis + Math.max(bottom, 2 * space) };
    }
    // 小节线两侧留出固定间隙，整小节休止抵消时长缩放，与简谱一致；多小节休止右侧的间隙留在盒内
    if (ast instanceof BarNode) host.springConfig.alpha_L = host.springConfig.alpha_R = 128;
    else if (ast instanceof RestNode) {
        const alpha = 6 / Math.sqrt(host.node.T.toNumber());
        host.springConfig.alpha_L = host.springConfig.alpha_R = alpha;
        box.w += sizeOf(leaf) * 0.25;
    }
}

/** 倚音块按子域排好，根轨中线对齐宿主中线，放在宿主左侧（前倚音）或右侧（后倚音） */
function prepareGrace(self: LayoutHost<Engraved>, grace: GraceTemporal, space: number, context: LayoutPrepareContext) {
    const block = grace.layoutGraces(context);
    const host = context.hostOf(grace.host);
    const hostWidth = context.prepareHost(host);
    const gap = GRACE_GAP * space;
    const pre = grace.ast.side === "pre";

    const { w: width, h: height, visualAxis } = block.box;
    const blockTop = -visualAxis;
    const content = getLayoutBounds(block, true);
    const { y, h } = getLayoutBounds(host, true);
    const top = Math.min(y - host.box.visualAxis, blockTop + content.y);
    const bottom = Math.max(y + h - host.box.visualAxis, blockTop + content.y + content.h);
    // 块的中线和完整占位由子域决定，外盒的内容只包住实际排出的部分。
    if (blockTop < top) reserveHost(self, { top: visualAxis });
    if (blockTop + height > bottom) reserveHost(self, { bottom: blockTop + height });
    const hostX = host.box.x + (pre ? width + gap : 0);
    const blockX = pre ? 0 : hostWidth + gap;
    const { box } = self;
    box.w = hostWidth + gap + width;
    box.h = bottom - top;
    box.anchor = hostX + host.box.anchor;
    box.visualAxis = -top;
    wrap(self, [{ host, x: hostX, y: -top - host.box.visualAxis }, { host: block, x: blockX, y: blockTop - top }], space,
        [host, ...block.members!.map(member => member.host)]);
}

/** 包装型复合体：首个成员是宿主，其余（倚音块）随它一起由本盒绘制 */
function wrap(self: LayoutHost<Engraved>, members: Member[], space: number, painted = members.map(member => member.host)) {
    self.members = members;
    self.data = { ink: new Ink(), space, painted };
    liftHost(self, members[0].host, members[0]);
}

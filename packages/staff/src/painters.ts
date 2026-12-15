import {
    BarNode,
    DashNode,
    NoteNode,
    RestNode,
    functionAddonKey,
    getLayoutBounds,
    layoutLocalSequence,
    paintVisual,
    prepareLayoutHost,
    type GraceTemporal,
    type HostPainter,
    type LayoutHost,
    type LayoutPoint,
    type LayoutPrepareContext,
    type LineOf,
    type TemporalNodeBase,
    type Track,
} from "jpfun";
import { Ink, arpeggiate, engrave } from "./engrave.js";
import { innerOf, isArpeggio, isFold, isGrace, isLeaf, ownerOf, type Item, type Staff, type StaffModel } from "./model.js";

/** 一次排版共享的谱表划分与五线谱语义 */
export interface Score {
    staffOf(track: Track): Staff | undefined;
    model(lineOf: LineOf): StaffModel;
}

/**
 * 五线谱主体的画法私有状态：墨迹以间距为单位，原点在锚点与中线
 * 复合体的成员相对本盒左上角偏移；painted 是需要成员自己绘制的部分
 */
export interface Engraved {
    readonly ink: Ink;
    readonly space: number;
    readonly members: readonly LayoutHost[];
    readonly offsets: readonly LayoutPoint[];
    readonly painted: readonly LayoutHost[];
}

/** 倚音与宿主的间隙，以间距为单位 */
const GRACE_GAP = 0.4;
const DIV = functionAddonKey("div");
const DOT = functionAddonKey("dot");

/**
 * 五线谱接管的全部主体共用一个画法：盒子的视觉轴就是谱表中线
 *
 * 音符、休止、小节线与调号拍号刻成墨迹；和弦、倚音与琶音复合体接管成员的排版，成员只占位、由本盒统一绘制
 */
export function staffPainter(score: Score): HostPainter<Engraved> {
    return {
        prepareLayout(host, context) {
            const { node, addon } = host;
            // 时值由符头与符尾表达，不再生成减时线与附点；addon 与节点共享，换成副本
            if (addon && (DIV in addon || DOT in addon)) {
                const { [DIV]: _div, [DOT]: _dot, ...rest } = addon;
                host.addon = rest;
            }
            const staff = score.staffOf(node.track)!;
            if (isGrace(node)) prepareGrace(host, node, staff.space, context);
            else if (isArpeggio(node)) {
                const inner = context.hostOf(node.host);
                prepareLayoutHost(inner, context);
                Object.assign(host.box, inner.box);
                wrap(host, inner, [{ x: 0, y: 0 }], staff.space);
            } else prepareStaff(host, score.model(context.lineOf).items.get(node) ?? {}, staff, context);
            // 纯留白把整个谱表计入本轨的占用，不进入内容边界；倚音块内的成员不需要
            if (node.track !== staff.track) return;
            const { h, visualAxis } = host.box;
            host.decorations.push({
                above: { order: -1, height: 2 * staff.space - visualAxis },
                below: { order: -1, height: 2 * staff.space - h + visualAxis },
            });
        },
        // 并入墨迹的和弦成员不经准备，没有 data
        prepareHorizontal(host, line, context) {
            const first = host.data?.members[0];
            if (first) first.painter.prepareHorizontal?.(first, line, context);
            else host.node.prepareHorizontal?.(host, line, context);
        },
        onPlaced({ box, data }) {
            data?.members.forEach((member, i) => {
                member.box.x = box.x + data.offsets[i].x;
                member.box.y = box.y + data.offsets[i].y;
                member.painter.onPlaced?.(member);
            });
        },
        paint({ box, data: { ink, space, painted } }, painter) {
            ink.paint(painter, box.x + box.anchor, box.y + box.visualAxis, space);
            for (const member of painted) paintVisual(painter, member);
        },
    };
}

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
    if (base) layoutLocalSequence([base], context);
    const ink = engrave(item, clef, base && -base.box.anchor / space);
    if (isArpeggio(node.foldedInto)) arpeggiate(ink, node.foldedInto.ast.direction);
    const [top, bottom] = ink.top <= ink.bottom ? [ink.top * space, ink.bottom * space] : [0, 0];
    // 先以锚点与中线为原点
    let left = ink.left * space, right = ink.right * space, lo = top, hi = bottom;
    const members: LayoutHost[] = [];
    const offsets: LayoutPoint[] = [];
    const painted: LayoutHost[] = [];
    const place = (member: LayoutHost, x: number, y: number) => {
        members.push(member);
        offsets.push({ x, y });
    };

    if (base) {
        const { w, h, anchor, visualAxis } = base.box;
        place(base, -anchor, -visualAxis);
        painted.push(base);
        [left, right, lo, hi] = [Math.min(left, -anchor), Math.max(right, w - anchor), Math.min(lo, -visualAxis), Math.max(hi, h - visualAxis)];
    }
    const heads = item.body?.kind === "chord" ? item.body.heads : [];
    for (let outer: TemporalNodeBase | undefined = node; outer; outer = outer.foldedInto) {
        if (!isFold(outer)) continue;
        for (const leaf of outer.members) {
            if (!isLeaf(leaf) || ownerOf(leaf) !== node) continue;
            const k = heads.findIndex(head => head.note === leaf);
            const rect = k >= 0 ? ink.heads[k] : { x: ink.left, y: ink.top, w: ink.right - ink.left, h: ink.bottom - ink.top };
            const member = context.hostOf(leaf);
            member.box.w = Math.max(0, rect.w) * space;
            member.box.h = Math.max(0, rect.h) * space;
            member.box.anchor = member.box.w / 2;
            member.box.visualAxis = member.box.h / 2;
            place(member, rect.x * space, Number.isFinite(rect.y) ? rect.y * space : 0);
        }
    }
    let above = Math.min(lo, -2 * space), below = Math.max(hi, 2 * space);
    fold?.members.forEach((child, i) => {
        if (isLeaf(child) || child === inner) return;
        const member = context.hostOf(child);
        layoutLocalSequence([member], context);
        painted.push(member);
        const bounds = getLayoutBounds(member);
        let y: number;
        if (i < fold.ast.contents.length) {
            above -= (i ? fold.ast.aboveGaps[i - 1] : 0) + bounds.h;
            y = above - bounds.y;
            lo = Math.min(lo, above);
        } else {
            y = below + fold.ast.belowGaps[i - fold.ast.contents.length] - bounds.y;
            below = y + bounds.y + bounds.h;
            hi = Math.max(hi, below);
        }
        place(member, -member.box.anchor, y);
    });

    box.w = right - left;
    box.anchor = -left;
    box.h = hi - lo;
    box.visualAxis = -lo;
    for (const offset of offsets) {
        offset.x += box.anchor;
        offset.y += box.visualAxis;
    }
    host.data = { ink, space, members, offsets, painted };
    if (base) return lift(host, base, offsets[0]);
    ports["body.left"] = { x: box.anchor + ink.head[0] * space, y: box.visualAxis };
    ports["body.right"] = { x: box.anchor + ink.head[1] * space, y: box.visualAxis };
    // 与简谱相同的歌词目标：音符与增时线
    const { ast } = fold?.members.find(isLeaf) ?? node;
    if (ast instanceof NoteNode || ast instanceof DashNode) {
        ports["lyric"] = { x: box.anchor, y: box.visualAxis + Math.max(bottom, 2 * space) };
    }
    // 小节线两侧留出固定间隙，整小节休止抵消时长缩放，与简谱一致；多小节休止右侧的间隙留在盒内
    if (ast instanceof BarNode) host.springConfig = { alpha_L: 128, alpha_R: 128 };
    else if (ast instanceof RestNode) {
        const alpha = 6 / Math.sqrt(host.T.toNumber());
        host.springConfig = { alpha_L: alpha, alpha_R: alpha };
        box.w += ast.size * 0.25;
    }
}

/** 倚音块按子域排好，根轨中线对齐宿主中线，放在宿主左侧（前倚音）或右侧（后倚音） */
function prepareGrace(self: LayoutHost<Engraved>, grace: GraceTemporal, space: number, context: LayoutPrepareContext) {
    const { graces: members, block } = grace.layoutGraces(context);
    const host = context.hostOf(grace.host);
    const hostWidth = layoutLocalSequence([host], context);
    const gap = GRACE_GAP * space;
    const pre = grace.ast.side === "pre";

    const blockTop = -block.positions[0].y - members[0].box.visualAxis;
    const top = Math.min(-host.box.visualAxis, blockTop);
    const bottom = Math.max(host.box.h - host.box.visualAxis, blockTop + block.height);
    const hostX = host.box.x + (pre ? block.width + gap : 0);
    const blockX = pre ? 0 : hostWidth + gap;
    const { box } = self;
    box.w = hostWidth + gap + block.width;
    box.h = bottom - top;
    box.anchor = hostX + host.box.anchor;
    box.visualAxis = -top;
    wrap(self, host, [
        { x: hostX, y: -top - host.box.visualAxis },
        ...block.positions.map(position => ({ x: blockX + position.x, y: blockTop - top + position.y })),
    ], space, members);
}

/** 包装型复合体：成员是宿主与倚音 */
function wrap(self: LayoutHost<Engraved>, host: LayoutHost, offsets: LayoutPoint[], space: number, rest: LayoutHost[] = []) {
    const members = [host, ...rest];
    self.data = { ink: new Ink(), space, members, offsets, painted: members };
    lift(self, host, offsets[0]);
}

/** 复合体以主体成员为代表：弹簧原样上提，端口平移到本盒坐标 */
function lift(self: LayoutHost, inner: LayoutHost, { x, y }: LayoutPoint) {
    self.springConfig = { ...inner.springConfig };
    for (const name in inner.ports) {
        const port = inner.ports[name];
        self.ports[name] = { ...port, x: x + port.x, y: y + port.y };
    }
}

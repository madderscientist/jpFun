import type { TemporalNodeBase } from "../functions/temporal.js";
import { TranslatingPainter } from "../render/translate.js";
import { movesOf, placeMembers } from "./host.js";
import type { Fragment, Reads } from "./measure.js";
import type { AttachmentGeometry, LayoutHost, LayoutPoint, LayoutRegion, LineOf } from "./types.js";

/**
 * 后置平移（adjustLayout 的 x/y）：附件段定尺寸之后、放置之后才施加，只移动绘制几何
 *
 * 主体按声明平移（displace）；附件段随它的锚平移：本行读到的节点（它的位移）、行结构与读到的谱表（不动）、测量时实际取过的附件段（它的位移），
 * 没有锚的轴随附件读到的全部节点（anchor）。锚的位移逐轴一致时几何整体随它移动；不一致时在最终坐标里重测：
 * 主体与附件读最终位置，范围查询与视觉轴是布局位置加上锚的代表位移，因此锚定的部分跟着动，避让的部分尽量不动，位移的微小差异也不让位置跳变。
 * 附件自身声明、最终读到的对象都没带着的平移再叠加其上（draw）
 */

/**
 * 一组锚的代表位移：每轴取最接近 0 的（同号取近 0 的，异号为 0），没有锚的轴为 undefined；
 * bent 表示锚的位移不一致或读到了重测过的段，几何须在最终坐标里重测。
 * 有附件自身平移时 seen 是平移来源：绘制前是读到的节点与本域复合体连同外层带着的，绘制后是已施加到这一段的
 */
export interface Motion {
    x?: number;
    y?: number;
    bent: boolean;
    seen?: ReadonlySet<object>;
}

const ORIGIN: Readonly<LayoutPoint> = Object.freeze({ x: 0, y: 0 });
const NONE: readonly never[] = Object.freeze([]);
const unanchored = (): Motion => ({ x: undefined, y: undefined, bent: false, seen: undefined });

/** 首测时一段读到了不动的行结构（如画出的谱表）：纵向锚定在行上，与读集里的贯穿项一样 */
export function pinToRow(fragment: Fragment) {
    accept(fragment.motion ??= unanchored(), undefined, 0);
}

/**
 * 首测之后定下附件各段的锚：本行直接读到的节点（它的位移）与行结构（不动）；首测没有取用附件段的段，没有锚的轴随读到的全部节点，它们逐轴不一致时同样重测。
 * tracking 表示有附件声明了自身平移，此时记下读到的节点与本域复合体连同外层带着的平移来源
 */
export function anchor({ binding, nodes, edges }: Reads, lineOf: LineOf, tracking: boolean) {
    const { fragments, domain } = binding.plan!;
    const allX = unanchored(), allY = unanchored();
    // 首测读到谱表的段已锚定纵向（见 pinToRow）
    for (const fragment of fragments.values()) fragment.motion ??= unanchored();
    const scopes = tracking ? new Set<object>() : undefined;
    // 复合体及其外层的来源只收一次，节点只上溯到复合体
    if (scopes) displacementOf(domain.owner, undefined, scopes);
    for (const node of nodes) {
        const { x, y } = displacementOf(node, domain.owner, scopes);
        // 不可见的节点没有几何，不是锚
        if (!node.visual) continue;
        const at = fragments.get(lineOf(node));
        if (at) accept(at.motion!, x, y);
        accept(allX, x, undefined);
        accept(allY, undefined, y);
    }
    for (const { line, through } of edges) {
        const at = fragments.get(line);
        if (at) accept(at.motion!, 0, through ? 0 : undefined);
    }
    for (const fragment of fragments.values()) {
        const motion = fragment.motion!;
        // 取过附件段的段两轴都有锚（见 draw）
        if (!fragment.inputs) {
            if (motion.x === undefined) {
                motion.x = allX.x;
                motion.bent ||= allX.bent;
            }
            if (motion.y === undefined) {
                motion.y = allY.y;
                motion.bent ||= allY.bent;
            }
        }
        motion.seen = scopes;
    }
}

/** 按完成顺序得出一段的最终几何：它取过的段此时都已有最终位移与来源 */
export function draw(fragment: Fragment) {
    const { binding, line, track, motion } = fragment;
    const { domain } = binding.plan!;
    const geometry = fragment.geometry!;
    if (!motion) {
        fragment.geometry = translateGeometry(geometry, domain.left(), domain.axisOf(line, track), line);
        return;
    }
    for (const input of fragment.inputs ?? NONE) {
        const moved = input.motion;
        let x = moved?.x ?? 0, y = moved?.y ?? 0;
        // 子域的段以块为参照，块随复合体及其外层在本域里的平移移动；静止的子域没有锚，只随块移动
        const inner = input.binding.plan!.domain;
        if (inner !== domain) {
            const offset = displacementOf(inner.owner, domain.owner);
            x += offset.x;
            y += offset.y;
        }
        accept(motion, x, y, moved?.bent);
    }
    const { x = 0, y = 0 } = motion;
    let remeasured: AttachmentGeometry | undefined;
    if (motion.bent) {
        // 首测的取用决定重测；重测记下最终的取用，自身平移与传给下游的来源都按它
        fragment.inputs = undefined;
        remeasured = domain.measure(fragment, { x, y });
    }
    let own = ORIGIN;
    const base = motion.seen;
    if (base) {
        // 附件自身声明、最终读到的对象都没带着的平移；带着的来源连同自身声明的传给读它的段
        let carried: Set<object> | undefined;
        for (const input of fragment.inputs ?? NONE) {
            for (const scope of input.motion!.seen!) if (!base.has(scope)) (carried ??= new Set(base)).add(scope);
        }
        const seen = carried ?? base;
        const declared = movesOf(binding.attachment);
        let dx = 0, dy = 0;
        for (const move of declared) {
            if (seen.has(move.scope)) continue;
            dx += move.x;
            dy += move.y;
        }
        own = { x: dx, y: dy };
        motion.seen = declared.length ? new Set([...seen, ...declared.map(move => move.scope)]) : seen;
    }
    fragment.geometry = remeasured
        ? translateGeometry(remeasured, own.x, own.y, line)
        : translateGeometry(geometry, domain.left() + x + own.x, domain.axisOf(line, track) + y + own.y, line);
    motion.x = x + own.x;
    motion.y = y + own.y;
}

/** 施加主体的后置平移：外层先平移，复合体带动成员，成员再叠加自己的平移 */
export function displace(hosts: readonly LayoutHost[]) {
    const depth = ({ node }: LayoutHost) => {
        let depth = 0;
        for (let at = node.foldedInto; at; at = at.foldedInto) depth++;
        return depth;
    };
    for (const host of hosts.length > 1 ? [...hosts].sort((a, b) => depth(a) - depth(b)) : hosts) {
        for (const { x, y } of movesOf(host.node)) {
            host.box.x += x;
            host.box.y += y;
        }
        placeMembers(host);
    }
}

export function shiftRegions(regions: readonly LayoutRegion[], dx: number, dy: number): readonly LayoutRegion[] {
    return dx || dy ? regions.map(region => shifted(region, dx, dy, region.line)) : regions;
}

/** 节点连同所在各层复合体（放置时带动成员）声明的平移之和，算到 until 之内；给出 scopes 时顺带收下平移来源 */
function displacementOf(node: TemporalNodeBase | undefined, until: TemporalNodeBase | undefined, scopes?: Set<object>): LayoutPoint {
    let x = 0, y = 0;
    for (let at = node; at && at !== until; at = at.foldedInto) {
        if (!at.visual) continue;
        for (const move of movesOf(at)) {
            scopes?.add(move.scope);
            x += move.x;
            y += move.y;
        }
    }
    return { x, y };
}

/** 并入一个锚；bent 表示它来自重测过的段 */
function accept(motion: Motion, x: number | undefined, y: number | undefined, bent = false) {
    if (bent || x !== undefined && motion.x !== undefined && x !== motion.x || y !== undefined && motion.y !== undefined && y !== motion.y) motion.bent = true;
    if (x !== undefined) motion.x = nearest(motion.x, x);
    if (y !== undefined) motion.y = nearest(motion.y, y);
}

/** 两个位移里最接近 0 的：区间 [min, max] 里离 0 最近的点 */
const nearest = (a: number | undefined, b: number) => a === undefined ? b : a > 0 && b > 0 ? Math.min(a, b) : a < 0 && b < 0 ? Math.max(a, b) : 0;

/** 平移后的区域，只带 LayoutRegion 的字段 */
function shifted({ x, y, w, h, sourceSpan }: LayoutRegion, dx: number, dy: number, line: number | undefined): LayoutRegion {
    const region: LayoutRegion = { x: x + dx, y: y + dy, w, h };
    if (line !== undefined) region.line = line;
    if (sourceSpan) region.sourceSpan = sourceSpan;
    return region;
}

/** 几何的副本整体平移，区域记下所在的谱面行 */
function translateGeometry(geometry: AttachmentGeometry, dx: number, dy: number, line: number): AttachmentGeometry {
    return {
        regions: geometry.regions.map(region => shifted(region, dx, dy, line)),
        // attachment 的绘制大多用闭包保存几何，只能代理 painter
        paint: dx || dy ? painter => geometry.paint(new TranslatingPainter(painter, dx, dy)) : painter => geometry.paint(painter),
    };
}

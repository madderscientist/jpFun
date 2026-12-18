import type { TemporalNodeBase } from "../functions/temporal.js";
import { TranslatingPainter } from "../render/translate.js";
import { offsetOf, placeMembers } from "./host.js";
import type { Fragment } from "./measure.js";
import type { AttachmentGeometry, LayoutHost, LayoutPoint, LayoutRegion } from "./types.js";

/**
 * 后置平移（adjustLayout 的 x/y）：放置之后施加，只移动绘制几何
 *
 * 主体按声明平移（displace）。附件段随它在本行读到的锚平移：可见节点（它的位移）与行结构（不动：横向总钉住，贯穿的行与画出的谱表纵向也钉住）；
 * 首测取过别的附件的几何时只能在最终坐标里重测，取到的是它相对读者自己声明的平移之后的几何。锚的位移逐轴一致时几何整体随它移动；不一致时在最终坐标里重测：主体与读到的附件取最终位置，
 * 范围查询与视觉轴是布局位置加上锚的代表位移，因此锚定的部分跟着动，避让的部分尽量不动。附件自己声明的平移在交付时叠加
 */

/** 一段的锚：每轴的代表位移（同号取近 0 的，异号为 0），没有锚的轴为 undefined；bent 表示几何须在最终坐标里重测 */
export interface Motion {
    x?: number;
    y?: number;
    bent: boolean;
}

const motionOf = (fragment: Fragment) => fragment.motion ??= { x: undefined, y: undefined, bent: false };

/** 给一段并入一个锚 */
export function accept(fragment: Fragment, x: number | undefined, y: number | undefined) {
    const motion = motionOf(fragment);
    if (x !== undefined && motion.x !== undefined && x !== motion.x || y !== undefined && motion.y !== undefined && y !== motion.y) motion.bent = true;
    if (x !== undefined) motion.x = nearest(motion.x, x);
    if (y !== undefined) motion.y = nearest(motion.y, y);
}

/** 这一段只能在最终坐标里重测 */
export function bend(fragment: Fragment) {
    motionOf(fragment).bent = true;
}

/** 按完成顺序得出一段的最终几何（不含附件自己声明的平移）：重测时读到的段都已是最终几何 */
export function draw(fragment: Fragment) {
    const { binding, line, track, motion } = fragment;
    const { domain } = binding.plan!;
    const x = motion?.x ?? 0, y = motion?.y ?? 0;
    fragment.geometry = motion?.bent
        ? translateGeometry(domain.measure(fragment, { x, y }), 0, 0, line)
        : translateGeometry(fragment.geometry!, domain.left() + x, domain.axisOf(line, track) + y, line);
}

/** 交付的几何：叠加附件自己声明的平移 */
export function delivered({ binding, line, geometry }: Fragment) {
    const { x, y } = offsetOf(binding.attachment);
    return x || y ? translateGeometry(geometry!, x, y, line) : geometry!;
}

/** 施加主体的后置平移：外层先平移，复合体带动成员，成员再叠加自己的平移 */
export function displace(hosts: readonly LayoutHost[]) {
    const depth = ({ node }: LayoutHost) => {
        let depth = 0;
        for (let at = node.foldedInto; at; at = at.foldedInto) depth++;
        return depth;
    };
    for (const host of hosts.length > 1 ? [...hosts].sort((a, b) => depth(a) - depth(b)) : hosts) {
        const { x, y } = offsetOf(host.node);
        host.box.x += x;
        host.box.y += y;
        placeMembers(host);
    }
}

export function shiftRegions(regions: readonly LayoutRegion[], dx: number, dy: number): readonly LayoutRegion[] {
    return dx || dy ? regions.map(region => shifted(region, dx, dy, region.line)) : regions;
}

/** 节点连同所在各层复合体（放置时带动成员）声明的平移之和，算到 until 之内 */
export function displacementOf(node: TemporalNodeBase, until: TemporalNodeBase | undefined): LayoutPoint {
    let x = 0, y = 0;
    for (let at: TemporalNodeBase | undefined = node; at && at !== until; at = at.foldedInto) {
        if (!at.visual) continue;
        const offset = offsetOf(at);
        x += offset.x;
        y += offset.y;
    }
    return { x, y };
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

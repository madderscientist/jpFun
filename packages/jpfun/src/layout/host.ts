import type { Extent } from "../lowering/track.js";
import { sizeOf, type TemporalNodeBase } from "../functions/temporal.js";
import type { HostPainter, LayoutHost, LayoutPrepareContext, Rect } from "./types.js";

// 装饰边界是本轮排列结果，不作为主体上的第二套空间协议
const DECORATION_EXTENT = Symbol("layout.decorationExtent");
type DecoratedHost = LayoutHost & { [DECORATION_EXTENT]?: Extent & { contentTop: number } };

/** 内容边界不含纯留白，完整占用还包含装饰预留的上下空间 */
export function getLayoutBounds(host: LayoutHost, contentOnly = false): Rect {
    const { box } = host;
    const extent = (host as DecoratedHost)[DECORATION_EXTENT];
    if (!extent) return box;
    const top = contentOnly ? extent.contentTop : extent.top;
    const bottom = contentOnly ? 0 : extent.bottom;
    return { x: box.x, y: box.y + top, w: box.w, h: box.h - top + bottom };
}

/**
 * 把多个已经定位的盒子合并到 target
 */
export function unionLayoutBoxes(target: Rect, boxes: Iterable<Rect>): boolean {
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;

    for (const box of boxes) {
        left = Math.min(left, box.x);
        top = Math.min(top, box.y);
        right = Math.max(right, box.x + box.w);
        bottom = Math.max(bottom, box.y + box.h);
    }

    if (!Number.isFinite(left)) {
        target.x = target.y = target.w = target.h = 0;
        return false;
    }

    target.x = left;
    target.y = top;
    target.w = right - left;
    target.h = bottom - top;
    return true;
}

/** 本轮主体的初值：几何全部归零，引用字段取自节点 */
export function createHost(node: TemporalNodeBase): DecoratedHost {
    return {
        node,
        painter: node as HostPainter, // 只为可见节点建主体，它们都实现了 prepareLayout
        t: node.t,
        T: node.T,
        track: node.track,
        size: sizeOf(node),
        addon: node.addon,
        box: { x: 0, y: 0, w: 0, h: 0, anchor: 0, visualAxis: 0 },
        springConfig: {},
        ports: {},
        decorations: [],
        data: undefined,
        [DECORATION_EXTENT]: undefined,
    };
}

/**
 * 把一个可见主体准备成横向布局可以直接消费的状态
 *
 * 调用前 host 只有取自节点的语义引用；执行后，box 的 x/y 仍只是局部初值，
 * 固有宽高、弹簧参数、端口和装饰均已对应本轮 context 冻结，可以进入横向求解。
 *
 * 具有内部几何的复合节点（例如 up 的和弦成员）可以对自己成员的主体调用同一个函数，
 * 从而保证成员与顶层主体经过完全一致的准备流程。每个主体只准备一次。
 */
export function prepareLayoutHost(host: LayoutHost, context: LayoutPrepareContext) {
    const { painter, decorations } = host;
    painter.prepareLayout(host, context); // 计算大小等 layout 需要的参数

    // 画法可能已把修饰转交给成员，因此在 prepareLayout 之后读取
    const { addon } = host;
    if (addon) {
        for (const key in addon) {
            const decoration = context.decorationHandlers.get(key)?.(host, addon[key as `@${string}`], context);
            if (decoration) decorations.push(decoration);
        }
    }

    arrangeDecorations(host);
    // 让画法在最终盒尺寸确定后发布依赖 box 的端口
    painter.finalizeLayout?.(host, context);
}

/**
 * 上下分别由内向外排列，纯留白只进入占用，不改变主体绘制坐标
 */
function arrangeDecorations(host: DecoratedHost) {
    if (host.decorations.length === 0) return;
    let contentTop = 0;
    let contentBottom = -Infinity;
    let top = 0;
    let bottom = -Infinity;
    for (const side of ["above", "below"] as const) {
        const above = side === "above";
        const decorations = host.decorations.length === 1 ? host.decorations : host.decorations.filter(item => item[side]);
        if (decorations.length > 1) decorations.sort((left, right) => left[side]!.order - right[side]!.order);
        // 下方可覆盖起点，避免把字体盒的留白当成可见正文；两侧仍独立排列
        let cursor = above ? 0 : (host.ports["decoration.below"]?.y ?? host.box.h);
        let sideBottom = above ? -Infinity : host.box.h;
        let sideContentBottom = sideBottom;
        for (const decoration of decorations) {
            const item = decoration[side];
            if (!item) continue;
            const height = Math.max(0, item.height ?? 0);
            // 纯留白包围完整内容，不能被正文盒内的装饰起点吞掉
            if (!above && !decoration.paint) cursor = Math.max(cursor, sideContentBottom);
            const y = above ? cursor - (item.gap ?? 0) - height : cursor + (item.gap ?? 0);
            item.place?.(y);
            cursor = above ? y : y + height;
            top = Math.min(top, y);
            sideBottom = above ? Math.max(sideBottom, y + height) : cursor;
            if (decoration.paint) {
                contentTop = Math.min(contentTop, y);
                sideContentBottom = above ? Math.max(sideContentBottom, y + height) : cursor;
            }
        }
        bottom = Math.max(bottom, sideBottom);
        contentBottom = Math.max(contentBottom, sideContentBottom);
    }
    host.box.h = contentBottom;
    const extraBottom = Math.max(0, bottom - contentBottom);
    if (top !== 0 || extraBottom !== 0) {
        host[DECORATION_EXTENT] = { top, bottom: extraBottom, contentTop };
    }
}

/** 主体完整占用相对盒顶的上沿与高度；调用方各自换算到轴局部或行坐标，不必创建全局矩形 */
export function hostSpan(host: DecoratedHost) {
    const decoration = host[DECORATION_EXTENT];
    const top = decoration?.top ?? 0;
    return { top, height: host.box.h - top + (decoration?.bottom ?? 0) };
}

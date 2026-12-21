/**
 * 后端无关的源码 <-> 谱面导航索引
 *
 * 本模块只把一次 CompileScoreResult 整理成源码 span 与最终布局区域的对应关系，
 * 并提供纯坐标命中函数。SVG/Canvas 坐标换算、滚动、波纹和编辑器选区归 preview.ts
 */
import {
    ASTFunctionNode,
    getLayoutBounds,
    type ASTNodeBase,
    type CompileScoreResult,
    type Rect,
    type SourceSpan,
    type TemporalNodeBase,
} from "jpfun";

/** attachment 是关系图形，object 是可见 Temporal，ancestor 是无独立图形的 AST 包装器 */
type TargetKind = "attachment" | "object" | "ancestor";

interface PreviewNavigationTarget {
    readonly span: SourceSpan;
    readonly regions: readonly Rect[];
    readonly kind: TargetKind;
    readonly scoreTime?: number;
}

export interface PreviewNavigationMap {
    /** 左侧源码点击使用，包含无独立图形但能归拢后代区域的 ancestor */
    readonly sourceTargets: readonly PreviewNavigationTarget[];
    /** 右侧谱面点击使用，只包含实际绘制出的 object 与 attachment */
    readonly hitTargets: readonly PreviewNavigationTarget[];
    /** 按谱面时间升序预计算的播放游标区域；没有可见主体的时刻不单独占项 */
    readonly playbackRegions: readonly { scoreTime: number; region: Rect }[];
}

/** 当前谱面时刻对应的可见时间列；没有主体的时刻沿用此前区域 */
export function playbackRegionAt(navigation: PreviewNavigationMap, scoreTime: number): Rect | null {
    const regions = navigation.playbackRegions;
    let low = 0;
    let high = regions.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (regions[middle].scoreTime <= scoreTime) low = middle + 1;
        else high = middle;
    }
    return regions[low - 1]?.region ?? null;
}

interface PreviewHit {
    readonly target: PreviewNavigationTarget;
    readonly region: Rect;
}

function playbackScoreTime(node: TemporalNodeBase): number | undefined {
    const host = node.rootHost;
    return host.T.isZero() ? void 0 : host.t.toNumber();
}

const kindPriority: Record<TargetKind, number> = {
    object: 0,
    attachment: 1,
    ancestor: 2,
};

function regionArea(region: Rect): number {
    return Math.max(1, region.w) * Math.max(1, region.h);
}

function smallestRegionArea(target: PreviewNavigationTarget): number {
    let area = Infinity;
    for (const region of target.regions) area = Math.min(area, regionArea(region));
    return area;
}

function compareSourceTargets(left: PreviewNavigationTarget, right: PreviewNavigationTarget): number {
    // 源码位置重叠时先取最窄 span；同 span 优先具体主体，再用最小视觉区域消歧
    return (left.span.end - left.span.start) - (right.span.end - right.span.start)
        || kindPriority[left.kind] - kindPriority[right.kind]
        || smallestRegionArea(left) - smallestRegionArea(right);
}

/** 本轮布局中有可见占用的事件，几何经 layout.hostOf 取得；grace/up 等折叠成员排在顶层主体之后 */
export function collectVisibleTemporalNodes({ layout, lowering }: CompileScoreResult): Set<TemporalNodeBase> {
    const nodes = new Set<TemporalNodeBase>();
    const add = (node: TemporalNodeBase) => {
        const box = layout.hostOf(node)?.box;
        if (box && (box.w > 0 || box.h > 0)) nodes.add(node);
    };
    for (const host of layout.hosts) add(host.node);
    for (const temporals of lowering.astToTemporal.values()) temporals.forEach(add);
    return nodes;
}

/** 提取括号连音线起止 `(` / `)` 记号区间；非括号语法糖返回 null */
export function parenTieSpans(
    attachment: { readonly kind?: string; readonly sourceSpan?: SourceSpan },
    maskedSource: string,
): readonly [SourceSpan, SourceSpan] | null {
    const s = attachment.sourceSpan;
    return attachment.kind === "tie" && s && s.end - s.start >= 2 && maskedSource[s.start] === "(" && maskedSource[s.end - 1] === ")"
        ? [{ start: s.start, end: s.start + 1 }, { start: s.end - 1, end: s.end }]
        : null;
}

export function createPreviewNavigationMap(compiled: CompileScoreResult): PreviewNavigationMap {
    const hitTargets: PreviewNavigationTarget[] = [];
    const playbackRegions: { scoreTime: number; region: Rect }[] = [];
    const attachmentSpans = new Set<string>();
    const ancestorRegions = new Map<ASTFunctionNode, Rect[]>();
    const lineTops = new Array<number>(compiled.layout.lineCount).fill(Infinity);
    const lineBottoms = new Array<number>(compiled.layout.lineCount).fill(-Infinity);
    const { layout } = compiled;
    for (const host of layout.hosts) {
        if (host.box.w <= 0 && host.box.h <= 0) continue;
        const line = layout.lineOf(host.node);
        const bounds = getLayoutBounds(host);
        lineTops[line] = Math.min(lineTops[line], bounds.y);
        lineBottoms[line] = Math.max(lineBottoms[line], bounds.y + bounds.h);
    }

    const objects = collectVisibleTemporalNodes(compiled);
    const visualAsts = new Set<ASTNodeBase>([...objects].map(object => object.ast));

    const columns = compiled.lowering.columns;
    for (let first = 0; first < columns.length;) {
        let last = first + 1;
        while (last < columns.length && columns[last].t.equals(columns[first].t)) last++;
        let left = Infinity;
        let right = -Infinity;
        let layoutLine = -1;
        for (let index = first; index < last; index++) {
            for (const node of columns[index]) {
                const host = layout.hostOf(node);
                if (!host || host.node.T.isZero() || (host.box.w <= 0 && host.box.h <= 0)) continue;
                left = Math.min(left, host.box.x);
                right = Math.max(right, host.box.x + host.box.w);
                layoutLine = layout.lineOf(node);
            }
        }
        if (left < Infinity) {
            const top = lineTops[layoutLine];
            playbackRegions.push({
                scoreTime: columns[first].t.toNumber(),
                region: { x: left, y: top, w: right - left, h: lineBottoms[layoutLine] - top },
            });
        }
        first = last;
    }

    const parenSpansByTarget = new Map<PreviewNavigationTarget, readonly [SourceSpan, SourceSpan]>();

    for (const attachment of compiled.layout.attachments) {
        if (attachment.regions.length === 0) continue;
        if (attachment.sourceSpan) {
            attachmentSpans.add(`${attachment.sourceSpan.start}:${attachment.sourceSpan.end}`);
        }
        const shared: Rect[] = [];
        for (const region of attachment.regions) {
            if (region.sourceSpan) {
                hitTargets.push({ span: region.sourceSpan, regions: [region], kind: "attachment" });
            } else {
                shared.push(region);
            }
        }
        if (attachment.sourceSpan && shared.length > 0) {
            const target: PreviewNavigationTarget = { span: attachment.sourceSpan, regions: shared, kind: "attachment" };
            hitTargets.push(target);
            const parenSpans = parenTieSpans(attachment, compiled.maskedSource);
            if (parenSpans) parenSpansByTarget.set(target, parenSpans);
        }
    }

    const boundsOf = (node: TemporalNodeBase) => getLayoutBounds(layout.hostOf(node)!, true);
    for (const object of objects) {
        let bounds: Rect | undefined;
        // 无可见 Temporal 的包装器（如 div/dot）仍可把自己的源码范围映射到唯一后代
        for (let node = object.ast.parent; node; node = node.parent) {
            if (!(node instanceof ASTFunctionNode)) continue;
            if (visualAsts.has(node)) continue;
            const regions = ancestorRegions.get(node);
            bounds ??= boundsOf(object);
            if (regions) regions.push(bounds);
            else ancestorRegions.set(node, [bounds]);
        }
    }

    for (const object of objects) {
        let span = object.ast.sourceSpan;
        // 只有唯一后代且没有独立 attachment 时才扩展 span，避免 grace/up 吞掉内部音符
        for (let node = object.ast.parent; node; node = node.parent) {
            if (!(node instanceof ASTFunctionNode)) continue;
            if (visualAsts.has(node)) break;
            if (ancestorRegions.get(node)?.length !== 1) break;
            if (attachmentSpans.has(`${node.sourceSpan.start}:${node.sourceSpan.end}`)) break;
            span = node.sourceSpan;
        }
        hitTargets.push({
            span,
            regions: [boundsOf(object)],
            kind: "object",
            scoreTime: playbackScoreTime(object),
        });
    }

    // 括号连音线在源码侧只绑定起止记号，避免括号内空白误中及连续连音混淆
    const sourceTargets = hitTargets.flatMap(t => parenSpansByTarget.get(t)?.map(span => ({ ...t, span })) ?? [t]);
    for (const [node, regions] of ancestorRegions) {
        sourceTargets.push({
            span: node.sourceSpan,
            regions,
            kind: "ancestor",
        });
    }

    return { sourceTargets, hitTargets, playbackRegions };
}

export function sourceTargetAt(
    navigation: PreviewNavigationMap,
    position: number,
): PreviewNavigationTarget | null {
    let best: PreviewNavigationTarget | null = null;
    for (const target of navigation.sourceTargets) {
        if (position < target.span.start || position >= target.span.end) continue;
        if (!best || compareSourceTargets(target, best) < 0) best = target;
    }
    return best;
}

function axisDistance(value: number, start: number, size: number): number {
    if (value < start) return start - value;
    const end = start + size;
    return value > end ? value - end : 0;
}

export function previewHitAt(
    navigation: PreviewNavigationMap,
    x: number,
    y: number,
    tolerance: number,
    requireScoreTime = false,
): PreviewHit | null {
    let best: PreviewHit | null = null;
    let bestDistance = Infinity;
    let bestArea = Infinity;
    let bestSpanLength = Infinity;

    for (const target of navigation.hitTargets) {
        if (requireScoreTime && target.scoreTime === void 0) continue;
        for (const region of target.regions) {
            const dx = axisDistance(x, region.x, region.w);
            const dy = axisDistance(y, region.y, region.h);
            if (dx > tolerance || dy > tolerance) continue;
            const distance = dx * dx + dy * dy;
            const area = regionArea(region);
            const spanLength = target.span.end - target.span.start;
            // 容差内先选更小的图形（细 beam/tie 不被大盒吞掉），再比较距离与 span
            if (area > bestArea
                || (area === bestArea && distance > bestDistance)
                || (area === bestArea && distance === bestDistance && spanLength >= bestSpanLength)) continue;
            best = { target, region };
            bestDistance = distance;
            bestArea = area;
            bestSpanLength = spanLength;
        }
    }
    return best;
}

export function playbackTimeAt(
    navigation: PreviewNavigationMap,
    x: number,
    y: number,
    tolerance: number,
): number | null {
    return previewHitAt(navigation, x, y, tolerance, true)?.target.scoreTime ?? null;
}
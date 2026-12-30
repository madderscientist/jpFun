import {
    ASTBraceNode, ASTFunctionNode, DEFAULT_FONT_SIZE, FoldNode, NoteNode, PageNode, VoiceNode,
    defaultTextMeasurer, getLayoutBounds, primaryName, sizeOf,
    type ASTNodeBase, type CallInfo, type Rect, type SourceSpan, type TextMeasurer, type Track,
} from "jpfun";
import { isScoreBlock } from "../language.js";
import { collectVisibleTemporalNodes } from "../navigation.js";
import { groupFor } from "./collections.js";
import { digitMetrics, EMPTY_CONTENT } from "./empty-content.js";
import type { FunctionEditContext } from "./function-call.js";
import { foldSource, type FoldSource } from "./fold.js";
import { callNameOf, isDescendantOrSelf, rectDistance } from "./index-targets.js";
import { formatUnwrappedContent, unionRects } from "./spans.js";
import type { ScoreEditTarget } from "./types.js";

/** span 指向可写入的正文，保留外围的参数分隔符和花括号 */
export interface ContentSlot {
    span: SourceSpan;
    owner?: ScoreObject;
    items: ScoreObject[];
}

export interface ScoreObject {
    name: string;
    ast?: ASTFunctionNode;
    span: SourceSpan;
    call?: CallInfo;
    target?: ScoreEditTarget;
    track?: Track;
    container: ContentSlot;
    slots: ContentSlot[];
    /** 自身的可命中区域与包含后代的整体选框 */
    regions: Rect[];
    bounds: Rect;
}

/** 按实际生效的配置查找页首，自动续页与它的起始页共享配置 */
export function pageStartAt(compiled: FunctionEditContext["compiled"], pageIndex: number) {
    const config = compiled.layout.pages[pageIndex]?.config;
    if (!config) return;
    for (const column of compiled.lowering.columns) {
        for (const node of column) {
            const start = node.addon?.breakBefore;
            if (start instanceof PageNode && start.config === config) return start;
        }
    }
}

/** 简写的外层对象与首个音符可以共用起始位置 */
export function createScoreStructure(
    { source, compiled, index }: Pick<FunctionEditContext, "compiled" | "source" | "index">,
    textMeasurer: TextMeasurer = defaultTextMeasurer,
) {
    const root: ContentSlot = { span: { start: 0, end: source.length }, items: [] };
    const calls = compiled.callsByStart;
    const targets = new Map<ASTNodeBase, ScoreEditTarget>(index.streamTargets.map(t => [t.ast, t]));
    const relations = new Map(index.targets.filter(t => t.kind === "relation").map(t => [t.span.start, t]));
    const regions = new Map<ASTNodeBase, Rect[]>();
    const tracks = new Map<ASTNodeBase, Track>();
    for (const node of collectVisibleTemporalNodes(compiled)) {
        const host = compiled.layout.hostOf(node)!;
        const region = getLayoutBounds(host, true);
        // 减时线会借用数字底部留白，选框仍覆盖完整的数字盒
        if (node.ast instanceof NoteNode && host.painter === node) region.h = Math.max(region.h, sizeOf(node));
        groupFor(regions, node.ast).push(region);
        tracks.set(node.ast, node.track);
    }
    const attachments = new Map(compiled.layout.attachments.map(a => [a.sourceSpan?.start, a]));
    const items: ScoreObject[] = [];
    const objects = new Map<number, ScoreObject>();
    const holes: ScoreObject[] = [];

    function add(name: string, span: SourceSpan, container: ContentSlot, ast?: ASTFunctionNode): ScoreObject {
        const item: ScoreObject = { name, span, ast, container, slots: [], regions: [], bounds: unionRects([]) };
        items.push(item);
        container.items.push(item);
        if (name === "empty") holes.push(item);
        if (!objects.has(span.start)) objects.set(span.start, item);
        return item;
    }

    function addSlot(owner: ScoreObject, { start, end }: SourceSpan) {
        if (isScoreBlock(compiled, start, end)) {
            start++;
            end--;
        }
        const slot: ContentSlot = { owner, span: { start, end }, items: [] };
        owner.slots.push(slot);
        return slot;
    }

    function measure(item: ScoreObject) {
        const members = item.slots.flatMap(slot => slot.items);
        item.bounds = unionRects([...item.regions, ...members.map(m => m.bounds)].filter(b => b.w || b.h));
        item.track ??= members[0]?.track;
    }

    function visitFold(item: ScoreObject, fold: FoldSource) {
        for (const layer of fold.layers) {
            const slot = addSlot(item, layer.sourceSpan);
            if ("layers" in layer) {
                const inner = add(layer.name, layer.sourceSpan, slot);
                inner.call = layer.call;
                visitFold(inner, layer);
                measure(inner);
            } else visit(layer, slot);
        }
    }

    function visit(node: ASTNodeBase, container: ContentSlot) {
        const { sourceSpan: span, children } = node;
        const parsed = calls.get(span.start);
        const call = parsed?.span.end === span.end ? parsed : undefined;
        // 动态调用可能被叠层或时值后缀合并，子项仍指向定义处，只能整体选择
        if (call && node instanceof ASTBraceNode || children?.length &&
            (parsed?.dynamic || children.some(child => !isDescendantOrSelf(child, span)))) {
            const invocation = add(parsed?.name ?? callNameOf(node), span, container, node instanceof ASTFunctionNode ? node : undefined);
            invocation.call = call;
            const collect = (child: ASTNodeBase) => {
                invocation.regions.push(...regions.get(child) ?? []);
                invocation.track ??= tracks.get(child);
                child.children?.forEach(collect);
            };
            collect(node);
            invocation.bounds = unionRects(invocation.regions);
            return;
        }
        if (!(node instanceof ASTFunctionNode) || !node.def) {
            for (const child of children ?? []) visit(child, container);
            return;
        }
        const fold = node instanceof FoldNode ? foldSource(node, compiled) : undefined;
        const name = fold?.name ?? primaryName(node.def);
        const target = targets.get(node) ?? relations.get(span.start);
        const boxes = regions.get(node) ?? [];
        const attachment = attachments.get(span.start);
        if (attachment?.sourceSpan?.end === span.end) boxes.push(...attachment.regions);
        const content = node.def.extraArgs === "content" || node.def.args.some(arg => arg.type === "content");
        // 单音的 / 和 . 由音符的时值控件直接编辑
        if (!call && (name === "div" || name === "dot") && children?.[0]?.sourceSpan.start === span.start
            && !(children[0] instanceof ASTBraceNode)) {
            visit(children[0], container);
            return;
        }
        if (!target && !content && !boxes.length) return;
        const range = target?.span.start === span.start ? target.span : span;
        const empty = container.owner && name === "text" && source.slice(span.start, span.end) === EMPTY_CONTENT;
        const item = add(empty ? "empty" : name, range, container, node);
        if (target?.kind === "relation") relations.delete(span.start);
        item.target = target;
        item.call = call;
        item.regions = boxes;
        item.track = tracks.get(node);
        if (fold) {
            visitFold(item, fold);
        } else if (content) for (const child of children ?? []) {
            let { start, end } = child.sourceSpan;
            if (node instanceof VoiceNode && !call && source[start] === "N") {
                start = VoiceNode.readHeader(compiled.maskedSource, start, end)?.end ?? start;
            }
            const slot = addSlot(item, { start, end });
            visit(child, slot);
            if (!slot.items.length && child instanceof ASTBraceNode && !source.slice(slot.span.start, slot.span.end).trim()) {
                const hole = add("empty", slot.span, slot);
                const label = boxes[0];
                const prev = container.items.at(-2)?.bounds;
                const base = label ?? prev ?? index.defaultInsertSlot.region;
                const size = node instanceof VoiceNode ? node.size : DEFAULT_FONT_SIZE;
                const { w, h } = digitMetrics(textMeasurer, size * (item.track?.scale ?? 1));
                hole.bounds = { x: base.x + (label || prev ? base.w + 6 : 0), y: base.y + (base.h - h) / 2, w, h };
            }
        }
        measure(item);
    }
    for (const child of compiled.ast.children) visit(child, root);
    // 括号连音线等简写的附件可能没有独立函数节点
    for (const target of relations.values()) {
        const item = add(target.relationKind, target.span, root);
        item.target = target;
        item.regions = [...target.regions];
        item.bounds = target.region;
    }
    // 流索引的最后一个音符可能位于叠层或声部内部，顶层输入从整个结构之后开始
    const start = index.defaultInsertSlot.insertAt;
    const outer = root.items.find(item => item.span.start < start && start < item.span.end);
    return { root, items, objects, holes, insertAt: outer?.span.end ?? start };
}

export function objectPath(item: ScoreObject) {
    const path: ScoreObject[] = [];
    for (let current: ScoreObject | undefined = item; current; current = current.container.owner) path.unshift(current);
    return path;
}

/** 解开当前容器，删除单个记号时仅取它所在叠层的其余内容 */
export function unwrappedContent(
    { source, syntax }: Pick<FunctionEditContext, "source" | "syntax">, item: ScoreObject, omit?: ContentSlot,
) {
    const slots = item.name === "grace" && !omit ? item.slots.slice(0, 1) : item.slots;
    const text = slots.filter(slot => slot !== omit)
        .map(({ span }) => source.slice(span.start, span.end))
        .filter(body => body && (omit || body !== EMPTY_CONTENT)).join(" ");
    return formatUnwrappedContent(syntax, item.span, text);
}

/** 跨包装器时取共同容器中的完整对象，禁止跨声部或在不同叠层间拉选 */
export function continuousSelection(anchor: ScoreObject, focus: ScoreObject) {
    if (anchor === focus) return [anchor];
    if (!anchor.track || anchor.track !== focus.track) return [];
    const first = objectPath(anchor), last = objectPath(focus);
    let i = 0;
    while (first[i] && first[i] === last[i]) i++;
    const a = first[i], b = last[i];
    if (!a || !b || a.container !== b.container) return [];
    const items = a.container.items;
    const left = items.indexOf(a), right = items.indexOf(b);
    const range = items.slice(Math.min(left, right), Math.max(left, right) + 1);
    return range.every(item => item.track === anchor.track) ? range : [];
}

/** 优先选择指针下的具体成员，连谱号的命中范围可与声部名重叠 */
export function scoreObjectAt(items: readonly ScoreObject[], x: number, y: number, tolerance: number) {
    let best: ScoreObject | undefined;
    let distance = Infinity, area = Infinity;
    for (const item of items) {
        for (const r of item.regions) {
            const d = rectDistance(x, y, r);
            if (d > tolerance || d > distance) continue;
            const size = r.w * r.h;
            if (d === distance && best) {
                if (objectPath(best).includes(item)) continue;
                if (size > area && !objectPath(item).includes(best)) continue;
            }
            best = item;
            distance = d;
            area = size;
        }
    }
    return best;
}

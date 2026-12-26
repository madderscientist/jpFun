import {
    ASTBraceNode, ASTFunctionNode, DEFAULT_FONT_SIZE, FoldNode, NoteNode, PageNode, VoiceNode,
    defaultTextMeasurer, getLayoutBounds, primaryName, readBrace, sizeOf,
    type ASTNodeBase, type CallInfo, type Rect, type SourceSpan, type TextMeasurer, type Track,
} from "jpfun";
import { collectVisibleTemporalNodes } from "../navigation.js";
import { digitMetrics, EMPTY_CONTENT } from "./empty-content.js";
import { FunctionDraft, functionSite, type FunctionEditContext } from "./function-call.js";
import { foldSource, isFold, type FoldSource } from "./fold.js";
import { rectDistance } from "./index-targets.js";
import { deleteRangeCleanly, isInCallArg, mapSpanThroughEdits, unionRects } from "./spans.js";
import { applyScoreEditAction, deleteWithOrphanCleanup } from "./transform.js";
import type { ScoreEditResult, ScoreEditTarget } from "./types.js";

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
    context: Pick<FunctionEditContext, "compiled" | "source" | "syntax" | "index">,
    textMeasurer: TextMeasurer = defaultTextMeasurer,
) {
    const { source, compiled, syntax, index } = context;
    const root: ContentSlot = { span: { start: 0, end: source.length }, items: [] };
    const calls = new Map(syntax.calls.map(call => [call.span.start, call]));
    const targets = new Map<ASTNodeBase, ScoreEditTarget>(index.streamTargets.map(t => [t.ast, t]));
    const relations = new Map(index.targets.filter(t => t.kind === "relation").map(t => [t.span.start, t]));
    const regions = new Map<ASTNodeBase, Rect[]>();
    const tracks = new Map<ASTNodeBase, Track>();
    for (const node of collectVisibleTemporalNodes(compiled)) {
        const boxes = regions.get(node.ast) ?? [];
        const host = compiled.layout.hostOf(node)!;
        const region = getLayoutBounds(host, true);
        // 减时线会借用数字底部留白，选框仍覆盖完整的数字盒
        if (node.ast instanceof NoteNode && host.painter === node) region.h = Math.max(region.h, sizeOf(node));
        boxes.push(region);
        regions.set(node.ast, boxes);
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
        if (source[start] === "{" && readBrace(compiled.maskedSource, start, end) === end - 1) {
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
        if (call && node instanceof ASTBraceNode) {
            // 自定义调用展开后的音符可能指向定义处，选中调用本身以免误写其他实例
            const invocation = add(call.name, span, container);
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
        const fold = node instanceof FoldNode ? foldSource(node, calls, compiled.maskedSource) : undefined;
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
                start = VoiceNode.deSugarAtom(source, start, end)?.next ?? start;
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

/** 空正文没有可删字符，删除它所属的容器；最后一个声部连同声部组一起删除 */
function deletionTarget(item: ScoreObject) {
    const { owner, items } = item.container;
    const target = owner?.slots.length === 1 && items.length === 1 && item.name === "empty" ? owner : item;
    const group = target.container.owner;
    return group?.name === "voices" && group.slots.length === 1 ? group : target;
}

/** 删除同一容器内的连续对象，保留尚待填写的正文，清理失去端点的关系 */
export function deleteScoreSelection(context: FunctionEditContext, items: readonly ScoreObject[]): ScoreEditResult {
    if (!items.length) return { edits: [], nextMode: "insert", nextSpan: null };
    const { source, compiled, index } = context;
    const single = items.length === 1;
    const first = single ? deletionTarget(items[0]) : items[0];
    const { owner, items: siblings } = first.container;
    const whole = siblings.length === items.length;
    if (single && first.target && (!owner || first.target.kind === "relation" || !whole && !isFold(owner.name))) {
        return applyScoreEditAction(source, compiled, index, first.target, { type: "delete" });
    }

    if (owner && single && whole) {
        const mark = isFold(owner.name) && first.name === "symbol";
        const empty = first.name === "empty";
        if ((empty && owner.name === "grace") || (mark && owner.slots.length === 2)) {
            const text = unwrappedContent(context, owner, first.container);
            if (empty && text === EMPTY_CONTENT) return deleteScoreSelection(context, [owner]);
            const start = owner.span.start;
            return { edits: [{ span: owner.span, text }], nextMode: "select", nextSpan: { start, end: start + text.length } };
        }
        if (mark || empty || owner.name === "voices") {
            const site = functionSite(context, owner);
            if (site?.def.extraArgs === "content" && owner.slots.length > 1) {
                const draft = new FunctionDraft(context, site);
                draft.removeLayer(owner.slots.indexOf(first.container));
                const { edits, callStart, callText } = draft.build();
                return { edits, nextMode: "select", nextSpan: { start: callStart, end: callStart + callText.length } };
            }
        }
    }

    const span = single ? first.span : { start: first.span.start, end: items.at(-1)!.span.end };
    const fill = owner && whole;
    const text = fill && !(owner.name === "voice" && source[span.start - 1] === "{") ? EMPTY_CONTENT : "";
    const edit = { span: fill ? span : deleteRangeCleanly(source, span), text };
    const edits = deleteWithOrphanCleanup(context, span, [edit]);
    const at = siblings.indexOf(first);
    const previous = siblings[at - 1];
    const next = fill ? span : (previous ?? siblings[at + items.length])?.span;
    return { edits, nextMode: previous ? "insert" : "select", nextSpan: next ? mapSpanThroughEdits(next, edits) : null };
}

/** 解开当前容器，删除单个记号时仅取它所在叠层的其余内容 */
export function unwrappedContent(
    { source, syntax }: Pick<FunctionEditContext, "source" | "syntax">, item: ScoreObject, omit?: ContentSlot,
) {
    const slots = item.name === "grace" && !omit ? item.slots.slice(0, 1) : item.slots;
    const text = slots.filter(slot => slot !== omit)
        .map(({ span }) => source.slice(span.start, span.end))
        .filter(body => body && (omit || body !== EMPTY_CONTENT)).join(" ");
    // 低八度逗号不能变成外层调用的实参分隔符
    return text.includes(",") && isInCallArg(source, item.span.start, syntax) ? `{${text}}` : text;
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
            if (d === distance && size > area) continue;
            best = item;
            distance = d;
            area = size;
        }
    }
    return best;
}

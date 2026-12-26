/**
 * AST 父链分析、谱面目标索引与空间命中解析
 *
 * 将一次 CompileScoreResult 的 lowering/layout 产物整理为按源码顺序排列的可编辑流目标（`streamTargets`）、
 * 多音关系附件目标（`relationTargets`）以及带小节拍数进度感知的插入槽（`ScoreInsertSlot`）
 */
import {
    MERGE_KEY_ANCHOR,
    ASTBraceNode,
    ASTFunctionNode,
    ASTLabelNode,
    type ASTNodeBase,
    ASTTextNode,
    BarNode,
    BeamNode,
    DivNode,
    DynNode,
    Fraction,
    GlissNode,
    GraceNode,
    KeyNode,
    MeterNode,
    NoteNode,
    OttavaNode,
    RestNode,
    SymbolNode,
    TempoCurveNode,
    TempoNode,
    TieNode,
    VoiceNameTemporal,
    VoltaNode,
    getLayoutBounds,
    isLayoutAttachment,
    isPageStart,
    DEFAULT_PAGE_CONFIG,
    readBrace,
    readCall,
    type CompileScoreResult,
    type Rect,
    type SourceSpan,
    type TemporalNodeBase,
} from "jpfun";
import { collectVisibleTemporalNodes, parenTieSpans, previewHitAt, type PreviewNavigationMap } from "../navigation.js";
import { unionRects } from "./spans.js";
import {
    isRelationKind,
    type ActiveMeterInfo,
    type BaseEditTarget,
    type RelationEditTarget,
    type ScoreEditIndex,
    type ScoreEditTarget,
    type ScoreInsertSlot,
    type ScoreStreamTarget,
} from "./types.js";

const GROUP_WRAPPERS = new Set(["tuplet", "box", "grace", "div", "dot", "up", "down", "arp", "tremolo", "adjust", "slide"]);

export function callNameOf(node: ASTNodeBase): string {
    return node instanceof ASTFunctionNode ? node.callName : "";
}

/**
 * 统计某 AST 子树下实际产出的音符与延长线数量，用于区分单音包装与多音共享 `@div({1 2})`
 * @param limit 计数达到该值即停止遍历；只需判断"是否多音"时传 2
 */
export function countTemporalsInSubtree(node: ASTNodeBase, astToTemporal: ReadonlyMap<ASTNodeBase, TemporalNodeBase[]>, limit = Infinity): number {
    let count = 0;
    for (const t of astToTemporal.get(node) ?? []) {
        const name = callNameOf(t.ast);
        if ((name === "note" || name === "dash") && ++count >= limit) return count;
    }
    for (const child of node.children ?? []) {
        if (count >= limit) break;
        count += countTemporalsInSubtree(child, astToTemporal, limit - count);
    }
    return count;
}

interface AncestorContext {
    inHeader: boolean;
    chordParent?: { readonly fold: ASTFunctionNode; readonly child: ASTNodeBase };
    enclosingTupletSpan?: SourceSpan;
    graceBranchParent?: GraceNode;
    graceHostParent?: GraceNode;
    outerSharedDiv?: DivNode;
}

/**
 * 沿 AST `.parent` 链单次向上扫描（O(depth)），一次性收集该节点所处的：
 * - `@head` 头部区域标记
 * - `@up` / `@down` 和弦从属音的父折叠与子节点
 * - 外层 `@tuplet` 区间
 * - `@grace` 倚音分支或宿主关系
 * - 最外层多音共享 `@div` 包装节点
 */
function analyzeAncestors(node: ASTNodeBase, astToTemporal: ReadonlyMap<ASTNodeBase, TemporalNodeBase[]>): AncestorContext {
    let inHeader = false;
    let chordParent: AncestorContext["chordParent"];
    let enclosingTupletSpan: SourceSpan | undefined;
    let graceBranchParent: GraceNode | undefined;
    let graceHostParent: GraceNode | undefined;
    let outerSharedDiv: DivNode | undefined;

    for (let cur: ASTNodeBase | null = node; cur?.parent; cur = cur.parent) {
        const p: ASTNodeBase = cur.parent;
        if (!(p instanceof ASTFunctionNode)) continue;
        const name = p.callName;
        if (name === "head") inHeader = true;
        else if (name === "tuplet") enclosingTupletSpan = { ...p.sourceSpan };
        else if (!chordParent && (name === "up" || name === "down") && p.children && p.children[0] !== cur && !graceBranchParent) {
            chordParent = { fold: p, child: cur };
        } else if (p instanceof GraceNode) {
            if (p.grace === cur) graceBranchParent = p;
            else if (p.host === cur) graceHostParent = p;
        } else if (p instanceof DivNode && countTemporalsInSubtree(p, astToTemporal, 2) > 1) {
            outerSharedDiv = p;
        }
    }
    return { inHeader, chordParent, enclosingTupletSpan, graceBranchParent, graceHostParent, outerSharedDiv };
}

const isBraceItem = (c: ASTNodeBase) => !(c instanceof ASTLabelNode) && !(c instanceof ASTTextNode);

/** 沿父链向上攀爬所有仅包裹当前单个节点的 `{...}`、`@div` 与 `@dot`（排除文档根与 `@voice`/`@head` 体） */
export function climbSingleWrappers(start: ASTNodeBase): ASTNodeBase {
    let cur = start;
    for (let p = cur.parent; p; p = cur.parent) {
        if (p instanceof ASTBraceNode) {
            if (!p.parent) break;
            if (p.parent instanceof ASTFunctionNode && (p.parent.callName === "voice" || p.parent.callName === "head")) break;
            if (p.content.find(isBraceItem) === cur && p.content.every(c => c === cur || !isBraceItem(c))) {
                cur = p;
                continue;
            }
        } else if (p instanceof ASTFunctionNode && (p.callName === "div" || p.callName === "dot")) {
            cur = p;
            continue;
        }
        break;
    }
    return cur;
}

/** 遍历整棵 AST，按 `ASTLabelNode.target` 对象身份建立标签索引 */
function collectLabelNodes(root: ASTNodeBase, map = new Map<ASTNodeBase, ASTLabelNode>()): Map<ASTNodeBase, ASTLabelNode> {
    if (root instanceof ASTLabelNode) map.set(root.target, root);
    for (const child of root.children ?? []) collectLabelNodes(child, map);
    return map;
}

export function isDescendantOrSelf(node: ASTNodeBase, ancestor: ASTNodeBase | SourceSpan): boolean {
    if (!("sourceSpan" in ancestor)) {
        return node.sourceSpan.start >= ancestor.start && node.sourceSpan.end <= ancestor.end;
    }
    for (let cur: ASTNodeBase | null = node; cur; cur = cur.parent) if (cur === ancestor) return true;
    return false;
}

/** 收集整棵 AST 中所有绑定目标位于 `deletedRoot` 子树（含自身）内的 `ASTLabelNode` */
export function collectDeletedLabels(root: ASTNodeBase, deletedRoot: ASTNodeBase | SourceSpan, out: ASTLabelNode[] = []): ASTLabelNode[] {
    if (root instanceof ASTLabelNode && isDescendantOrSelf(root.target, deletedRoot)) out.push(root);
    for (const child of root.children ?? []) collectDeletedLabels(child, deletedRoot, out);
    return out;
}

/** 查找紧随 `node` 右侧、绑定到 `node` 或其后代节点的兄弟 `@label` 节点 */
export function trailingSiblingLabel(node: ASTNodeBase): ASTLabelNode | undefined {
    const siblings = node.parent?.children;
    if (!siblings) return undefined;
    for (let i = siblings.indexOf(node) + 1; i > 0 && i < siblings.length; i++) {
        const sib = siblings[i];
        if (sib instanceof ASTLabelNode) return isDescendantOrSelf(sib.target, node) ? sib : undefined;
        if (!(sib instanceof ASTTextNode)) break;
    }
    return undefined;
}

/** 穿透单成员大括号包装，提取其中带定义的 `SymbolNode` */
export function unwrapSymbolNode(node: ASTNodeBase): SymbolNode | null {
    while (node instanceof ASTBraceNode) {
        const items = node.content.filter(isBraceItem);
        if (items.length !== 1) return null;
        node = items[0];
    }
    return node instanceof SymbolNode && node.definition?.name ? node : null;
}

/**
 * 解析音符或延长线的多级 AST 边界（`noteAst` -> `stemAst` -> `foldAst` -> `outerAst`），
 * 提取生效的时值（`div`/`dot`）、折叠装饰符号列表（`symbols`）与绑定的 `@label`。
 */
function resolveNoteAst(
    source: string,
    temporal: TemporalNodeBase,
    isGrace: boolean,
    labelNodesByTarget: ReadonlyMap<ASTNodeBase, ASTLabelNode>,
) {
    const noteAst = temporal.ast;
    const stemAst = climbSingleWrappers(noteAst);
    let outerAst = stemAst;
    let foldAst: ASTFunctionNode | undefined;
    let div = Number(temporal.addon?.["@div"]) || 0;
    let dot = Number(temporal.addon?.["@dot"]) || 0;

    const parentFold = outerAst.parent instanceof ASTFunctionNode
        && (outerAst.parent.callName === "up" || outerAst.parent.callName === "down")
        ? outerAst.parent : undefined;
    const isFoldHost = parentFold?.children?.[0] === outerAst;
    if (parentFold) {
        foldAst = parentFold;
        if (isFoldHost) {
            const rootHost = temporal.rootHost;
            div = Math.max(div, Number(rootHost.addon?.["@div"]) || 0);
            dot = Math.max(dot, Number(rootHost.addon?.["@dot"]) || 0);
            outerAst = climbSingleWrappers(foldAst);
        }
    }

    // 倚音在 lowering 时默认多加了一层 @div(1)，还原回源码书写的减时线数
    if (isGrace) div = Math.max(0, div - 1);

    const symbols: string[] = [];
    for (const child of (foldAst?.children ?? []).slice(1)) {
        const sym = unwrapSymbolNode(child);
        if (sym) symbols.push(sym.definition!.name);
    }

    const labelNode = labelNodesByTarget.get(noteAst)
        ?? (isFoldHost && foldAst ? labelNodesByTarget.get(foldAst) : undefined);
    const trailingLabel = trailingSiblingLabel(outerAst);
    const contiguousTrailing = trailingLabel && !/\S/.test(source.slice(outerAst.sourceSpan.end, trailingLabel.sourceSpan.start))
        ? trailingLabel : undefined;
    const unitEnd = Math.max(outerAst.sourceSpan.end, contiguousTrailing?.sourceSpan.end ?? 0);

    return {
        stemAst,
        foldAst,
        unitSpan: { start: outerAst.sourceSpan.start, end: unitEnd },
        labelNode,
        symbols,
        rhythm: { div, dot },
    };
}

/** 按调用参数顺序读取关系端点，供回填和自动断行共用 */
export function endpointsOf(rel: ASTFunctionNode): readonly ASTFunctionNode[] {
    if (rel instanceof TieNode || rel instanceof BeamNode) return rel.endPoints;
    if (rel instanceof VoltaNode) return rel.open ? [rel.from, rel.to, rel.open] : [rel.from, rel.to];
    if (rel instanceof GlissNode || rel instanceof DynNode || rel instanceof OttavaNode || rel instanceof TempoCurveNode) {
        return [rel.from, rel.to];
    }
    return [];
}

export interface ParenTieEntry { open: SourceSpan; close: SourceSpan; first: TemporalNodeBase; last: TemporalNodeBase }

/** 扫描 lowering 附件，提取成对 `()` 连音线的起止括号与端点 */
export function collectParenTieAttachments(compiled: CompileScoreResult): ParenTieEntry[] {
    const ties: ParenTieEntry[] = [];
    for (const att of compiled.lowering.attachments) {
        if (!isLayoutAttachment(att) || !att.endPoints || att.endPoints.length < 2) continue;
        const spans = parenTieSpans(att, compiled.maskedSource);
        if (spans) ties.push({ open: spans[0], close: spans[1], first: att.endPoints[0], last: att.endPoints.at(-1)! });
    }
    return ties;
}

/**
 * 若当前流元素是外层分组（`@tuplet`/`@div`/`@grace`/嵌套 `{...}`）或配对 `()` 的末尾元素，
 * 将后续插入点推进到分组、右括号及紧随其后的自身标签之外
 */
function resolvePostGroupInsertOffset(
    ast: ASTNodeBase,
    fallbackEnd: number,
    spans: readonly SourceSpan[],
    maskedSource: string,
    parenTies: readonly ParenTieEntry[],
    labelSpan?: SourceSpan,
): number {
    let from = 0;
    for (let hi = spans.length; from < hi;) {
        const mid = (from + hi) >>> 1;
        if (spans[mid].start < fallbackEnd) from = mid + 1; else hi = mid;
    }
    const noSiblingBefore = (limit: number) => {
        for (let i = from; i < spans.length && spans[i].start <= limit; i++) if (spans[i].end <= limit) return false;
        return true;
    };
    const skipParens = (pos: number) => {
        let end = pos;
        for (let changed = true; changed;) {
            changed = false;
            for (const { open, close } of parenTies) {
                if (open.start <= ast.sourceSpan.start && close.start >= end && close.end > end && noSiblingBefore(close.start)) {
                    end = close.end;
                    changed = true;
                }
            }
        }
        return end;
    };
    let end = skipParens(fallbackEnd);
    for (let cur: ASTNodeBase | null = ast.parent; cur; cur = cur.parent) {
        if (cur instanceof ASTFunctionNode && (cur.callName === "voice" || cur.callName === "voices")) break;
        const isGroup = (cur instanceof ASTFunctionNode && GROUP_WRAPPERS.has(cur.callName))
            || (cur instanceof ASTBraceNode && cur.parent instanceof ASTBraceNode && maskedSource[cur.sourceSpan.start] === "{");
        if (isGroup && noSiblingBefore(cur.sourceSpan.end)) end = skipParens(Math.max(end, cur.sourceSpan.end));
    }
    return labelSpan && labelSpan.end > end && noSiblingBefore(labelSpan.start) ? skipParens(labelSpan.end) : end;
}

/** 页首抛弃之前累计的行距；同一时间列里的边界只算一次。 */
function findBreaksBetween(compiled: CompileScoreResult, fromOffset: number, toOffset: number) {
    let count = 0, gap = 0;
    let pageLine: number | undefined;
    let lastSpan: SourceSpan | null = null;
    for (const column of compiled.lowering.columns) {
        let columnGap = -Infinity, opensPage = false;
        for (const node of column) {
            const br = node.addon?.breakBefore, span = node.ast.sourceSpan;
            if (!br || span.start < fromOffset || span.end > toOffset) continue;
            if (isPageStart(br)) opensPage = true;
            else columnGap = Math.max(columnGap, br.gap);
            if (!lastSpan || span.end > lastSpan.end) lastSpan = span;
        }
        if (opensPage) {
            pageLine = compiled.layout.lineOf(column[0]);
            count = gap = 0;
        } else if (columnGap !== -Infinity) {
            count++;
            gap += columnGap;
        }
    }
    return { count, gap, pageLine, lastSpan };
}

/**
 * 根据前驱元素区域与换行次数，计算插入槽在谱面页面坐标系中的矩形框
 * 换行后若已知新行首元素区域 `lineRegion`，直接对齐到该行（可能已翻到下一页），否则按行距估算
 */
function computeInsertSlotGeometry(compiled: CompileScoreResult, afterRegion: Rect | null, breaks: ReturnType<typeof findBreaksBetween>, lineRegion?: Rect): Rect {
    const boxW = 17, boxH = 24;
    const pages = compiled.layout.pages;
    const lineBreaks = breaks.count;
    const nextLine = breaks.lastSpan ? lineRegion : undefined;
    // 显式开页后，上一页的音符不再是坐标原点；空白新页与空白首页用同一条定位规则。
    if (breaks.pageLine !== undefined) afterRegion = null;
    const anchor = nextLine ?? afterRegion;
    const sheet = pages.find(({ bounds, lineStart }) => anchor
        ? anchor.y >= bounds.y && anchor.y < bounds.y + bounds.h
        : lineStart === breaks.pageLine) ?? pages[0];
    const page = sheet?.bounds ?? { x: 0, y: 0 };
    const { marginLeft: left, marginTop: top } = sheet?.config ?? DEFAULT_PAGE_CONFIG;

    if (nextLine) return { x: page.x + left, y: nextLine.y + (nextLine.h - boxH) / 2, w: boxW, h: boxH };
    if (afterRegion) {
        return lineBreaks > 0
            ? { x: page.x + left, y: afterRegion.y + afterRegion.h + breaks.gap, w: boxW, h: boxH }
            : { x: afterRegion.x + afterRegion.w + 8, y: afterRegion.y + (afterRegion.h - boxH) / 2, w: boxW, h: boxH };
    }
    return { x: page.x + left, y: page.y + top + boxH * lineBreaks + breaks.gap, w: boxW, h: boxH };
}

/** 扫描 `offset` 之前的谱面时间列，计算该插入点生效的拍号以及前驱元素所在音轨当前小节已消耗/剩余拍数 */
function computeMeterStateAtOffset(compiled: CompileScoreResult, offset: number, trackIndex = 0) {
    let activeMeter: ActiveMeterInfo | null = null;
    const measureUsed = new Fraction(0, 1);
    const countedHosts = new Set<TemporalNodeBase>();
    const mainTrack = compiled.lowering.tracks[trackIndex] ?? compiled.lowering.rootTrack;

    for (const column of compiled.lowering.columns) {
        if (Math.min(...column.map(n => n.ast.sourceSpan.start)) >= offset) break;
        for (const node of column) {
            if (node.ast.sourceSpan.start < offset && node.ast instanceof MeterNode) {
                const m = node.ast;
                activeMeter = m.measureDuration
                    ? { numerator: m.numerator, denominator: m.denominator, measureDuration: m.measureDuration.clone() }
                    : null;
                measureUsed.set(0, 1);
            }
        }
        if (column.mergeKey === MERGE_KEY_ANCHOR && column.some(n => n.ast.sourceSpan.start < offset)) {
            measureUsed.set(0, 1);
            continue;
        }
        for (const node of column) {
            const host = node.rootHost;
            if (!countedHosts.has(host) && host.ast.sourceSpan.start < offset && !host.T.isZero() && host.track === mainTrack) {
                countedHosts.add(host);
                measureUsed.add(host.T);
            }
        }
    }

    const rem = activeMeter ? activeMeter.measureDuration.clone().sub(measureUsed) : null;
    return {
        meter: activeMeter,
        measureUsed,
        measureRemaining: rem ? (rem.compare(0) > 0 ? rem : new Fraction(0, 1)) : null,
    };
}

export function insertSlotAfter(
    source: string,
    compiled: CompileScoreResult,
    index: ScoreEditIndex,
    afterSpan?: SourceSpan | null,
): ScoreInsertSlot {
    if (!afterSpan) return index.defaultInsertSlot;
    // 新声部的空内容没有前驱音符，插入框跟随本声部的名称和连谱号
    if (afterSpan.start === afterSpan.end) {
        const voice = compiled.layout.hosts.find(({ node }) => node instanceof VoiceNameTemporal
            && node.ast.content.sourceSpan.start + 1 === afterSpan.start);
        if (voice) return {
            insertAt: afterSpan.start, afterSpan,
            region: computeInsertSlotGeometry(compiled, voice.box, { count: 0, gap: 0, lastSpan: null, pageLine: undefined }),
            ...computeMeterStateAtOffset(compiled, afterSpan.start, compiled.lowering.tracks.indexOf(voice.node.track)),
        };
    }
    const matched = index.streamTargets.find(t =>
        (t.span.start === afterSpan.start && t.span.end === afterSpan.end)
        || (t.unitSpan.start === afterSpan.start && t.unitSpan.end === afterSpan.end)
        || (t.span.start <= afterSpan.start && t.unitSpan.end >= afterSpan.end)
    );
    if (!matched) {
        const rel = index.targets.find((t): t is RelationEditTarget =>
            t.kind === "relation"
            && ((t.span.start === afterSpan.start && t.span.end === afterSpan.end)
                || Boolean(t.sourceSpans?.some(s => s.start === afterSpan.start && s.end === afterSpan.end))));
        const clamped = rel ? rel.postGroupInsertEnd : Math.min(source.length, Math.max(0, afterSpan.end));
        const prev = [...index.streamTargets].reverse().find(t =>
            !((t.kind === "meter" || t.kind === "key" || t.kind === "tempo") && t.inHeader)
            && !(t.kind === "note" && t.graceBranchParent)
            && t.postGroupInsertEnd <= clamped
        );
        const breaks = findBreaksBetween(compiled, prev ? prev.unitSpan.end : 0, clamped);
        return {
            insertAt: clamped,
            afterSpan,
            region: computeInsertSlotGeometry(compiled, prev ? prev.region : null, breaks),
            ...computeMeterStateAtOffset(compiled, clamped, prev?.trackIndex),
        };
    }
    // 按最近的倚音分支定位，单音组也要停在右括号内，不能跳到主轨的下一行
    for (let node: ASTNodeBase = matched.ast; node.parent; node = node.parent) {
        if (!(node.parent instanceof GraceNode) || node.parent.grace !== node) continue;
        const graceSpan = node.sourceSpan;
        const { start, end } = graceSpan;
        const braced = source[start] === "{" && readBrace(compiled.maskedSource, start, end) === end - 1;
        const insertAt = node instanceof GraceNode ? end : Math.min(matched.postGroupInsertEnd, braced ? end - 1 : end);
        return {
            insertAt, afterSpan: matched.span, graceSpan,
            region: computeInsertSlotGeometry(compiled, matched.region, { count: 0, gap: 0, lastSpan: null, pageLine: undefined }),
            ...computeMeterStateAtOffset(compiled, insertAt, matched.trackIndex),
        };
    }
    const nextStream = index.streamTargets.find(t => t.span.start >= matched.postGroupInsertEnd);
    const breaks = findBreaksBetween(compiled, matched.unitSpan.end, nextStream ? nextStream.span.start : source.length);
    const insertAt = breaks.lastSpan ? Math.max(matched.postGroupInsertEnd, breaks.lastSpan.end) : matched.postGroupInsertEnd;
    return {
        insertAt,
        afterSpan: breaks.lastSpan ?? matched.span,
        region: computeInsertSlotGeometry(compiled, matched.region, breaks, nextStream?.region),
        ...computeMeterStateAtOffset(compiled, insertAt, matched.trackIndex),
    };
}

export function createScoreEditIndex(source: string, compiled: CompileScoreResult): ScoreEditIndex {
    const astToTemporal = compiled.lowering.astToTemporal;
    const visuals = collectVisibleTemporalNodes(compiled);

    const STREAM_KINDS = new Set(["note", "dash", "bar", "meter", "key", "tempo", "rest"]);
    const rawTemporals = [...visuals]
        .filter((v): v is TemporalNodeBase & { ast: ASTFunctionNode } => v.ast instanceof ASTFunctionNode && STREAM_KINDS.has(v.ast.callName))
        .sort((a, b) => a.ast.sourceSpan.start - b.ast.sourceSpan.start || a.order - b.order);

    const streams = new Map<ASTFunctionNode, { temporal: TemporalNodeBase; anc: AncestorContext }>();
    const rawNonHeaderSpans: SourceSpan[] = [];
    for (const temporal of rawTemporals) {
        const { ast } = temporal;
        if (streams.has(ast)) continue;
        const anc = analyzeAncestors(ast, astToTemporal);
        streams.set(ast, { temporal, anc });
        if (!anc.inHeader && !anc.graceBranchParent) rawNonHeaderSpans.push(ast.sourceSpan);
    }

    const labelNodesByTarget = collectLabelNodes(compiled.ast);
    const endPointsBySpan = new Map<string, readonly TemporalNodeBase[]>();
    const parenTies: ParenTieEntry[] = [];
    for (const att of compiled.lowering.attachments) {
        if (!isLayoutAttachment(att) || !att.sourceSpan || !att.endPoints?.length) continue;
        const key = `${att.sourceSpan.start}:${att.sourceSpan.end}`;
        if (!endPointsBySpan.has(key)) endPointsBySpan.set(key, att.endPoints);
        const spans = att.endPoints.length >= 2 ? parenTieSpans(att, compiled.maskedSource) : null;
        if (spans) parenTies.push({ open: spans[0], close: spans[1], first: att.endPoints[0], last: att.endPoints.at(-1)! });
    }
    const streamTargets: ScoreStreamTarget[] = [];
    for (const [ast, { temporal, anc }] of streams) {
        const resolved = ast.callName === "note" || ast.callName === "dash"
            ? resolveNoteAst(source, temporal, !!anc.graceBranchParent, labelNodesByTarget) : undefined;
        const unitSpan = resolved?.unitSpan ?? { ...ast.sourceSpan };
        const labelNode = resolved ? resolved.labelNode : labelNodesByTarget.get(ast);
        const base: BaseEditTarget & { readonly ast: ASTFunctionNode } = {
            ast,
            span: { ...(resolved?.stemAst ?? ast).sourceSpan },
            unitSpan,
            postGroupInsertEnd: anc.graceBranchParent || (anc.inHeader && !resolved)
                ? unitSpan.end
                : resolvePostGroupInsertOffset(ast, unitSpan.end, rawNonHeaderSpans, compiled.maskedSource, parenTies, labelNode?.sourceSpan),
            region: getLayoutBounds(compiled.layout.hostOf(temporal)!, true),
            compiledDuration: temporal.rootHost.T.clone(),
            enclosingTupletSpan: anc.enclosingTupletSpan,
            chordParent: anc.chordParent,
            trackIndex: Math.max(0, compiled.lowering.tracks.indexOf(temporal.rootHost.track)),
        };

        if (resolved) {
            const common = { ...base, outerSharedDiv: anc.outerSharedDiv, rhythm: resolved.rhythm, labelNode };
            if (ast instanceof NoteNode) {
                const nt = temporal as TemporalNodeBase & { name: string; acc: string; displayAcc?: string; octave: number };
                streamTargets.push({
                    ...common,
                    kind: "note",
                    ast,
                    foldAst: resolved.foldAst,
                    graceBranchParent: anc.graceBranchParent,
                    graceHostParent: anc.graceHostParent,
                    pitch: nt.name,
                    acc: nt.displayAcc ?? nt.acc,
                    octave: nt.octave,
                    symbols: resolved.symbols,
                });
            } else if (ast.callName === "dash") {
                streamTargets.push({ ...common, kind: "dash" });
            }
        } else if (ast instanceof BarNode) {
            streamTargets.push({ ...base, kind: "bar", barType: ast.type });
        } else if (ast instanceof MeterNode) {
            streamTargets.push({ ...base, kind: "meter", numerator: ast.numerator, denominator: ast.denominator, inHeader: anc.inHeader });
        } else if (ast instanceof KeyNode) {
            streamTargets.push({ ...base, kind: "key", tonality: ast.tonality, displayName: ast.displayName, displayAcc: ast.displayAcc, inHeader: anc.inHeader });
        } else if (ast instanceof TempoNode) {
            streamTargets.push({ ...base, kind: "tempo", bpm: ast.bpm, inHeader: anc.inHeader });
        } else if (ast instanceof RestNode) {
            streamTargets.push({ ...base, kind: "rest", measures: ast.count, labelNode });
        }
    }

    const relationTargets: RelationEditTarget[] = [];
    for (const attachment of compiled.layout.attachments) {
        if (!attachment.sourceSpan || attachment.regions.length === 0) continue;
        const parenSpans = parenTieSpans(attachment, compiled.maskedSource);
        const rawName = parenSpans
            ? "tie"
            : (readCall(compiled.maskedSource, attachment.sourceSpan.start, attachment.sourceSpan.end)?.name.toLowerCase() ?? "");
        if (!isRelationKind(rawName)) continue;
        const eps = endPointsBySpan.get(`${attachment.sourceSpan.start}:${attachment.sourceSpan.end}`);
        const lastEp = eps?.at(-1);
        let postGroupInsertEnd = attachment.sourceSpan.end;
        // 独占源码行的关系仍以末端点为插入和删除后的定位锚点
        const start = attachment.sourceSpan.start;
        const separateLine = rawName !== "tuplet" && start > 0 && !source.slice(source.lastIndexOf("\n", start - 1) + 1, start).trim();
        if ((parenSpans || separateLine) && lastEp) {
            const epSpan = lastEp.ast.sourceSpan;
            const endTarget = [...streamTargets].reverse().find(t =>
                t.ast === lastEp.ast || (t.span.start >= epSpan.start && t.span.end <= epSpan.end)
            );
            if (endTarget) postGroupInsertEnd = parenSpans
                ? Math.max(postGroupInsertEnd, endTarget.postGroupInsertEnd)
                : endTarget.postGroupInsertEnd;
        }
        relationTargets.push({
            kind: "relation",
            relationKind: rawName,
            span: { ...attachment.sourceSpan },
            unitSpan: { ...attachment.sourceSpan },
            ...(parenSpans ? { sourceSpans: parenSpans } : {}),
            postGroupInsertEnd,
            region: unionRects(attachment.regions),
            regions: attachment.regions,
            compiledDuration: new Fraction(0, 1),
            trackIndex: eps?.[0] ? Math.max(0, compiled.lowering.tracks.indexOf(eps[0].rootHost.track)) : 0,
        });
    }

    const bodyTargets = streamTargets.filter(t =>
        !((t.kind === "meter" || t.kind === "key" || t.kind === "tempo") && t.inHeader)
        && !(t.kind === "note" && t.graceBranchParent)
    );
    const lastMusical = [...bodyTargets].reverse().find(t =>
        t.kind === "note" || t.kind === "dash" || t.kind === "bar" || t.kind === "rest"
    ) ?? bodyTargets.at(-1);

    const baseInsertAt = lastMusical ? lastMusical.postGroupInsertEnd : source.length;
    const trailingBreaks = findBreaksBetween(compiled, lastMusical ? lastMusical.unitSpan.end : 0, source.length);
    const defaultInsertAt = trailingBreaks.lastSpan ? Math.max(baseInsertAt, trailingBreaks.lastSpan.end) : baseInsertAt;

    return {
        targets: [...streamTargets, ...relationTargets],
        streamTargets,
        defaultInsertSlot: {
            insertAt: defaultInsertAt,
            afterSpan: trailingBreaks.lastSpan ?? (lastMusical ? lastMusical.span : null),
            region: computeInsertSlotGeometry(compiled, lastMusical ? lastMusical.region : null, trailingBreaks),
            ...computeMeterStateAtOffset(compiled, defaultInsertAt, lastMusical?.trackIndex),
        },
    };
}

const targetSpans = (t: ScoreEditTarget): readonly SourceSpan[] =>
    t.kind === "relation" && t.sourceSpans?.length ? t.sourceSpans : [t.span];

export function editTargetAt(index: ScoreEditIndex, spanOrPos: SourceSpan | number): ScoreEditTarget | null {
    if (typeof spanOrPos === "number") {
        let best: ScoreEditTarget | null = null, bestLen = Infinity;
        for (const t of index.targets) {
            const unitEnd = t.kind === "relation" && t.sourceSpans?.length ? 0 : t.unitSpan.end;
            for (const s of targetSpans(t)) {
                const len = s.end - s.start;
                if (spanOrPos >= s.start && spanOrPos < Math.max(s.end, unitEnd) && len < bestLen) { best = t; bestLen = len; }
            }
        }
        return best;
    }
    for (const t of index.targets) {
        if ((t.span.start === spanOrPos.start && t.span.end === spanOrPos.end)
            || (t.kind === "note" && t.ast.sourceSpan.start === spanOrPos.start && t.ast.sourceSpan.end === spanOrPos.end)
            || (t.unitSpan.start === spanOrPos.start && t.unitSpan.end === spanOrPos.end)
            || (t.kind === "relation" && t.sourceSpans?.some(s => s.start === spanOrPos.start && s.end === spanOrPos.end))) return t;
    }
    let best: ScoreEditTarget | null = null, bestDiff = Infinity;
    for (const t of index.targets) {
        if (t.kind === "relation" && t.sourceSpans?.length) continue;
        if (Math.max(t.unitSpan.start, spanOrPos.start) >= Math.min(t.unitSpan.end, spanOrPos.end)) continue;
        const diff = Math.abs(t.span.start - spanOrPos.start) + Math.abs(t.span.end - spanOrPos.end);
        if (diff < bestDiff) { best = t; bestDiff = diff; }
    }
    return best;
}

export function rectDistance(x: number, y: number, r: Rect): number {
    const dx = x < r.x ? r.x - x : x > r.x + r.w ? x - (r.x + r.w) : 0;
    const dy = y < r.y ? r.y - y : y > r.y + r.h ? y - (r.y + r.h) : 0;
    return Math.hypot(dx, dy);
}

export function editHitAt(
    index: ScoreEditIndex,
    navigation: PreviewNavigationMap,
    x: number,
    y: number,
    tolerance: number,
    activeInsertSlot?: ScoreInsertSlot | null,
): { kind: "target"; target: ScoreEditTarget } | { kind: "insert"; slot: ScoreInsertSlot } | null {
    const navHit = previewHitAt(navigation, x, y, tolerance);
    if (navHit) {
        if (navHit.target.kind === "attachment") {
            const matched = index.targets.find(t =>
                t.kind === "relation"
                && t.span.start === navHit.target.span.start
                && t.span.end === navHit.target.span.end
            );
            return matched ? { kind: "target", target: matched } : null;
        }
        const matched = editTargetAt(index, navHit.target.span);
        if (matched) return { kind: "target", target: matched };
    }
    let best: ScoreEditTarget | null = null, bestDist = Infinity;
    for (const target of index.streamTargets) {
        const dist = rectDistance(x, y, target.region);
        if (dist <= tolerance && dist < bestDist) { best = target; bestDist = dist; }
    }
    if (best) return { kind: "target", target: best };

    const slot = activeInsertSlot === undefined ? index.defaultInsertSlot : activeInsertSlot;
    return slot && rectDistance(x, y, slot.region) <= tolerance ? { kind: "insert", slot } : null;
}

export function adjacentEditTarget(index: ScoreEditIndex, currentSpan: SourceSpan, direction: -1 | 1): ScoreStreamTarget | null {
    const pos = index.streamTargets.findIndex(t =>
        (t.span.start === currentSpan.start && t.span.end === currentSpan.end)
        || (t.unitSpan.start <= currentSpan.start && t.unitSpan.end >= currentSpan.end)
    );
    return pos < 0 ? (index.streamTargets[0] ?? null) : (index.streamTargets[pos + direction] ?? null);
}

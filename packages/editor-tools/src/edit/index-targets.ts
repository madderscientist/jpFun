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
    type NoteSource,
    type NoteTemporalNode,
    type Rect,
    type SourceSpan,
    type TemporalNodeBase,
} from "jpfun";
import { collectVisibleTemporalNodes, parenTieSpans, previewHitAt, type PreviewNavigationMap } from "../navigation.js";
import { boundaryIndex } from "./collections.js";
import { isFold } from "./fold.js";
import { unionRects } from "./spans.js";
import {
    isLabelTarget,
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
    const context: AncestorContext = { inHeader: false };
    for (let cur: ASTNodeBase | null = node; cur?.parent; cur = cur.parent) {
        const p: ASTNodeBase = cur.parent;
        if (!(p instanceof ASTFunctionNode)) continue;
        if (p.callName === "head") context.inHeader = true;
        else if (p.callName === "tuplet") context.enclosingTupletSpan = { ...p.sourceSpan };
        else if (isFold(p.callName) && !context.chordParent && !context.graceBranchParent && p.children && p.children[0] !== cur) {
            context.chordParent = { fold: p, child: cur };
        } else if (p instanceof GraceNode) {
            if (p.grace === cur) context.graceBranchParent = p;
            else if (p.host === cur) context.graceHostParent = p;
        } else if (p instanceof DivNode && countTemporalsInSubtree(p, astToTemporal, 2) > 1) {
            context.outerSharedDiv = p;
        }
    }
    return context;
}

function singleBraceItem(node: ASTBraceNode) {
    let item: ASTNodeBase | undefined;
    for (const child of node.content) {
        if (child instanceof ASTLabelNode || child instanceof ASTTextNode) continue;
        if (item) return;
        item = child;
    }
    return item;
}

/** 沿父链向上攀爬所有仅包裹当前单个节点的 `{...}`、`@div` 与 `@dot`（排除文档根与 `@voice`/`@head` 体） */
export function climbSingleWrappers(start: ASTNodeBase): ASTNodeBase {
    let cur = start;
    for (let p = cur.parent; p; p = cur.parent) {
        if (p instanceof ASTBraceNode) {
            if (!p.parent || ["voice", "head"].includes(callNameOf(p.parent)) || singleBraceItem(p) !== cur) break;
        } else if (!(p instanceof ASTFunctionNode) || (p.callName !== "div" && p.callName !== "dot")) break;
        cur = p;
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
        const item = singleBraceItem(node);
        if (!item) return null;
        node = item;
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
    const foldAst = stemAst.parent instanceof ASTFunctionNode && isFold(stemAst.parent.callName) ? stemAst.parent : undefined;
    const hostFold = foldAst?.children?.[0] === stemAst ? foldAst : undefined;
    const outerAst = hostFold ? climbSingleWrappers(hostFold) : stemAst;

    // 折叠时节奏修饰转交给宿主，倚音分支和非根和弦成员不继承外层节奏
    let rhythmHost = temporal;
    while (rhythmHost.foldedInto) {
        const parent = rhythmHost.foldedInto as TemporalNodeBase & NoteSource;
        if (parent.mainMembers?.()[0] !== rhythmHost) break;
        rhythmHost = parent;
    }
    let div = Number(rhythmHost.addon?.["@div"]) || 0;
    const dot = Number(rhythmHost.addon?.["@dot"]) || 0;

    // 倚音在 lowering 时默认多加了一层 @div(1)，还原回源码书写的减时线数
    if (isGrace) div = Math.max(0, div - 1);

    const symbols: string[] = [];
    for (const child of (foldAst?.children ?? []).slice(1)) {
        const sym = unwrapSymbolNode(child);
        if (sym) symbols.push(sym.definition!.name);
    }

    const labelNode = labelNodesByTarget.get(noteAst) ?? (hostFold && labelNodesByTarget.get(hostFold));
    const unitSpan = { ...outerAst.sourceSpan };
    const trailing = labelNodesByTarget.size ? trailingSiblingLabel(outerAst)?.sourceSpan : undefined;
    if (trailing && !source.slice(unitSpan.end, trailing.start).trim()) unitSpan.end = Math.max(unitSpan.end, trailing.end);
    return { stemAst, foldAst, unitSpan, labelNode, symbols, rhythm: { div, dot } };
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

/** 建立编辑索引时，同一轮扫描也收集显式关系的端点 */
function scanAttachments(compiled: CompileScoreResult, bySpan?: Map<string, readonly TemporalNodeBase[]>) {
    const ties: ParenTieEntry[] = [];
    for (const att of compiled.lowering.attachments) {
        if (!isLayoutAttachment(att) || !att.sourceSpan || !att.endPoints?.length) continue;
        if (bySpan) {
            const key = `${att.sourceSpan.start}:${att.sourceSpan.end}`;
            if (!bySpan.has(key)) bySpan.set(key, att.endPoints);
        }
        const spans = att.endPoints.length >= 2 ? parenTieSpans(att, compiled.maskedSource) : null;
        if (spans) ties.push({ open: spans[0], close: spans[1], first: att.endPoints[0], last: att.endPoints.at(-1)! });
    }
    return ties;
}

/** 扫描 lowering 附件，提取成对 `()` 连音线的起止括号与端点 */
export function collectParenTieAttachments(compiled: CompileScoreResult): ParenTieEntry[] {
    return scanAttachments(compiled);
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
    // 流元素区间可能嵌套，以后续元素中最先结束的位置为界
    let limit = Infinity;
    const first = boundaryIndex(spans, span => span.start < fallbackEnd);
    for (let i = first; i < spans.length && spans[i].start < limit; i++) limit = Math.min(limit, spans[i].end);

    let end = fallbackEnd;
    for (let cur: ASTNodeBase | null = ast.parent; cur; cur = cur.parent) {
        if (cur instanceof ASTFunctionNode && (cur.callName === "voice" || cur.callName === "voices")) break;
        const isGroup = (cur instanceof ASTFunctionNode && GROUP_WRAPPERS.has(cur.callName))
            || (cur instanceof ASTBraceNode && cur.parent instanceof ASTBraceNode && maskedSource[cur.sourceSpan.start] === "{");
        if (isGroup && cur.sourceSpan.end < limit) end = Math.max(end, cur.sourceSpan.end);
    }
    if (labelSpan && labelSpan.start < limit) end = Math.max(end, labelSpan.end);
    // 只检查当前位置到下一元素之间的右括号，按闭合顺序一次越过嵌套连线
    const from = boundaryIndex(parenTies, tie => tie.close.start < end);
    for (let i = from; i < parenTies.length && parenTies[i].close.start < limit; i++) {
        const { open, close } = parenTies[i];
        if (open.start <= ast.sourceSpan.start) end = close.end;
    }
    return end;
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
function computeInsertSlotGeometry(
    compiled: CompileScoreResult, afterRegion: Rect | null,
    breaks: ReturnType<typeof findBreaksBetween> = { count: 0, gap: 0, lastSpan: null, pageLine: undefined },
    lineRegion?: Rect,
): Rect {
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
        if (!column.some(n => n.ast.sourceSpan.start < offset)) break;
        for (const node of column) {
            if (node.ast.sourceSpan.start < offset && node.ast instanceof MeterNode) {
                const m = node.ast;
                activeMeter = m.measureDuration
                    ? { numerator: m.numerator, denominator: m.denominator, measureDuration: m.measureDuration.clone() }
                    : null;
                measureUsed.set(0, 1);
            }
        }
        if (column.mergeKey === MERGE_KEY_ANCHOR) {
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

    const measureRemaining = activeMeter?.measureDuration.clone().sub(measureUsed) ?? null;
    if (measureRemaining && measureRemaining.compare(0) < 0) measureRemaining.set(0, 1);
    return { meter: activeMeter, measureUsed, measureRemaining };
}

const sameSpan = (a: SourceSpan, b: SourceSpan) => a.start === b.start && a.end === b.end;

function isBodyTarget(target: ScoreStreamTarget) {
    return !("inHeader" in target && target.inHeader) && !(target.kind === "note" && target.graceBranchParent);
}

/** 普通流元素之后和谱尾使用相同的换行、翻页与拍号规则 */
function streamInsertSlot(
    compiled: CompileScoreResult, sourceEnd: number, previous?: ScoreStreamTarget, next?: ScoreStreamTarget,
): ScoreInsertSlot {
    const breaks = findBreaksBetween(compiled, previous?.unitSpan.end ?? 0, next?.span.start ?? sourceEnd);
    const insertAt = Math.max(previous?.postGroupInsertEnd ?? sourceEnd, breaks.lastSpan?.end ?? 0);
    return {
        insertAt,
        afterSpan: breaks.lastSpan ?? previous?.span ?? null,
        region: computeInsertSlotGeometry(compiled, previous?.region ?? null, breaks, next?.region),
        ...computeMeterStateAtOffset(compiled, insertAt, previous?.trackIndex),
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
            region: computeInsertSlotGeometry(compiled, voice.box),
            ...computeMeterStateAtOffset(compiled, afterSpan.start, compiled.lowering.tracks.indexOf(voice.node.track)),
        };
    }
    const matched = index.streamTargets.find(t => sameSpan(t.span, afterSpan) || sameSpan(t.unitSpan, afterSpan)
        || (t.span.start <= afterSpan.start && t.unitSpan.end >= afterSpan.end));
    if (!matched) {
        const rel = index.targets.find(t => t.kind === "relation"
            && (sameSpan(t.span, afterSpan) || t.sourceSpans?.some(s => sameSpan(s, afterSpan))));
        const clamped = rel?.postGroupInsertEnd ?? Math.min(source.length, Math.max(0, afterSpan.end));
        const prev = [...index.streamTargets].reverse().find(t => isBodyTarget(t) && t.postGroupInsertEnd <= clamped);
        const breaks = findBreaksBetween(compiled, prev?.unitSpan.end ?? 0, clamped);
        return {
            insertAt: clamped,
            afterSpan,
            region: computeInsertSlotGeometry(compiled, prev?.region ?? null, breaks),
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
            region: computeInsertSlotGeometry(compiled, matched.region),
            ...computeMeterStateAtOffset(compiled, insertAt, matched.trackIndex),
        };
    }
    const next = index.streamTargets.find(t => t.span.start >= matched.postGroupInsertEnd);
    return streamInsertSlot(compiled, source.length, matched, next);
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
    const parenTies = scanAttachments(compiled, endPointsBySpan);
    parenTies.sort((a, b) => a.close.start - b.close.start);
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
                const nt = temporal as NoteTemporalNode;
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
    const reversed = [...streamTargets].reverse();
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
            const endTarget = reversed.find(t =>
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

    const lastMusical = reversed.find(t => (isLabelTarget(t) || t.kind === "bar") && isBodyTarget(t)) ?? reversed.find(isBodyTarget);
    return {
        targets: [...streamTargets, ...relationTargets],
        streamTargets,
        defaultInsertSlot: streamInsertSlot(compiled, source.length, lastMusical),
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
    let best: ScoreEditTarget | null = null, bestDiff = Infinity;
    for (const t of index.targets) {
        if (sameSpan(t.span, spanOrPos) || sameSpan(t.unitSpan, spanOrPos)
            || t.kind === "note" && sameSpan(t.ast.sourceSpan, spanOrPos)) return t;
        if (t.kind === "relation" && t.sourceSpans?.length) {
            if (t.sourceSpans.some(s => sameSpan(s, spanOrPos))) return t;
            continue;
        }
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
            const matched = index.targets.find(t => t.kind === "relation" && sameSpan(t.span, navHit.target.span));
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
        sameSpan(t.span, currentSpan)
        || (t.unitSpan.start <= currentSpan.start && t.unitSpan.end >= currentSpan.end)
    );
    return pos < 0 ? (index.streamTargets[0] ?? null) : (index.streamTargets[pos + direction] ?? null);
}

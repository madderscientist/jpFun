import {
    ASTBraceNode, DivNode, DotNode, ErrorDiagnostic, GraceNode, SetNode, applySourceEdits, readBrace,
    type ASTFunctionNode, type ASTNodeBase, type SourceEdit,
} from "jpfun";
import { groupFor } from "./collections.js";
import type { ScoreEditor } from "./editor.js";
import { originalValue } from "./fields.js";
import { isDescendantOrSelf, trailingSiblingLabel } from "./index-targets.js";
import { isInCallArg } from "./spans.js";
import type { ScoreEdit } from "./transaction.js";
import {
    isRhythmTarget, type DashEditTarget, type NoteEditTarget, type RhythmSpec, type ScoreEditResult, type ScoreEditTarget,
} from "./types.js";

type RhythmTarget = NoteEditTarget | DashEditTarget;
type Layer = DivNode | DotNode;

/** 只为实际改动时值的事务建立计划，提交时统一处理共享层 */
const pending = new WeakMap<ScoreEdit, {
    selected: Map<ASTFunctionNode, Partial<RhythmSpec>>;
    unwrap?: boolean;
}>();

/** 倚音的隐式减时和叠层其他成员的时值由宿主控制 */
function layersOf(target: RhythmTarget, kind: keyof RhythmSpec) {
    const layers: Layer[] = [];
    for (let child: ASTNodeBase | null = target.ast; child?.parent; child = child.parent) {
        const node: ASTNodeBase = child.parent;
        if (node instanceof GraceNode && node.grace === child) break;
        if (!isDescendantOrSelf(target.ast, node.sourceSpan)) {
            throw new ErrorDiagnostic("E_EDIT_RHYTHM", "展开的音符无法在调用处改写时值", target.ast.sourceSpan);
        }
        if ((node instanceof DivNode || node instanceof DotNode) && node.callName === kind) layers.push(node);
    }
    return layers.reverse();
}

/** 显式层与后缀可能合在同一节点中，如 @div(1, n=2)/ */
function rewriteLayer(edit: ScoreEdit, layer: Layer, count: number, unwrap: boolean, patches: SourceEdit[]) {
    const { source, compiled } = edit.score;
    const { start, end } = layer.sourceSpan;
    const content = layer.content.sourceSpan;
    const mark = layer instanceof DivNode ? "/" : ".";
    const draft = edit.call(layer);
    const { expanded, call } = draft.site;
    if (!call) throw new ErrorDiagnostic("E_EDIT_CALL", "无法定位时值层", layer.sourceSpan);
    const n = draft.arg("n")!;
    const changed = n.value !== originalValue(expanded ?? source, n);
    if (changed && n.value !== String(count)) {
        throw new ErrorDiagnostic("E_EDIT_CONFLICT", "同一时值层有不同的数量修改", layer.sourceSpan);
    }
    if (count === layer.n && !changed) return;
    // 同一层还有其它属性要改时，外层简写和层数一起写进该调用
    if (expanded && draft.fields.some(field => field.value !== originalValue(expanded, field))) {
        n.value = String(count);
        return;
    }

    const suffix = expanded ? content.end : call.span.end;
    let written = layer.n;
    for (let i = suffix; i < end; i++) {
        if (compiled.maskedSource[i] !== mark) continue;
        const from = i;
        while (i + 1 < end && compiled.maskedSource[i + 1] === mark) i++;
        patches.push({ span: { start: from, end: i + 1 }, text: expanded && written === layer.n ? mark.repeat(count) : "" });
        written -= i + 1 - from;
    }
    const braced = !count && layer.content instanceof ASTBraceNode && source[content.start] === "{"
        && readBrace(compiled.maskedSource, content.start, content.end) === content.end - 1;
    if (!expanded) {
        if (count === written) return;
        // 单音面板清除简单包装时沿用原有拆包行为，组合编辑始终保留显式调用
        if (!count && unwrap && call.args.length === (n.original ? 2 : 1)
            && (!(layer.content instanceof ASTBraceNode) || braced)
            && !/[0-9A-Za-z#b',]/.test(source[end] ?? "")
            && source.slice(start, suffix) === compiled.maskedSource.slice(start, suffix)) {
            patches.push({ span: { start, end: content.start }, text: "" }, { span: { start: content.end, end: suffix }, text: "" });
        } else n.value = String(count);
    } else if (braced && layer.parent instanceof ASTBraceNode
        && !isInCallArg(source, content.start, edit.score.syntax)
        && !trailingSiblingLabel(layer) && !layer.content.children?.some(child => child instanceof SetNode)) {
        patches.push({ span: { start: content.start, end: content.start + 1 }, text: "" },
            { span: { start: content.end - 1, end: content.end }, text: "" });
    }
}

/** 先按书写目标合并期望值，再从外到内分配共享层。每一层只写一次 */
export function writeRhythm(edit: ScoreEdit): SourceEdit[] {
    const changes = pending.get(edit);
    if (!changes?.selected.size) return [];
    const { selected, unwrap = false } = changes;
    const patches: SourceEdit[] = [];
    const targets = edit.score.index.streamTargets.filter(isRhythmTarget);
    const shared = new Set<DivNode>();
    for (const t of targets) if (t.outerSharedDiv && selected.has(t.ast)) shared.add(t.outerSharedDiv);
    const members = targets.filter(t => selected.has(t.ast) || t.outerSharedDiv && shared.has(t.outerSharedDiv));
    for (const kind of ["div", "dot"] as const) {
        if (!members.some(t => selected.get(t.ast)?.[kind] !== undefined)) continue;
        const plans = members.map(target => {
            const layers = layersOf(target, kind);
            const current = layers.reduce((sum, layer) => sum + layer.n, 0);
            const desired = selected.get(target.ast)?.[kind];
            return { target, layers, current, selected: desired !== undefined, remaining: desired ?? current };
        });
        const groups = new Map<Layer, typeof plans>();
        for (const plan of plans) {
            for (const layer of plan.layers) groupFor(groups, layer).push(plan);
        }
        for (const [layer, group] of groups) {
            let count = layer.n;
            const complete = group.every(m => m.selected);
            if (group.some(m => m.remaining !== m.current)) {
                const explicit = layer.sourceSpan.start < layer.content.sourceSpan.start;
                const whole = complete && group.every(m => m.layers.at(-1) === layer);
                const split = group.length > 1 ? !complete : !isDescendantOrSelf(layer, group[0].target.span);
                if (!explicit && split) count = 0;
                else count = group.reduce((n, m) => Math.min(n, m.remaining), whole ? Infinity : layer.n);
                if (count !== layer.n && explicit && !complete && !count && layer instanceof DivNode && !layer.autoBeamEnabled) {
                    throw new ErrorDiagnostic("E_EDIT_RHYTHM", "关闭自动连梁时，请选中整组再解除共享减时", layer.sourceSpan);
                }
            }
            if (count !== layer.n || group.some(m => m.selected)) {
                rewriteLayer(edit, layer, count, unwrap && complete, patches);
            }
            for (const member of group) {
                member.current -= layer.n;
                member.remaining -= count;
            }
        }
        for (const { target, remaining } of plans) {
            if (!remaining) continue;
            let at = target.ast.sourceSpan.end;
            if (kind === "dot") while (edit.score.source[at] === "/") at++;
            patches.push({ span: { start: at, end: at }, text: (kind === "div" ? "/" : ".").repeat(remaining) });
        }
    }
    return patches;
}

export function setRhythm(edit: ScoreEdit, targets: readonly ScoreEditTarget[], rhythm: Partial<RhythmSpec>): void {
    const { div, dot } = rhythm;
    if (div !== undefined && (!Number.isInteger(div) || div < 0 || !Number.isFinite(2 ** div))
        || dot !== undefined && (!Number.isInteger(dot) || dot < 0 || !Number.isFinite(2 ** (dot + 1)))) {
        throw new RangeError("时值层数须为非负整数且不能使时值分数溢出");
    }
    let changes = pending.get(edit);
    if (!changes) {
        changes = { selected: new Map() };
        pending.set(edit, changes);
    }
    for (const target of targets) {
        if (!isRhythmTarget(target)) continue;
        if (!edit.score.lowering.astToTemporal.has(target.ast)) {
            throw new ErrorDiagnostic("E_EDIT_SNAPSHOT", "时值目标与当前乐谱版本不符", target.span);
        }
        const previous = changes.selected.get(target.ast);
        changes.selected.set(target.ast, { div: div ?? previous?.div, dot: dot ?? previous?.dot });
    }
}

export function editSingleRhythm(score: ScoreEditor, target: RhythmTarget, rhythm: Partial<RhythmSpec>): ScoreEditResult {
    const change = score.edit(edit => {
        setRhythm(edit, [target], rhythm);
        pending.get(edit)!.unwrap = true;
    });
    const { edits } = change;
    const nextSpan = change.mapSpan(target.span);
    for (const { span, text } of edits) {
        if (span.start === target.span.end && span.end === span.start && /^[/.]+$/.test(text)) nextSpan.end += text.length;
    }
    if (edits.some(e => e.text === " ")) {
        const next = applySourceEdits(score.source, edits);
        if (next[nextSpan.start] === " ") nextSpan.start++;
        if (next[nextSpan.end - 1] === " ") nextSpan.end--;
    }
    return { edits, nextMode: "select", nextSpan };
}

import {
    ASTNodeBase, DownNode, UpNode, parseGrammar, skipSpaces,
    type BuiltinFunction, type CallInfo, type FoldNode, type ScoreSource, type SourceEdit, type SourceSpan,
} from "jpfun";
import { EMPTY_CONTENT } from "./empty-content.js";
import type { FunctionSite } from "./function-call.js";
import { contentSpan } from "./spans.js";
import type { ScoreObject } from "./structure.js";

export interface FoldSource {
    name: "up" | "down";
    sourceSpan: SourceSpan;
    call?: CallInfo;
    layers: (ASTNodeBase | FoldSource)[];
}

export function isFold(name?: string): name is "up" | "down" {
    return name === "up" || name === "down";
}

/** 排版会合并直接嵌套的叠层并按方向重排。沿源码取回原成员，只恢复它们之间的叠层边界 */
export function foldSource(node: FoldNode, { callsByStart, maskedSource: masked }: ScoreSource) {
    const members = node.children.slice().sort((a, b) => a.sourceSpan.start - b.sourceSpan.start);
    let cursor = 0;

    function operand(at: number): ASTNodeBase | FoldSource | undefined {
        const call = callsByStart.get(at);
        const name = call?.name.toLowerCase();
        if (call && isFold(name)) {
            const layers: FoldSource["layers"] = [];
            for (const arg of call.args) {
                if (arg.nameSpan || arg.valueSpan.start === arg.valueSpan.end) continue;
                const layer = group(arg.valueSpan);
                if (!layer) return;
                layers.push(layer);
            }
            return { name, call, sourceSpan: call.span, layers };
        }
        return members[cursor++];
    }

    function group({ start, end }: SourceSpan): ASTNodeBase | FoldSource | undefined {
        let left = operand(start);
        if (!left) return;
        while (cursor < members.length && members[cursor].sourceSpan.start < end) {
            const op = skipSpaces(masked, left.sourceSpan.end, end);
            if (masked[op] !== "^" && masked[op] !== "_") break;
            const name = masked[op] === "^" ? "up" : "down";
            const right = operand(skipSpaces(masked, op + 1, end));
            if (!right) return;
            if (!(left instanceof ASTNodeBase) && !left.call && left.name === name) {
                left.layers.push(right);
                left.sourceSpan.end = right.sourceSpan.end;
            } else {
                left = { name, sourceSpan: { start, end: right.sourceSpan.end }, layers: [left, right] };
            }
        }
        return left;
    }
    const result = group(node.sourceSpan);
    return result instanceof ASTNodeBase || cursor !== members.length ? undefined : result;
}

/** 编辑简写的属性时只展开选中的这一层 */
export function foldSite(source: string, fold: ScoreObject | FoldSource, functions?: readonly BuiltinFunction[]): FunctionSite {
    const def = fold.name === "up" ? UpNode.def : DownNode.def;
    const replace = "slots" in fold ? fold.span : fold.sourceSpan;
    if (fold.call) return { def, call: fold.call, replace };
    const layerSpans = "slots" in fold ? fold.slots.map(slot => slot.span) : fold.layers.map(layer => contentSpan(source, layer));
    const layers = layerSpans.map(({ start, end }) => `{${source.slice(start, end)}}`);
    const expanded = `@${fold.name}(${layers.join(", ")})`;
    return { def, call: parseGrammar(expanded, { functions }).source.callsByStart.get(0), expanded, replace, layerSpans };
}

/** 在末个位置参数后加层，保留原有层、注释和 gap 的写法 */
export function appendFoldLayer(fold: ScoreObject, value = EMPTY_CONTENT): SourceEdit {
    if (fold.call) {
        const last = fold.call.args.filter(arg => !arg.nameSpan).at(-1);
        const at = last?.valueSpan.end ?? fold.call.openParenSpan.end;
        const text = last ? ", " + value : value + (fold.call.args.length ? ", " : "");
        return { span: { start: at, end: at }, text };
    }
    const at = fold.span.end;
    return { span: { start: at, end: at }, text: (fold.name === "up" ? " ^ " : " _ ") + value };
}

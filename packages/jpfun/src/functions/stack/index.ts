import { type ASTNodeBase, type FunctionArgs, type SourceSpan, ASTFunctionNode, type ASTFunctionClass, type FunctionDef, type LengthValue } from "../ASTtypes.js";
import type { ParserContext } from "../../parser/parserContext.js";
import type { GrammarNode, GrammarSugarNode } from "../../parser/grammarType.js";
import { ErrorDiagnostic } from "../../diagnostic.js";
import type { Extent, MeasureFn, Track, TrackArrangement, TrackPlacement } from "../../lowering/track.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";

/**
 * 同一宿主上的所有 stack 共用同一批音轨（laneKey 固定），
 * 因此一行里先后出现的多段临时伴奏落在同一条基线上，不会上下抖动。
 */
const STACK_LANE = "stack";

type StackMeasure = MeasureFn & { gap: number };

/**
 * 首个 stack 注册的排列被同一宿主上的后来者共用，gap 在退出 lowering 时并入它们的最大值
 * hostIndex 取默认的 0：第一个成员就地留在宿主轨，保证旋律主线不被 @stack 打断
 * 分支是宿主谱表里的临时声部：简谱在上方另起一行，五线谱画进宿主的五线
 */
function stackTracks(gap: number): TrackArrangement {
    // 成员在局部坐标中按书写顺序自下而上排列
    const measure: StackMeasure = Object.assign((members: readonly (Extent | null)[]) => {
        const placements: (TrackPlacement | null)[] = [];
        let cursor = 0;
        for (const extent of members) {
            // 临时伴奏在本行没有内容就不占位，避免共用音轨白白抬高行高
            if (!extent) {
                placements.push(null);
                continue;
            }
            const offset = cursor - extent.bottom;
            placements.push({ offset, extent });
            cursor = offset + extent.top - measure.gap;
        }
        return placements;
    }, { gap });
    return {
        laneKey: STACK_LANE,
        samePart: true,
        measure,
        place: (host, group) => host.top - measure.gap - group.bottom,
    };
}

export class StackNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["stack"],
        description: "临时多声部",
        details: `\
~~~jpfun
@stack({1 2}, {3/ 4/ 5})
~~~
接受至少两个内容参数，各分支同时开始、保留各自时值，整体时长取最长分支。适合节奏不同的临时多声部。仅命名参数 \`gap\` 指定相邻分支之间的间隙。

**简写**：\`{1 2} & {3/ 4/ 5}\`。可继续用 \`&\` 连接更多分支；若要写和弦，请使用 \`up\` / \`down\`。`,
        extraArgs: "content" as const,
        args: [
            {
                name: "gap",
                namedOnly: true,
                type: "length" as const,
                // 临时伴奏紧贴主旋律，比声部间距小；间隙作用在盒边界之间，即使很小也不会互相穿模
                default: { px: 0, em: 0.3 },
                description: "相邻分支之间的间隙；同一宿主上的 stack 共用音轨，取其中的最大值",
            },
        ],
    };

    static override deSugarAtom(source: string, start: number, _end: number) {
        if (source[start] === '&') {
            const node: GrammarSugarNode = {
                kind: "sugar",
                span: { start, end: start + 1 },
                relation: StackNode.deSugarRelation,
            }; return { next: start + 1, node };
        } return null;
    }

    private static deSugarRelation(ctx: ParserContext, nodes: (GrammarNode | number)[], at: number) {
        const n = nodes[at++] as GrammarSugarNode;
        const leftNode = ctx.takeLeftOperand();
        if (!leftNode) {
            throw new ErrorDiagnostic("E_STACK_NO_TARGET", "@stack 语法糖错误：左边没有找到可叠加的目标", n.span);
        }
        const host = leftNode instanceof StackNode
            ? leftNode
            : new StackNode(n.span, new Map(), ctx).addContent(leftNode);
        ctx.deferRightOperand(right => {
            if (!right) throw new ErrorDiagnostic("E_STACK_NO_TARGET", "@stack 语法糖错误：右边没有找到可叠加的目标", n.span);
            return host.addContent(right);
        });
        return at;
    }

    contents: ASTNodeBase[] = [];
    gap: number;    // 相邻分支之间的间隙，px
    override get children() { return this.contents; }
    override timeFlowModel() {
        return {
            children: this.contents,
            mode: "parallel" as const,
            tracks: stackTracks(this.gap),
        };
    }

    override loweringExit(_ctx: LoweringContext, track: Track) {
        const measure = track.groups.find(group => group.laneKey === STACK_LANE)?.measure as StackMeasure | undefined;
        if (measure) measure.gap = Math.max(measure.gap, this.gap);
        return [];
    }

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        const [gap] = this.getArgValue(args, ctx) as [LengthValue];
        this.gap = ctx.length2px(gap);
        if (!Number.isFinite(this.gap) || this.gap < 0) {
            throw new ErrorDiagnostic("E_INVALID_STACK_GAP", "@stack 的 gap 必须是非负有限长度", span);
        }
        for (const [key, value] of args) {
            if (typeof key === "number") this.addContent(value as ASTNodeBase);
        }
    }

    /** 遇到另一个 stack 就展平，间隙取两者较大值；接收者存活，被吞并的成员列表最后清空 */
    addContent(node: ASTNodeBase): StackNode {
        const contents = node instanceof StackNode ? node.contents : [node];
        const s = node.sourceSpan;
        this.sourceSpan.start = Math.min(this.sourceSpan.start, s.start);
        this.sourceSpan.end = Math.max(this.sourceSpan.end, s.end);
        for (const c of contents) c.parent = this;
        this.contents.push(...contents);
        // stack 不实现 labelable、不进候选表，所以被吞并的空壳不会被 @tie() 取到，无需像 up 那样撤销登记
        if (node instanceof StackNode) {
            this.gap = Math.max(this.gap, node.gap);
            node.contents.length = 0;
        }
        return this;
    }

    override toString(source: string) {
        const contentStrs = [...this.contents.map(c => c.toString(source)), `gap=${this.gap}px`].join(',\n');
        return `@stack(\n  ${contentStrs.split('\n').join('\n  ')}\n)`;
    }
}

StackNode satisfies ASTFunctionClass;
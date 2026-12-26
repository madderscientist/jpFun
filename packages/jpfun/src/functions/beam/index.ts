import { type ASTFunctionClass, type FunctionDef, ASTFunctionNode, type ASTNodeBase, type FunctionArgs, type SourceSpan } from "../ASTtypes.js";
import type { ParserContext } from "../ASTtypes.js";
import { Diagnostic, ErrorDiagnostic } from "../../diagnostic.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import { endpointLabels } from "../../lowering/search.js";
import type { TemporalNodeBase } from "../temporal.js";
import { BeamLayoutAttachment } from "./layout.js";

export class BeamNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["beam"],
        description: "减时线连接",
        details: `\
事后将多个减时线**强行**相连，用于花括号表达不了的分组，如跨越多连音边界：
~~~jpfun
@tuplet({1 2}/ 3/@a, 2) 4/@b @beam(a, b)
~~~
**位置参数**：已标记音符的标签，按传入顺序连接减时线，显式指定一组。先用 \`/\` 或 \`@div\` 为目标添加减时线，再用 \`@beam\` 控制连接。端点须同轨、同谱面行且相邻，可跨小节线；连线直接穿过小节线，保留原有间距。`,
        extraArgs: "label" as const,
        args: [],
    };

    endPoints: ASTFunctionNode[];

    constructor(sourceSpan: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        this.endPoints = endpointLabels(args, ctx.labelableNodes);
        if (this.endPoints.length < 2) {
            throw new ErrorDiagnostic("E_NOT_ENOUGH_ARGS", "@{fn} 至少需要两个端点", sourceSpan, { fn: "beam" });
        }
    }

    override loweringEnter(ctx: LoweringContext) {
        const endPoints: TemporalNodeBase[] = [];
        for (const ast of this.endPoints) {
            const host = ctx.getTemporalNodes(ast).at(-1)?.rootHost;
            if (host) endPoints.push(host);
        }
        if (endPoints.length < 2) {
            ctx.diagnostics.push(Diagnostic.warning.UnresolvedEndpoint("beam", this.sourceSpan));
            return [];
        }
        ctx.addAttachment(new BeamLayoutAttachment(endPoints, true, this.sourceSpan));
        return [];
    }
}

BeamNode satisfies ASTFunctionClass;

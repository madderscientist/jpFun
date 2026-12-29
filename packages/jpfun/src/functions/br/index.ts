import { type ASTNodeBase, type FunctionArgs, type SourceSpan, ASTFunctionNode, type ASTFunctionClass, type FunctionDef, type LengthValue } from "../ASTtypes.js";
import type { ParserContext } from "../../parser/parserContext.js";
import { MERGE_KEY_BREAK, TemporalNodeBase } from "../temporal.js";
import type { GrammarParser } from "../../parser/grammar.js";
import type { GrammarCallNodeTyped } from "../../parser/grammarType.js";

export class BrNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["br"],
        description: "换行",
        details: `\
~~~jpfun
@set(br.gap=1.5em)
1 2 @br() 3 4 @br(3em) 5 6
~~~

\`@br()\` 换到下一行，连写 \`@br() @br()\` 叠加两段行距；用 \`@set(br.gap=...)\` 设置后续默认行距

**简写**：仅在顶层，连续至少两个换行表示换行`,
        args: [
            {
                name: "gap",
                description: "上一行下沿到下一行主旋律上沿的标准间距；下一行顶部外扩记号优先借用这段间距",
                type: "length" as const,
                default: { px: 0, em: 1 },
            },
            {
                name: "minGap",
                description: "顶部外扩记号借用间距后，与上一行保留的最小间距",
                type: "length" as const,
                default: { px: 0, em: 0.4 },
            },
        ],
    };

    static override deSugarAtom(parser: GrammarParser, start: number): GrammarCallNodeTyped | null {
        const { source } = parser;
        if (source[start] !== "\n" || parser.inBrace || parser.inArg) return null;
        // 第一个换行留给 N: 等行语法糖
        const previous = parser.nodes?.at(-1);
        if (typeof previous !== "number" || source[previous] !== "\n") return null;
        let next = start + 1, p: number;
        while ((p = parser.skipSpaces(next)) < parser.limit && source[p] === "\n") {
            if (p > next) parser.skipSpaces(next, p, true);
            next = p + 1;
        }
        return {
            kind: "call",
            typed: true,
            name: "br",
            args: new Map(),
            span: { start, end: next },
        };
    }

    readonly lineGap;

    override loweringEnter() {
        const br = new TemporalNodeBase();
        br.mergeKey = MERGE_KEY_BREAK;
        br.addon = { breakBefore: this.lineGap };
        return [br];
    }

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        const [gap, minGap] = (this.getArgValue(args, ctx) as LengthValue[]).map(value => ctx.length2px(value));
        this.lineGap = { gap, minGap };
    }

    override toString() { return `@br(gap=${this.lineGap.gap}px, minGap=${this.lineGap.minGap}px)`; }
}

BrNode satisfies ASTFunctionClass;

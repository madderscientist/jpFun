import {
    ASTFunctionNode, JIANPU_NUMBER_FONT, MERGE_KEY_TEXT, ParserContext, TemporalNodeBase, TextNode, defaultFunctions, sizeOf,
    type SourceSpan, type TextMeasurer,
} from "jpfun";

/** 用零时值的空文字承载需要可见宿主的空参数 */
export const EMPTY_CONTENT = '""';

export function digitMetrics(measurer: TextMeasurer, fontSize: number, fontFamily = JIANPU_NUMBER_FONT,
    fontWeight = Number(ParserContext.systemVariables.numberweight.default)) {
    return measurer.measureText("0", { fontSize, fontFamily, fontWeight });
}

/** 空位沿用文字的零时值，排版时按所在轨道的数字盒预留空间 */
class EmptyContent extends ASTFunctionNode {
    static override def = TextNode.def;
    readonly size: number;
    readonly font: string;
    readonly weight: number;

    constructor(span: SourceSpan, ctx: ParserContext) {
        super(span);
        this.size = ctx.variables.fontsize;
        this.font = ctx.variables.numberfont;
        this.weight = ctx.variables.numberweight;
    }

    override loweringEnter() {
        const node = new TemporalNodeBase();
        node.mergeKey = MERGE_KEY_TEXT;
        node.prepareLayout = ({ box }, { textMeasurer }) => {
            const { w, h } = digitMetrics(textMeasurer, sizeOf(node), this.font, this.weight);
            box.w = w;
            box.h = h;
            box.anchor = w / 2;
            box.visualAxis = h / 2;
        };
        return [node];
    }

    override toString() { return EMPTY_CONTENT; }
}

/** 仅接管编辑器写入的空字符串简写，其他文字继续使用内置画法 */
class EditorTextNode extends TextNode {
    static override deSugarAtom(source: string, start: number, end: number) {
        const match = TextNode.deSugarAtom(source, start, end);
        if (match && match.next === start + EMPTY_CONTENT.length) {
            match.node.relation = (ctx, _nodes, at) => {
                ctx.pushNode(new EmptyContent(match.node.span, ctx));
                return at + 1;
            };
        }
        return match;
    }
}

/** 供交互制谱编译使用的内置函数表 */
export const editorFunctions = Object.freeze(defaultFunctions.map(fn => fn === TextNode ? EditorTextNode : fn));

import type { LoweringContext } from "../../lowering/loweringContext.js";
import { DEFAULT_PAGE_CONFIG, type PageStart } from "../../layout/page.js";
import { DEFAULT_TEXT_FONT } from "../../render/text.js";
import { TemporalNodeBase } from "../temporal.js";
import type { PageConfig } from "../../layout/types.js";
import { ErrorDiagnostic } from "../../diagnostic.js";
import { quoteSourceString } from "../../parser/parse-utils/string-utils.js";
import { formatLength } from "../../parser/parse-utils/length-utils.js";
import { PAGE_NUMBER_FONT_SIZE, registerBarNumbers, registerPageNumbers } from "./numbering.js";
import {
    ASTFunctionNode,
    type ASTFunctionClass, type FunctionDef,
    type ASTNodeBase,
    type FunctionArgs,
    type FunctionArgDef,
    type LengthValue,
    type ParserContext,
    type SourceSpan,
} from "../ASTtypes.js";

const px = (value: number): LengthValue => ({ px: value, em: 0 });

export class PageNode extends ASTFunctionNode implements PageStart {
    static override def: FunctionDef = {
        name: ["page"],
        description: "开启一页，可同时改变页面设置",
        details: `\
~~~jpfun
@page(
    width=794px, height=1123px, top=48px, bottom=48px,
    left=40px, right=40px, fillRatio=0.5,
    numbering="1/1", barNumbering="(1)"
)
~~~
文档开头的 \`@page\` 开启首页，以后每次调用新开一页。未写的参数取当前作用域的默认值；\`once=true\` 不改写这些默认值。自动续页沿用当前页面设置。行距由 \`@br\` 设置。`,
        args: [
            { name: "width", description: "页面宽度，须大于左右页边距之和", type: "length" as const, default: px(DEFAULT_PAGE_CONFIG.width) },
            { name: "height", description: "页面高度，小于等于 0 表示不自动分页、高度随内容增长；宽度为 `794px` 时，A4 对应高度约为 `1123px`", type: "length" as const, default: px(0) },
            { name: "top", description: "页面上边距", type: "length" as const, default: px(DEFAULT_PAGE_CONFIG.marginTop) },
            { name: "bottom", description: "页面下边距，启用页码时至少为 `16px`", type: "length" as const, default: px(DEFAULT_PAGE_CONFIG.marginBottom) },
            { name: "left", description: "页面左边距", type: "length" as const, default: px(DEFAULT_PAGE_CONFIG.marginLeft) },
            { name: "right", description: "页面右边距", type: "length" as const, default: px(DEFAULT_PAGE_CONFIG.marginRight) },
            { name: "numbering", description: "页码格式，空值隐藏；`1`：当前页，`1/1`：显示当前页/总页数", type: "string" as const, default: "" },
            { name: "barNumbering", description: "行首小节号格式，默认空值隐藏；`1` 显示当前小节号，`(1)` 显示带括号的小节号", type: "string" as const, default: "" },
            { name: "font", description: "页码/小节号字体，空值沿用当前字体设置", type: "string" as const, default: "" },
            { name: "fillRatio", description: "自然宽度达到该比例后撑满", type: "number" as const, default: DEFAULT_PAGE_CONFIG.fillRatio },
            { name: "justify", description: "结束上一页时是否分配剩余高度", type: "boolean" as const, default: true },
            { name: "once", description: "只用于本次调用，不改写后续 @page 的默认参数", type: "boolean" as const, default: false },
        ] as const satisfies FunctionArgDef[],
    };

    readonly config: Readonly<PageConfig>;
    readonly justify: boolean;

    constructor(
        sourceSpan: SourceSpan,
        args: FunctionArgs,
        ctx: ParserContext,
        parent: ASTNodeBase | null = null,
    ) {
        super(sourceSpan, parent);
        const values = this.getArgValue(args, ctx) as [
            LengthValue, LengthValue, LengthValue, LengthValue, LengthValue, LengthValue,
            string, string, string, number, boolean, boolean,
        ];
        const [w, h, top, bottom, left, right, numbering, barNumbering, font, fillRatio, justify, once] = values;
        const [width, rawHeight, marginTop, marginBottom, marginLeft, marginRight] =
            [w, h, top, bottom, left, right].map(length => ctx.length2px(length));
        if (!Number.isFinite(rawHeight) || ![width, marginTop, marginBottom, marginLeft, marginRight].every(n => Number.isFinite(n) && n >= 0))
            throw new ErrorDiagnostic("E_INVALID_PAGE_CONFIG", "@page 的尺寸必须有限，边距不能为负", sourceSpan);
        const height = rawHeight <= 0 ? Infinity : rawHeight;
        if (marginLeft + marginRight >= width || marginTop + marginBottom >= height)
            throw new ErrorDiagnostic("E_INVALID_PAGE_CONFIG", "@page 的边距没有留下可用的内容区域", sourceSpan);
        if (numbering && marginBottom < PAGE_NUMBER_FONT_SIZE)
            throw new ErrorDiagnostic("E_INVALID_PAGE_CONFIG", "@page 的 bottom 至少需要 {minBottom}px 才能放下页码", sourceSpan, { minBottom: PAGE_NUMBER_FONT_SIZE });
        this.config = Object.freeze({ width, height, marginTop, marginBottom, marginLeft, marginRight, numbering, barNumbering, numberingFont: font || ctx.variables.font, fillRatio });
        this.justify = justify;

        if (!once) for (const [i, { name }] of PageNode.def.args.entries()) {
            const argName = name?.toLowerCase();
            if (argName && (args.has(i) || args.has(argName))) ctx.setVariable(`page.${argName}`, values[i]);
        }
    }

    override loweringEnter(ctx: LoweringContext) {
        if (this.config.numbering) ctx.deferFinalize(registerPageNumbers);
        if (this.config.barNumbering) ctx.deferFinalize(registerBarNumbers);
        const node = new TemporalNodeBase();
        node.mergeKey = -1;
        node.addon = { breakBefore: this };
        return [node];
    }

    override toString() {
        const c = this.config, d = DEFAULT_PAGE_CONFIG;
        const parts: string[] = [];
        const addPx = (name: string, v: number, def: number) => {
            if (v !== def) parts.push(`${name}=${formatLength({ px: v, em: 0 })}`);
        };
        addPx("width", c.width, d.width);
        if (Number.isFinite(c.height)) parts.push(`height=${formatLength({ px: c.height, em: 0 })}`);
        addPx("top", c.marginTop, d.marginTop);
        addPx("bottom", c.marginBottom, d.marginBottom);
        addPx("left", c.marginLeft, d.marginLeft);
        addPx("right", c.marginRight, d.marginRight);
        if (c.numbering !== d.numbering) parts.push(`numbering=${quoteSourceString(c.numbering)}`);
        if (c.barNumbering !== d.barNumbering) parts.push(`barNumbering=${quoteSourceString(c.barNumbering)}`);
        if (c.numberingFont !== DEFAULT_TEXT_FONT) parts.push(`font=${quoteSourceString(c.numberingFont)}`);
        if (c.fillRatio !== d.fillRatio) parts.push(`fillRatio=${c.fillRatio}`);
        if (!this.justify) parts.push("justify=false");
        return `@page(${parts.join(", ")})`;
    }
}

PageNode satisfies ASTFunctionClass;
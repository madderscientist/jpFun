import type { LoweringContext } from "../../lowering/loweringContext.js";
import { DEFAULT_PAGE_CONFIG, PAGE_NUMBER_FONT_SIZE, type PageStart } from "../../layout/page.js";
import { LineAttachmentFactory } from "../../layout/types.js";
import { TemporalNodeBase } from "../temporal.js";
import type {
    AttachmentGeometry,
    AttachmentLayoutContext,
    LayoutAttachment,
    PageConfig,
} from "../../layout/types.js";
import type { TextStyle } from "../../render/types.js";
import { ErrorDiagnostic } from "../../diagnostic.js";
import { quoteSourceString } from "../../parser/parse-utils/string-utils.js";
import { collectBarNumbers } from "../bar/index.js";
import {
    ASTFunctionNode,
    type ASTFunctionClass,
    type ASTNodeBase,
    type FunctionArgs,
    type FunctionArgDef,
    type LengthValue,
    type ParserContext,
    type SourceSpan,
} from "../ASTtypes.js";

const px = (value: number): LengthValue => ({ value, unit: "px" });
const decimal = new Intl.NumberFormat("en-US", { useGrouping: false, maximumSignificantDigits: 17 });

const PAGE_NUMBER_STYLE: TextStyle = { fontSize: PAGE_NUMBER_FONT_SIZE, textAlign: "center", fill: "#606060" };

/** 单个 1 取当前页；多个 1 中最后一个取总页数，其余取当前页 */
function formatPageNumber(pattern: string, current: number, total: number): string {
    const last = pattern.lastIndexOf("1");
    const hasTotal = pattern.indexOf("1") !== last;
    return pattern.replace(/1/g, (_, index: number) => String(hasTotal && index === last ? total : current));
}

/** 浮在每页下边距带里的页码，不属于任何谱面行，因此不申报 Track 占用 */
class PageNumberAttachment implements LayoutAttachment {
    readonly kind = "page-number";
    readonly layer = "foreground" as const;

    constructor(readonly sourceSpan: SourceSpan) {}

    createGeometry(context: AttachmentLayoutContext): AttachmentGeometry {
        const marks = context.pages.flatMap(({ bounds: page, config }, index) => {
            if (!config.numbering) return [];
            const style = { ...PAGE_NUMBER_STYLE, fontFamily: config.numberingFont };
            const text = formatPageNumber(config.numbering, index + 1, context.pages.length);
            const { w, h, baseline } = context.textMeasurer.measureText(text, style);
            const center = page.y + page.h - config.marginBottom / 2;
            return [{ text, x: page.x + page.w / 2, y: center - h / 2 + baseline, w, h, baseline, style }];
        });
        return {
            regions: marks.map(({ x, y, w, h, baseline }) => ({ x: x - w / 2, y: y - baseline, w, h })),
            paint(painter) {
                for (const mark of marks) painter.drawText(mark.text, mark.x, mark.y, mark.style);
            },
        };
    }
}

const pageNumbers = new LineAttachmentFactory((_result, _lineOf, lines) => {
    for (const { pageStart } of lines) {
        if (pageStart?.config.numbering) return [new PageNumberAttachment(pageStart.sourceSpan)];
    }
    return [];
});
const barNumbers = new LineAttachmentFactory(collectBarNumbers);

class PageFunction extends ASTFunctionNode implements PageStart {
    static override def = {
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
        allowExtraArgs: false,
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
    private readonly sourceArgs: string[] = [];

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
        const [width, height, marginTop, marginBottom, marginLeft, marginRight] =
            [w, h, top, bottom, left, right].map(length => ctx.length2px(length));
        if (!Number.isFinite(height) || ![width, marginTop, marginBottom, marginLeft, marginRight].every(n => Number.isFinite(n) && n >= 0))
            throw new ErrorDiagnostic("E_INVALID_PAGE_CONFIG", "@page 的尺寸必须有限，边距不能为负", sourceSpan);
        const numberingFont = font || (numbering || barNumbering ? ctx.variables.font : "");
        this.config = Object.freeze({ width, height: height <= 0 ? Infinity : height, marginTop, marginBottom, marginLeft, marginRight, numbering, barNumbering, numberingFont, fillRatio });
        this.justify = justify;

        for (const [i, { name }] of PageFunction.def.args.entries()) {
            const argName = name.toLowerCase(), key = `page.${argName}`;
            const supplied = args.has(i) || args.has(argName);
            if (!supplied && ctx.variables[key] === undefined) continue;
            const value = values[i];
            if (supplied && !once) ctx.setVariable(key, value);
            const text = typeof value === "string" ? quoteSourceString(value)
                : typeof value === "object" ? `${decimal.format(value.value)}${value.unit}` : value;
            this.sourceArgs.push(`${name}=${text}`);
        }
    }

    override loweringEnter(ctx: LoweringContext) {
        if (this.config.numbering) ctx.deferFinalize(pageNumbers.register);
        if (this.config.barNumbering) ctx.deferFinalize(barNumbers.register);
        const node = new TemporalNodeBase();
        node.ast = this;
        node.mergeKey = -1;
        node.addon = { breakBefore: this };
        return [node];
    }

    override toString() {
        return `@page(${this.sourceArgs.join(", ")})`;
    }
}

export const PageNode: ASTFunctionClass = PageFunction;
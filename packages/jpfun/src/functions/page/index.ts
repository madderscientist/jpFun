import type { LoweringContext } from "../../lowering/loweringContext.js";
import { DEFAULT_PAGE_CONFIG } from "../../layout/page.js";
import type { LoweringResult } from "../../lowering/types.js";
import { BrNode } from "../br/index.js";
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

/** 页码字号，同时也是放得下页码所需的最小下边距 */
const PAGE_NUMBER_FONT_SIZE = 16;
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

class PageFunction extends ASTFunctionNode {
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
文档开头的 \`@page\` 开启首页，以后每次调用新开一页。未写的设置继承；\`once=true\` 仅覆盖新开的一页。行距由 \`@br\` 设置。`,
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
            { name: "once", description: "设置只对新开的一页有效，下次手动或自动分页时恢复", type: "boolean" as const, default: false },
        ] as const satisfies FunctionArgDef[],
    };

    private readonly patch: Partial<PageConfig> = {};
    private readonly currentFont: string;
    private readonly justify?: boolean;
    private readonly once?: boolean;

    constructor(
        sourceSpan: SourceSpan,
        args: FunctionArgs,
        ctx: ParserContext,
        parent: ASTNodeBase | null = null,
    ) {
        super(sourceSpan, parent);
        this.currentFont = ctx.variables.font;
        for (const [i, arg] of PageFunction.def.args.entries()) {
            const name = arg.name.toLowerCase();
            // 与普通函数相同的查找顺序，但缺省项留到按谱面顺序继承，而非用内置默认值填满。
            const raw = args.get(name) ?? args.get(i) ?? ctx.variables[`page.${name}`];
            if (raw === undefined) continue;
            if (arg.type === "length") {
                const value = ctx.length2px(raw);
                if (!Number.isFinite(value) || (arg.name !== "height" && value < 0))
                    throw new ErrorDiagnostic("E_INVALID_PAGE_CONFIG", "@page 的尺寸必须有限，边距不能为负", sourceSpan);
                switch (arg.name) {
                    case "width":  this.patch.width = value; break;
                    case "height": this.patch.height = value <= 0 ? Infinity : value; break;
                    case "top":    this.patch.marginTop = value; break;
                    case "bottom": this.patch.marginBottom = value; break;
                    case "left":   this.patch.marginLeft = value; break;
                    case "right":  this.patch.marginRight = value; break;
                }
            } else if (arg.type === "string") {
                if (arg.name === "font") this.patch.numberingFont = raw || this.currentFont;
                else this.patch[arg.name] = raw;
            } else if (arg.type === "number") this.patch[arg.name] = raw;
            else this[arg.name] = raw;
        }
    }

    override loweringEnter(ctx: LoweringContext) {
        ctx.deferFinalize(BrNode.loweringFinalize);
        ctx.deferFinalize(PageFunction.resolvePages);
        if (this.patch.barNumbering) ctx.deferFinalize(collectBarNumbers);
        const node = new TemporalNodeBase();
        node.ast = this;
        node.mergeKey = -1;
        node.addon = { breakBefore: "page" };
        return [node];
    }

    private static resolvePages(result: LoweringResult) {
        let base = DEFAULT_PAGE_CONFIG;
        let numbering: SourceSpan | undefined;
        for (const column of result.columns) {
            let config = base;
            let span: SourceSpan | undefined;
            let justify = true;
            for (const node of column) {
                if (!(node.ast instanceof PageFunction)) continue;
                const page = node.ast;
                const next = page.applyTo(config);
                if (!page.once) base = base === config ? next : page.applyTo(base);
                config = next;
                span = page.sourceSpan;
                justify &&= page.justify !== false;
            }
            if (!span) continue;
            for (const p of [config, base]) {
                if (p.marginLeft + p.marginRight >= p.width || p.marginTop + p.marginBottom >= p.height)
                    throw new ErrorDiagnostic("E_INVALID_PAGE_CONFIG", "@page 的边距没有留下可用的内容区域", span);
                if (p.numbering && p.marginBottom < PAGE_NUMBER_FONT_SIZE)
                    throw new ErrorDiagnostic("E_INVALID_PAGE_CONFIG", "@page 的 bottom 至少需要 {minBottom}px 才能放下页码", span, { minBottom: PAGE_NUMBER_FONT_SIZE });
            }
            result.pageStarts[column.layoutLine] = { config, continuation: base, justify };
            if (config.numbering || base.numbering) numbering ??= span;
        }

        if (numbering) result.attachments.push(new PageNumberAttachment(numbering));
    }

    private applyTo(base: PageConfig): PageConfig {
        const page = { ...base, ...this.patch };
        if (!page.numberingFont && (page.numbering || page.barNumbering)) page.numberingFont = this.currentFont;
        return page;
    }

    override toString() {
        const args = Object.entries(this.patch).map(([key, value]) => {
            if (typeof value === "string") return `${key === "numberingFont" ? "font" : key}=${quoteSourceString(value)}`;
            if (key === "fillRatio") return `${key}=${value}`;
            const name = key.startsWith("margin") ? key.slice(6).toLowerCase() : key;
            return `${name}=${Number.isFinite(value) ? value : 0}px`;
        });
        if (this.justify !== undefined) args.push(`justify=${this.justify}`);
        if (this.once !== undefined) args.push(`once=${this.once}`);
        return `@page(${args.join(", ")})`;
    }
}

export const PageNode: ASTFunctionClass = PageFunction;
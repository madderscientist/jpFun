import { type ASTFunctionClass, type FunctionDef, ASTFunctionNode, type ASTNodeBase, type FunctionArgs, type LengthValue, type ParserContext, type SourceSpan } from "../ASTtypes.js";
import { WarningDiagnostic } from "../../diagnostic.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringGroup } from "../../lowering/types.js";
import { adjustLayout, type Sides } from "../../layout/host.js";
import { isLayoutAttachment } from "../../layout/types.js";

export class AdjustNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["adjust", "adj"],
        description: "微调目标的绘制位置与排版占位",
        details: `\
~~~jpfun
@adjust(1, dx=2px, dy=-1px, dl=0.1em, dr=0.1em)
~~~

位置偏移在排版后应用，相邻对象保持原位；四边的尺寸增减在排版前应用，相邻对象随之让开，框也随之包住，目标自身的图形不变。作用域里的关系对象随作用域里的端点移动，端点都不在作用域里时平移关系对象本身。`,
        args: [
            {
                type: "content" as const,
                description: "要微调的内容或关系对象",
                default: null,
            },
            {
                name: "dx",
                description: "排版后的水平偏移，正值向右，不改变占位",
                type: "length" as const,
                default: { px: 0, em: 0 },
            },
            {
                name: "dy",
                description: "排版后的垂直偏移，正值向下，不改变占位",
                type: "length" as const,
                default: { px: 0, em: 0 },
            },
            {
                name: "dl",
                description: "增减左侧尺寸，正值向外，内缩不越过锚点",
                type: "length" as const,
                default: { px: 0, em: 0 },
            },
            {
                name: "dr",
                description: "增减右侧尺寸，正值向外，内缩不越过锚点",
                type: "length" as const,
                default: { px: 0, em: 0 },
            },
            {
                name: "dt",
                description: "增减上方尺寸，正值向外，内缩不越过视觉轴",
                type: "length" as const,
                default: { px: 0, em: 0 },
            },
            {
                name: "db",
                description: "增减下方尺寸，正值向外，内缩不越过视觉轴",
                type: "length" as const,
                default: { px: 0, em: 0 },
            },
        ],
    };

    target: ASTNodeBase;
    readonly dx: number;
    readonly dy: number;
    readonly resize: Sides;
    override get children() { return [this.target]; }

    /** 微调不创建时间事件，只给作用域内的可见对象与关系对象声明同一 scope 的微调 */
    override loweringEnter(ctx: LoweringContext) {
        const group: AdjustGroup = {
            found: false,
            onTemporal: node => {
                if (!node.visual) return;
                group.found = true;
                adjustLayout(node, { ...this.resize, x: this.dx, y: this.dy }, this);
            },
            onAttachment: attachment => {
                if (!isLayoutAttachment(attachment)) return;
                group.found = true;
                adjustLayout(attachment, { x: this.dx, y: this.dy }, this);
            },
        };
        ctx.beginLoweringGroup(this, group);
        return [];
    }

    override loweringExit(ctx: LoweringContext) {
        if (!ctx.endLoweringGroup<AdjustGroup>(this).found) {
            ctx.diagnostics.push(new WarningDiagnostic(
                "W_ADJUST_NO_TARGET",
                "@adjust 没有找到可调整的对象",
                this.sourceSpan,
            ));
        }
        return [];
    }

    constructor(sourceSpan: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        const [tgt, dx, dy, dl, dr, dt, db] = this.getArgValue(args, ctx) as [ASTNodeBase, ...LengthValue[]];
        tgt.parent = this;
        this.target = tgt;
        this.dx = ctx.length2px(dx);
        this.dy = ctx.length2px(dy);
        this.resize = { left: ctx.length2px(dl), right: ctx.length2px(dr), top: ctx.length2px(dt), bottom: ctx.length2px(db) };
    }

    override toString(source: string) {
        const { left, right, top, bottom } = this.resize;
        return `@adjust(${this.target.toString(source)}, dx=${this.dx}px, dy=${this.dy}px, dl=${left}px, dr=${right}px, dt=${top}px, db=${bottom}px)`;
    }
}

AdjustNode satisfies ASTFunctionClass;

/** loweringExit 据此判断这次微调是否落空 */
interface AdjustGroup extends LoweringGroup {
    found: boolean;
}


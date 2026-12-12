import { type ASTFunctionClass, type FunctionDef, ASTFunctionNode, type ASTNodeBase, type FunctionArgs, type ParserContext, type SourceSpan, type LengthValue } from "../ASTtypes.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringContent, LoweringGroup } from "../../lowering/types.js";
import type { TemporalNodeBase } from "../temporal.js";
import { ErrorDiagnostic } from "../../diagnostic.js";
import { layoutHorizontalRegion } from "../../layout/model.js";
import {
    isLayoutAttachment,
    type AttachmentLayoutContext,
    type HorizontalLineView,
    type LayoutAttachment,
    type LayoutHost,
    type LayoutPrepareContext,
    type LayoutRegion,
} from "../../layout/types.js";
import type { Track } from "../../lowering/track.js";
import type { Painter } from "../../render/types.js";

type BoxContent = LoweringContent & { nodes: TemporalNodeBase[] };

export class BoxNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["box"],
        description: "给目标结构或对象加外框",
        details: `\
~~~jpfun
@box({1 2 3}, padding=0.2em, stroke=0.08em)
~~~`,
        args: [
            {
                type: "content" as const,
                description: "需要加框的内容或结构",
                default: null,
            },
            {
                name: "padding",
                description: "内容到框线的内边距，负值向内收缩",
                type: "length" as const,
                default: { px: 0, em: 0 },
            },
            {
                name: "stroke",
                description: "框线宽度",
                type: "length" as const,
                default: { px: 1, em: 0 },
            },
            {
                name: "width",
                description: "约束内部排版的宽度，非正值表示随内容自动确定",
                type: "length" as const,
                default: { px: -1, em: 0 },
            },
        ],
    };

    target: ASTNodeBase;
    padding: number;
    stroke: number;
    width: number;
    override get children() { return [this.target]; }

    /**
     * box 不创建时间事件
      * 进入目标内容前只开始收集所有成员矩形的引用
     */
    override loweringEnter(ctx: LoweringContext) {
        const group: LoweringGroup & BoxContent = {
            nodes: [],
            attachments: [],
            onTemporal(node) { if (node.visual) group.nodes.push(node); },
            onAttachment(attachment) { group.attachments.push(attachment); },
        };
        ctx.beginLoweringGroup(this, group);
        return [];
    }

    /** 嵌套框按退出顺序由内向外注册 */
    override loweringExit(ctx: LoweringContext) {
        const content = ctx.endLoweringGroup<LoweringGroup & BoxContent>(this);
        ctx.addAttachment(new BoxLayoutAttachment(content, this));
        return [];
    }

    constructor(sourceSpan: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(sourceSpan, parent);
        const [tgt, pad, stroke, width] = this.getArgValue(args, ctx) as [ASTNodeBase, LengthValue, LengthValue, LengthValue];
        tgt.parent = this;
        this.target = tgt;
        this.padding = ctx.length2px(pad);
        this.stroke = Math.max(0, ctx.length2px(stroke));
        this.width = ctx.length2px(width);
    }

    override toString(source: string) {
        return `@box(${this.target.toString(source)}, padding=${this.padding}px, stroke=${this.stroke}px, width=${this.width}px)`;
    }
}

BoxNode satisfies ASTFunctionClass;

/** 定宽框求解后记下的左墙位置；不定宽时为 undefined */
interface BoxLayout {
    fixedStart?: LayoutHost;
    wallOffset: number;
}

class BoxLayoutAttachment implements LayoutAttachment {
    readonly kind = "box";
    layer = "background" as const;
    readonly reservedHost?: TemporalNodeBase;
    get sourceSpan() { return this.owner.sourceSpan; }
    /** 成员即端点，决定框属于哪个排版域 */
    get endPoints() { return this.content.nodes; }

    constructor(
        private readonly content: BoxContent,
        private readonly owner: BoxNode,
    ) {
        const [first] = content.nodes;
        if (!first) return;
        // 后测关系可能超出主体，只有已内含的嵌套框能提前预留完整空间：包装单主体的准备，在它上下留白
        if (content.nodes.length === 1 && content.attachments.every(attachment =>
            attachment instanceof BoxLayoutAttachment && attachment.reservedHost === first)) {
            this.reservedHost = first;
            const prepare = first.prepareLayout!;
            first.prepareLayout = (host, context) => {
                prepare.call(first, host, context);
                const space = { order: Infinity, height: Math.max(0, owner.padding + owner.stroke / 2) };
                host.decorations.push({ above: space, below: space });
            };
        }
        // 包装首成员的横向准备，在它占列的行里注册留白与定宽约束
        const prepareHorizontal = first.prepareHorizontal;
        first.prepareHorizontal = (host, line, context) => {
            prepareHorizontal?.call(first, host, line, context);
            if (line.columnOf(first) >= 0) this.prepareLine(line, context);
        };
    }

    /** 只在完整包含成员的视图注册；留白和定宽共用同一个由内向外执行的 hook */
    private prepareLine(line: HorizontalLineView, context: LayoutPrepareContext) {
        const members = this.content.nodes;
        let first = members[0];
        if (members.some(member => line.lineOf(member) !== line.index)) {
            throw new ErrorDiagnostic(
                "E_BOX_CROSS_LINE",
                "@box 的内容不能跨越谱面行",
                this.owner.sourceSpan,
            );
        }
        let last = first;

        for (const member of members) {
            const index = line.columnOf(member);
            if (index < 0) return;
            if (index < line.columnOf(first)) first = member;
            if (index > line.columnOf(last)) last = member;
        }
        const { width, padding, stroke } = this.owner;
        const boxes = new Set(members.map(member => context.hostOf(member).box));
        const state = context.scratch<BoxLayout>(this, () => ({ wallOffset: 0 }));
        line.registerHorizontalLayoutHook(first, last, ({
            columns, rows, start, end, X, fixed, solver,
        }) => {
            const edge = (index: number) => columns[index].filter(element => boxes.has(element.box as LayoutHost["box"]));
            const left = edge(start);
            const right = edge(end);
            if (width > 0) {
                const leftInset = Math.max(...left.map(element => element.WL));
                const rightInset = Math.max(...right.map(element => element.WR));
                const minWidth = leftInset + rightInset;
                if (width < minWidth - 1e-6) {
                    const fmt = (v: number) => Number(v.toPrecision(12));
                    throw new ErrorDiagnostic(
                        "E_BOX_WIDTH_TOO_SMALL",
                        "@box 的首末元素至少需要 {required}px 宽度，但指定宽度只有 {width}px",
                        this.owner.sourceSpan,
                        { required: fmt(minWidth), width: fmt(width) },
                    );
                }
                if (fixed[start - 1] || fixed[end]) {
                    throw new ErrorDiagnostic(
                        "E_BOX_CONSTRAINT_CROSSING",
                        "定宽 @box 可以嵌套，但不能部分交叉",
                        this.owner.sourceSpan,
                    );
                }
                const regionX = X.subarray(start, end + 1);
                if (start === end) {
                    const extra = (width - leftInset - rightInset) / 2;
                    for (const element of left) element.WL += extra;
                    for (const element of right) element.WR += extra;
                    regionX[0] = leftInset + extra;
                } else {
                    layoutHorizontalRegion(
                        columns.slice(start, end + 1),
                        rows,
                        regionX,
                        fixed.subarray(start, end),
                        width,
                        solver,
                        0,
                    );
                    const actualWidth = regionX[regionX.length - 1] - regionX[0] + leftInset + rightInset;
                    if (Math.abs(actualWidth - width) > 1e-6) {
                        throw new ErrorDiagnostic(
                            "E_BOX_CONSTRAINT_CONFLICT",
                            "多个 @box 为相同内容指定了不同宽度",
                            this.owner.sourceSpan,
                        );
                    }
                }
                state.fixedStart = context.hostOf(first);
                state.wallOffset = -regionX[0];
            }
            const inset = padding + stroke / 2;
            for (const element of left) element.WL += inset;
            for (const element of right) element.WR += inset;
        });
    }

    /**
     * box 必须等所有成员获得最终 x 和 y 后再求边界
     * stroke 以矩形边界为中心绘制，因此外接盒额外包含半个线宽
     */
    createGeometry(context: AttachmentLayoutContext) {
        const { padding, stroke } = this.owner;
        const rect = context.getContentBounds(this.content);
        if (!rect) {
            return { regions: [], paint() {} };
        }

        const inset = padding + stroke / 2;
        // 单主体已提前预留空间，范围框在最终测量时申报外围占用
        const { fixedStart, wallOffset } = context.scratch<BoxLayout>(this, () => ({ wallOffset: 0 }));
        const fixedX = fixedStart ? fixedStart.box.x + fixedStart.box.anchor + wallOffset : rect.x;
        const region = {
            x: fixedX - inset,
            y: rect.y - inset,
            w: (fixedStart ? this.owner.width : rect.w) + inset * 2,
            h: rect.h + inset * 2,
        };
        if (region.w < stroke || region.h < stroke) {
            throw new ErrorDiagnostic(
                "E_BOX_PADDING_TOO_SMALL",
                "@box 的负内边距使边框宽度或高度小于零",
                this.owner.sourceSpan,
            );
        }
        return {
            regions: [region],
            occupancy: this.reservedHost ? [] : this.occupancy(context, region),
            paint(painter: Painter) {
                const strokeInset = stroke / 2;
                painter.drawRect(
                    region.x + strokeInset,
                    region.y + strokeInset,
                    Math.max(0, region.w - stroke),
                    Math.max(0, region.h - stroke),
                    {
                        stroke: "#000",
                        strokeWidth: stroke,
                    },
                );
            },
        };
    }

    private occupancy(context: AttachmentLayoutContext, region: LayoutRegion): LayoutRegion[] {
        const owners = new Set<Track>();
        let line: number | undefined;
        const include = (index: number, track: Track) => {
            if (line !== undefined && line !== index) {
                throw new ErrorDiagnostic("E_BOX_CROSS_LINE", "@box 的内容不能跨越谱面行", this.owner.sourceSpan);
            }
            line = index;
            owners.add(track);
        };
        for (const node of this.content.nodes) include(context.lineOf(node), node.track);
        for (const attachment of this.content.attachments) {
            if (!isLayoutAttachment(attachment)) continue;
            const occupancy = context.getAttachmentOccupancy(attachment);
            if (!occupancy) continue;
            for (const point of attachment.endPoints ?? []) include(context.lineOf(point), point.track);
            for (const part of occupancy) {
                if (part.line !== undefined) include(part.line, part.track);
            }
        }
        if (line === undefined) return [];
        const index = line;
        const sorted = [...owners].sort((left, right) =>
            context.getVisualAxis(index, left) - context.getVisualAxis(index, right));
        // 整框只申报外围上下沿，不能把内部轨距重复计入每条轨道
        return [
            { ...region, h: 0, line: index, track: sorted[0] },
            { ...region, y: region.y + region.h, h: 0, line: index, track: sorted.at(-1)! },
        ];
    }
}
import { type ASTFunctionClass, type FunctionDef, ASTFunctionNode, type ASTNodeBase, type FunctionArgs, type ParserContext, type SourceSpan, type LengthValue } from "../ASTtypes.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { Track } from "../../lowering/track.js";
import type { LoweringContent, LoweringGroup } from "../../lowering/types.js";
import { ErrorDiagnostic } from "../../diagnostic.js";
import { getContentBounds, getEnclosingBounds, getLayoutBounds, reserveHost } from "../../layout/host.js";
import { inkOf, padSide, reserveSide, transferSide } from "../../layout/horizontal.js";
import { SNUG, separation } from "../../layout/model.js";
import type { TemporalNodeBase } from "../temporal.js";
import {
    isLayoutAttachment,
    type AttachmentLayoutContext,
    type LineView,
    type LayoutAttachment,
    type LayoutElement,
    type LayoutHost,
    type LayoutContext,
    type Rect,
} from "../../layout/types.js";
import type { Painter } from "../../render/types.js";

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
        const group: LoweringGroup & LoweringContent = {
            nodes: [],
            attachments: [],
            onTemporal(node) { if (node.visual) group.nodes.push(node); },
            onAttachment(attachment) { group.attachments.push(attachment); },
        };
        ctx.beginLoweringGroup(this, group);
        return [];
    }

    /** 嵌套框按退出顺序由内向外注册；track 是框写在哪条轨上，框里的分支都在它的子树里 */
    override loweringExit(ctx: LoweringContext, track: Track) {
        const content = ctx.endLoweringGroup<LoweringGroup & LoweringContent>(this);
        ctx.addAttachment(new BoxLayoutAttachment(content, this, track));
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

/**
 * 本轮框的记录：members 是成员，scope 是作用域内的附件，reach 是各成员预留时作用域内容（内容与作用域里先预留的关系报出的墨迹）伸出锚点左右的距离；
 * 定宽框求解后记下左墙位置，不定宽时 fixedStart 为 undefined；line 是首个有内容的谱面行
 */
interface BoxLayout {
    readonly members: ReadonlySet<object>;
    readonly scope: ReadonlySet<object>;
    readonly reach: Map<TemporalNodeBase, { left: number; right: number }>;
    fixedStart?: LayoutHost;
    wallOffset: number;
    line?: number;
}

class BoxLayoutAttachment implements LayoutAttachment {
    readonly kind = "box";
    layer = "background" as const;
    get sourceSpan() { return this.owner.sourceSpan; }
    /** 成员即端点，决定框属于哪个排版域 */
    get endPoints() { return this.content.nodes; }
    /** 框包住成员与作用域内的关系，在它们全部测完之后测量 */
    reads() { return [...this.content.nodes.filter(node => node.visual), ...this.content.attachments.filter(isLayoutAttachment)]; }

    constructor(
        private readonly content: LoweringContent,
        private readonly owner: BoxNode,
        private readonly track: Track,
    ) {}

    private layout(context: LayoutContext) {
        return context.scratch<BoxLayout>(this, () => ({ members: new Set(this.content.nodes), scope: new Set(this.content.attachments), reach: new Map(), wallOffset: 0 }));
    }

    /**
     * 框要包住的是成员的内容与作用域内报给成员的墨迹（含先预留的嵌套框），在复合体收走成员之前就已确定，记下供横排时留边。
     * 单主体的框上下沿此时已定，在内容之外留出内边距，报出框自身的墨迹供包住它的框容下；左右沿还要等横排时作用域里的附件记下墨迹（如歌词的标点），
     * 主体占列时由横排一次定下（报出的墨迹只有内容的横向范围），复合体自己排列、不占列的成员没有横排，这里按已知内容定下，复合体排成员时因此看得见它。
     * 多主体的框边都在横排时才定。内容没有墨迹时与绘制一样没有框
     */
    reserve(host: LayoutHost, context: LayoutContext, line?: LineView): Rect | undefined {
        const { box } = host;
        const state = this.layout(context);
        const bounds = getEnclosingBounds(host, state.scope);
        if (!bounds) return;
        const anchor = box.x + box.anchor, axis = box.y + box.visualAxis;
        const left = anchor - bounds.x, right = bounds.x + bounds.w - anchor;
        state.reach.set(host.node, { left, right });
        if (this.content.nodes.length !== 1) return;
        const { width, padding, stroke } = this.owner;
        const inset = padding + stroke / 2;
        const top = axis - bounds.y, bottom = bounds.y + bounds.h - axis;
        const vertical = Math.max(0, inset);
        if (line) {
            reserveHost(host, { top: top + vertical, bottom: bottom + vertical });
            return { x: box.anchor - left, y: box.visualAxis - top - inset, w: left + right, h: top + bottom + 2 * inset };
        }
        let extra = 0;
        if (width > 0) {
            this.checkWidth(left + right);
            extra = (width - left - right) / 2;
            state.fixedStart = host;
            state.wallOffset = -(left + extra);
        }
        reserveHost(host, { left: left + extra + inset, right: right + extra + inset, top: top + vertical, bottom: bottom + vertical });
        return { x: box.anchor - left - extra - inset, y: box.visualAxis - top - inset, w: left + right + 2 * (extra + inset), h: top + bottom + 2 * inset };
    }

    private crossLine(): never {
        throw new ErrorDiagnostic("E_BOX_CROSS_LINE", "@box 的内容不能跨越谱面行", this.owner.sourceSpan);
    }

    /**
     * 框只画在一个谱面行上，内容跨行时报错；作用域内的关系在另一行画出内容时，在测量那一行时报错
     * 在首成员占列的行里注册一个由内向外执行的 hook：框边按作用域内容伸到的地方（预留时记下的成员内容，与 hook 记下的作用域里附件的墨迹，
     * 如歌词、括线端头、内层框）留出内边距与定宽，框外的邻居与为别人让出的占用都不算。内容记在它真实的锚点上，各列按到首列的距离投影到首末锚点：
     * 已锁定的段取已解的距离，紧排的取物理距离，其余取自然距离，框内的段撑开时投影因此容得下。
     * 定宽框至少容下投影与其间的刚性距离（已锁定的段、紧排的物理距离与列间隔）；比自然宽度窄时压缩自由段，内容可能越出框线，框外的邻居照样让开
     */
    prepareHorizontal(lines: readonly LineView[], context: LayoutContext) {
        const members = this.content.nodes;
        if (new Set(members.filter(node => node.visual).map(context.lineOf)).size > 1) this.crossLine();
        // 没有成员的框只包住关系，不约束横排；成员都没有墨迹、作用域里也没有关系时与绘制一样没有框
        if (!members.length || !this.content.attachments.some(isLayoutAttachment) && members.every(node => {
            const { w, h } = getLayoutBounds(context.hostOf(node), true);
            return !(w > 0 || h > 0);
        })) return;
        let [first] = members;
        let last = first;
        const line = lines[context.lineOf(first)];
        if (!line || line.columnOf(first) < 0) return;
        for (const member of members) {
            const index = line.columnOf(member);
            if (index < 0) return;
            if (index < line.columnOf(first)) first = member;
            if (index > line.columnOf(last)) last = member;
        }
        const { width, padding, stroke } = this.owner;
        const across = members.some(member => member.track !== this.track);
        const state = this.layout(context);
        const member = (element: LayoutElement) => state.members.has(element.time);
        line.registerHorizontalLayoutHook([first, last], ({ columns, rows, lanes, start, end, X, fixed, gaps, solve, ink }) => {
            /** 作用域内容在一列一侧伸出锚点多远；成员没有墨迹时以它的锚点为界，这一列没有内容时为 -Infinity */
            const extent = (c: number, side: "L" | "R") => {
                let reach = -Infinity, anchored = false;
                for (const element of columns[c]) {
                    const own = state.reach.get(element.time as TemporalNodeBase);
                    anchored ||= member(element);
                    reach = Math.max(reach, (side === "L" ? own?.left : own?.right) ?? -Infinity, inkOf(element, side, state.scope));
                }
                return reach === -Infinity && anchored ? 0 : reach;
            };
            let left = -Infinity, right = -Infinity, distance = 0, rigid = 0, free = false;
            for (let c = start; ; c++) {
                left = Math.max(left, extent(c, "L") - distance);
                right = Math.max(right, extent(c, "R") + distance);
                if (c === end) break;
                const locked = fixed[c] === 1, snug = fixed[c] === SNUG;
                const hard = locked ? X[c + 1] - X[c] : gaps[c + 1] + (snug ? separation(columns[c], columns[c + 1], rows, false, lanes) : 0);
                rigid += hard;
                free ||= !locked && !snug;
                distance += locked || snug ? hard : gaps[c + 1] + separation(columns[c], columns[c + 1], rows, true, lanes);
            }
            right -= distance;
            let extra = 0, overL = -Infinity, overR = -Infinity;
            if (width > 0) {
                this.checkWidth(left + right + rigid);
                if (fixed[start - 1] === 1 || fixed[end] === 1) {
                    throw new ErrorDiagnostic(
                        "E_BOX_CONSTRAINT_CROSSING",
                        "定宽 @box 可以嵌套，但不能部分交叉",
                        this.owner.sourceSpan,
                    );
                }
                if (start === end) extra = (width - left - right) / 2;
                else {
                    // 区间求解按所有轨的首末占用贴墙，框只认作用域内容：首末锚点之间恰好留出 width 减去两侧内容；
                    // 区间里没有自由段时，紧排的段让给定宽
                    let outerL = 0, outerR = 0;
                    for (let r = 0; r < rows; r++) {
                        outerL = Math.max(outerL, columns[start][r].WL);
                        outerR = Math.max(outerR, columns[end][r].WR);
                    }
                    if (!free) for (let c = start; c < end; c++) if (fixed[c] === SNUG) fixed[c] = 0;
                    solve(width - left - right + outerL + outerR, 0);
                    if (Math.abs(X[end] - X[start] + left + right - width) > 1e-6) {
                        throw new ErrorDiagnostic(
                            "E_BOX_CONSTRAINT_CONFLICT",
                            "多个 @box 为相同内容指定了不同宽度",
                            this.owner.sourceSpan,
                        );
                    }
                    // 压缩后作用域内容可能越出框线：首末列的成员照样为它让出占用
                    for (let c = start; c <= end; c++) {
                        overL = Math.max(overL, extent(c, "L") - (X[c] - X[start]));
                        overR = Math.max(overR, extent(c, "R") - (X[end] - X[c]));
                    }
                }
                state.fixedStart = context.hostOf(first);
                state.wallOffset = -(left + extra);
            }
            const inset = padding + stroke / 2;
            const edgeL = left + extra + inset, edgeR = right + extra + inset;
            // 框线是首末列成员的墨迹：它们让出它，并在外面留出自己的弹性余量
            for (const element of columns[start]) if (member(element)) {
                padSide(element, "L", edgeL);
                reserveSide(element, "L", overL);
                ink(element, "L", edgeL);
            }
            for (const element of columns[end]) if (member(element)) {
                padSide(element, "R", edgeR);
                reserveSide(element, "R", overR);
                ink(element, "R", edgeR);
            }
            // 跨轨的框边是一道连续的墙：框所在子树的各轨在首末列都让出它，邻居不论在哪条轨上都被推开；这只是为框让出的占用
            if (across) for (let r = 0; r < rows; r++) {
                let track: Track | null = columns[start][r].time.track;
                while (track && track !== this.track) track = track.parent;
                if (!track) continue;
                reserveSide(columns[start][r], "L", edgeL);
                reserveSide(columns[end][r], "R", edgeR);
            }
            // 刚性列对外只报首末列：框内各列越出另一端的占用由首末列转记，框外的邻居照样让开
            if (width > 0) for (let r = 0; r < rows; r++) for (let c = start; c <= end; c++) {
                transferSide(columns[start][r], columns[c][r], "L", X[c] - X[start]);
                transferSide(columns[end][r], columns[c][r], "R", X[end] - X[c]);
            }
        });
    }    /** 定宽至少要容下内容伸向框内的范围与其间的刚性距离 */
    private checkWidth(minWidth: number) {
        const { width } = this.owner;
        if (width < minWidth - 1e-6) {
            const fmt = (v: number) => Number(v.toPrecision(12));
            throw new ErrorDiagnostic(
                "E_BOX_WIDTH_TOO_SMALL",
                "@box 的首末元素至少需要 {required}px 宽度，但指定宽度只有 {width}px",
                this.owner.sourceSpan,
                { required: fmt(minWidth), width: fmt(width) },
            );
        }
    }
    /**
     * box 必须等所有成员获得最终 x 和 y 后再求边界
     * stroke 以矩形边界为中心绘制，因此外接盒额外包含半个线宽
     */
    createGeometry(context: AttachmentLayoutContext) {
        const { padding, stroke } = this.owner;
        const rect = getContentBounds(context, this.content);
        if (!rect) return { regions: [], paint() {} };
        const state = this.layout(context);
        // 各行按行号先后测量
        if ((state.line ??= context.line) !== context.line) this.crossLine();

        const inset = padding + stroke / 2;
        const { fixedStart, wallOffset } = state;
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
}

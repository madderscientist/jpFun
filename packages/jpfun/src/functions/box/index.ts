import { type ASTFunctionClass, type FunctionDef, ASTFunctionNode, type ASTNodeBase, type FunctionArgs, type ParserContext, type SourceSpan, type LengthValue } from "../ASTtypes.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { Track } from "../../lowering/track.js";
import type { LoweringContent, LoweringGroup } from "../../lowering/types.js";
import { ErrorDiagnostic } from "../../diagnostic.js";
import { contentReads, getContentBounds, getEnclosingBounds, getLayoutBounds, reserveHost } from "../../layout/host.js";
import { inkOf, padSide, painterOn, reserveTree } from "../../layout/horizontal.js";
import { reserveSide, SNUG } from "../../layout/model.js";

import {
    type AttachmentLayoutContext,
    type HorizontalLayoutHookContext,
    type LineView,
    type LayoutAttachment,
    type LayoutElement,
    type LayoutHost,
    type LayoutContext,
    type Rect,
} from "../../layout/types.js";
import type { Painter } from "../../render/types.js";

/** 没有内容的一侧以锚点为界 */
const anchored = (extent: number) => extent === -Infinity ? 0 : extent;

/**
 * 定宽框让作用域内容留在框里：内列墨迹到首末锚点的自然距离下界（extent 见框的 hook），一次换算成各自由段最少的自然加宽。
 * 自由段把列分成刚性组，组相对此刻自然布局的累计加长 E 单调不减，首组为 0、末组为总加长 A：
 * 左墙要求 E ≥ L(c) − left − D(c)，右墙要求 A − E ≥ R(c) − right − (D − D(c))，D 是到首列的自然距离。
 * 首组向左、末组向右的内容已由框线包住（left、right 取首末刚性组的内容）。A 取满足全部要求的最小值，再按自由段的自然距离分摊、夹在各组的上下界之间。
 * 只加自然距离：压缩时先于占用让步
 */
function contain(
    { start, end, fixed, distance, widen }: HorizontalLayoutHookContext,
    extent: (c: number, side: "L" | "R") => number,
    left: number,
    right: number,
) {
    /** 各组的左墙下界（前缀最大），组首之前各自由段的累计自然距离；各组的右墙要求（加上到首列的距离、组内最大） */
    const lower = [0], weight = [0], upper: number[] = [], segments: number[] = [];
    let d = 0, reach = -Infinity;
    for (let c = start; ; c++) {
        const g = lower.length - 1;
        if (g) lower[g] = Math.max(lower[g], extent(c, "L") - left - d);
        reach = Math.max(reach, extent(c, "R") - right + d);
        if (c === end) break;
        const step = distance(c, true);
        if (!fixed[c]) {
            upper.push(reach);
            reach = -Infinity;
            segments.push(c);
            lower.push(lower[g]);
            weight.push(weight[g] + step);
        }
        d += step;
    }
    const m = segments.length;
    // 组 g 之后的右墙要求，末组的不算
    const after = new Float64Array(m + 1);
    for (let g = m - 1; g >= 0; g--) after[g] = Math.max(after[g + 1], upper[g] - d);
    let total = 0;
    for (let g = 0; g <= m; g++) total = Math.max(total, lower[g] + after[g]);
    if (total <= 0) return;
    for (let g = 1, prev = 0; g <= m; g++) {
        const share = total * (weight[m] > 0 ? weight[g] / weight[m] : g / m);
        const next = Math.min(total - after[g], Math.max(lower[g], share));
        const c = segments[g - 1];
        if (next > prev) widen(c, 0, distance(c, true) + next - prev);
        prev = next;
    }
}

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
 * 本轮框的记录：scope 是作用域内的附件；reach 的键是成员，值是它预留时作用域内容（内容与作用域里先预留的关系报出的墨迹）伸出锚点左右的距离，没有内容时为 undefined；
 * 定宽框求解后记下左墙位置，不定宽时 fixedStart 为 undefined；line 是首个有内容的谱面行
 */
interface BoxLayout {
    readonly scope: ReadonlySet<object>;
    readonly reach: Map<object, { left: number; right: number } | undefined>;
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
    reads() { return contentReads(this.content); }

    constructor(
        private readonly content: LoweringContent,
        private readonly owner: BoxNode,
        private readonly track: Track,
    ) {}

    private layout(context: LayoutContext) {
        return context.scratch<BoxLayout>(this, () => ({ scope: new Set(this.content.attachments), reach: new Map(this.content.nodes.map(node => [node, undefined])), wallOffset: 0 }));
    }

    /**
     * 框要包住的是成员的内容与作用域内报给成员的墨迹（含先预留的嵌套框），在复合体收走成员之前就已确定，记下供横排时留边。
     * 单主体的框上下沿此时已定，在内容之外留出内边距，报出框自身的墨迹供包住它的框容下；左右沿还要等横排时作用域里的附件记下墨迹（如歌词的标点），
     * 主体占列时由横排一次定下（报出的墨迹只有内容的横向范围），复合体自己排列、不占列的成员没有横排，这里按已知内容定下，复合体排成员时因此看得见它。
     * 多主体的框边都在横排时才定。内容没有墨迹时与绘制一样没有框
     */
    reserve(host: LayoutHost, context: LayoutContext, inColumn: boolean): Rect | undefined {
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
        if (inColumn) {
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
     * 如歌词、括线端头、内层框）留出内边距与定宽，框外的邻居与为别人让出的占用都不算。内容记在它真实的锚点上：
     * - 自适应的框只包住内容、不改变框内的间距：各列按到首列的距离（distance，自然距离）投影到首末锚点留出框线，框内的段撑开时投影因此容得下；
     *   框线随内容伸缩，墨迹因此逐列记在内容伸得最远的元素上，包住它的框在任何间距下都能按锚点距离重新投影；
     * - 定宽的框决定框内的间距：框线贴着首末刚性组（随首末列整体移动的列）的内容，其余各列越出它们的部分是该列到首末锚点的自然距离下界，
     *   一次换算成各自由段最少的段距（contain），压缩时先于音符让步，首末锚点之间恰好留出其余的宽度。
     *   至少容下首末刚性组的内容与其间的刚性距离（已锁定的段、紧排的距离与列间隔）；比内容窄时与其余间距一起压缩，越出框线的内容由首末列让出，框外的邻居照样让开；
     *   间距已全部定下（单列，或整段由内层锁定）时框线在两侧均分余量
     */
    prepareHorizontal(lines: readonly LineView[], context: LayoutContext) {
        const nodes = this.content.nodes;
        if (new Set(nodes.filter(node => node.visual).map(context.lineOf)).size > 1) this.crossLine();
        // 没有占列的成员（复合体自己排列的、记谱法不给主体的）时框只包住关系，不约束横排
        const line = nodes.length ? lines[context.lineOf(nodes[0])] : undefined;
        const members = line ? nodes.filter(node => line.columnOf(node) >= 0) : [];
        if (!line || !members.length) return;
        // 成员都没有墨迹、作用域里也没有关系画在这一行时，与绘制一样没有框；内层的框只包住这里的一部分内容，不另算
        if (members.every(node => {
            const { w, h } = getLayoutBounds(context.hostOf(node), true);
            return !(w > 0 || h > 0);
        }) && this.content.attachments.every(attachment => {
            const painter = painterOn(line, attachment);
            return !painter || painter instanceof BoxLayoutAttachment;
        })) return;
        let [first] = members;
        let last = first;
        for (const member of members) {
            const index = line.columnOf(member);
            if (index < line.columnOf(first)) first = member;
            if (index > line.columnOf(last)) last = member;
        }
        const { width, padding, stroke } = this.owner;
        const across = members.some(member => member.track !== this.track);
        const state = this.layout(context);
        const member = (element: LayoutElement) => state.reach.has(element.time);
        const inset = padding + stroke / 2;
        line.registerHorizontalLayoutHook([first, last], input => {
            const { columns, rows, start, end, X, fixed, gaps, distance, solve, ink } = input;
            /** 伸得最远的作用域内容所在的元素，由 extent 写入 */
            let origin: LayoutElement | undefined;
            /** 作用域内容在一列一侧伸出锚点多远，这一列没有内容时为 -Infinity */
            const extent = (c: number, side: "L" | "R") => {
                let reach = -Infinity;
                origin = undefined;
                for (const element of columns[c]) {
                    const own = state.reach.get(element.time);
                    const at = Math.max((side === "L" ? own?.left : own?.right) ?? -Infinity, inkOf(element, side, state.scope));
                    if (at > reach) {
                        reach = at;
                        origin = element;
                    }
                }
                return reach;
            };
            /** 首（末）刚性组的作用域内容伸出首（末）锚点多远：组内各列只随它整体移动，首（末）列没有内容时以锚点为界 */
            const wall = (side: "L" | "R") => {
                const step = side === "L" ? 1 : -1;
                let c = side === "L" ? start : end, d = 0, reach = anchored(extent(c, side));
                for (let seg = side === "L" ? c : c - 1; seg >= start && seg < end && fixed[seg]; seg += step) {
                    d += distance(seg);
                    c += step;
                    reach = Math.max(reach, extent(c, side) - d);
                }
                return reach;
            };
            let left: number, right: number, extra = 0, overL = -Infinity, overR = -Infinity;
            if (width > 0) {
                let rigid = 0, free = false;
                for (let c = start; c < end; c++) {
                    rigid += fixed[c] ? distance(c) : gaps[c + 1];
                    free ||= !fixed[c];
                }
                // 区间里没有自由段时，紧排的段让给定宽，判宽仍计入释放前的紧排实距；框线贴着首末刚性组的内容
                if (!free) for (let c = start; c < end; c++) if (fixed[c] === SNUG) fixed[c] = 0;
                left = wall("L");
                right = wall("R");
                this.checkWidth(left + right + rigid);
                if (fixed[start - 1] === 1 || fixed[end] === 1) {
                    throw new ErrorDiagnostic(
                        "E_BOX_CONSTRAINT_CROSSING",
                        "定宽 @box 可以嵌套，但不能部分交叉",
                        this.owner.sourceSpan,
                    );
                }
                let locked = true;
                for (let c = start; c < end; c++) locked &&= fixed[c] === 1;
                // 间距都已定下（单列，或整段由内层锁定）时框线在两侧均分余量
                if (locked) extra = (width - left - right - rigid) / 2;
                else {
                    contain(input, extent, left, right);
                    // 区间求解按所有轨的首末占用贴墙，框只认作用域内容：首末锚点之间恰好留出 width 减去两侧内容
                    let outerL = 0, outerR = 0;
                    for (let r = 0; r < rows; r++) {
                        outerL = Math.max(outerL, columns[start][r].WL);
                        outerR = Math.max(outerR, columns[end][r].WR);
                    }
                    solve(width - left - right + outerL + outerR, 0);
                    // 压缩后作用域内容可能越出框线：首末列的成员照样为它让出占用
                    for (let c = start; c <= end; c++) {
                        overL = Math.max(overL, extent(c, "L") - (X[c] - X[start]));
                        overR = Math.max(overR, extent(c, "R") - (X[end] - X[c]));
                    }
                }
                state.fixedStart = context.hostOf(first);
                state.wallOffset = -(left + extra);
            } else {
                // 自适应：按到首列的自然距离投影到首末锚点，框内的段撑开时投影因此容得下；框线逐列记为内容所在元素的墨迹。
                // 只有没有墨迹的成员的列不投影，一侧都没有内容时以首末锚点为界
                left = right = -Infinity;
                for (let c = start, d = 0; ; c++) {
                    const l = extent(c, "L");
                    if (origin) ink(origin, "L", l + inset);
                    const r = extent(c, "R");
                    if (origin) ink(origin, "R", r + inset);
                    left = Math.max(left, l - d);
                    right = Math.max(right, r + d);
                    if (c === end) {
                        right -= d;
                        break;
                    }
                    d += distance(c, true);
                }
                left = anchored(left);
                right = anchored(right);
            }
            const edgeL = left + extra + inset, edgeR = right + extra + inset;
            // 首末列的成员让出框线，并在外面留出自己的弹性余量；定宽的框线到首末锚点的距离不变，是它们的墨迹
            for (const element of columns[start]) if (member(element)) {
                padSide(element, "L", edgeL);
                reserveSide(element, "L", overL);
                if (width > 0) ink(element, "L", edgeL);
            }
            for (const element of columns[end]) if (member(element)) {
                padSide(element, "R", edgeR);
                reserveSide(element, "R", overR);
                if (width > 0) ink(element, "R", edgeR);
            }
            // 跨轨的框边是一道连续的墙：框所在子树的各轨在首末列都让出它与越出它的内容，邻居不论在哪条轨上都被推开
            if (across) {
                reserveTree(columns[start], this.track, "L", Math.max(edgeL, overL));
                reserveTree(columns[end], this.track, "R", Math.max(edgeR, overR));
            }
        }, width > 0);
    }

    /** 定宽至少要容下首末刚性组的内容与其间的刚性距离 */
    private checkWidth(minWidth: number) {
        const { width } = this.owner;
        if (width < minWidth - 1e-6) {
            const fmt = (v: number) => Number(v.toPrecision(12));
            throw new ErrorDiagnostic(
                "E_BOX_WIDTH_TOO_SMALL",
                "@box 的内容与其间的刚性间距至少需要 {required}px 宽度，但指定宽度只有 {width}px",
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

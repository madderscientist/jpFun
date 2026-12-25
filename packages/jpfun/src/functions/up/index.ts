import { type FunctionDef, type ASTNodeBase, type FunctionArgs, type SourceSpan, ASTFunctionNode, type ASTFunctionClass, type LengthValue } from "../ASTtypes.js";
import type { ParserContext } from "../../parser/parserContext.js";
import type { GrammarNode, GrammarSugarNode } from "../../parser/grammarType.js";
import { ErrorDiagnostic } from "../../diagnostic.js";
import { MERGE_KEY_DEFAULT, MERGE_KEY_INSERTION, TemporalNodeBase, type NoteSource, type TimeState } from "../temporal.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { LoweringAttachment } from "../../lowering/types.js";
import { Fraction } from "../../fraction.js";
import type { Track } from "../../lowering/track.js";
import { composeHost, getLayoutBounds, liftHost, relationEndpoints } from "../../layout/host.js";
import type { LineView, LayoutContext, LayoutHost, LayoutPrepareContext } from "../../layout/types.js";
import type { Painter } from "../../render/types.js";
import { paintVisual } from "../../render/paint.js";
import type { PlaybackEmitter } from "../../playback/types.js";

/*
 * up/down 将同轨的多行内容折叠为一个事件，首行决定基线和横向占位
 * 每个位置参数占一行，行内从左到右紧排，至多一个元素有时值
 * 每行选出 main 用于对齐，再从各行的 main 中选出 rhythm，提供整体时值、节奏修饰和合列键
 * 两次都取首个有时值的元素，若无则取首项
 */

type FoldSide = "above" | "below";

function hasDuration(node: TemporalNodeBase) {
    return !node.T.isZero() || node.mergeKey === MERGE_KEY_INSERTION;
}

interface FoldRow {
    readonly items: readonly TemporalNodeBase[];
    readonly main: TemporalNodeBase;
}

const FOLD_ARGS = [{
    name: "gap",
    namedOnly: true,
    type: "length" as const,
    default: { px: 0, em: 0.12 },
    description: "相邻两行之间的垂直间距",
}];

function formatStack(
    fn: "up" | "down",
    host: string,
    members: readonly ASTNodeBase[],
    gaps: readonly number[],
    source: string,
): string {
    let result = host;
    for (let start = 0; start < members.length;) {
        const gap = gaps[start];
        let end = start + 1;
        while (end < members.length && gaps[end] === gap) end++;
        const items = members.slice(start, end).map(item => item.toString(source));
        result = `@${fn}(${[result, ...items, `gap=${gap}px`].join(", ")})`;
        start = end;
    } return result;
}

/** `^` 和 `_` 共用宿主 contents[0]，contents 的其余行向上，belows 向下 */
export class FoldNode extends ASTFunctionNode {
    declare static readonly side: FoldSide;

    contents: ASTNodeBase[] = [];
    belows: ASTNodeBase[] = [];
    aboveGaps: number[] = [];
    belowGaps: number[] = [];
    size: number;
    gap: number;

    /** 静态而不是实例字段：子类的字段初始化器晚于基类构造器，构造期读不到 */
    private get side(): FoldSide { return (this.constructor as typeof FoldNode).side; }

    override get children(): ASTNodeBase[] {
        return this.belows.length ? [...this.contents, ...this.belows] : this.contents;
    }
    override timeFlowModel() { return null; }

    constructor(span: SourceSpan, args: FunctionArgs, ctx: ParserContext, parent: ASTNodeBase | null = null) {
        super(span, parent);
        this.size = ctx.variables.fontsize;
        const [gap] = this.getArgValue(args, ctx) as [LengthValue];
        this.gap = ctx.length2px(gap);
        if (!Number.isFinite(this.gap) || this.gap < 0) {
            throw new ErrorDiagnostic("E_INVALID_FOLD_GAP", "@{fn} 的 gap 必须是非负有限长度", span, { fn: this.callName });
        }
        for (const [key, value] of args) {
            if (typeof key === "number") this.addContent(value as ASTNodeBase, this.side, ctx);
        }
    }

    /** 至少有一个成员能承载标签时，折叠体本身才能作为整体被标注 */
    override labelable() {
        return this.children.some(ASTFunctionNode.findLabelable) ? this : null;
    }

    /** 遇到另一个折叠体就展平到自己身上；返回 this 只是为了链式写法 */
    addContent(node: ASTNodeBase, side: FoldSide, ctx: ParserContext, gap: number = this.gap): FoldNode {
        if (this.contents.length === 0) side = "above"; // 还没有宿主，来者即宿主
        if (node instanceof FoldNode) return this.flatten(node, side, ctx, gap, true, false);
        if (side === "above") {
            if (this.contents.length > 0) this.aboveGaps.push(gap);
            this.contents.push(node);
        } else {
            this.belowGaps.push(gap);
            this.belows.push(node);
        }
        node.parent = this;
        this.growSpan(node.sourceSpan);
        return this;
    }

    growSpan(s: SourceSpan) {
        this.sourceSpan.start = Math.min(this.sourceSpan.start, s.start);
        this.sourceSpan.end = Math.max(this.sourceSpan.end, s.end);
    }

    /** 每行独立展开，复合成员只按它对外提供的事件计数 */
    override loweringEnter(ctx: LoweringContext, track: Track) {
        const rows: FoldRow[] = [];
        // 横向只给宿主留宽，其余成员只交出与此前内容相连的关系
        const expose = (attachment: LoweringAttachment) => {
            const previous = rows.at(-1)?.items.at(-1);
            const ends = relationEndpoints(attachment);
            if (!previous || ends?.some(node => node.order <= previous.order)) return ends;
        };
        for (const content of this.children) {
            // 成员不是外层分组的成员，且各成员彼此隔离（避免 {(1} ^ {2)} 跨成员配对）
            const columns = ctx.isolateFromLoweringGroups(() => ctx.trackedEvents(content, new Fraction(), track), expose);
            const items = columns.length === 1 ? columns[0] : columns.flat();
            if (!items.length || items.some(node => !node.visual || node.track !== track || node.addon?.breakBefore)) {
                throw new ErrorDiagnostic(
                    "E_UP_INVALID_CHILD",
                    "@{fn} 的每行须包含同轨的可见元素，且不能换行或换页",
                    content.sourceSpan,
                    { fn: this.callName },
                );
            }
            rows.push({ items, main: items.find(hasDuration) ?? items[0] });
        }
        return [new FoldTemporal(this, rows)];
    }

    /** 混写方向时输出等价的嵌套形式，hover 的替换按钮才能生成合法代码 */
    override toString(source: string) {
        if (this.contents.length <= 1 && this.belows.length === 0) {
            return `@${this.callName}(${[...this.contents.map(c => c.toString(source)), `gap=${this.gap}px`].join(", ")})`;
        }
        const up = formatStack("up", this.contents[0].toString(source), this.contents.slice(1), this.aboveGaps, source);
        return formatStack("down", up, this.belows, this.belowGaps, source);
    }

    /**
     * 把另一个折叠容器并进自己：**接收者存活**，参数被掏空
     *
     * 跨度靠前的一方提供宿主，靠后的一方交出宿主、按连接算符的方向入列，其余成员各自
     * 保留方向。这条规则让 `1^2_3^4_5` 像 LaTeX 上下标那样全部绑到同一个宿主。
     *
     * 被掏空的一方必须撤销候选登记：空壳已不在 AST 里，留在表中会让 @tie() 取到孤儿端点。
     */
    private flatten(
        drop: FoldNode,
        side: FoldSide,
        ctx: ParserContext,
        gap: number = this.gap,
        registered = true,
        dropFirst = false,
    ): FoldNode {
        // 前后次序由调用方显式给出，避免宏展开或参数重排下被源码 span 误判
        const front: FoldNode = dropFirst ? drop : this;
        const back: FoldNode = dropFirst ? this : drop;
        const [backHost, ...backAbove] = back.contents;
        const hasHost = front.contents.length > 0;
        const demoted = backHost ? [backHost] : [];
        const demotedGap = hasHost && backHost ? [gap] : [];
        const above = !hasHost || side === "above";
        this.contents = [...front.contents, ...(above ? demoted : []), ...backAbove];
        this.belows = [...front.belows, ...(!above ? demoted : []), ...back.belows];
        this.aboveGaps = [...front.aboveGaps, ...(above ? demotedGap : []), ...back.aboveGaps];
        this.belowGaps = [...front.belowGaps, ...(!above ? demotedGap : []), ...back.belowGaps];
        for (const c of this.children) c.parent = this;
        this.growSpan(drop.sourceSpan);
        drop.contents.length = drop.belows.length = drop.aboveGaps.length = drop.belowGaps.length = 0;
        if (!registered) return this;   // 语法糖新建的左包装从未入表；合成在本层末尾，整表扫描会让平放和弦变成平方级
        const stale = ctx.labelableNodes.lastIndexOf(drop);
        if (stale >= 0) ctx.labelableNodes.splice(stale, 1);
        return this;
    }

    /** `^` / `_` 共用的关系去糖；sugar 的 data 是发出它的子类，方向和构造都从它取 */
    protected static deSugarRelation(ctx: ParserContext, nodes: (GrammarNode | number)[], at: number) {
        const n = nodes[at++] as GrammarSugarNode;
        const cls: typeof FoldNode = n.data;
        const label = cls.side === "above" ? "@up" : "@down";
        const leftNode = ctx.takeLeftOperand();
        if (!leftNode) throw new ErrorDiagnostic(
            "E_FOLD_NO_TARGET",
            "{fn} 语法糖错误：左边没有找到可叠加的目标",
            n.span, { fn: label }
        );
        const wrapper = new cls({ ...n.span }, new Map(), ctx);
        const host = leftNode instanceof FoldNode
            ? leftNode
            : wrapper.addContent(leftNode, "above", ctx);
        ctx.deferRightOperand(right => {
            if (!right) throw new ErrorDiagnostic(
                "E_FOLD_NO_TARGET",
                "{fn} 语法糖错误：右边没有找到可叠加的目标",
                n.span, { fn: label }
            );
            // 右操作数可能已被 @tie() 等按引用取走（它就在本层剩余部分里，先于合成解析），
            // 而新建的左包装无人引用，所以合并时让右边存活；接收者就是存活的那一方
            const merged = right instanceof FoldNode
                ? right.flatten(host, cls.side, ctx, wrapper.gap, host !== wrapper, true)
                : host.addContent(right, cls.side, ctx, wrapper.gap);
            // 语法糖不走 pushNode，这里补登记；null 同样入表，和显式调用一样成为边界
            ctx.labelableNodes.push(merged.labelable());
            return merged;
        });
        return at;
    }
}

export class UpNode extends FoldNode {
    static override readonly side = "above" as const;

    static override def: FunctionDef = {
        name: ["up"],
        description: "把同一时间位置的可见对象向上堆叠",
        details: `\
~~~jpfun
@up(1, 3, 5, gap=0.12em)
1 ^ { @tempo(42) " 向往 期待地" }
~~~

每个参数占一行，首行为宿主，其余依次叠在上方。行内从左到右紧排，最多一个元素有时值，按它对齐，全为零时长时按首项对齐。整体跟随首个有时值的成员计时和合列，全为零时长时跟随宿主合列。仅命名参数 \`gap\` 指定行间距。

**简写**：\`1 ^ 3 ^ 5\`。复杂内容可用 \`{...}\` 包裹；需要独立节奏的并行分支时，使用 \`&\` / \`@stack\`。`,
        extraArgs: "content" as const,
        args: FOLD_ARGS,
    };

    static override deSugarAtom(source: string, start: number, _end: number) {
        if (source[start] !== "^") return null;
        const node: GrammarSugarNode = { kind: "sugar", data: UpNode, span: { start, end: start + 1 }, relation: FoldNode.deSugarRelation };
        return { next: start + 1, node };
    }
}

export class DownNode extends FoldNode {
    static override readonly side = "below" as const;

    static override def: FunctionDef = {
        name: ["down"],
        description: "把同一时间位置的可见对象向下堆叠",
        details: `\
~~~jpfun
@down(1, $p, gap=0.12em)
~~~
首行为宿主，其余依次叠在下方，行内紧排及对齐规则同 \`@up\`，如 \`1 _ { $p " 轻柔地" }\`。仅命名参数 \`gap\` 指定行间距。

**简写**：\`1 _ $p\`。与 \`^\` 混写时共用同一宿主：\`1^2_3\` 将 \`2\` 放在 \`1\` 上方、\`3\` 放在下方。`,
        extraArgs: "content" as const,
        args: FOLD_ARGS,
    };

    static override deSugarAtom(source: string, start: number, _end: number) {
        if (source[start] !== "_") return null;
        const node: GrammarSugarNode = { kind: "sugar", data: DownNode, span: { start, end: start + 1 }, relation: FoldNode.deSugarRelation };
        return { next: start + 1, node };
    }
}

UpNode satisfies ASTFunctionClass;
DownNode satisfies ASTFunctionClass;

export class FoldTemporal extends TemporalNodeBase implements NoteSource {
    /** 按书写顺序每行取一个代表，琶音等按行计数 */
    readonly members: readonly TemporalNodeBase[];
    /** 首个占时值的成员，全为零时长时取宿主 */
    readonly rhythm?: TemporalNodeBase;
    /** 固化、播放和记谱共用同一访问顺序 */
    readonly timeOrder: readonly TemporalNodeBase[];

    constructor(override ast: FoldNode, readonly rows: readonly FoldRow[]) {
        super();
        this.members = rows.map(row => row.main);
        this.rhythm = this.members.find(hasDuration) ?? this.members[0];
        this.mergeKey = this.rhythm?.mergeKey ?? MERGE_KEY_DEFAULT;
        if (this.rhythm) this.T.copyFrom(this.rhythm.T);
        if (this.rhythm?.addon) this.addon = { ...this.rhythm.addon };

        // 两侧由外向内，行内从左到右。附属记号先于音符，纯记号宿主行最后生效
        const marks: TemporalNodeBase[] = [];
        const tail: TemporalNodeBase[] = [];
        for (let i = rows.length - 1; i >= 0; i--) {
            const { items, main } = rows[i];
            const hostMarks = i === 0 && !hasDuration(main);
            for (const member of items) {
                member.addon = undefined;
                member.foldedInto = this;
                if (hostMarks || hasDuration(member)) tail.push(member);
                else marks.push(member);
            }
        }
        this.timeOrder = marks.concat(tail);
    }

    mainMembers() { return this.members; }

    /** 从下到上每行取一个代表，保留无声行的位置 */
    membersBottomToTop(): TemporalNodeBase[] {
        const split = this.ast.contents.length;
        return [...this.members.slice(split).reverse(), ...this.members.slice(0, split)];
    }

    override onTimeState(state: TimeState) {
        let offset: Fraction | void = undefined;
        for (const member of this.timeOrder) {
            if (!member.T.isZero() && !this.T.isZero()) member.T.copyFrom(this.T);
            const insertion = state.visit(member);
            if (member === this.rhythm) offset = insertion;
        }
        // 整休在 visit 时才确定时值，按实际结果校验每行并统一时值
        if (this.rhythm && !this.rhythm.T.isZero()) this.T.copyFrom(this.rhythm.T);
        for (const { items } of this.rows) {
            let timed = false;
            for (const member of items) {
                if (member.T.isZero()) continue;
                if (timed) throw new ErrorDiagnostic("E_UP_INVALID_CHILD", "堆叠的每行至多有一个元素占时值", member.ast.sourceSpan);
                timed = true;
                if (!this.T.isZero()) member.T.copyFrom(this.T);
            }
        }
        return offset;
    }

    override emitPlayback(emitter: PlaybackEmitter) {
        for (const member of this.timeOrder) emitter.play(member);
    }

    override prepareHorizontal(_host: LayoutHost, line: LineView, context: LayoutContext) {
        if (!this.rhythm) return;
        const rhythm = context.hostOf(this.rhythm);
        rhythm.painter.prepareHorizontal?.(rhythm, line, context);
    }

    /** 在已有上下沿外叠放成员，返回其占用上沿；五线谱把符头并入谱身后仍按原下标取间距 */
    memberTop(index: number, height: number, top: number, bottom: number) {
        const { contents, aboveGaps, belowGaps } = this.ast;
        if (index < contents.length) {
            const gap = index === 0 ? 0 : aboveGaps[index - 1] * this.track.scale;
            return top - (gap + height);
        }
        return bottom + belowGaps[index - contents.length] * this.track.scale;
    }

    /** 单项直接用原主体，多项紧排成一块，沿用代表元素的锚点和端口 */
    layoutRow(items: readonly TemporalNodeBase[], context: LayoutPrepareContext, main = items[0]) {
        if (items.length === 1) {
            const host = context.hostOf(main);
            context.prepareHost(host);
            return host;
        }
        const block = context.layoutSubdomain(this, items.map(item => [context.hostOf(item)]), this.track, []);
        const cell = block.members![items.indexOf(main)];
        block.box.anchor = cell.x + cell.host.box.anchor;
        liftHost(block, cell.host, cell);
        return block;
    }

    /** 首行决定基线和横向占位，其余行沿首行锚点向上或向下叠放 */
    override prepareLayout(host: LayoutHost, context: LayoutPrepareContext) {
        if (!this.rhythm) return;
        const { box, ports } = host;
        // 减时线和附点交还给提供时值的成员绘制
        context.hostOf(this.rhythm).addon = host.addon;
        host.addon = undefined;
        const members = this.rows.map(({ items, main }) => ({ host: this.layoutRow(items, context, main), x: 0, y: 0 }));
        const first = members[0].host;
        const anchor = first.box.x + first.box.anchor;
        members[0].x = first.box.x;

        // 以宿主盒顶为 0，向上得到负坐标、向下得到正坐标，最后整体下移
        const firstBounds = getLayoutBounds(first);
        box.w = firstBounds.w;
        let top = firstBounds.y, bottom = top + firstBounds.h;
        for (let i = 1; i < members.length; i++) {
            const member = members[i];
            const bounds = getLayoutBounds(member.host);
            const edge = this.memberTop(i, bounds.h, top, bottom);
            member.x = anchor - member.host.box.anchor;
            member.y = edge - bounds.y;
            top = Math.min(top, edge);
            bottom = Math.max(bottom, edge + bounds.h);
        }
        for (const member of members) member.y -= top;

        box.h = bottom - top;
        box.anchor = anchor;
        box.visualAxis = first.box.visualAxis - top;
        composeHost(host, members);

        // 代表成员没声明核心范围时退回它的整个盒子
        const main = context.hostOf(this.members[0]);
        const left = anchor - main.box.anchor;
        ports["body.left"] ??= { x: left, y: box.visualAxis };
        ports["body.right"] ??= { x: left + main.box.w, y: box.visualAxis };

        // 唯一的例外：连音线要接到最上面那个成员的顶部
        const { host: topMember, y } = members[this.ast.contents.length - 1];
        ports["tie.top"] = {
            x: anchor,
            y: y + (topMember.ports["tie.top"]?.y ?? getLayoutBounds(topMember, true).y),
        };
    }

    override paint({ members }: LayoutHost, painter: Painter) {
        for (const { host } of members ?? []) {
            if (host.node === this) {
                for (const cell of host.members!) paintVisual(painter, cell.host);
            } else paintVisual(painter, host);
        }
    }
}

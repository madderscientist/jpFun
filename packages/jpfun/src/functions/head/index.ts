import { ErrorDiagnostic } from "../../diagnostic.js";
import { getLayoutBounds } from "../../layout/host.js";

import type { LineView, LayoutContext, LayoutHost, Extent } from "../../layout/types.js";
import type { LoweringContext } from "../../lowering/loweringContext.js";
import type { TrackArrangement } from "../../lowering/track.js";
import { sizeOf, TemporalNodeBase } from "../temporal.js";
import type { GrammarNode, GrammarSugarNode } from "../../parser/grammarType.js";
import { ParserContext, skipSpaces, skipSpacesBack } from "../../parser/parserContext.js";
import {
    ASTBraceNode,
    ASTFunctionNode,
    ASTNodeBase,
    ASTTextNode,
    type ASTFunctionClass, type FunctionDef,
    type FunctionArgs,
    type LengthValue,
    type SourceSpan,
} from "../ASTtypes.js";
import { KeyNode } from "../key/index.js";
import { MeterNode } from "../meter/index.js";
import { TempoNode } from "../tempo/index.js";
import { TextNode } from "../text/index.js";

// 语法糖的预设对齐
type SlotName = "left" | "center" | "right";
const FIELD_SLOT = {
    title: "center", subtitle: "center", author: "right",
    signature: "left", tempo: "left", left: "left", center: "center", right: "right",
} as const satisfies Record<string, SlotName>;
type HeadField = keyof typeof FIELD_SLOT;

const TEXT_PRESET = {
    title: [2, "center"], subtitle: [1, "center"], author: [0.88, "right"],
} as const;
const ITEM_GAP_EM = 0.25;
const DEFAULT_GAP_PX = 5;
// 也决定居中精度：值越大弹簧越软，求解器按合力收敛后残留的坐标误差越大
const HEAD_STRETCH = 10_000;

function sugarRow(span: SourceSpan, content: ASTNodeBase[]) {
    return content.length === 1 && content[0] instanceof ASTBraceNode
        ? content[0]
        : new ASTBraceNode(span, content);
}

function findLineEnd(source: string, start: number, end = source.length) {
    while (start < end && source[start] !== "\r" && source[start] !== "\n") start++;
    return start;
}

/** 首边界横排时协调整块 Head 的工作表，只活到侧栏收尾 */
interface HeadLayout {
    /** 侧栏各主体在横排时的左右占用（相对 anchor），含更内层 hook 加上的留白，如框的内边距 */
    reach: Map<TemporalNodeBase, { WL: number; WR: number }>;
    /** 侧栏各行的顶层单元及其主体；复合节点内部成员归回同一单元 */
    cells: Map<ASTNodeBase, LayoutHost[]>;
}

function stretch({ springConfig }: LayoutHost, side: "L" | "R") {
    const alpha = side === "L" ? "alpha_L" : "alpha_R";
    const beta = side === "L" ? "beta_L" : "beta_R";
    // alpha 撑开槽间空间；beta 反向缩放，避免弹簧刚度随 alpha 一起失控
    springConfig[alpha] = springConfig[alpha]! * HEAD_STRETCH;
    springConfig[beta] = springConfig[beta]! * 3 / HEAD_STRETCH;
}

class HeadBoundaryTemporal extends TemporalNodeBase {
    members: TemporalNodeBase[] = [];
    slots: { start: HeadBoundaryTemporal; end: HeadBoundaryTemporal }[] = [];

    constructor(override ast: HeadSlotNode) { super(); }

    /** 边界零尺寸 */
    override prepareLayout() {}

    onTemporal(node: TemporalNodeBase) { this.members.push(node); }

    createTracks(): TrackArrangement {
        const { slots, gap: rowGap } = this.ast.owner;
        return {
            // 首边界的序号标识这一次出现：同一处源码（如宏）的多次展开各有自己的行
            laneKey: `head/rows/${this.order}`,
            hostIndex: null,
            measure(members, host, scale = 1) {
                // 各槽从首个在场行的轴起向下排，空行不占高度和间距
                const gap = rowGap * scale;
                let index = 0;
                const columns = slots.map(slot => {
                    let first: Extent | undefined;
                    let bottom = 0;
                    const rows = slot.rows.map(() => {
                        const extent = members[index++];
                        if (!extent) return null;
                        const offset = first ? bottom + gap - extent.top : 0;
                        first ??= extent;
                        bottom = offset + extent.bottom;
                        return { offset, extent };
                    });
                    return { rows, first, bottom, height: bottom - (first?.top ?? 0) };
                });
                // 标题首行与宿主共轴；有连音线等越过时，三槽一起让到宿主下方
                const [left, center, right] = columns;
                const axis = host ? host.bottom - (center.first?.top ?? 0) : 0;
                const bottom = axis + (center.first?.bottom ?? 0) + Math.max(left.height, right.height);
                return columns.flatMap(slot => {
                    const shift = slot === center ? axis : bottom - slot.bottom;
                    for (const row of slot.rows) if (row) row.offset += shift;
                    return slot.rows;
                });
            },
        };
    }

    override prepareHorizontal(_host: LayoutHost, line: LineView, { lineOf, hostOf }: LayoutContext) {
        // 只由第一个边界协调一次整块 Head，避免六个边界重复改弹簧
        if (this.slots.length === 0) return;
        const boundary = this.members.find(node => node.addon?.breakBefore);
        if (boundary) throw new ErrorDiagnostic("E_HEAD_INTERNAL_BREAK", "@head 的内部不能换行或换页；第一层内容已经表示视觉行", boundary.ast.sourceSpan);
        if (this.members.some(node => node.visual && lineOf(node) !== line.index)) {
            throw new ErrorDiagnostic("E_HEAD_INTERNAL_BREAK", "@head 的内容不能跨谱面行", this.ast.owner.sourceSpan);
        }
        const data: HeadLayout = { cells: new Map(), reach: new Map() };
        for (const node of this.members) {
            const cell = node.visual && this.sideCellOf(node.ast);
            if (!cell) continue;
            const hosts = data.cells.get(cell);
            if (hosts) hosts.push(hostOf(node));
            else data.cells.set(cell, [hostOf(node)]);
        }
        // 三槽各锁一段、两侧铺满整行：别的 Head 落在本块的列区间里（嵌套或并列交错）时两者争同一段行宽
        for (let c = line.columnOf(this.slots[0].start), end = line.columnOf(this.slots[2].end); c <= end; c++) {
            const other = line.columns[c].find(({ node }) => node instanceof HeadBoundaryTemporal && node.ast.owner !== this.ast.owner);
            if (other) throw new ErrorDiagnostic("E_HEAD_OVERLAP", "@head 不能嵌套，也不能与并列的 @head 交错", (other.node as HeadBoundaryTemporal).ast.owner.sourceSpan);
        }
        const slots = this.slots.map(slot => ({ start: hostOf(slot.start), end: hostOf(slot.end) }));
        const [left, center, right] = slots;
        // 最外侧不受墙的推力，两个点才能落在纸面边缘
        left.start.springConfig.alpha_L = 0;
        right.end.springConfig.alpha_R = 0;
        // 串联弹簧的静长是两端之和、刚度由软端主导，所以只需 center 自己向两侧撑开
        stretch(center.start, "L");
        stretch(center.end, "R");
        // 每个槽先在本区间自然求解（宽度不限，更内层已锁定的布局原样保留），再由两个边界代表整槽：
        // 侧槽的边界重合成一点，之后另行排行；center 的边界贴住内容的几何左右沿，槽内各列随它整体移动
        this.slots.forEach((slot, index) => {
            const side = index !== 1;
            line.registerHorizontalLayoutHook([slot.start, slot.end], ({ start, end, edge, lock }) => {
                lock(Infinity, undefined, offsets => {
                    let left = Infinity, right = -Infinity;
                    for (let c = start + 1; c < end; c++) {
                        left = Math.min(left, offsets[c - start] - edge(c, "L"));
                        right = Math.max(right, offsets[c - start] + edge(c, "R"));
                    }
                    return side || left > right ? [0, 0] : [left, right];
                });
                if (!side) return;
                for (let c = start; c <= end; c++) {
                    for (const { node } of line.columns[c]) data.reach.set(node, { WL: edge(c, "L", node), WR: edge(c, "R", node) });
                }
                // 全局列求解之后侧栏各行从槽边界向内重排：不改 TimeColumn，只覆盖成员的 box.x；center 继续使用全局列坐标
                const { start: from, end: to } = slots[index];
                return () => this.packRows(this.ast.owner.slots[index], index === 0 ? from.box.x : to.box.x, data);
            }, true);
        });
    }

    private packRows(slot: HeadSlotNode, target: number, { cells, reach }: HeadLayout) {
        const gap = sizeOf(this) * ITEM_GAP_EM;
        const fromLeft = slot.name === "left";
        const direction = fromLeft ? 1 : -1;
        for (const row of slot.rows) {
            const rowCells = row instanceof ASTBraceNode ? row.content : [row];
            let cursor = target;
            for (
                let index = fromLeft ? 0 : rowCells.length - 1;
                index >= 0 && index < rowCells.length;
                index += direction
            ) {
                const members = cells.get(rowCells[index]);
                if (!members) continue;
                let left = Infinity;
                let right = -Infinity;
                // 单元按完整占用排列，尺寸增减与框的留白也推开同一行的下一个单元
                for (const member of members) {
                    const { x, w } = getLayoutBounds(member);
                    const anchor = member.box.x + member.box.anchor;
                    const { WL, WR } = reach.get(member.node) ?? { WL: -Infinity, WR: -Infinity };
                    left = Math.min(left, x, anchor - WL);
                    right = Math.max(right, x + w, anchor + WR);
                }
                const offset = cursor - (fromLeft ? left : right);
                for (const member of members) member.box.x += offset;
                cursor += direction * (right - left + gap);
            }
        }
    }
    /** 找到成员所属侧栏行的顶层单元；复合节点内部成员会归回同一个直接子节点 */
    private sideCellOf(ast: ASTNodeBase): ASTNodeBase | null {
        let cell = ast;
        while (cell.parent) {
            const parent = cell.parent;
            const slot = parent instanceof HeadSlotNode
                ? parent
                : parent instanceof ASTBraceNode && parent.parent instanceof HeadSlotNode
                    ? parent.parent
                    : null;
            if (slot?.owner === this.ast.owner) return slot.name === "center" ? null : cell;
            cell = parent;
        }
        return null;
    }
}

/** 一个槽既是 AST 容器，也是把每个顶层行分配到独立 Track 的边界 */
class HeadSlotNode extends ASTNodeBase {
    constructor(
        span: SourceSpan,
        readonly owner: HeadNode,
        readonly name: SlotName,
        readonly rows: ASTNodeBase[],
    ) {
        super(span, owner);
        for (const row of this.rows) row.parent = this;
    }

    // 零宽边界需要字号契约，但字号由 Head 统一冻结，不在三个槽里重复保存
    get size() { return this.owner.size; }

    override get children() { return this.rows; }

    override timeFlowModel(ctx: LoweringContext) {
        if (this.rows.length === 0) return null;
        const [left, center] = this.owner.slots;
        const head = ctx.getTemporalNodes(left)[0] as HeadBoundaryTemporal;
        return {
            mode: "parallel" as const,
            children: this.rows,
            tracks: head.createTracks(),
            // 三槽分别合列，在同一纵向分组里各取连续的几条轨
            memberOffset: this === left ? 0 : this === center ? left.rows.length : left.rows.length + center.rows.length,
        };
    }

    override loweringEnter(ctx: LoweringContext) {
        const boundary = new HeadBoundaryTemporal(this);
        // 首边界收集真实全局事件，供末边界校验和放置后的对齐
        if (this.name === "left") ctx.beginLoweringGroup(this.owner, boundary);
        return [boundary];
    }

    override loweringExit() {
        return [new HeadBoundaryTemporal(this)];
    }

    addRow(row: ASTNodeBase) {
        row.parent = this;
        this.rows.push(row);
    }
}

/**
 * Head 布局建立在全局时序与布局协议上：
 *
 * 1. Head 是 left -> center -> right 的 sequence，保证三槽在全局列中的先后顺序；
 *    每个槽内的第一层节点分轨并行，形成多行。三槽共用一个 laneKey，一次 measure
 *    决定所有行的位置：center 首个在场行与宿主共轴，left/right 共底，较高侧的顶部
 *    贴住标题下沿。若有附件横跨，三槽一起让到宿主下方。
 *
 *    例如 `@head(left={L1 L2 L3}, center={C1 C2}, right={R1})` 会形成：
 *
 *    Head (sequence)
 *    +-- left (independent parallel Tracks)
 *    |   +-- Track L1
 *    |   +-- Track L2
 *    |   `-- Track L3
 *    +-- center (independent parallel Tracks, axis(C1) = host axis)
 *    |   +-- Track C1
 *    |   `-- Track C2
 *    `-- right (independent parallel Tracks)
 *        `-- Track R1
 *
 *    left/right 各有自己的 Track，但最终拥有相同的包围盒底边；任一侧的行高只影响
 *    自己后续各行。槽参数的一层内容表示多行；若要让多个对象留在同一行，需再包
 *    一层 brace，如 `left={{@key(C) @meter(4,4)}}`。center 为空时，较高侧从宿主轴
 *    开始向下排列。
 *
 * 2. 每个槽在真实内容前后各产生一个零尺寸 Temporal。边界和每个真实 Temporal
 *    都进入全局 TimeColumn；同一时刻只有 mergeKey 相同的跨轨事件才会合列，
 *    key、meter 等默认仍各自占列，并非一个 Head 槽只有一列。Track 只表达纵向行，
 *    不取代横向列。Head 因此仍可行内使用（不能嵌套或与并列的 Head 交错），box、tie 等 attachment 也沿用
 *    正常生命周期。
 * 3. 横向求解前，left.start 的回调把最外侧设为自由边、让 center 向两侧撑开，
 *    并为三个槽各注册一个 layoutHeadSlot。每个槽的两个边界因此代表本块在弹簧链上
 *    应占的横向范围：left/right 收缩成一个点，center 贴住内容的几何左右沿。
 * 4. 于是链形如 `点 - 强弹簧 - center - 强弹簧 - 点`。两根强弹簧参数相同、压缩量
 *    必然相等，两个点又被自由的墙对称顶在纸面两侧，因此 center 的几何中心精确落在
 *    内容区中线，与两侧内容多宽、多少行无关。center 的求解坐标即最终坐标，不参与
 *    后置重排。两个代价是刻意接受的：侧槽不占横向流，所以内容过宽时会与 center 的
 *    第二行及以后重叠，引擎不再阻止；强弹簧靠“把整行撑到必然过满”成立，所以同一
 *    谱面行上的普通内容会被挤到几乎没有间隙，行内 head 只适合极短的内容。
 * 5. 两侧槽的 hook 返回收尾函数：整行横排定稿后，以两个点为准按顶层 AST 单元重新写入
 *    两侧成员的 box.x：left 向右、right 向左紧凑排列，单元间留 0.25em。因此 TimeColumn
 *    拓扑没有消失，但两侧最终 x 不再等于全局列锚点；复合内容整体平移，其成员随后由
 *    引擎按 `members` 同步，attachment 再读取这些坐标生成几何。
 *
 * Head 只协调布局，不建立局部列或局部 attachment 系统。内部内容须为零时长，且不能主动换谱面行。
 */
export class HeadNode extends ASTFunctionNode {
    static override def: FunctionDef = {
        name: ["head"],
        description: "左、中、右三区布局",
        details: `常用于谱头：
~~~jpfun
@head(left={{@key(C) @meter(4,4)}},
      center={@text(标题)}, right={@text(作者)})
~~~
**简写**：相邻的 \`H.*:\` 行合并为同一个谱头，每条声明生成所在区的一行；空行或普通内容结束组合
~~~jpfun
H.title: 标题
H.subtitle: 副标题
H.author: 作者
H.signature: 1=C 4/4
H.tempo: 94
~~~
\`title\` / \`subtitle\` 居中，分别预设大、小字号；\`author\` 小字号右对齐；\`signature\` 和 \`tempo\` 放在左区。\`H.left:\`、\`H.center:\`、\`H.right:\` 可直接写对应区的零时长内容。以 \`@\` 或 \`{\` 开头的值按 jpFun 解析，其余按字段的文本规则处理。`,
        args: [
            { name: "left", description: "左区零时长内容，如调性、拍号与速度记号", type: "content" as const },
            { name: "center", description: "中区零时长内容，如标题与副标题", type: "content" as const },
            { name: "right", description: "右区零时长内容，如作者与署名", type: "content" as const },
            { name: "gap", description: "每个区内相邻行的垂直间距", type: "length" as const, default: { px: DEFAULT_GAP_PX, em: 0 } },
        ],
    };

    readonly slots: [HeadSlotNode, HeadSlotNode, HeadSlotNode];
    readonly size: number;
    readonly gap: number;
    private createdBySugar = false;

    override get children() { return this.slots; }

    static override deSugarAtom(source: string, start: number, end: number) {
        if (source[start] !== "H" || source[start + 1] !== ".") return null;
        let pos = start + 2;
        while (pos < end && source[pos] >= "a" && source[pos] <= "z") pos++;
        const field = source.slice(start + 2, pos) as HeadField;
        if (!Object.hasOwn(FIELD_SLOT, field) || source[pos] !== ":") return null;
        pos++;
        const lineEnd = findLineEnd(source, pos, end);
        const contentStart = skipSpaces(source, pos, lineEnd);
        const explicitContent = source[contentStart] === "@" || source[contentStart] === "{";
        // 裸文本整行归 Head 所有，直接越过可避免其中的 F 等字符被识别成音符
        // 显式 DSL 仍从冒号后继续扫描，保留内部函数高亮
        const last = skipSpacesBack(source, lineEnd - 1, contentStart);
        const contentSpan = explicitContent ? undefined : { start: contentStart, end: Math.max(contentStart, last + 1) };
        return {
            next: explicitContent ? pos : lineEnd,
            node: {
                kind: "sugar",
                data: { field, contentSpan },
                span: { start, end: pos },
                relation: HeadNode.deSugarRelation,
                syntaxKind: contentSpan && field !== "signature" && field !== "tempo" && contentSpan.start < contentSpan.end
                    ? [{ kind: "operator", span: { start, end: pos } }, { kind: "string", span: contentSpan }]
                    : undefined,
            } as GrammarSugarNode,
        };
    }

    private static deSugarRelation(ctx: ParserContext, nodes: (GrammarNode | number)[], at: number) {
        const sugar = nodes[at++] as GrammarSugarNode;
        const field = sugar.data.field as HeadField;
        let breakAt = at;
        let span = sugar.data.contentSpan as SourceSpan | undefined;
        let parsed: ASTNodeBase[] | undefined;
        if (!span) {
            for (; breakAt < nodes.length; breakAt++) {
                const node = nodes[breakAt];
                if (typeof node === "number" && (ctx.source[node] === "\r" || ctx.source[node] === "\n")) break;
                if (typeof node !== "number" && node.kind === "sugar" && node.relation === HeadNode.deSugarRelation) break;
            }
            const sub = new ParserContext(ctx);
            sub.makeNodes(nodes.slice(at, breakAt));
            parsed = sub.nodes;
            const last = parsed.at(-1)?.sourceSpan.end ?? sugar.span.end;
            span = { start: skipSpaces(ctx.source, sugar.span.end, last), end: last };
        }
        if (span.start >= span.end) {
            throw new ErrorDiagnostic(
                "E_HEAD_EMPTY_DECLARATION",
                "H.{field}: 后必须有内容",
                sugar.span,
                { field },
            );
        }
        const text = ctx.source.slice(span.start, span.end);
        const previous = ctx.nodes.at(-1);
        // 只有相邻的 H.* 声明合并；普通节点或空行都会切断组合
        const head = previous instanceof HeadNode && previous.createdBySugar
            ? previous
            : new HeadNode(sugar.span, new Map(), ctx, null);
        head.createdBySugar = true;
        head.slots.find(slot => slot.name === FIELD_SLOT[field])!
            .addRow(HeadNode.parseSugarRow(ctx, field, span, text, parsed));
        head.sourceSpan.end = span.end;
        if (head !== previous) ctx.pushNode(head);

        const stop = nodes[breakAt];
        if (typeof stop !== "number") return breakAt;
        let next = breakAt + 1;
        if (ctx.source[stop] === "\r") {
            const lf = nodes[next];
            if (typeof lf === "number" && ctx.source[lf] === "\n") next++;
        }
        return next;
    }

    private static parseSugarRow(
        ctx: ParserContext,
        field: HeadField,
        span: SourceSpan,
        text: string,
        parsed?: ASTNodeBase[],
    ): ASTNodeBase {
        if (parsed !== void 0) return sugarRow(span, parsed);
        if (field === "signature") {
            const match = /^(1\s*=\s*(\S+))\s+((\d+)\s*\/\s*(\d+))$/.exec(text);
            if (!match) throw new ErrorDiagnostic("E_HEAD_INVALID_SIGNATURE", "H.signature 的格式应为 1=C 4/4", span);
            const keySpan = { start: span.start, end: span.start + match[1].length };
            const meterSpan = { start: span.end - match[3].length, end: span.end };
            return sugarRow(span, [
                new KeyNode(keySpan, new Map([["tonality", match[2]]]), ctx, null),
                new MeterNode(meterSpan, new Map([["num", Number(match[4])], ["den", Number(match[5])]]), ctx, null),
            ]);
        }
        if (field === "tempo") {
            const bpm = Number(text);
            if (!Number.isFinite(bpm) || bpm <= 0) throw new ErrorDiagnostic("E_HEAD_INVALID_TEMPO", "H.tempo 后必须是正数", span);
            return sugarRow(span, [new TempoNode(span, new Map([["bpm", bpm]]), ctx, null)]);
        }
        const args: FunctionArgs = new Map([[0, text]]);
        const preset = TEXT_PRESET[field as keyof typeof TEXT_PRESET];
        if (preset) {
            args.set("size", { px: 0, em: preset[0] });
            args.set("align", preset[1]);
        }
        return sugarRow(span, [new TextNode(span, args, ctx, null)]);
    }

    constructor(
        span: SourceSpan,
        args: FunctionArgs,
        ctx: ParserContext,
        parent: ASTNodeBase | null = null,
    ) {
        super(span, parent);
        this.size = ctx.variables.fontsize;
        const [left, center, right, gap] = this.getArgValue(args, ctx) as [
            ASTNodeBase | undefined, ASTNodeBase | undefined, ASTNodeBase | undefined, LengthValue,
        ];
        this.gap = ctx.length2px(gap);
        const rows = (value?: ASTNodeBase) => {
            if (!value) return [];
            const nodes = value instanceof ASTBraceNode ? value.content : [value];
            return nodes.filter(node => !(node instanceof ASTTextNode) || /\S/.test(node.toString(ctx.source)));    // 为了源码完整性所以有后一个判断
        };
        this.slots = [
            new HeadSlotNode(span, this, "left", rows(left)),
            new HeadSlotNode(span, this, "center", rows(center)),
            new HeadSlotNode(span, this, "right", rows(right)),
        ];
    }

    override loweringExit(ctx: LoweringContext) {
        const head = ctx.endLoweringGroup<HeadBoundaryTemporal>(this);
        head.slots = this.slots.map(ast => {
            const [start, end] = ctx.getTemporalNodes(ast) as readonly HeadBoundaryTemporal[];
            return { start, end };
        });
        // right.end 是整个 Head 的末边界，按三槽的 sequence 排在所有内容之后
        // 此时 rest 等延迟时值已固化，只检查当前 Head 的成员，无须再扫描全谱索引
        head.slots[2].end.onTimeState = () => {
            for (const node of head.members) {
                if (!node.T.isZero()) {
                    throw new ErrorDiagnostic(
                        "E_HEAD_NONZERO_DURATION",
                        "@head 的内容必须全部为零时长",
                        node.ast.sourceSpan,
                    );
                }
            }
        };
        return [];
    }

    override toString(source: string) {
        const slots = this.slots
            .filter(slot => slot.rows.length > 0)
            .map(slot => {
                const rows = slot.rows
                    .map(row => `    ${row.toString(source).replaceAll("\n", "\n    ")}`)
                    .join("\n");
                return `  ${slot.name}={\n${rows}\n  }`;
            });
        if (this.gap !== DEFAULT_GAP_PX) slots.push(`  gap=${this.gap}px`);
        return `@head(\n${slots.join(",\n")}\n)`;
    }

}

HeadNode satisfies ASTFunctionClass;

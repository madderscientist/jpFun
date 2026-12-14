import type { Painter, TextMeasurer } from "../render/types.js";
import type { Extent, Track } from "../lowering/track.js";
import type { Fraction } from "../fraction.js";
import type { TemporalNodeBase } from "../functions/temporal.js";
import type { SourceSpan } from "../parser/types.js";
import type { DocumentLayoutPage, PageConfig } from "./page.js";
import type { LoweringAttachment, LoweringContent } from "../lowering/types.js";

export type { Extent, PageConfig };

/** 轴对齐矩形，是所有排版几何的公共部分 */
export interface Rect {
    x: number;  // 左边界坐标
    y: number;  // 上边界坐标
    w: number;  // 完整占用宽度
    h: number;  // 完整占用高度
}

/**
 * 一个排版对象的定位矩形和两个对齐基准
 *
 * prepareLayout 负责填写 w、h、anchor、visualAxis
 * layout 负责原地修改 x、y
 * 所有字段保持扁平，布局器可以直接持有并修改这个对象的引用
 */
export interface LayoutBox extends Rect {
    anchor: number;     // 横向对齐点到盒子左边界的距离
    visualAxis: number; // 垂直视觉对齐轴距盒顶的距离 通常为 h/2
}

/**
 * 横向弹簧的物理属性 含义见排版模型的文档
 */
export interface HorizontalSpringConfig {
    alpha_L?: number;   // 左侧固有弹性间距系数
    alpha_R?: number;   // 增加该值会增加弹簧长度
    mu_L?: number;      // 左侧重叠阻尼惩罚系数
    mu_R?: number;      // 增加该值可以减少“穿模”
    beta_L?: number;    // 左侧弹性系数
    beta_R?: number;    // 建议不设置 beta，由 completeSpringConfig() 按 1/alpha 自动补齐
}


export interface TimeLineEvent {
    /** 起始时间：从乐谱开头算起的记谱时间（不展开反复），单位 QN（四分音符为 1） */
    t: Fraction;
    /** 持续时长，单位 QN；不占时值的事件为 0 */
    T: Fraction;
    track: Track; // 事件所在的纵向音轨
}

/** 本轮的行位置，折叠成员归入宿主。被省略的空尾行上的事件返回 lineCount；外部事件不可查询。 */
export type LineOf = (node: TemporalNodeBase) => number;

/** 横向求解的输入元素，由 layoutElement 构建 */
export interface LayoutElement {
    config: Required<HorizontalSpringConfig>;
    box: Pick<LayoutBox, "w" | "x" | "anchor">;
    time: TimeLineEvent;
    duration_L: number; // 左右边界分别保留时长，刚性合并时可继承首尾元素
    duration_R: number; // 之所以有左右是因为合并列的时候最左边和最右边来自不同的元素
    // 求解器内部使用的状态属性
    WL: number;     // 左物理宽度
    WR: number;     // 右物理宽度
    margin_L: number;   // 无约束弹簧长度 要求非负
    margin_R: number;
}

/**
 * 横向求解算法：在已合并刚性块的自由列上求各列 anchor，写入以左墙为原点的 X。契约见开发者文档《横向排版算法》
 * @returns 自然布局是否放得下；true 时框架可继续撑满并参与跨行对齐
 */
export type HorizontalSolver = (columns: LayoutElement[][], rows: number, X: Float64Array, limit: number) => boolean;

export interface HorizontalLayoutHookContext {
    readonly columns: LayoutElement[][]; // 完整归一化矩阵，用于查看区间外邻居
    readonly rows: number;               // fillPlaceholders 得到的 Track 行数
    readonly start: number;
    readonly end: number;
    readonly X: Float64Array;            // 全行列坐标
    readonly fixed: Uint8Array;
    readonly solver: HorizontalSolver;
}

export type HorizontalLayoutHook = (context: HorizontalLayoutHookContext) => void;

export interface HorizontalLayoutHookEntry {
    readonly start: number;
    readonly end: number;
    readonly hook: HorizontalLayoutHook;
}

/**
 * 排版前的共享资源
 *
 * textMeasurer 只负责确定性文本测量
 * 字号由具体视觉函数在 parse 时固化为 px，不属于布局上下文
 */
export interface LayoutResources {
    textMeasurer: TextMeasurer;
    decorationHandlers: ReadonlyMap<string, LayoutDecorationHandler>; // addon key 到装饰 handler 的注册表
}
/** 本轮私有的中间数据：同一 owner 只在首次访问时初始化，排版结束即丢弃 */
export type Scratch = <T>(owner: object, init: () => T) => T;

export interface LayoutPrepareContext extends LayoutResources {
    lineOf: LineOf;
    /**
     * 节点在本轮排版中的主体；折叠成员的主体由复合体按需取得并自行准备
     * 主体只在准备阶段创建，此后查询未参与排版的节点会抛错
     */
    hostOf(node: TemporalNodeBase): LayoutHost;
    scratch: Scratch;
    /** 记谱法声明的轨道谱表上下沿（相对视觉轴），见 Notation.staffExtent */
    staffExtent(track: Track): Readonly<Extent> | undefined;
    /**
     * 按正文规则排版复合体内部的子域，排完后它就是一个刚性块
     *
     * columns 非空，外层表示先后、内层是同列的不同声部，成员位于 root 的 Track 树上。
     * 子域附件包括 attachments 里没有端点的内容附件，以及端点全部落在成员上的关系附件，后者写在哪里都算。
     * 它们在块内测量并参与局部重排，最终几何随块平移；外层只看得到 owner，私有轨归入 owner 所在的轨。
     */
    layoutSubdomain(
        owner: TemporalNodeBase,
        columns: readonly (readonly LayoutHost[])[],
        root: Track,
        attachments: readonly LoweringAttachment[],
    ): SubdomainLayout;
    solver?: HorizontalSolver;
}

/** 子域块的尺寸与成员位置，坐标以块的左上角为原点 */
export interface SubdomainLayout {
    width: number;
    height: number;
    /** 与 columns.flat() 一一对应的布局位置，不含后置平移 */
    positions: readonly LayoutPoint[];
}

export type LayoutRange = readonly [from: TemporalNodeBase, to: TemporalNodeBase];

/** attachment 根据当前视觉轴生成几何时需要的完整页面信息 */
export interface AttachmentLayoutContext extends LayoutPrepareContext {
    pageOfLine(line: number): Readonly<PageConfig>;
    pages: readonly DocumentLayoutPage[];
    lines: readonly Omit<HorizontalLineView, "registerHorizontalLayoutHook">[]; // 已完成横向求解的时间列拓扑与主体
    getVisualAxis(line: number, track: Track): number;
    /** 只包含可见主体的轴局部占用（top 通常为负），不受 attachment 或最终分页坐标影响 */
    getHostExtent(line: number, track: Track): Readonly<Extent> | undefined;
    /** 获取本行范围内的列；对象端点沿 foldedInto 上溯到本域的列 */
    getRangeColumns(line: number, range?: LayoutRange, track?: Track): readonly (readonly LayoutHost[])[];
    /**
     * 本行闭区间内的已定占用；全轨返回按 Track 分组的 Map，单轨直接返回 Extent 或 undefined
     *
     * 对象端点沿 foldedInto 上溯到本域的列，跨行对象区间自动截取本行部分。
     * 子域对外是一个主体，正文查询不进入它的内部。
     * 主体按查询列筛选；attachment 按这些列最终盒子的横向范围筛选，并遵守 track 过滤。
     * attachment 部分与 getAttachmentBox 同一条可见性规则：只看得见比自己先注册的，
     * 也就是「后声明的排在外层」。避让型 attachment 用它把自己排到已有内容之外。
     * 省略范围表示整行，供跨行 attachment 查询没有可见列的中间行。
     */
    getRangeExtents(
        line: number,
        range?: LayoutRange,
    ): ReadonlyMap<Track, Readonly<Extent>>;
    getRangeExtents(
        line: number,
        range: LayoutRange | undefined,
        track: Track,
    ): Readonly<Extent> | undefined;
    /** 按全局 x 区间筛选横向相交的主体及已测附件，返回各轨轴局部占用；空区间返回空 Map */
    getHorizontalExtents(line: number, left: number, right: number): ReadonlyMap<Track, Readonly<Extent>>;
    /** 读取本轮已完成的 attachment 边界；外层分组在 endLoweringGroup 后才注册自身附件，因而组内对象必然排在分组之前 */
    getAttachmentBox(attachment: LayoutAttachment): Readonly<Rect>;
    /** 读取已测附件的有效占用，保留显式空数组；尚未测量时返回 undefined */
    getAttachmentOccupancy(attachment: LayoutAttachment): readonly LayoutRegion[] | undefined;
    /** 内容的实际几何并集；只包含作用域内主体与此前已测附件，不代表撑行占用 */
    getContentBounds(content: LoweringContent): Readonly<Rect> | undefined;
}


/**
 * 可见节点在一次排版中的主体：几何与画法私有状态都在这里，节点本身保持只读
 *
 * 主体本身就是横向模型的时间事件，t/T/track 取自节点；其余语义读 node。
 * 每次排版新建，同一份 lowering 结果因此可以并存多份排版。
 */
export interface LayoutHost<D = any> extends TimeLineEvent {
    readonly node: TemporalNodeBase;
    /** 本轮负责准备与绘制主体的画法：记谱法的覆盖或节点自身，外加节点上登记的钩子 */
    readonly painter: HostPainter<D>;
    readonly size: number; // 具体视觉函数在 parse 时冻结的 px 字号
    /**
     * 本轮在这个主体上生成装饰的函数修饰，缺省取自 node.addon
     * 复合画法可在准备成员前把它转交给成员主体，例如 up 的减时线画在宿主数字下方；
     * 画法也可在 prepareLayout 中换成去掉若干键的副本，不画它表达过的装饰（不要原地修改，它与节点共享）
     */
    addon: TemporalNodeBase["addon"];
    /** prepareLayout 填写 w/h/anchor/visualAxis，引擎原地写入 x/y */
    box: LayoutBox;
    springConfig: HorizontalSpringConfig;
    /**
     * 装饰与关系函数使用的命名局部坐标，相对 box 左上角。内置端口：
     * - body.left / body.right：主体核心左右边界，供 div、tuplet、volta、ottava 使用；缺省为盒左右边界。
     * - decoration.below：下方装饰排列起点（只读 y）；缺省为正文 box.h。
     * - shoulder：倚音的纵向定位基准（只读 y）；音符提供数字顶边，缺省为盒顶。
     * - tie.top：连音线端点；缺省为 anchor 与内容上沿，up 提供最上层成员的端点。
     * - div.{level}.left / div.{level}.right：从 0 编号的减时线端点，由 div.place 发布，供 beam 接管。
     * - dot：附点起点；缺省为盒右边界与 visualAxis，音符覆盖为字形附近的位置。
     * - lyric：歌词对齐点（voice 只读 x）；未提供则不作为歌词目标，note 与 dash 在 finalizeLayout 发布。
     * - bar.number：多声部连谱号顶部的行首小节号锚点。
     *
     * up、grace、arpeggio 转发宿主端口并换算局部坐标；端口不表达装饰是否存在。
     */
    ports: Record<string, LayoutPoint>;
    /**
     * 本轮装饰：prepareLayout 可加入主体自带的装饰（如下八度点），
     * 引擎再加入 host.addon 对应 handler 的结果，统一排列后在主体之后绘制
     */
    decorations: LayoutDecoration[];
    /** 画法私有状态，由 painter 在 prepareLayout 中写入 */
    data: D;
}

/**
 * 主体画法，由引擎按 prepareLayout → 装饰排列 → finalizeLayout → prepareHorizontal → onPlaced → paint 的顺序调度
 *
 * 可见节点自身就是默认实现，记谱法可以替换它：节点提供语义，host 承载本轮几何。
 * 函数在 lowering 时用 hookHost 追加行为，例如 tie 在 prepareLayout 后加入留白装饰。
 */
export interface HostPainter<D = any> {
    /**
     * 根据已经固化的语义生成固有尺寸：测量自有图形或文本，填写 box.w/h/anchor/visualAxis 与端口
     * 此时 x 和 y 仍然没有最终含义
     */
    prepareLayout(host: LayoutHost<D>, context: LayoutPrepareContext): void;
    /** 装饰排列完成、盒尺寸确定后调用，可发布依赖最终 box.w/box.h 的端口 */
    finalizeLayout?(host: LayoutHost<D>, context: LayoutPrepareContext): void;
    /** 横向拓扑建立后调整弹簧参数或注册横向布局 hook；复合体转发给成员时 host 可能不在 line 的列中 */
    prepareHorizontal?(host: LayoutHost<D>, line: HorizontalLineView, context: LayoutPrepareContext): void;
    /**
     * 引擎每次改变 x 或 y 后调用，包括施加后置平移之后
     * 普通叶节点不需要处理，具有内部几何的复合节点用它同步成员坐标
     */
    onPlaced?(host: LayoutHost<D>): void;
    /** 只执行绘制，不允许重新测量或改变 box */
    paint?(host: LayoutHost<D>, painter: Painter): void;
}

/**
 * 一条谱面行的横向拓扑与求解扩展点
 *
 * 时间列拓扑不可改变，但其中的 host 仍可写；
 * 调用方可以调整 springConfig，也可以注册在 LayoutElement 归一化后执行的横向布局
 */
export interface HorizontalLineView {
    /** 本视图所在的谱面行 */
    readonly index: number;
    readonly lineOf: LineOf;
    /** 本行按横向顺序排列的可见时间列 */
    readonly columns: readonly (readonly LayoutHost[])[];
    /** 同一 Track 上按时间列顺序排好的主体，相邻两项即视觉上的前后邻居 */
    readonly trackRuns: ReadonlyMap<Track, readonly LayoutHost[]>;
    /** 节点所在时间列下标；不在本行时返回 -1 */
    columnOf(node: TemporalNodeBase): number;
    /** 节点在所属 Track 可见序列中的下标；不在本行时返回 -1 */
    trackIndexOf(node: TemporalNodeBase): number;
    /** 注册横向布局 hook；同一行内按跨度从小到大执行 */
    registerHorizontalLayoutHook(from: TemporalNodeBase, to: TemporalNodeBase, hook: HorizontalLayoutHook): void;
}

/**
 * 相对于对象 LayoutBox 左上角的局部坐标
 * 装饰布局与 tie、beam 等关系函数通过命名端口获取几何位置
 */
export interface LayoutPoint {
    x: number;          // 相对于所属 LayoutBox 左边界的横坐标
    y: number;          // 相对于所属 LayoutBox 上边界的纵坐标
}

/** 把 addon 字段变为可绘制的 LayoutDecoration；返回 null 表示本次不生成装饰 */
export type LayoutDecorationHandler = (
    host: LayoutHost,
    value: unknown, // 存在 addon 中的值
    context: LayoutPrepareContext,
) => LayoutDecoration | null;

/**
 * 一次 layout 中生成并保留到 paint 阶段的装饰对象
 *
 * 实例有两种来源：prepareLayout 直接加入（含 hookHost 追加的，如 tie、box 的留白）；host.addon 对应的 LayoutDecorationHandler 在其后创建
 * 两者都在创建时就拿到了宿主，因此回调不再重复传入它；实例可以在返回前调整 host.box，例如 dot 先扩张主体宽度
 * 由引擎统一分配上下空间，place 的坐标相对主体定位矩形
 *
 * paint 可省略，此时只预留空间，不进入内容边界
 *
 * 当前内置示例：
 * - dot：handler 生成只负责横向扩宽和绘制的装饰，不声明 below；
 * - div：handler 生成减时线装饰，使用 order=0，排在主体下方最内层；
 * - note 八度点：prepareLayout 直接加入装饰，使用 order=100
 *
 * LayoutDecoration 不是 addon 语义本身。实例可以用闭包保存本次测量参数和 place 结果，因此由本轮主体的 decorations 持有到 paint 结束。
 */
export interface LayoutDecoration {
    paint?(painter: Painter): void; // 只读取冻结几何
    above?: LayoutDecorationSpace;
    below?: LayoutDecorationSpace;
}

/** 上下装饰共用由内向外的排列协议 */
export interface LayoutDecorationSpace {
    order: number;      // 越小越靠近主体，相同值保持注册顺序
    gap?: number;       // 与主体或前一个装饰的间隔，可以为负数
    height?: number;    // 区域占用高度，布局时强制为非负数
    /**
     * y 是区域顶边相对 host.box 顶部的坐标，上方区域通常为负数
     * 只保存局部几何并发布端口，不读写正在排列的 box.h 或尚未放置的 box.y
     * 绘制时再加 host.box.x/y，纯留白可以省略 place
     */
    place?(y: number): void;
}

/**
 * 一次 attachment 放置产生的完整几何
 *
 * 每次 createGeometry 都必须返回一个新结果；首轮试测可能被丢弃，只有最终结果会 paint。
 */
export interface AttachmentGeometry {
    /** 绘制与命中的真实边界；同时是外接盒和缺省的 Track 占用 */
    readonly regions: readonly LayoutRegion[];
    /** 可选的 Track 占用；缺省时直接使用 regions */
    readonly occupancy?: readonly LayoutRegion[];
    paint(painter: Painter): void;
}

/**
 * lowering 产生的无时间关系定义
 *
 * 实例只保存 lowering 冻结的语义，排版期只读；本轮中间量放 context.scratch，几何每次由 createGeometry 新建。
 */
export interface LayoutAttachment extends LoweringAttachment {
    /**
     * 绘制分组的语义类型，SVG 输出为 `<g data-kind>`；缺省或空串表示不开组
     * 同一个值只对应一种图形，不应与时值对象的 kind 重名；取值规则见 render 文档
     */
    readonly kind?: string;
    /** 后置平移：在 lowering 阶段声明，由引擎在占用测量后施加到绘制几何，不参与占用求解；createGeometry 不应自行平移 */
    placementOffset?: LayoutPoint;
    /** 几何端点；端点全部落在同一子域的成员上时，附件属于该子域。不表示内容包含或播放端点投影 */
    readonly endPoints?: readonly TemporalNodeBase[];
    /** 相对于 Temporal 主体的绘制层；background 比内容先绘制 */
    readonly layer: "background" | "foreground";
    /** 对应的源码范围；自动生成图形可覆盖其首末宿主的源码 */
    readonly sourceSpan?: SourceSpan;
    /**
     * 全部正文行横向求解前调用一次：适合需要跨行视角的附件（如跨行连线）
     * lines 按行号索引，子域里只有自己所在的一行；不得改变对象/列顺序
     */
    prepareHorizontal?(lines: HorizontalLineView[], context: LayoutPrepareContext): void;
    createGeometry(context: AttachmentLayoutContext): AttachmentGeometry;
}
export function isLayoutAttachment(attachment: LoweringAttachment): attachment is LayoutAttachment {
    return typeof (attachment as Partial<LayoutAttachment>).createGeometry === "function";
}

/** layoutDocument 输出的最终 attachment 快照 */
export interface PlacedAttachment {
    /** 取自 LayoutAttachment.kind */
    readonly kind?: string;
    readonly regions: readonly LayoutRegion[];
    /** 相对于 Temporal 主体的绘制层；background 比内容先绘制 */
    readonly layer: "background" | "foreground";
    readonly sourceSpan?: SourceSpan;
    paint(painter: Painter): void;
}

/**
 * attachment 报出的一块几何（全局坐标）
 *
 * 总是计入外接盒；同时声明 line 和 track 时，还会折算成该轨道的纵向占用
 * 只想影响画布边界、不想撑高行的图形（括线、边框）省略归属即可
 */
export type LayoutRegion = Rect & { sourceSpan?: SourceSpan } & (
    | { line: number; track: Track }
    | { line?: never; track?: never }
);
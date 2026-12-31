import type { Painter, TextMeasurer } from "../render/types.js";
import type { Extent, Track } from "../lowering/track.js";
import type { Fraction } from "../fraction.js";
import type { TemporalNodeBase } from "../functions/temporal.js";
import type { SourceSpan } from "../parser/types.js";
import type { PageConfig } from "./page.js";
import type { LoweringAttachment } from "../lowering/types.js";
import type { AttachmentPainter } from "./notation.js";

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
    time: TimeLineEvent; // 文档排版中是主体的节点；补齐的占位元素沿用邻居或为合成事件
    duration_L: number; // 左右边界分别保留时长，刚性合并时可继承首尾元素
    duration_R: number; // 之所以有左右是因为合并列的时候最左边和最右边来自不同的元素
    // 求解器内部使用的状态属性
    WL: number;     // 左物理宽度：排版占用，含为别人让出的空间
    WR: number;     // 右物理宽度
    margin_L: number;   // 无约束弹簧长度 要求非负
    margin_R: number;
}

/**
 * 横向求解算法：在已合并刚性块的自由列上求各列 anchor，写入以左墙为原点的 X。契约见开发者文档《横向排版算法》
 * @returns 自然布局是否放得下；true 时框架可继续撑满并参与跨行对齐
 */
export type HorizontalSolver = (columns: LayoutElement[][], rows: number, X: Float64Array, limit: number) => boolean;

/**
 * 横向布局 hook 的能力：读这一行的占用与距离，写入约束，报告墨迹。column 是列下标，段 c 在列 c 与 c + 1 的锚点之间。
 * 占用相对所在列的锚点，段距在两锚点之间，间隔在列之前；写入都取最大、与先后无关。
 * 目标为节点时是它自己的元素，为轨时是这条轨在这一列的槽（缺损时是零宽的占位，写入照样推开邻居）
 */
export interface HorizontalLayoutHookContext {
    /** 本 hook 的列闭区间 */
    readonly start: number;
    readonly end: number;
    /** 目标一侧的占用（省略目标取各轨最大，不在这一列为 0）；natural 取占用加弹性间隙，breath 取元素自己的弹性余量 */
    edge(column: number, side: "L" | "R", target?: TemporalNodeBase | Track, measure?: "natural" | "breath"): number;
    /** 段 c 的两锚点此刻至少相距多远：已锁定的是已解的距离，其余是两侧占用加间隔与段距的较大者；natural 取自然距离（紧排的仍取实宽） */
    distance(c: number, natural?: boolean): number;
    /** 列之前的间隔；0 在左墙之后，列数在右墙之前 */
    gap(column: number): number;
    /** 段 c 的自由度：自由、紧排（见 snug）或已锁定（两列只能整体移动）；区间外的为 free */
    mode(c: number): "free" | "snug" | "locked";
    /** 占用：目标一侧至少占到 hard、自然伸展至少伸到 natural（缺省等于 hard，只让位）；自己的墨迹要留弹性余量时 natural 取 hard 加 breath */
    reserve(column: number, target: TemporalNodeBase | Track, side: "L" | "R", hard: number, natural?: number): void;
    /**
     * 段距：段 c 的两锚点至少相距 hard、自然距离至少为 natural（缺省等于 hard），与 distance 同一把尺子。
     * 属于两列之间而不是哪一列，不随刚性区间转记；已锁定的段不再改变，紧排的段只兑现实宽。如跨几列的长词、括线标号
     */
    widen(c: number, hard: number, natural?: number): void;
    /** 间隔：列之前至少留出 gap，挤压时不被压缩；止于它之前的 hook 都已执行，前面的距离可以按已解的读（如五线谱的行首记号） */
    separate(column: number, gap: number): void;
    /** 紧排：段 c 在求解时锁定为此刻的刚性距离（distance），不留弹性间隙、不交给求解算法：此前写入的占用照样撑开它，之后不被撑满或跨行对齐拉开 */
    snug(c: number): void;
    /**
     * 用本行的求解算法就地求解本区间，width 为首末列外沿之间的可用宽度（Infinity 为自然布局），返回各列相对首列锚点的位置。
     * 之后本区间是刚体，越出首（末）列的占用投影到首（末）列。represent 由这些位置给出首末两列锚点的新位置，由这两个零宽的边界代表整块（如谱头的槽）。
     * 只有登记为锁定的 hook 可以调用，与已锁定的区间只能嵌套或分离
     */
    lock(width: number, fillMinRatio?: number, represent?: (offsets: ArrayLike<number>) => readonly [first: number, last: number]): ArrayLike<number>;
    /** 墨迹：登记这个 hook 的附件画到了节点一侧距锚点 extent 处，不影响求解，只供包住它的框容下（inkOf）；主体登记的 hook 不记 */
    ink(column: number, node: TemporalNodeBase, side: "L" | "R", extent: number): void;
    /** 作用域 scope 里的附件记在节点一侧的墨迹最远到哪里，没有时为 -Infinity */
    inkOf(column: number, node: TemporalNodeBase, side: "L" | "R", scope: ReadonlySet<object>): number;
}

/** 横向布局 hook；可以返回收尾函数，在本行横向全部完成之后执行，摆放不由时间列决定横坐标的主体（如谱头侧栏）。context 只在调用期间有效，收尾要用的值先取出 */
export type HorizontalLayoutHook = (context: HorizontalLayoutHookContext) => void | (() => void);

/**
 * 排版前的共享资源
 *
 * textMeasurer 只负责确定性文本测量
 * 基准字号由具体视觉函数在 parse 时固化为 px，排版倍率取自所在轨道
 */
export interface LayoutResources {
    textMeasurer: TextMeasurer;
    decorationHandlers: ReadonlyMap<string, LayoutDecorationHandler>; // addon key 到装饰 handler 的注册表
}
/** 本轮私有的中间数据：同一 owner 只在首次访问时初始化，排版结束即丢弃 */
export type Scratch = <T>(owner: object, init: () => T) => T;

/** 本轮排版的只读上下文；只有画法准备主体时（LayoutPrepareContext）能新建、准备主体 */
export interface LayoutContext extends LayoutResources {
    lineOf: LineOf;
    /** 节点在本轮的主体；还没有、或几何还没定下时抛错 */
    hostOf(node: TemporalNodeBase): LayoutHost;
    scratch: Scratch;
}

/** 画法准备主体（HostPainter.prepareLayout）时的上下文：另能为成员建主体、准备成员与排版内部子域 */
export interface LayoutPrepareContext extends LayoutContext {
    /** 节点在本轮排版中的主体，没有时新建；折叠成员的主体由复合体按需取得并自行准备 */
    hostOf(node: TemporalNodeBase): LayoutHost;
    /**
     * 准备一个主体，返回完整占用的宽度；每个主体只准备一次，复合体以此准备成员。
     * 依次执行画法的 prepareLayout、host.addon 的装饰与排列、节点声明的四边微调、以它为端点的附件的 reserve；
     * 之后尺寸、端口与装饰冻结，box.y 为 0，box.x 使完整占用的左沿位于 0
     */
    prepareHost(host: LayoutHost): number;
    /**
     * 按正文规则排版复合体内部的子域，返回排好的刚性块（node 是 owner），复合体把它作为成员放置并绘制它的成员。
     * columns 非空，外层是先后、内层是同列的声部，成员位于 root 的 Track 树上；块的 members 与 columns.flat() 一一对应。
     * 块高包含端点留白。getLayoutBounds(block, true) 的上下沿只计入成员内容和块内已测附件的占用。
     * 候选附件是 attachments 里没有端点的内容附件与端点全在成员上的关系附件：横向约束在块内执行，读到的一切都在块内的在块内定尺寸，其余交给外层
     */
    layoutSubdomain(
        owner: TemporalNodeBase,
        columns: readonly (readonly LayoutHost[])[],
        root: Track,
        attachments: readonly LoweringAttachment[],
    ): LayoutHost;
}

export type LayoutRange = readonly [from: TemporalNodeBase, to: TemporalNodeBase];

/**
 * attachment 在谱面行 line 上生成一段几何时的上下文
 *
 * 纵向只看得见这一段的框架（见 LayoutAttachment.reads），坐标以框架的视觉轴为 0；主体的 y 只对 reads 里的节点有意义，其余的纵向用查询。
 * 横向拓扑与主体的 x 各行都可读；按行号的查询只接受本域有视图的行。后置平移不一致时会在最终坐标里重测（见 motion.ts）
 */
export interface AttachmentLayoutContext extends LayoutContext {
    pageOfLine(line: number): Readonly<PageConfig>;
    /** 本域已完成横向求解的谱面行，按行号索引：子域只有自己所在的一行，其余是空位（forEach、flatMap 会跳过，for…of 不会） */
    lines: readonly LineView[];
    readonly line: number;
    /**
     * 轨在谱面行 line（缺省为这一行）上所在的行，以行首轨代表：缺席的轨归最近的在场祖先，并入的成员归宿主行（Notation.sameRow）。
     * 在场是子树在这一行有主体或被贯穿，分部在同组有成员在场时也在场（空槽）。按轨的纵向查询都先经过它
     */
    rowOf(track: Track, line?: number): Track;
    getVisualAxis(track: Track): number;
    /** 声部的谱身上下沿，见 Notation.staffExtent；undefined 时调用方按简谱的单行字身估计。谱身可能由记谱法附件画出，要在任何记谱法下读它，reads 须跨出那个附件的框架（如连谱号读各分部，小节号读整行） */
    staffExtent(track: Track): Readonly<Extent> | undefined;
    /**
     * 范围内的上下沿，什么也没有时为 undefined。给出 track 时只看它所在的行（缺省 endPoints 跨行延续落到无自身主体的容器行时按其子树查）。
     *
     * 范围是两端点之间的闭区间列（端点沿 foldedInto 上溯到本域的列，跨行时截取本行部分；记谱法不给主体的端点没有列，范围为空），或与全局 x 区间 { left, right } 相交；省略表示整行。
     * 纵向取主体内容和此前已测附件的占用，重测沿用初测时的范围
     */
    getRangeExtents(range?: LayoutRange | { left: number; right: number }, track?: Track): Readonly<Extent> | undefined;
    /** 附件在这一行的绘制几何，坐标相对当前框架。须在 reads 里声明，不在这一行或记谱法不画时为 undefined */
    geometryOf(attachment: LayoutAttachment): Pick<AttachmentGeometry, "regions" | "paint"> | undefined;
    /**
     * 谱面行 line 的横向结构，取后置平移之前的位置：left 是 track 所在行首个占时值主体的左边界（跳过声部名等前缀，空槽取所在分组的，
     * 再没有取全行最早的、末个主体右边界或版心左沿），right 是全行主体的最大右边界（空行取版心右沿）
     */
    lineSpan(line: number, track: Track): { left: number; right: number };
}


/**
 * 可见节点在一次排版中的主体：几何与画法私有状态都在这里，节点本身保持只读
 *
 * 时间、轨道等语义都读 node；每次排版新建，同一份 lowering 结果因此可以并存多份排版。
 */
export interface LayoutHost<D = any> {
    readonly node: TemporalNodeBase;
    /** 本轮负责准备与绘制主体的画法：记谱法的覆盖或节点自身 */
    readonly painter: HostPainter<D>;
    /** 本轮在这个主体上生成装饰的修饰，缺省为 node.addon；复合体可转交给成员，画法可换成去掉若干键的副本（不要原地修改） */
    addon: TemporalNodeBase["addon"];
    /** 墨迹盒：prepareLayout 填写 w/h/anchor/visualAxis，引擎原地写入 x/y；上方装饰、尺寸增减与纯留白另计，排版范围见 getLayoutBounds */
    box: LayoutBox;
    springConfig: HorizontalSpringConfig;
    /**
     * 装饰与关系函数使用的命名局部坐标，相对 box 左上角。内置端口：
     * - body.left / body.right：主体核心左右边界，供 div、tuplet、volta、ottava 使用；缺省为盒左右边界。
     * - decoration.below：下方装饰排列起点（只读 y）；缺省为正文 box.h。
     * - shoulder：倚音的纵向定位基准（只读 y）；音符提供数字顶边，缺省为盒顶。
     * - tie.top：连音线端点；缺省为 anchor 与内容上沿，音符取数字或高八度点上方，up 提供最上层成员的端点。
     * - div.{level}.left / div.{level}.right：从 0 编号的减时线端点，由 div.place 发布，供 beam 接管。
     * - dot：附点起点；缺省为盒右边界与 visualAxis，音符覆盖为字形附近的位置。
     * - lyric：歌词对齐点（voice 只读 x）；未提供则不作为歌词目标，note 与 dash 在 prepareLayout 发布。
     * - system.left：多声部连谱号细竖线的中心（只读 x），谱线、行首小节号从这里开始；由首声部名在横排前发布。
     *
     * up、grace、arpeggio 转发宿主端口并换算局部坐标；端口不表达装饰是否存在。
     */
    ports: Record<string, LayoutPoint>;
    /** 本轮装饰：prepareLayout 加入自带的，引擎再加入 host.addon 生成的，统一排列后在主体之后绘制 */
    decorations: LayoutDecoration[];
    /** 复合体的成员主体及其相对本 box 左上角的位置，由 prepareLayout 写入；引擎每次移动主体都据此同步成员，成员由复合体绘制 */
    members?: readonly { readonly host: LayoutHost; readonly x: number; readonly y: number }[];
    /** 画法私有、绘制时还要用的数据，随排版结果存活；只在排版期间用的放 context.scratch */
    data: D;
}


/**
 * 主体画法，按 prepareLayout → 装饰排列 → prepareHorizontal → paint 调度；可见节点自身就是默认实现，记谱法可以替换它。
 * 画法随排版结果存活，不应捕获本轮的状态
 */
export interface HostPainter<D = any> {
    /**
     * 根据已经固化的语义生成固有尺寸：测量自有图形或文本，填写 box.w/h/anchor/visualAxis 与端口
     * 此时 x 和 y 仍然没有最终含义；依赖装饰位置的端口由装饰的 place 发布
     */
    prepareLayout(host: LayoutHost<D>, context: LayoutPrepareContext): void;
    /** 横向拓扑建立后调整弹簧参数或注册横向布局 hook；复合体转发给成员时 host 可能不在 line 的列中 */
    prepareHorizontal?(host: LayoutHost<D>, line: LineView, context: LayoutContext): void;
    /** 只执行绘制，不允许重新测量或改变 box */
    paint?(host: LayoutHost<D>, painter: Painter): void;
}

/** 一条谱面行的横向拓扑：时间列拓扑不可改变，但其中的 host 仍可写 */
export interface LineView {
    /** 本视图所在的谱面行 */
    readonly index: number;
    /** 本行按横向顺序排列的可见时间列 */
    readonly columns: readonly (readonly LayoutHost[])[];
    /** 同一 Track 上按时间列顺序排好的主体，相邻两项即视觉上的前后邻居 */
    readonly trackRuns: ReadonlyMap<Track, readonly LayoutHost[]>;
    /** 节点所在时间列下标；不在本行时返回 -1 */
    columnOf(node: TemporalNodeBase): number;
    /** 节点在所属 Track 可见序列中的下标；不在本行时返回 -1 */
    trackIndexOf(node: TemporalNodeBase): number;
    /**
     * 登记求解前执行的横向布局 hook，只能在本域的横向准备中调用；range 两端不在本行时忽略。locks 为真时 hook 可以锁定区间（lock）。
     * hook 按末列从左到右、末列相同时首列靠右的先执行，因此嵌套的由内向外；跨入锁定区间的推迟到它之后，按它定下的距离分配到区间之外
     */
    registerHorizontalLayoutHook(range: LayoutRange, hook: HorizontalLayoutHook, locks?: boolean): void;
    /** 附件本轮在这一行的画法；不画的、已知在这一行没有段的为 undefined。同样只在横向准备中可用 */
    painterOf(attachment: LoweringAttachment): AttachmentPainter | undefined;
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
    context: LayoutContext,
) => LayoutDecoration | null;

/**
 * 本轮主体上的装饰（如附点、减时线、八度点），由 prepareLayout 加入或由 addon 的 handler 创建，可在返回前调整 host.box。
 * 引擎统一分配上下空间；装饰是墨迹，进入内容边界
 */
export interface LayoutDecoration {
    paint(painter: Painter): void; // 只读取冻结几何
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
     * 绘制时再加 host.box.x/y
     */
    place?(y: number): void;
}

/** 附件在一个谱面行上的几何；每次 createGeometry 新建，只由框架内的相对位置与读到的对象决定，引擎可能平移它直接绘制 */
export interface AttachmentGeometry {
    /** 绘制与命中的真实边界；同时是外接盒和缺省的占用 */
    readonly regions: readonly LayoutRegion[];
    /** 撑开框架、供后续附件避让的矩形，横向区间也决定居中分组是否让位。缺省用 regions，空数组表示不占位 */
    readonly occupancy?: readonly LayoutRegion[];
    /** 排版结果持有它，只应持有几何：生成它的作用域里不要有捕获 context 的闭包 */
    paint(painter: Painter): void;
}

/**
 * reads 的一项，决定附件在哪些谱面行上各有一段、各段的框架与锚：
 * - 节点：它所在的行；可见节点是锚
 * - LineView：本谱面行全部在场的轨和谱表。单视觉行按登记顺序测量，调用 geometryOf(other) 时须把 other 也列入读集
 * - 附件：它在各行的几何，先于读者测量；读图不能有环，本轮不画的附件不是读项
 * - { line, track }：这一行的行结构（见 lineSpan），依托 track 所在的行，横向锚定；line 可以是没有视图的省略尾行
 * - { line, track, through: true }：贯穿 track 所在的行（如谱表）：缺席的声部因此在场，两轴都锚定
 *
 * 正文里读到认不出或不在本轮的对象时报错；子域里读到块外的一切都交给外层
 */
export type AttachmentRead = TemporalNodeBase | LineView | LayoutAttachment | { readonly line: number; readonly track: Track; readonly through?: boolean };

/** lowering 产生的关系定义，排版期只读；本轮中间量放 context.scratch，声明的平移由引擎施加 */
export interface LayoutAttachment extends LoweringAttachment {
    /** 几何端点：决定横向约束在哪个域执行、哪些子域把它列为候选（几何归属由 reads 决定）。不表示内容包含或播放端点投影 */
    readonly endPoints?: readonly TemporalNodeBase[];
    /**
     * 绘制分组的语义类型，SVG 输出为 `<g data-kind>`；缺省或空串表示不开组
     * 同一个值只对应一种图形，不应与时值对象的 kind 重名；取值规则见 render 文档
     */
    readonly kind?: string;
    /**
     * 端点准备完（尺寸、装饰与微调之后）按登记顺序对每个端点调用：用 reserveHost 为它留白，如连音线上方、滑音的横向空间。
     * inColumn 表示端点占列、横排时还会经过 hook；复合体自己排列的成员不占列，横向此时就要定下。
     * 可以返回画在这个端点上、此时已能确定的墨迹（相对墨迹盒左上角）：它不推开邻居，只让随后预留、包含这个附件的框容下它；
     * 横排时才知道的墨迹由 hook 记下（HorizontalLayoutHookContext.ink）
     */
    reserve?(host: LayoutHost, context: LayoutContext, inColumn: boolean): void | Readonly<Rect>;
    /** 相对于 Temporal 主体的绘制层；background 比内容先绘制 */
    readonly layer: "background" | "foreground";
    /** 横向求解前调用一次，登记横向约束、检查依赖行划分的限制；lines 同 AttachmentLayoutContext.lines */
    prepareHorizontal?(lines: readonly LineView[], context: LayoutContext): void;
    /**
     * 几何读到的一切（见 AttachmentRead），缺省为 endPoints 加上相邻端点所跨各行的行结构（中间行落到无自身实高主体且未被贯穿的容器行时升入其分组框架，使避让型延续能看见子树）；横向准备之前由每个尝试认领它的域按本域的 lines 各调用一次，不读位置，结果不跨调用复用。
     * 附件在读到的每个谱面行上各测一段，框架是这一行读到的最近公共行（跨行时连同其分组），内部相对位置已定，占用只撑开框架，
     * 因此附件推不动它读到的行；子域据此认领附件。什么也不读的附件不画
     */
    reads?(lines: readonly LineView[], context: LayoutContext): readonly AttachmentRead[];
    /** 附件在谱面行 context.line 上的一段几何 */
    createGeometry(context: AttachmentLayoutContext): AttachmentGeometry;
}
export function isLayoutAttachment(attachment: object): attachment is LayoutAttachment {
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

/** attachment 报出的一块几何，计入外接盒；line 是所在的谱面行，由引擎写入 */
export type LayoutRegion = Rect & { sourceSpan?: SourceSpan; line?: number };
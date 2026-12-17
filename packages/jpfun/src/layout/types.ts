import type { Painter, TextMeasurer } from "../render/types.js";
import type { Extent, Track } from "../lowering/track.js";
import type { Fraction } from "../fraction.js";
import type { TemporalNodeBase } from "../functions/temporal.js";
import type { SourceSpan } from "../parser/types.js";
import type { PageConfig } from "./page.js";
import type { LoweringAttachment } from "../lowering/types.js";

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
    /**
     * 段距元素：只交给求解算法的那条段距轨（见 HorizontalLayoutHookContext.widen）。WL 与 margin_L 是这一列与前一列锚点之间的距离，
     * 不是这一列的宽度，右侧恒为 0。切片求解时首列的它属于片外的前一段（layoutHorizontalRegion 自动不计），取列自身的宽度时也不算
     */
    segment?: true;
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
    /**
     * 各列与后一列之间：0 自由；1 已锁定（只由 solve 写入），两列只能整体移动，X 给出它们的距离；
     * {@link SNUG} 紧排，求解时锁定为此刻的物理距离（两侧占用之和）加上列间隔，不留弹性间隙、不交给求解算法：此前写入的占用照样撑开它，之后不被撑满或跨行对齐拉开
     */
    readonly fixed: Uint8Array;
    /**
     * 各列与前一列（0 为左墙，末项为右墙）之间额外留出的硬间隔，挤压时不被压缩
     * 间隔不属于任何一列：跨过它的定宽框把它算进去，止于它或从它开始的不算。只含一列的 hook 可以写入这一列之前的间隔，
     * 跨过它的 hook 都在其后执行，因此都能读到；止于它之前的 hook 都已执行（跨入含这一列的锁定区间而推迟的除外，它们只会再撑开前面的段），
     * 前面的距离可以按已解的读，例如五线谱的行首记号
     */
    readonly gaps: Float64Array;
    /**
     * 列 c 与后一列的锚点此刻至少相距多远：已锁定的是已解的距离；其余是两侧占用之和（同一行的几条轨按包络）加上间隔，与段距（widen）的较大者；
     * natural 时取自然距离（紧排的段没有弹性余量，仍取实宽）
     */
    distance(c: number, natural?: boolean): number;
    /**
     * 段距：让列 c 与后一列的锚点至少相距 hard、自然距离至少为 natural（缺省等于 hard），与 distance 同一把尺子（含间隔），写入取最大、与先后无关。
     * 这是两列之间的距离而不是哪一列的占用：不随刚性区间转记；已锁定的段不再改变，紧排的段只兑现实宽。
     * 例如跨几列的括线标号、长词按比例分到各段的宽度（hard），定宽框让内列的墨迹留在框里（只加自然距离，压缩时先于占用让步）。
     * 已够的段自然距离不变，但受挤时与占用一同受力
     */
    widen(c: number, hard: number, natural?: number): void;
    /**
     * 就地求解本区间 [start, end]，宽度 width 为首末列外沿之间的可用宽度（Infinity 为自然布局），fillMinRatio 见 layoutHorizontalRegion；
     * 用本行的求解算法，含同一行的避让、区间内的间隔与锁定。之后本区间全部锁定，成为刚体：每个 hook 之后框架把区间里越出首（末）列的占用投影到首（末）列，
     * 外层只读首末列；一侧没有占用的列不投影。只有登记为锁定的 hook 可以调用
     */
    solve(width: number, fillMinRatio?: number): void;
    /**
     * 登记这个 hook 的附件画到了元素一侧距锚点 extent 处（可以越过相邻的列），不影响求解，只供包住它的框按作用域容下；
     * 占用另写在元素上。附件身份取 lowering 里登记的那一个（画法被替换时也是）；本轮不画的附件、已知在这一行没有段的附件与主体登记的 hook 不记
     */
    ink(element: LayoutElement, side: "L" | "R", extent: number): void;
}

/**
 * 横向布局 hook；可以返回一个收尾函数，在本行的横向全部完成（求解、跨行小节对齐、页边距）之后执行一次，
 * 用来摆放不由时间列决定横坐标的主体，例如谱头侧栏各行从槽边界向内依次排列
 */
export type HorizontalLayoutHook = (context: HorizontalLayoutHookContext) => void | (() => void);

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

/**
 * 本轮排版的上下文：资源、行划分、已建的主体与本轮私有数据
 *
 * 记谱法工厂、横向准备、附件的 reserve / reads 与装饰 handler 都只读它；只有画法准备主体时（prepareLayout）能新建、准备主体
 */
export interface LayoutContext extends LayoutResources {
    lineOf: LineOf;
    /** 节点在本轮排版中的主体；还没有主体、或主体的几何还没定下（自己没准备完，也不是已准备完的复合体摆放的成员）时抛错（排版结果的 hostOf 则返回 undefined） */
    hostOf(node: TemporalNodeBase): LayoutHost;
    scratch: Scratch;
}

/** 画法准备主体（HostPainter.prepareLayout）时的上下文：另能为成员建主体、准备成员与排版内部子域 */
export interface LayoutPrepareContext extends LayoutContext {
    /** 节点在本轮排版中的主体，没有时新建；折叠成员的主体由复合体按需取得并自行准备 */
    hostOf(node: TemporalNodeBase): LayoutHost;
    /**
     * 把一个可见主体准备成横向布局可以直接消费的状态，返回完整占用的宽度；每个主体只准备一次
     *
     * 依次执行画法的 prepareLayout、host.addon 对应的装饰、装饰排列、节点声明的四边微调（adjustLayout），最后是以它为端点的附件的 reserve。
     * 执行后固有宽高、端口、装饰与排版范围均已冻结，弹簧参数在本域的横向准备之前补齐缺省值、横向准备时仍可调整；box.y 为 0，box.x 使完整占用的左沿位于 0。
     * 复合体（如 up 的和弦成员）对成员调用它，按返回的宽度与 box.x 排列成员，成员因此与顶层主体经过完全一致的准备流程。
     * 只接受本轮尚未开始准备的主体：重复准备或在自己的准备中重入都报错
     */
    prepareHost(host: LayoutHost): number;
    /**
     * 按正文规则排版复合体内部的子域，返回排好的块：一个刚性的主体，复合体把它作为成员放置并绘制它的成员
     *
     * columns 非空，外层表示先后、内层是同列的不同声部，成员位于 root 的 Track 树上。
     * 块的 box 给出宽高与根轨的视觉轴，members 与 columns.flat() 一一对应，是成员相对块左上角的布局位置。
     * 候选附件包括 attachments 里没有端点的内容附件，以及端点全部落在成员上的关系附件，后者写在哪里都算：
     * 它们的横向约束在块内执行；读到的一切都在块内的在块内一次定尺寸，与正文一起放置、平移与绘制，其余交给外层测量。
     * 外层只看得到 owner，私有轨归入 owner 所在的轨。
     * 块只用于放置：它的 node 是 owner，但不是 owner 的主体，块内成员由 owner 的画法绘制。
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
 * attachment 在谱面行 line 上生成一段几何时的上下文，纵向查询都在这一行
 *
 * 纵向只看得见自己在这一行的框架（见 LayoutAttachment.reads）：按轨查询框架之外的行会抛错，整行查询只含框架之内的行。
 * 查询给出的纵向位置与主体的 box 同一坐标系；横向拓扑与主体的 x（lines、hostOf）各行都可读，主体的 y 只对 reads 里的节点有意义（这一段随它们平移），其余的纵向用查询；
 * 按行号的查询（pageOfLine、rowOf、lineSpan）只接受本域有视图的行。
 * 测量至多两次：定尺寸时以框架的视觉轴为 0，坐标只在框架内部有意义；锚的后置平移彼此不一致时在最终坐标里重测，主体已施加平移
 */
export interface AttachmentLayoutContext extends LayoutContext {
    pageOfLine(line: number): Readonly<PageConfig>;
    lines: readonly LineView[]; // 已完成横向求解的时间列拓扑与主体
    readonly line: number;
    /**
     * 轨在谱面行 line（缺省为这一行）上所在的行，以行首轨代表：私有轨先归入本域的轨，这一行缺席的轨归最近的在场祖先，
     * 并入的成员归宿主行（Notation.sameRow）。在场是子树在这一行有主体或被贯穿；分部（非 samePart 分组的成员）在同组有成员在场时也在场，是空槽。
     * 按轨的纵向查询都先经过它，因此缺席的轨读到的是代表它的行；不在本域的轨抛错
     */
    rowOf(track: Track, line?: number): Track;
    getVisualAxis(track: Track): number;
    /**
     * 声部的谱身上下沿，见 Notation.staffExtent；undefined 时调用方按简谱的单行字身估计。
     * 画出的谱表是行结构：读到它的段纵向锚定在行上，读到的主体后置平移时这一段在最终坐标里重测，谱表不随它们移动；
     * 简谱的谱身就是主体，估计值随它们移动
     */
    staffExtent(track: Track): Readonly<Extent> | undefined;
    /**
     * 范围内已定占用的上下沿，什么也没有时为 undefined；给出 track 时只看它所在的行
     *
     * 范围有两种：两端点之间的闭区间列，或与全局 x 区间 { left, right } 横向相交（仅接触边缘不算，空区间什么也不含）。
     * 对象端点沿 foldedInto 上溯到本域的列，跨行对象区间自动截取本行部分；省略范围表示整行。
     * 子域对外是一个主体，正文查询不进入它的内部。
     * 主体按查询列或 x 区间筛选，归入它所在的行（见 rowOf）；attachment 按占用的横向范围或 x 区间筛选，归入它的框架轨。
     * attachment 部分只看得见此前测量的：内层框架的与同一框架里先登记的，也就是「后测量的排在外层」。
     * 避让型 attachment 用它把自己排到已有内容之外。
     */
    getRangeExtents(range?: LayoutRange | { left: number; right: number }, track?: Track): Readonly<Extent> | undefined;
    /**
     * 附件在这一行的区域；不在这一行或记谱法不画的返回 undefined，本轮没有登记的报错，内层子域的附件给出它在本域坐标下的区域。
     * 依赖须落在调用者的框架之内并已测量，声明在 reads 里即可保证；取过的附件与读到的节点一样是几何的锚
     */
    regionsOf(attachment: LayoutAttachment): readonly LayoutRegion[] | undefined;
    /**
     * 谱面行 line 的横向结构，取排版位置（横排之后、后置平移之前），钉在行首、行尾的一端因此不随端点移动：
     * left 是 track 所在的行首个占时值主体的左边界，跳过行首的声部名等前缀；这一行是空槽时取它所在分组的，都没有时取全行最早的，再没有取版心左沿。
     * right 是全行主体的最大右边界，空行取版心右沿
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
    /**
     * 本轮在这个主体上生成装饰的函数修饰，缺省取自 node.addon
     * 复合画法可在准备成员前把它转交给成员主体，例如 up 的减时线画在宿主数字下方；
     * 画法也可在 prepareLayout 中换成去掉若干键的副本，不画它表达过的装饰（不要原地修改，它与节点共享）
     */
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
    /**
     * 本轮装饰：prepareLayout 可加入主体自带的装饰（如下八度点），
     * 引擎再加入 host.addon 对应 handler 的结果，统一排列后在主体之后绘制
     */
    decorations: LayoutDecoration[];
    /**
     * 复合体的成员主体（不在时间列里）及其 box 左上角相对本 box 左上角的位置，由 prepareLayout 写入；
     * 引擎每次移动主体（横排、纵向放置、后置平移）都据此同步成员的 box.x/y，成员的成员随之同步。成员仍由复合体的 paint 绘制
     */
    members?: readonly { readonly host: LayoutHost; readonly x: number; readonly y: number }[];
    /** 画法私有、绘制时还要用的数据，由 painter 在 prepareLayout 中写入；它随排版结果存活，只在准备、横排期间用的中间量放局部变量或 context.scratch */
    data: D;
}


/**
 * 主体画法，由引擎按 prepareLayout → 装饰排列 → prepareHorizontal → paint 的顺序调度
 *
 * 可见节点自身就是默认实现，记谱法可以替换它：节点提供语义，host 承载本轮几何。
 * 装饰排列与节点声明的微调之后，以它为端点的附件为它预留空间（LayoutAttachment.reserve）。
 * 画法随排版结果的主体存活，与 paint 一样不应捕获本轮的状态：准备期要用的本轮数据从 context.scratch 取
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
     * 注册在 LayoutElement 归一化后、求解前执行的横向布局 hook，只能在本域的横向准备（主体与附件的 prepareHorizontal）中调用，其余时候抛错
     * range 两端不在本行时忽略。locks 为真时 hook 定下区间内的间距（solve），锁定的区间只能嵌套或分离。
     * 不锁定的 hook 跨入锁定的区间（首列在它之前、末列在它之内）时推迟到它之后、以它的末列计。hook 按末列从左到右执行，末列相同时内层先：
     * 首列靠右的先，首列相同时原区间短的先，原区间相同按登记顺序（作用域内的附件先登记）。因此嵌套的由内向外，锁定的区间先看到其中的约束，
     * 跨入它的约束按它定下的距离分配到它之外的段；止于某列之前的约束都先于只含这一列的执行，后者读得到它们解出的距离（推迟的除外）
     */
    registerHorizontalLayoutHook(range: LayoutRange, hook: HorizontalLayoutHook, locks?: boolean): void;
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
 * 一次 layout 中生成并保留到 paint 阶段的装饰对象
 *
 * 实例有两种来源：prepareLayout 直接加入；host.addon 对应的 LayoutDecorationHandler 在其后创建
 * 两者都在创建时就拿到了宿主，因此回调不再重复传入它；实例可以在返回前调整 host.box，例如 dot 先扩张主体宽度
 * 由引擎统一分配上下空间，place 的坐标相对主体定位矩形；装饰是墨迹，进入内容边界，只占位不画的空间用 reserveHost
 *
 * 当前内置示例：
 * - dot：handler 生成只负责横向扩宽和绘制的装饰，不声明 below；
 * - div：handler 生成减时线装饰，使用 order=0，排在主体下方最内层；
 * - note 八度点：prepareLayout 直接加入装饰，使用 order=100
 *
 * LayoutDecoration 不是 addon 语义本身。实例可以用闭包保存本次测量参数和 place 结果，因此由本轮主体的 decorations 持有到 paint 结束。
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

/**
 * 一次 attachment 在一个谱面行上放置产生的几何
 *
 * 每次 createGeometry 都必须返回一个新结果。几何只能由框架内的相对位置与读到的对象决定：引擎可能把定尺寸的结果随框架与读到的对象平移后直接用于绘制，
 * 也可能在最终坐标里重测
 */
export interface AttachmentGeometry {
    /** 绘制与命中的真实边界；同时是外接盒和缺省的占用 */
    readonly regions: readonly LayoutRegion[];
    /** 可选的占用：撑开框架、给之后测量的附件避让，横向区间也决定居中分组是否让位；缺省时直接使用 regions */
    readonly occupancy?: readonly LayoutRegion[];
    /**
     * 排版结果持有它，因此只应持有几何：context 只在测量期间借用。生成它的函数里不要有捕获 context 的回调，
     * 同一作用域里的闭包共享环境，会让结果挂住本轮的上下文
     */
    paint(painter: Painter): void;
}

/**
 * reads 的一项，决定附件在哪些谱面行上各有一段、各段的框架与锚：
 * - 节点：它所在谱面行上它的那一行；节点是这一段的锚
 * - LineView：这一整行，框架是整棵 Track 树，在其中最后测量；只给视野，不是锚
 * - 附件：它在各行的几何，先于读者测量；测量时实际取过的段是锚。登记了但本轮不画的附件不是读项；读图在任何一个域里都不能有环
 * - { line, track }：谱面行 line 的行结构（行首、行尾，见 AttachmentLayoutContext.lineSpan），依托 track 在这一行所在的行（缺席时是代表它的行）；
 *   这一段横向锚定在行结构上。line 可以是省略的尾行（lineOf 给出的行数），那里没有视图，不成段
 *
 * 正文里读到没登记的附件、不在本轮 Track 树上的轨、不存在的行或认不出的对象时报错；子域里读到块外的一切都交给外层
 * - { line, track, through: true }：贯穿 track 在这一行所在的行（如这一行的谱表）：缺席的声部因此在场，两轴都锚定在行结构与行轴上，
 *   框架轨的居中分组因此不再落在宿主轴上
 */
export type AttachmentRead = TemporalNodeBase | LineView | LayoutAttachment | { readonly line: number; readonly track: Track; readonly through?: boolean };

/**
 * lowering 产生的无时间关系定义
 *
 * 实例只保存 lowering 冻结的语义，排版期只读；本轮中间量放 context.scratch，几何每次由 createGeometry 新建。
 * 声明的平移（adjustLayout）由引擎在定位之后施加到绘制几何，createGeometry 不应自行平移
 */
export interface LayoutAttachment extends LoweringAttachment {
    /** 几何端点：决定横向约束在哪个域执行、哪些子域把它列为候选（几何归属由 reads 决定）。不表示内容包含或播放端点投影 */
    readonly endPoints?: readonly TemporalNodeBase[];
    /**
     * 绘制分组的语义类型，SVG 输出为 `<g data-kind>`；缺省或空串表示不开组
     * 同一个值只对应一种图形，不应与时值对象的 kind 重名；取值规则见 render 文档
     */
    readonly kind?: string;
    /**
     * 用 reserveHost 要求端点的排版范围至少伸到多远，超出内容的部分是纯留白，例如连音线在端点上方留白、滑音让出横向空间
     * 在端点的尺寸、装饰与微调确定后按登记顺序对每个端点调用，不论本轮由哪种记谱法负责这个节点；
     * 复合体内的端点同样经过这里，因此和弦成员上的框也能撑开成员。
     * inColumn 表示端点占列、横排时还会经过 hook；复合体自己排列的成员不占列，横向此时就要定下。同行别的主体可能还没准备，只按身份比较；横向约束在 prepareHorizontal 登记。
     * 可以返回这个附件画在这个端点上、此时已能确定的墨迹（相对墨迹盒左上角），如滑音线高出数字的尖端、单主体框的上下框线：
     * 它不推开邻居，只让随后预留、作用域包含这个附件的框容下它（框把它并入成员的排版范围）；
     * 横排时才知道的墨迹由 hook 记下（见 HorizontalLayoutHookContext.ink）；画法不生成几何时不计。
     * 返回的墨迹是此时作出的承诺，之后不因附件在这一行没有段而撤销，拿不准的横向范围应留给 hook
     */
    reserve?(host: LayoutHost, context: LayoutContext, inColumn: boolean): void | Readonly<Rect>;
    /** 相对于 Temporal 主体的绘制层；background 比内容先绘制 */
    readonly layer: "background" | "foreground";
    /**
     * 全部正文行横向求解前调用一次：适合需要跨行视角的附件（如跨行连线）
     * lines 按行号索引，子域里只有自己所在的一行；不得改变对象/列顺序。
     * 依赖行划分的限制（如连梁只连同行相邻的主体）也在这里检查，它们是这种画法画不了的情形
     */
    prepareHorizontal?(lines: readonly LineView[], context: LayoutContext): void;
    /**
     * 几何读到的节点、行与附件（见 AttachmentRead）；缺省为 endPoints，相邻两个端点跨行时再加上所跨各行的行结构 { line, track }：
     * 较晚一行依托较晚端点的轨，其余依托较早端点的轨。
     * 每个测量域在行划分确定之后、横向准备之前调用一次，只依赖行结构与宿主准备时定下的测量（如 lyric 端口、文字宽度；不含横排前才发布的 system.left），不读位置；lines 同 prepareHorizontal 按行号索引，宜返回小而具体的读项。子域据此认领附件：读到的一切都在块内才归它，否则交给外层测量；
     * 横向约束（prepareHorizontal）则在包含全部端点的最内层域执行。记谱法不画的附件不是读项
     *
     * 附件在它读到的每个谱面行上各测一段（createGeometry），各段的框架只由这一行读到的决定：都在同一行时是这一行，否则是它们最近的公共轨连同其全部分组。
     * 附件在框架内部的相对位置确定之后才测量，占用只撑开框架：行框架让该行的分组排到它外面，
     * 分组框架只扩大整体外沿而不拉开内部，因此附件永远推不动它读到的行。
     * 一段的锚的后置平移逐轴一致时这一段整体随它移动，不一致时在最终坐标里重测，没有锚的轴随附件读到的全部节点。什么也不读的附件不画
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

/**
 * attachment 报出的一块几何（全局坐标），计入外接盒；没有另给 occupancy 时也是附件在这一行框架里的纵向占用
 *
 * 区域是普通数据，平移时引擎按属性复制。line 是它所在的谱面行，由引擎在绘制几何上写入，附件不必填写；页级附件没有
 */
export type LayoutRegion = Rect & { sourceSpan?: SourceSpan; line?: number };
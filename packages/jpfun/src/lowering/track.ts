import type { Scratch } from "../layout/types.js";

/**
 * 纵向占用的上下沿；相对某条基线时约定 top <= 0 <= bottom
 */
export interface Extent {
    top: number;
    bottom: number;
}

/** measure 给出的单个成员的局部位置 */
export interface TrackPlacement {
    /**
     * 成员在本行实际占用的范围
     * 允许与传入值不同：例如 voices 会给本行缺席的成员补一个默认高度的空槽
     */
    extent: Extent;
    /** 成员基线相对宿主基线的偏移 */
    offset: number;
}

/**
 * 测量一组成员在分组局部坐标中的位置
 *
 * 间距属于声明分组的函数自己（如 stack、voices 的 gap 参数），引擎不提供
 *
 * @param members 每个成员的完整子树占用；null 表示该成员本行没有任何内容
 * @param scratch 本轮排版的暂存，供 measure 与 place 之间传递中间量
 * @param host    没有 place 的分组缺省落在宿主轴上；宿主行的内容与分组同时出现（如贯穿整行的谱表、越过分组的连线）时给出宿主行的完整占用，
 *                成员应排在它之外，不理会它就是选择照旧重叠
 * @returns       与 members 等长；null 表示该成员本行不占位
 */
export type MeasureFn = (
    members: readonly (Extent | null)[],
    scratch: Scratch,
    host?: Extent,
) => readonly (TrackPlacement | null)[];

/**
 * 宿主与分组都完成测量后，决定整个分组相对宿主基线的偏移
 *
 * 声明了 place 的分组先测量成员，再按声明顺序与让位的分组一起贴到宿主之外；让位的分组到这时才测量。
 * 因此调用时先声明的分组都已测量并定位，后声明的不一定：经 scratch 读别的分组的测量结果时，那个分组须先声明
 */
export type PlaceFn = (host: Extent, group: Extent, scratch: Scratch) => number;

/**
 * parallel 节点的分轨与纵向排列声明
 *
 * 这是具体函数唯一需要提供的纵向信息。LoweringContext 据此分配音轨，
 * layout 据此求解纵向轴；两者都不需要知道声明它的是 stack、voices 还是别的什么。
 */
export interface TrackArrangement {
    /**
     * 音轨复用键：同一宿主上 laneKey 相同的多次出现共用同一批音轨（同一条基线）
     * 例如 stack 用 "stack"，voices 用 `voices/成员数`
     */
    laneKey: string;
    /**
     * 哪个成员就地留在宿主轨上，缺省为 0
     * stack 用默认值以保证宿主的旋律主线不被打断；voices 传 null 表示宿主不是成员
     */
    hostIndex?: number | null;
    /**
     * 成员是宿主分部里的临时声部，与宿主同属一个分部（stack 设 true），在某一行缺席时不占位，measure 对它返回 null；
     * 缺省各成分部，分部在分组出现的行上都占位，measure 给缺席的成员一个空槽（如 voices）
     */
    samePart?: boolean;
    /** 成员在分组局部坐标中怎么排列 */
    measure: MeasureFn;
    /** 需要完整宿主占用才能定位时声明；缺省表示分组直接落在宿主基线上 */
    place?: PlaceFn;
}

/** 一组由同一个 parallel 函数派生出来的分支音轨 */
export interface TrackGroup {
    readonly laneKey: string;
    /** 只含分支音轨，不含宿主；顺序即书写顺序 */
    readonly members: Track[];
    readonly measure: MeasureFn;
    readonly place?: PlaceFn;
}

/**
 * 纵向音轨
 *
 * 一条 Track 就是谱面上的一条基线。它描述“谁挂在谁上面/下面”的静态拓扑，不保存任何布局求解结果
 * 每一行的实际纵向轴由 layout 独立解出并存在自己的表里，因此 Track 本身是可以安全共享的不可变值
 *
 * “音乐上是不是同一条轨”与“视觉上是不是同一条基线”默认是同一个对象：两次出现要不要共用基线，由申请音轨时给出的 laneKey 决定（见 group）；
 * 记谱法还可以把分组成员并入宿主所在的行（Notation.sameRow），这一行缺席的轨落在最近的在场祖先上（见 AttachmentLayoutContext.rowOf）
 */
export class Track {
    /**
     * 挂在本轨上的分组；无需宿主定位的先合并，其余按声明顺序向外放置
     * 一个 group 理解为时间线上的一次分叉，但分叉模式相同会直接复用
     */
    readonly groups: TrackGroup[] = [];

    /** 本轨所属的声部根轨：根轨与分组分支各成声部；不在父轨分组里的子轨（如倚音私有根轨）延续父轨声部 */
    readonly voiceRoot: Track;

    /**
     * 本轨所属的分部（如合唱的一个声部组、钢琴的一只手），以分部的首轨代表：根轨与分组分支各成分部，
     * samePart 分组的分支是宿主分部里的临时声部，不在父轨分组里的子轨延续父轨分部。
     * 与 voiceRoot 正交：一个分部可以有多个声部，例如五线谱把一个分部画进一套五线；简谱不读它
     */
    readonly part: Track;

    /**
     * parent 是本轨从哪条基线分叉而来，根轨为 null；新声部据此继承力度这类持续状态
     * starts 是作为分组分支新开的单位：voice 是父轨分部里的新声部，part 连分部一起新开；缺省延续父轨的声部与分部
     */
    constructor(readonly parent: Track | null = null, starts?: "voice" | "part") {
        this.voiceRoot = parent && !starts ? parent.voiceRoot : this;
        this.part = parent && starts !== "part" ? parent.part : this;
    }

    /**
     * 申请一组分支音轨
     *
     * laneKey 相同的两次调用复用同一批 Track 对象，也就是共用同一条基线：
     * - stack 固定用 "stack"，让同一行里先后出现的多个 stack 落在同一条伴奏轨上，基线不抖；
     * - voices 用 `voices/成员数`，让成员数相同的块共线、成员数不同的块各自围绕宿主居中。
     *
     * 同一个 laneKey 首次注册的排列策略与分部归属生效，后续调用只负责按需扩充成员数量；没有成员的调用不算注册。
     */
    group(spec: TrackArrangement, count: number): TrackGroup {
        let group = this.groups.find(group => group.laneKey === spec.laneKey);
        if (!group) {
            group = { laneKey: spec.laneKey, members: [], measure: spec.measure, place: spec.place };
            if (count > 0) this.groups.push(group);
        }
        // 分部归属随首批成员定下，扩充时沿用
        const [first] = group.members;
        const starts = (first ? first.part === first : !spec.samePart) ? "part" : "voice";
        while (group.members.length < count) group.members.push(new Track(this, starts));
        return group;
    }
}
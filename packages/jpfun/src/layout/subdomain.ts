import type { TemporalNodeBase } from "../functions/temporal.js";
import type { Track } from "../lowering/track.js";
import type { LoweringAttachment } from "../lowering/types.js";
import { createHost, placeHost, settleBox } from "./host.js";
import { prepareHorizontalLine, type HorizontalWindow } from "./horizontal.js";
import type { createMeasurement } from "./measure.js";
import type { BoundNotation } from "./notation.js";
import { DEFAULT_PAGE_CONFIG, type PageConfig } from "./page.js";
import type { HorizontalSolver, HostPainter, LayoutHost, LayoutPrepareContext } from "./types.js";

/** 块只排列成员，成员由复合体绘制 */
const BLOCK: HostPainter = Object.freeze({ prepareLayout() {} });

/**
 * 本轮的子域调度：复合体准备主体时调用 layout 排好内部块
 *
 * 内容附件跟随声明位置，关系附件跟随端点；内层子域先准备，因此先认领。
 * 认领的附件在块内定尺寸，之后与正文一起放置、平移与绘制。
 */
export function createSubdomains(
    notation: BoundNotation,
    measurement: ReturnType<typeof createMeasurement>,
    prepare: (host: LayoutHost, inColumn: boolean) => number,
    solver?: HorizontalSolver,
) {
    return function layout(
        context: LayoutPrepareContext,
        owner: TemporalNodeBase,
        columns: readonly (readonly LayoutHost[])[],
        root: Track,
        declared: readonly LoweringAttachment[],
    ): LayoutHost {
        const members = columns.flat();
        const window: HorizontalWindow = {};
        const line = prepareHorizontalLine(columns, context.lineOf(members[0].node), notation.rowOf, window, true);
        const { view } = line;
        for (const member of members) prepare(member, true);
        // 块是子域的版心，块内的布局位置就是成员的位置
        const block = createHost(owner, BLOCK);
        const pageOfLine = (): Readonly<PageConfig> => ({ ...DEFAULT_PAGE_CONFIG, width: block.box.x + block.box.w, marginLeft: block.box.x, marginRight: 0 });
        // 候选是写在块内的附件与首端点在块内的关系
        const size = measurement.prepareDomain({ lines: [view], window, root, block, pageOfLine }, declared);

        // 按正文规则排版：零间隙自然横排，块的左右沿取最外的占用连同与左右墙的间隔
        const solved = line.layout(Infinity, solver);
        let left = Infinity;
        let right = -Infinity;
        for (const column of solved) {
            for (const { box, WL, WR } of column) {
                left = Math.min(left, box.x + box.anchor - WL);
                right = Math.max(right, box.x + box.anchor + WR);
            }
        }
        left -= solved.walls.left;
        right += solved.walls.right;
        for (const member of members) member.box.x -= left;
        for (const then of solved.finish) then();
        // 成员先落在行轴上，再沿 root 的 Track 树求轴并给附件定尺寸
        for (const member of members) placeHost(member, 0);
        block.box.w = right - left;
        const { solutions, blockContent } = size();
        const { axes, height } = solutions[view.index];
        block.box.h = height;
        block.box.visualAxis = axes.get(root)!;
        block.members = members.map(host => ({ host, x: host.box.x, y: axes.get(host.node.track)! - host.box.visualAxis }));
        settleBox(block, blockContent);
        return block;
    };
}

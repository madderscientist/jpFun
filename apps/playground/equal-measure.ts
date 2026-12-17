import {
  layoutHorizontalRegion, solveSpring, MERGE_KEY_ANCHOR, type HorizontalSolver,
} from "jpfun";

/** 一行内各小节等宽并撑满，小节内部仍用弹簧；求自然布局时退回弹簧 */
export const equalMeasureSolver: HorizontalSolver = (columns, rows, X, limit) => {
  if (!Number.isFinite(limit)) return solveSpring(columns, rows, X, limit);
  const last = columns.length - 1;
  const cells = (c: number) => columns[c].slice(0, rows);
  // 段距元素是与前一列的距离，不是这一列自己的宽度
  const edge = (c: number, side: "WL" | "WR") => Math.max(0, ...cells(c).filter(el => !el.segment).map(el => el[side]));
  // 1. 以小节线列和首末列分段；首段从左墙算起，含行首的拍号、调号
  const cuts = [0];
  for (let c = 1; c < last; c++) {
    if (cells(c).some(el => (el.time as { mergeKey?: unknown }).mergeKey === MERGE_KEY_ANCHOR)) cuts.push(c);
  }
  cuts.push(last);
  // 2. 版心减去中间边界列（小节线）自身的宽度后平分；首末列贴墙、算在小节内，各行小节线才能对齐。
  //    @rest 已与两侧小节线合并成一列，宽度在此扣除，不参与等分
  const own = (c: number) => (c > 0 && c < last ? edge(c, "WL") + edge(c, "WR") : 0);
  let space = limit;
  for (const c of cuts) space -= own(c);
  const target = space / (cuts.length - 1);
  // 3. 首列贴左墙，逐段用弹簧排并撑满到目标宽度，接在上一段的末列上
  X[0] = edge(0, "WL");
  for (let k = 1; k < cuts.length; k++) {
    const start = cuts[k - 1], end = cuts[k], part = columns.slice(start, end + 1);
    const local = new Float64Array(part.length);
    layoutHorizontalRegion(part, rows, local, new Uint8Array(part.length - 1), own(start) + target + own(end), solveSpring, 0);
    for (let i = 1; i < part.length; i++) X[start + i] = X[start] + local[i] - local[0];
  }
  return false; // 首末列已贴墙，框架不再改动；返回 false 使余量记为 0，不注水，也不看 fillRatio
};

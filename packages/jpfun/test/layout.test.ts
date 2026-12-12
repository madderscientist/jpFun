import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";

import { GraceTemporal } from "../src/functions/grace/index.js";
import { layoutDocument } from "../src/layout/engine.js";
import { getLayoutBounds } from "../src/layout/host.js";
import { chooseLineBreaks } from "../src/layout/lineBreak.js";
import { solveSpring } from "../src/layout/model.js";
import { isLayoutAttachment, type HorizontalSolver, type LayoutAttachment } from "../src/layout/types.js";
import { MERGE_KEY_ANCHOR } from "../src/functions/temporal.js";
import { compileScore } from "../src/pipeline.js";
import { assert, layoutContext, layoutOf, lower, nearly, recordCommands } from "./helpers.js";

/** 综合样例：数字、升降号、减时线、小节线、延音与文本 */
const result = compileScore(`1 #2'./ | - @text("进入")`, { rowGap: 12 }).layout;

/** 指定行内各小节线锚点的横坐标 */
const barAnchors = (layout: ReturnType<typeof layoutOf>, line: number) => layout.hosts
    .filter(host => layout.lineOf(host.node) === line && host.node.mergeKey === MERGE_KEY_ANCHOR)
    .map(host => host.box.x + host.box.anchor);
const sameXs = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => nearly(x, b[i]));

test("horizontalOnly 保留横向约束与子域尺寸，跳过文档放置、附件测量与分页", () => {
    const run = (horizontalOnly: boolean) => {
        const lowered = lower("@grace(1/@a,{@box({2/ 3/},padding=8px)}) 1/@b | @tie(a,b) @br() @stack({2/ 3/},{4})");
        const first = lowered.columns.flat().find(node => node.visual)!;
        let subdomainMeasured = 0;
        for (const attachment of lowered.attachments) {
            if (!isLayoutAttachment(attachment)) continue;
            const createGeometry = attachment.createGeometry.bind(attachment);
            attachment.createGeometry = context => (subdomainMeasured++, createGeometry(context));
        }
        let prepared = 0, placed = 0, docMeasured = 0;
        const onPlaced = first.onPlaced?.bind(first);
        first.onPlaced = host => { placed++; onPlaced?.(host); };
        const probe: LayoutAttachment = {
            layer: "foreground",
            prepareHorizontal(_lines, { hostOf }) { prepared++; hostOf(first).springConfig.alpha_R! *= 0.5; },
            createGeometry() { docMeasured++; return { regions: [], paint() {} }; },
        };
        lowered.attachments.push(probe);
        return {
            layout: layoutDocument(lowered, layoutContext, { horizontalOnly }),
            counts: { subdomainMeasured, prepared, placed, docMeasured },
        };
    };
    const complete = run(false);
    const horizontal = run(true);
    const geometry = (layout: typeof complete.layout) => layout.hosts
        .map(host => [layout.lineOf(host.node), host.box.x, host.box.w, host.box.h, host.box.anchor]);
    deepStrictEqual(geometry(horizontal.layout), geometry(complete.layout));
    assert(horizontal.layout.lineCount === complete.layout.lineCount, "横向测量必须保留全部行");
    assert(horizontal.counts.subdomainMeasured > 0, "子域内部附件仍须参与复合体尺寸计算");
    deepStrictEqual(horizontal.counts, {
        subdomainMeasured: horizontal.counts.subdomainMeasured,
        prepared: 1, placed: 0, docMeasured: 0,
    });
    assert(complete.counts.placed > 0 && complete.counts.docMeasured > 0,
        "默认布局必须继续执行放置和附件测量");
    deepStrictEqual(horizontal.layout.attachments, []);
    deepStrictEqual(horizontal.layout.pages, []);
    deepStrictEqual(horizontal.layout.bounds, { x: 0, y: 0, w: 0, h: 0 });
    deepStrictEqual(horizontal.layout.diagnostics, complete.layout.diagnostics);
});

test("local endpoint attachments participate in subsequent range avoidance", () => {
    for (const first of ["@dyn(a,b,24)", "@tie(a,b)"]) {
        for (const wrap of [(body: string) => body, (body: string) => `@grace(1,{${body}})`]) {
            const source = wrap(`2@a 3@b ${first} @dyn(a,b,24)`);
            const result = layoutOf(source);
            const before = result.attachments.find(attachment => attachment.sourceSpan?.start === source.indexOf(first));
            const after = result.attachments.find(attachment => attachment.sourceSpan?.start === source.lastIndexOf("@dyn"));
            assert(before && after && before !== after, "expected two distinct endpoint attachments");
            assert(after.regions[0].y + after.regions[0].h <= before.regions[0].y,
                `a later dynamic must clear the preceding relation in both document and local ranges: ${source}`);
        }
    }
});

test("endpoint occupancy remains isolated between compressed local sequences", () => {
    const group = "@grace(1,{2@a 3@b @tie(a,b) @dyn(a,b,24) @dyn(a,b,24)})";
    assert(nearly(layoutOf(group).bounds.h, layoutOf(Array(30).fill(group).join(" ")).bounds.h),
        "endpoint attachment buckets must not leak into adjacent grace groups under compression");
});

test("document ranges across a multi-voice grace avoid every voice", () => {
    const source = "1@a {3 & 5}>2 4@b @dyn(a,b,24)";
    const layout = layoutOf(source);
    const grace = layout.hosts.find(({ node }) => node instanceof GraceTemporal)?.node;
    const hairpin = layout.attachments.find(attachment => attachment.sourceSpan?.start === source.indexOf("@dyn"));
    assert(grace instanceof GraceTemporal && hairpin, "expected a grace and a hairpin");
    assert(hairpin.regions[0].y + hairpin.regions[0].h <= Math.min(...grace.graces.map(member => layout.hostOf(member)!.box.y)) + 1e-6,
        "a document range must clear the upper grace voice");
});

test("repeated placement synchronization and painting do not accumulate offsets", () => {
    const sources = [
        "@adjust(@up(1,3), dx=3px, dy=-4px) 2",
        "@adjust(@grace(@box(1,padding=5px),{@box({2 3},padding=8px)}),dx=7px,dy=-4px) 2",
        "@adjust({1@a}, dx=5px) 2@b @tie(a,b,height=60px)",
        "@head(left={@text(L)}, center={@box(@text(C))}, right={@text(R)}) @br() 1",
    ];
    for (const source of sources) {
        const layout = layoutOf(source);
        const boxes = layout.hosts.map(object => ({ ...object.box }));
        const commands = recordCommands(layout);
        for (let repeat = 0; repeat < 2; repeat++) {
            for (const host of layout.hosts) host.painter.onPlaced?.(host);
            deepStrictEqual(recordCommands(layout), commands);
            deepStrictEqual(layout.hosts.map(object => ({ ...object.box })), boxes);
        }
    }
});

test("综合样例的每个 LayoutBox 都有效且保持横向顺序", () => {
    assert(result.hosts.length === 5, `Expected 5 visible objects, got ${result.hosts.length}`);

    let previousX = -Infinity;
    for (const { box } of result.hosts) {
        assert([box.x, box.y, box.w, box.h, box.anchor, box.visualAxis].every(Number.isFinite), "Every LayoutBox field must be finite");
        assert(box.w > 0 && box.h > 0, "Visible objects must have positive size");
        assert(box.anchor >= 0 && box.anchor <= box.w && box.visualAxis >= 0 && box.visualAxis <= box.h,
            "anchor and visualAxis must stay inside the box");
        assert(box.x >= previousX, "Single-track objects must keep horizontal order");
        previousX = box.x;
    }

    const decoratedNote = result.hosts[1];
    assert(decoratedNote.decorations.length === 3, "octave dots, dot and div must create independent decorations");
    assert(decoratedNote.box.w > decoratedNote.size * 0.62, "dot must extend the note width");
    assert(getLayoutBounds(decoratedNote).h > decoratedNote.size, "div or octave dots must extend occupied height");
});

test("增时线与附点之间保留细小间隙", () => {
    const commands = recordCommands(layoutOf("1 -."));
    const dash = commands.find(command => command.kind === "rect");
    const dot = commands.find(command => command.kind === "circle");
    assert(dash?.kind === "rect" && dot?.kind === "circle", "应绘制一根增时线和一个附点");

    const gap = dot.cx - dot.r - (dash.x + dash.w);
    assert(gap > 0 && gap < 22 * 0.2, `增时线与附点应留一丁点间隙，实际为 ${gap}px`);
});

test("solver 替换正文行、hook 子区间与局部序列的求解算法", () => {
    // 次数 = 正文行 + 各内层排版：@box 定宽区间、@head 三槽、@up 成员序列与和弦、@grace 倚音子域与宿主序列
    for (const [source, expected] of [
        ["@box({1 2}, width=100px) 3", 2],
        ["@head(left={@text(L)}, center={@text(C)}, right={@text(R)})", 4],
        ["@up(1,3,5) 2", 4],
        ["@grace(3,{1 2})", 3],
    ] as const) {
        let calls = 0;
        const counted = compileScore(source, { solver: (...args) => (calls++, solveSpring(...args)) }).layout;
        assert(calls === expected, `内层排版也必须调用注入的算法: ${source} 调用 ${calls} 次`);
        deepStrictEqual(recordCommands(counted), recordCommands(layoutOf(source)), source);
    }
});

test("自定义求解算法按时值等比排列，@box 定宽仍由框架保证", () => {
    const t = (columns: Parameters<HorizontalSolver>[0], c: number) => columns[c][0].time.t.toNumber();
    const proportional: HorizontalSolver = (columns, rows, X) => {
        for (let c = 0; c < columns.length; c++) {
            let x = c > 0 ? X[c - 1] + (t(columns, c) - t(columns, c - 1)) * 24 : 0;
            for (let r = 0; r < rows; r++) {
                x = Math.max(x, c > 0 ? X[c - 1] + columns[c - 1][r].WR + columns[c][r].WL : columns[c][r].WL);
            }
            X[c] = x;
        }
        return true;
    };
    const anchors = compileScore("@key(C) @meter(4,4) 1 - 2 3", { solver: proportional, horizontalOnly: "natural" })
        .layout.hosts.slice(-4).map(object => object.box.x + object.box.anchor);
    assert(anchors.slice(1).every((x, i) => nearly(x - anchors[i], 24)), `每拍应相距 24px: ${anchors}`);
    const [first, , , , last] = compileScore("@box({1 2 | 3 4}, padding=0px, stroke=0px, width=200px) 5", { solver: proportional })
        .layout.hosts;
    assert(nearly(last.box.x + last.box.w - first.box.x, 200), "定宽 @box 的成员跨度由框架撑满，不依赖算法");
});

test("所有行超过半页时横向撑满，短行保持自然宽度", () => {
    const page = "@page(width=200px,left=10px,right=10px) ";
    const firstLine = (body: string, setting = page) => {
        const layout = layoutOf(setting + body);
        return layout.hosts.filter(host => layout.lineOf(host.node) === 0);
    };
    const right = (line: ReturnType<typeof firstLine>) => line.at(-1)!.box.x + line.at(-1)!.box.w;
    // 非末行、需要压缩的行与末行，只要超过半页都从左边界撑到右边界
    for (const body of ["1 2 3 4 @br() 5", "1 2 3 4 5 6 7 1 2 3 @br() 4", "1 2 3 4"]) {
        const line = firstLine(body);
        assert(nearly(line[0].box.x, 10) && nearly(right(line), 190), `the line must span the content width: ${body}`);
    }
    for (const body of ["1 2 @br() 3", "1 2"]) {
        assert(right(firstLine(body)) < 100, `a line shorter than half the content area must keep its natural spacing: ${body}`);
    }
    assert(right(firstLine("1 2 3 4 @br() 5", page.replace(")", ",fillRatio=1)"))) < 190,
        "fillRatio must control when a line expands to the content width");
});

test("可见附件保留最终区域与源码范围", () => {
    const samples = [
        `@box({1/@a 2/@b @tie(a,b) @beam(a,b)}, 2px, 1px) @tuplet({3 4}, 3)`,
        `@voices(@voice({1 2}, A, "你 好"), @voice({3 4}, B))`,
    ];
    for (const source of samples) {
        const layout = compileScore(source).layout;
        const visibleAttachments = layout.attachments.filter(attachment => attachment.regions.length > 0);
        assert(visibleAttachments.length > 0, "the source mapping sample must create visible attachments");
        for (const { sourceSpan } of visibleAttachments) {
            assert(sourceSpan && sourceSpan.start >= 0 && sourceSpan.end <= source.length,
                "every visible built-in attachment must expose a source span inside the document");
        }
    }

    const autoSource = `1/ 2/`;
    const autoBeam = compileScore(autoSource).layout.attachments.find(attachment => attachment.regions.length > 0);
    assert(autoBeam?.sourceSpan?.start === 0 && autoBeam.sourceSpan.end === autoSource.length,
        "an automatic attachment must map to the source range covered by its endpoints");
});

test("字号选项与解析期字号驱动所有几何缩放", () => {
    assert(layoutOf(`1`, 18).hosts[0].size === 18, "compileScore fontSize must initialize the root parse scope");

    const small = layoutOf(`1.// |`, 20).hosts;
    const large = layoutOf(`2.// |`, 40).hosts;
    for (let i = 0; i < 2; i++) {
        assert(nearly(large[i].box.w, small[i].box.w * 2) && nearly(large[i].box.h, small[i].box.h * 2),
            "dot, div and bar geometry must scale with the parse-time font size");
    }
});

test("重复调用 layoutDocument 重置 springConfig，不累乘连梁、小节线与谱头弹簧参数", () => {
    const lowered = lower(`@head(center={@text(标题)}, right={@text(作者)}) @br() 1/ 2/ | @up(3/, 5) 2>4 @arp({1^3})`);
    const first = layoutDocument(lowered, layoutContext);
    const snapshot = (layout: typeof first) => layout.hosts.map(node => ({
        box: { ...node.box },
        springConfig: { ...node.springConfig },
    }));
    const expected = snapshot(first);
    const commands = recordCommands(first);
    for (let pass = 0; pass < 2; pass++) {
        const again = layoutDocument(lowered, layoutContext);
        deepStrictEqual(snapshot(again), expected, "springConfig and boxes must remain idempotent across layout passes");
        deepStrictEqual(recordCommands(again), commands);
    }
});

test("相邻同小节数的无挤压撑满行通过注水投影对齐内部小节线，并兼容行首尾记号与定宽休止", () => {
    // 余量充足且含行首调号/拍号/反复线与行尾终止线差异时，内部 3 根小节线完全对齐
    const aligned = layoutOf(`
@page(width=900px)
@key(G) @meter(4,4) |: 1 2 3 4 | 5/ 6/ 7/ 1'/ 2'/ 3'/ 4'/ 5'/ | 6 5 4 3 | 2 - - - | @br()
1 2 3 4 | 5 6 7 1' | 2'/ 3'/ 4'/ 5'/ 6'/ 5'/ 4'/ 3'/ | 1 - - - |||
`);
    const line0Internal = barAnchors(aligned, 0).slice(1, -1);
    const line1Internal = barAnchors(aligned, 1).slice(0, -1);
    assert(line0Internal.length === 3 && sameXs(line0Internal, line1Internal),
        `两行的 3 根内部小节线应完全对齐: ${line0Internal} vs ${line1Internal}`);

    // 余量紧张（单行有余量但包络总宽超过行宽）时，在不挤压任何小节的前提下尽最大余量向邻行靠拢
    const tightPage = "@page(width=620px,left=10px,right=10px,fillRatio=0) ";
    const lineA = "1 2 | 3/ 4/ 5/ 6/ 7/ 1'/ 2'/ 3'/ 4'/ 5'/ | 6 7 | 1' 2' |";
    const lineB = "1 2 | 3 4 | 5/ 6/ 7/ 1'/ 2'/ 3'/ 4'/ 5'/ 6'/ 7'/ | 1' 2' |";
    const singleA = barAnchors(layoutOf(`${tightPage}${lineA}`), 0);
    const singleB = barAnchors(layoutOf(`${tightPage}${lineB}`), 0);
    const paired = layoutOf(`${tightPage}${lineA} @br() ${lineB}`);
    const pairedA = barAnchors(paired, 0);
    const pairedB = barAnchors(paired, 1);
    assert(nearly(pairedA[0], pairedB[0]) && nearly(pairedA[2], pairedB[2]),
        "首末内部小节线在下界一致时应保持对齐");
    assert(Math.abs(pairedA[1] - pairedB[1]) < Math.abs(singleA[1] - singleB[1]),
        "中间小节线应消耗可用余白向邻行靠拢");

    // 连续 4 行同小节数且全段包络不超宽时，4 行共享同一水位填充目标，消除中间行跳变
    const fourLines = layoutOf(`
@page(width=900px)
1/ 2/ 3/ 4/ 5/ 6/ 7/ 1'/ | 1 2 3 4 | 5 6 7 1' | 2 - - - | @br()
1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 6 - - - | @br()
1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 6 - - - | @br()
1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 1'/ 7/ 6/ 5/ 4/ 3/ 2/ 1/ |
`);
    const baseBars = barAnchors(fourLines, 0).slice(0, -1);
    for (let line = 1; line < 4; line++) {
        const current = barAnchors(fourLines, line).slice(0, -1);
        assert(sameXs(current, baseBars), `第 ${line} 行小节线应与首行完全对齐: ${current} vs ${baseBars}`);
    }

    // 成倍数小节行（如 4 → 2 → 4）共享细网格：2 小节行的中分小节线对齐 4 小节行的第 2 根小节线，且上下 4 小节行隔行对齐
    const proportional = layoutOf(`
@page(width=900px)
1/ 2/ 3/ 4/ 5/ 6/ 7/ 1'/ | 1 2 3 4 | 5 6 7 1' | 2 - - - | @br()
1 2 3 4 5/ 6/ 7/ 1'/ | 2/ 3/ 4/ 5/ 6/ 7/ 1'/ 2'/ 3' 4' | @br()
1 2 3 4 | 5 6 7 1' | 2'/ 3'/ 4'/ 5'/ 6'/ 5'/ 4'/ 3'/ | 1 - - - |
`);
    const prop0 = barAnchors(proportional, 0).slice(0, -1);
    const prop1 = barAnchors(proportional, 1).slice(0, -1);
    const prop2 = barAnchors(proportional, 2).slice(0, -1);
    assert(prop0.length === 3 && prop1.length === 1 && prop2.length === 3, "三行内部小节线数应分别为 3、1、3");
    assert(nearly(prop1[0], prop0[1]) && nearly(prop1[0], prop2[1]),
        `2 小节行的中间小节线应与上下 4 小节行的第 2 根小节线完全对齐: ${prop1[0]} vs ${prop0[1]}, ${prop2[1]}`);
    assert(sameXs(prop0, prop2), `隔着 2 小节行的上下两行 4 小节线应全部对齐: ${prop0} vs ${prop2}`);

    // 邻行含 @rest 锁死小节宽度且不小于邻行对应小节自然宽时，本行休止间隙保持固定，另一行自动对齐到该小节线
    const withRest = layoutOf(`
@page(fillRatio=0.3) @meter(4,4)
| 1 2 3 4 | @rest(1,width=100px) | 5 6 7 1' | @br()
| 1 2 3 4 | 5 6 | 7 1' 2' 3' |
`);
    const restLineBars = barAnchors(withRest, 0).slice(1, -1);
    const noteLineBars = barAnchors(withRest, 1).slice(1, -1);
    assert(restLineBars.length === 2 && sameXs(restLineBars, noteLineBars),
        `含 @rest 的邻行内部小节线应与普通行对齐: ${restLineBars} vs ${noteLineBars}`);
});

test("段内各行须整除最大小节数：2、6、4 小节相邻时 2 小节行的段不并入 4 小节行", () => {
    const page = "@page(width=1000px, fillRatio=0)";
    const two = "1 2 3 4 | 5 6 7 1' |";
    const six = "1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 6 5 4 3 | 2 3 4 5 | 1 - - - |";
    // 首小节加密，使 4 小节行一旦误入段就会可观测地拉动 2 小节行的小节线
    const four = "1// 2// 3// 4// 5// 6// 7// 1'// 1// 2// 3// 4// 5// 6// 7// 1'// | 5 6 7 1' | 2 3 4 5 | 1 - - - |";
    // 末行 5 小节与其余行都不成倍数，只用来让被比较的行都不是末行
    const five = "1 2 3 4 | 5 6 7 1' | 2 3 4 5 | 6 5 4 3 | 1 - - - |";
    const lines = (...rows: string[]) => layoutOf(`${page} ${rows.join(" @br() ")}`);
    const mixed = lines(two, six, four, five);
    const pair = lines(two, six, five);
    const tail = lines(six, four, five);
    for (const [line, reference, refLine] of [[0, pair, 0], [1, pair, 1], [2, tail, 1]] as const) {
        const actual = barAnchors(mixed, line), expected = barAnchors(reference, refLine);
        assert(sameXs(actual, expected),
            `第 ${line} 行小节线不应受不成倍数的邻行影响: ${actual} vs ${expected}`);
    }
});

test("整段超宽退回邻行对齐时，相邻的相同行共用对齐窗口", () => {
    const bar = (n: number) => Array.from({ length: n }, (_, i) => i % 7 + 1).join(" ");
    const row = (a: number, b: number) => `${bar(a)} | ${bar(b)} |`;
    const layout = layoutOf(`@page(width=640px, fillRatio=0) ${[row(18, 3), row(7, 7), row(7, 7), row(3, 18)].join(" @br() ")}`);
    const [first, second] = [1, 2].map(line => barAnchors(layout, line));
    assert(sameXs(first, second),
        `内容相同的中间两行小节线应对齐: ${first} vs ${second}`);
});

test("chooseLineBreaks 按全局失衡最小选择断点，并处理超宽单段、空段、首行起点与续行前缀", () => {
    const segs = (widths: number[], x = 0) => widths.map(w => w < 0 ? { left: Infinity, right: -Infinity } : { left: x, right: x += w });
    deepStrictEqual(chooseLineBreaks([], 400), []);
    deepStrictEqual(chooseLineBreaks(segs([200]), 400), []);
    deepStrictEqual(chooseLineBreaks(segs([200, 200, 200, 200]), 400), [1]);
    deepStrictEqual(chooseLineBreaks(segs([200, 600, -1, 200]), 400), [0, 1]);
    deepStrictEqual(chooseLineBreaks(segs([100, 100, 100, 100]), 1000, { maxSegments: 2 }), [1]);
    deepStrictEqual(chooseLineBreaks(segs([200, 200, 200], 120), 400, { originLeft: 0, continuationPrefix: 120 }), [0, 1]);
});

test("强制换页两侧的行不参与彼此的小节线对齐", () => {
    const page = "@page(width=900px, fillRatio=0)";
    const a = "1/ 2/ 3/ 4/ 5/ 6/ 7/ 1'/ | 1 2 3 4 | 5 6 7 1' | 2 - - - |";
    const b = "1 2 3 4 | 5 6 7 1' | 2'/ 3'/ 4'/ 5'/ 6'/ 5'/ 4'/ 3'/ | 1 - - - |";
    const joined = layoutOf(`${page} ${a} @br() ${b}`);
    assert(sameXs(barAnchors(joined, 0), barAnchors(joined, 1)), "同页相邻行应对齐，否则本用例无法区分");
    const split = layoutOf(`${page} ${a} @page() ${b}`);
    assert(sameXs(barAnchors(split, 0), barAnchors(layoutOf(`${page} ${a}`), 0)), "换页前的行应保持单行排版");
    assert(sameXs(barAnchors(split, 1), barAnchors(layoutOf(`${page} ${b}`), 0)), "换页后的行应保持单行排版");
});

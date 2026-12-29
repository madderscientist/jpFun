import { test } from "node:test";
import { deepStrictEqual, strictEqual, throws } from "node:assert/strict";

import { MERGE_KEY_VOICE } from "../src/functions/temporal.js";
import { layoutDocument } from "../src/layout/engine.js";
import { DEFAULT_PAGE_CONFIG, paginateLayoutLines } from "../src/layout/page.js";
import type { PlacedAttachment } from "../src/layout/types.js";
import { paintLayoutPages } from "../src/render/paint.js";
import { RecordingPainter } from "../src/render/recording.js";
import { renderLayoutPagesToSvg } from "../src/render/svg.js";
import {
    anchorX, assert, assertNear, attachmentCommands, compileValid, expectCompileError, expectDiagnostic, expectDiagnostics,
    expectLayoutError, expectLoweringError, firstRegion, layoutContext, layoutOf, lower, nearly,
    notesOf, playbackOf, playedNotes,
} from "./helpers.js";

const pagesOf = (source: string) => compileValid(source).layout.pages;
const textCommands = (attachment: PlacedAttachment) => attachmentCommands(attachment).filter(cmd => cmd.kind === "text");

test("换行、换页都是零时值标记，layout 才分配行号", () => {
    for (const [boundary, pages] of [["@br()", 1], ["@page()", 2]] as const) {
        const source = `1 2 ${boundary} 3 4`;
        const lowered = lower(source);
        const nodes = lowered.columns.flat();
        const control = nodes.find(n => n.addon?.breakBefore)!;
        assert(!control.visual && control.T.isZero(), source);
        if (boundary === "@page()") deepStrictEqual(control.ast.toString(source), boundary);

        const layout = layoutDocument(lowered, layoutContext);
        deepStrictEqual([layout.lineOf(control), layout.lineCount, layout.pages.length], [1, 2, pages]);
        deepStrictEqual(layout.hosts.map(host => layout.lineOf(host.node)), [0, 0, 1, 1]);
        assert(nodes.every(n => !("layoutLine" in n)), "layout must not store row numbers on time events");
        const [first, , next] = layout.hosts;
        assert(nearly(first.box.x, next.box.x) && next.box.y > first.box.y + first.box.h, source);
    }
});

test("两份布局复用同一批时间节点，各自保留控制事件和折叠端点的行归属", () => {
    const lowered = lower("1 @br() @up(3,5)");
    const [first, boundary, chord] = lowered.columns;
    const member = [...lowered.astToTemporal.values()].flat().find(n => n.foldedInto === chord[0])!;
    const split = layoutDocument(lowered, layoutContext);
    const joined = layoutDocument({ ...lowered, columns: [first, chord] }, layoutContext, { horizontalOnly: "natural" });
    deepStrictEqual([joined.lineOf(chord[0]), joined.lineOf(member)], [0, 0]);
    deepStrictEqual([split.lineOf(chord[0]), split.lineOf(member), split.lineOf(boundary[0])], [1, 1, 1]);
    throws(() => joined.lineOf(boundary[0]), RangeError);
});

test("空尾行上的标记保留插入位置，不额外渲染；页首保留实际行", () => {
    for (const [source, count, position] of [
        ["1 @br()", 1, 1], ["1 @br() @br()", 2, 2], ["1 @page()", 2, 1],
    ] as const) {
        const { layout, lowering } = compileValid(source);
        deepStrictEqual([layout.lineCount, layout.lineOf(lowering.columns.at(-1)![0])], [count, position], source);
    }
});

test("跨页震音仍可播放，排版失败也不改变播放结果", () => {
    const source = "@tremolo({1 @page() 2})";
    const lowered = lower(source);
    const plan = playbackOf(lowered);
    const reference = playbackOf(source.replace("@page()", " ".repeat("@page()".length)));
    deepStrictEqual(plan.diagnostics, []);
    deepStrictEqual(plan.durationSeconds, reference.durationSeconds);
    deepStrictEqual(playedNotes(plan), playedNotes(reference));
    expectDiagnostic(() => layoutDocument(lowered, layoutContext), "E_TREMOLO_CROSS_LINE");
    deepStrictEqual(notesOf(lowered), playedNotes(plan));
});

test("同一时间流重复排版不累加派生附件，折叠成员、小节号和空页保持一致", () => {
    const lowered = lower('@page(numbering="1/1", barNumbering="(1)") 1/ 2/ | @page() @page() @up(3/,5) 4/ |');
    const declarations = [...lowered.attachments];
    const first = layoutDocument(lowered, layoutContext);
    const svg = renderLayoutPagesToSvg(first);
    assert(svg.length === 3 && first.attachments.filter(a => a.kind === "beam").length === 2, "both score lines must generate beams");
    const second = layoutDocument(lowered, layoutContext);
    deepStrictEqual(renderLayoutPagesToSvg(second), svg);
    deepStrictEqual(lowered.attachments, declarations);
});

test("br 只换一行，行距由 gap 单处覆盖、@set 设置后续默认", () => {
    assert(layoutOf(`1 @br(2) 2`).lineCount === 2, "a positional br argument is a gap, not a line offset");
    const { hosts } = layoutOf(`@set(br.gap=5px) 1 @br() 2 @br(20px) 3 @set(br.gap=12px) @br() 4 @br(-3px) 5`);
    deepStrictEqual(hosts.slice(1).map((host, i) => Math.round(host.box.y - hosts[i].box.y - hosts[i].box.h)), [5, 20, 12, -3],
        "gap must override one break, @set must change later defaults, and negative gaps overlap lines");

    const lineTwoY = (gap: number) => {
        const layout = layoutOf(`@stack({1 @br(gap=${gap}px) 2}, {3 @br(gap=15px) 4})`);
        return layout.hosts.find(host => layout.lineOf(host.node) === 1)!.box.y;
    };
    assertNear(lineTwoY(8), lineTwoY(15), "simultaneous breaks must use the larger gap");

    const em = lower(`@set(fontsize=30) @set(br.gap=1em, br.minGap=0.5em) 1 @br() 2`).columns.flat()
        .find(node => node.addon?.breakBefore)?.addon?.breakBefore;
    deepStrictEqual(em, { gap: 30, minGap: 15 }, "em must resolve with the font size at the br call");
});

test("负行距把后一行移到首行上方时，自然页完整容纳两行并正确衔接下一页", () => {
    const layout = layoutOf("1 @br(-140px) 2 @page() 3");
    const [first, second, third] = layout.hosts.map(host => host.box);
    const { marginTop, marginBottom } = DEFAULT_PAGE_CONFIG;
    assertNear(second.y - first.y - first.h, -140, "the requested negative gap must be preserved");
    assertNear(second.y, marginTop);
    assertNear(layout.pages[0].bounds.h, first.y + first.h + marginBottom);
    assertNear(third.y, layout.pages[0].bounds.h + marginTop);
});

test("并行轨的同时刻 br 归并成一列，只换一次行；跨越换行点的持续事件报错", () => {
    const lowered = lower(`@stack({1 @br() 2}, {3 @br() 4})`);
    assert(lowered.columns.filter(column => column.some(node => node.addon?.breakBefore)).length === 1,
        "simultaneous parallel br controls must merge into one column");
    const parallel = layoutDocument(lowered, layoutContext);
    assert(parallel.lineCount === 2, "simultaneous br controls on different tracks must break the score only once");
    deepStrictEqual(parallel.hosts.map(host => parallel.lineOf(host.node)), [0, 0, 1, 1]);

    // 只有一轨写了 br 时，同一合并列里的另一轨事件也要换到新行
    const singleBreak = layoutOf(`@stack({1 @br() 2}, {3 4})`);
    deepStrictEqual(singleBreak.hosts.filter(host => host.node.t.equals(1)).map(host => singleBreak.lineOf(host.node)), [1, 1]);

    expectLayoutError(`@stack({1.},{2 @br() 3})`, "E_BREAK_INSIDE_EVENT");
});

test("fillRatio 固化任意有限值，非有限值报错并取默认值", () => {
    for (const fillRatio of [0.75, -1, 2]) {
        strictEqual(layoutOf(`@page(fillRatio=${fillRatio}) 1`).pages[0].config.fillRatio, fillRatio);
    }
    const { layout } = expectDiagnostics("@page(fillRatio=Infinity) 1", "E_EXPR_SYNTAX");
    strictEqual(layout.pages[0].config.fillRatio, DEFAULT_PAGE_CONFIG.fillRatio);
});

test("非法页面参数指向它的声明，非正高度固化为无限", () => {
    const declaration = "@page(width=-1px, top=5px)";
    const invalid = `${declaration} 1 @br() 2`;
    const { span } = expectCompileError(invalid, "E_INVALID_PAGE_CONFIG").cause;
    strictEqual(invalid.slice(span.start, span.end), declaration);

    for (const source of [
        `@page(top=-1px) 1`,
        `@page(bottom=15px, numbering="1") 1`,
        `@page(width=200px, height=20px, top=10px, bottom=10px) 1`,
    ]) {
        expectCompileError(source, "E_INVALID_PAGE_CONFIG");
    }

    const sheets = (source: string) => pagesOf(`${source} @set(br.gap=5px) 1 @br() 2`)
        .map(({ config, bounds, lineStart, lineEnd }) => ({ height: config.height, bounds, lineStart, lineEnd }));
    const natural = sheets("");
    strictEqual(natural[0].height, Infinity);
    for (const height of ["0px", "-1px", "-1em"]) {
        deepStrictEqual(sheets(`@page(height=${height})`), natural, height);
    }
});

test("布局结果不能改写页面设置", () => {
    for (const source of ["1", "@page(width=320px) 1"]) {
        assert(!Reflect.set(pagesOf(source)[0].config, "width", 123), "page config must reject writes");
    }
});

test("序列化 page 后，极小 px 和 em 长度仍可无损读回", () => {
    const source = "@set(fontsize=20px) @page(left=0.0000001px, right=0.0000001em) 1";
    const parsed = compileValid(source);
    deepStrictEqual(pagesOf(parsed.ast.toString(source))[0].config, parsed.layout.pages[0].config);
});

test("有限高度的页面把系统分页并分配行间距", () => {
    const paginate = (height: number, content: string) => layoutOf(`
@page(width=200px, height=${height}px, top=10px, bottom=10px, left=20px, right=20px) @set(br.gap=5px)
${content}
`);
    const { pages, bounds, hosts } = paginate(80, "1 @br() 2 @br() 3 @br() 4");
    deepStrictEqual(pages.map(page => [page.lineStart, page.lineEnd]), [[0, 2], [2, 4]]);
    deepStrictEqual([pages[0].bounds.h, pages[1].bounds.y], [80, 80]);
    deepStrictEqual([bounds.w, bounds.h], [200, 160]);

    const [first, second, third, fourth] = hosts.map(host => host.box);
    const share = (80 - 10 - 10 - first.h - second.h - 5) / 2;
    assertNear(first.y, 10, "top margin");
    assertNear(second.y - first.y - first.h, 5 + share, "full page gap");
    assertNear(80 - 10 - second.y - second.h, share, "space below the full page");
    assertNear(fourth.y - third.y - third.h, 5, "last page gap");

    const singlePerPage = paginate(50, "1 @br() 2");
    strictEqual(singlePerPage.pages.length, 2);
    assertNear(singlePerPage.hosts[0].box.y, 10, "single system at the top margin");
});

test("首页惰性开启：配置和注释不占页，显式页、空格文本和谱头都占页", () => {
    for (const prefix of ["", "@set(fontsize=20) % 注释\n", "@program(1) "]) {
        deepStrictEqual(pagesOf(`${prefix}@page(width=240px) 1`).map(p => p.bounds.w), [240]);
    }
    for (const prefix of ["@page()", '@text(" ")', '@head(center={@text(A)})', "1"]) {
        deepStrictEqual(pagesOf(`${prefix} @page(width=240px)`).map(p => p.bounds.w), [794, 240]);
    }
    deepStrictEqual(pagesOf("{@page(width=240px) 1 @page(left=12px) 2}").map(p => p.config.marginLeft), [40, 12]);
    expectCompileError("@page(width=240px) @page(left=210px)", "E_INVALID_PAGE_CONFIG");
});

test("once 不改写默认值；自动续页沿用版心和编号，下一次显式开页才读默认值", () => {
    const first = '@page(width=240px,height=80px,left=10px,right=10px,top=10px,bottom=20px,numbering="1/1",barNumbering="(1)",fillRatio=-1)';
    const once = '@page(width=320px,left=40px,numbering="",barNumbering="",once=true)';
    const layout = compileValid(`${first} 1 | ${once} 2 | @br() 3 | @page() 4 |`).layout;
    deepStrictEqual(layout.pages.map(p => p.bounds.w), [240, 320, 320, 240]);
    for (const [kind, shift] of [["note", 30], ["bar", 80]] as const) {
        const [a, b, c, d] = layout.hosts.filter(h => h.node.kind === kind).map(h => h.box.x);
        assert(nearly(b - a, shift) && nearly(c, b) && nearly(d, a), `${kind} must follow the active margins`);
    }
    deepStrictEqual(layout.attachments.flatMap(textCommands).map(c => c.text).sort(), ["(4)", "1/4", "4/4"]);
});

test("page 与 @set 共用作用域默认值，只写回显式参数并保留长度单位", () => {
    const pages = pagesOf(`@set(fontsize=20px, page.width=800px)
@page(30em) 1 { @page(width=400px) 2 @page() 3 }
@set(fontsize=24px) @page() 4 @set(page.once=true) @page(width=320px) 5 @page() 6`);
    deepStrictEqual(pages.map(p => p.bounds.w), [600, 400, 400, 720, 320, 720]);
});

test("同列最后一条 @page 整份生效，不合并不同声部的参数", () => {
    const pages = pagesOf("@page(width=800px) @stack({1 @page(width=600px) 2},{3 @page(left=20px) 4}) @page() 5");
    deepStrictEqual(pages.map(p => [p.config.width, p.config.marginLeft]), [[800, 40], [800, 20], [800, 40]]);
});

test("歌词撑高后一次分页，自动续页沿用页高和编号，显式开页恢复默认值", () => {
    const lowered = lower(`@page(height=78px,top=4px,bottom=4px,barNumbering="(1)") 1 |
@page(once=true,height=72px,barNumbering="")
N: 2 |
L: long
L: line

3 | @br() 4 | @page() 5 | @br() 6 |`);
    const { pages, attachments } = layoutDocument(lowered, layoutContext);
    deepStrictEqual(pages.map(p => [p.lineStart, p.bounds.h]), [[0, 78], [1, 72], [2, 72], [4, 78]]);
    const numbers = attachments.find(a => a.kind === "bar-number")!.regions;
    deepStrictEqual(numbers.map(r => r.line), [4, 5]);
    const last = pages.at(-1)!;
    assert(numbers.every(r => r.y >= last.bounds.y + last.config.marginTop - 1e-6), "bar numbers must fit the restored page");
});

test("未请求编号时不登记附件；同列的编号设置抵消后不绘制编号", () => {
    deepStrictEqual(lower("@page(width=320px) 1 | @br() 2 |").attachments, []);
    for (const source of [
        '@stack({1 | @page(numbering="1", barNumbering="(1)") 2 |}, {3 | @page(numbering="", barNumbering="") 4 |})',
        '@page(barNumbering="1") 1 | @page(barNumbering="") 2 |',
    ]) {
        const { attachments } = compileValid(source).layout;
        assert(!attachments.some(attachment => attachment.kind === "page-number"), source);
        deepStrictEqual(attachments.flatMap(attachment => attachment.regions), [], source);
    }
});

test("页码由页面设置生成，支持模板并逐页浮在下边距带内", () => {
    const pagedWith = (pattern: string) => compileValid(`
@page(width=200px, height=90px, top=10px, bottom=20px,
    left=20px, right=20px, numbering="${pattern}") @set(br.gap=5px)
1 @br() 2 @br() 3 @br() 4 @br() 5 @br() 6
`).layout;
    for (const [pattern, expected] of [
        ["1", ["1", "2", "3"]],
        ["-- 1 --", ["-- 1 --", "-- 2 --", "-- 3 --"]],
        ["第1页", ["第1页", "第2页", "第3页"]],
        ["1-1-1", ["1-1-3", "2-2-3", "3-3-3"]],
        ["固定文字", ["固定文字", "固定文字", "固定文字"]],
    ] as const) {
        deepStrictEqual(textCommands(pagedWith(pattern).attachments[0]).map(command => command.text), expected, pattern);
    }

    const paged = pagedWith("1 / 1");
    strictEqual(paged.attachments.length, 1);
    const [numbering] = paged.attachments;
    const numbers = textCommands(numbering);
    deepStrictEqual(numbers.map(command => command.text), ["1 / 3", "2 / 3", "3 / 3"]);
    assert(numbering.regions.every(region => region.line === undefined), "页码不占轨道");

    for (const [index, command] of numbers.entries()) {
        const { x, y, w, h } = paged.pages[index].bounds;
        strictEqual(command.style.textAlign, "center");
        assertNear(command.x, x + w / 2);
        assert(command.y > y + h - 20 && command.y < y + h, "页码位于下边距内");
    }

    assert(attachmentCommands(layoutOf(`@page(bottom=16px, numbering="1") 1`).attachments[0]).length === 1,
        "bottom margin may equal the font size");
});

test("page.barNumbering 从第二行起在行首显示小节号，默认隐藏，支持模板", () => {
    for (const [setting, expected] of [
        ["", []],
        ['@page(barNumbering="")', []],
        ['@page(barNumbering="1")', ["3", "6"]],
        ['@page(barNumbering="(1)")', ["(3)", "(6)"]],
    ] as const) {
        const layout = layoutOf(`${setting}\n@meter(2,4) 1 2 | 3 4 |\n\n@rest(3) |\n\n5 6 |`);
        deepStrictEqual(layout.attachments.flatMap(textCommands).map(cmd => cmd.text), expected, setting);
    }

    // 单行曲谱即使开启 barNumbering 也不绘制小节号
    assert(layoutOf('@page(barNumbering="(1)") 1 2 | 3 4 |').attachments.every(attachment => attachment.regions.length === 0),
        "single-line score must not emit bar numbers");

    // 行首的框随后置平移横向移开时，没有连谱号的小节号仍贴着页边
    const numberX = (first: string) => layoutOf(`@page(barNumbering="1") 1 | @br() ${first}`).attachments.flatMap(textCommands)[0].x;
    const baseline = numberX("@box(2)");
    for (const first of ["@adjust(@box(2),dx=40px)", "@adjust(@box(2),dx=-40px)", "@adjust(@slide(2),dx=40px)"]) {
        assertNear(numberX(first), baseline, first);
    }

    // 单声部行首无连谱号时，小节号错开在首个音符左上方且未闭合小节跨行不重复标号
    const singleLayout = layoutOf('@page(barNumbering="(1)")\nN: 1 2 4 5 | 1 2 3 4 |\n\nN: 1 2 4 5 | 1 2 3 4\n\nN: 1 2 4 5 | 1 2 3 4');
    const singleTexts = singleLayout.attachments.flatMap(textCommands);
    deepStrictEqual(singleTexts.map(cmd => cmd.text), ["(3)"]);
    const secondLineNote = singleLayout.hosts.find(host => singleLayout.lineOf(host.node) === 1 && !host.node.T.isZero())!;
    assert(singleTexts[0].x < secondLineNote.box.x && singleTexts[0].y < secondLineNote.box.y,
        "single-voice bar numbers must sit to the upper-left of the line");

    // 行首零时值文字不影响小节号的字号与高度
    const barNumberOf = (line: string) => {
        const layout = layoutOf(`@page(barNumbering="1")\n1 2 | 3 4 |\n\n${line} | 5 6 |`);
        const [number] = textCommands(layout.attachments[0]);
        return [number.text, number.style.fontSize, number.y];
    };
    deepStrictEqual(barNumberOf('"(" 123")"'), barNumberOf("123"));

    // 多声部行首锚定在连谱号正上方居中
    const mvLayout = layoutOf(`@page(barNumbering="(1)")
N: 1 2 | 3 4 |
N: 5 6 | 1 2 |

N: 2 3 | 4 5 |
N: 6 7 | 1 2 |`);
    const mvAttachment = mvLayout.attachments.find(att => att.layer === "foreground" && att.regions.length === 1)!;
    const mvTexts = textCommands(mvAttachment);
    deepStrictEqual(mvTexts.map(cmd => cmd.text), ["(3)"]);
    const topName = mvLayout.hosts.find(host => mvLayout.lineOf(host.node) === 1 && host.node.mergeKey === MERGE_KEY_VOICE)!;
    const topNote = mvLayout.hosts.find(host => mvLayout.lineOf(host.node) === 1 && host.node.T.compare(0) > 0)!;
    assert(mvAttachment.regions.every(region => region.y + region.h <= topNote.box.y + 1e-6),
        "multi-voice bar numbers must sit above the whole system");
    assert(mvTexts[0].x < topNote.box.x && mvTexts[0].x > anchorX(topName),
        "multi-voice bar numbers must sit directly above the system connector (连谱号)");

    // 后面声部的方括号可能高过首声部的字身，锚点仍取整个括线的顶端
    const tight = layoutOf('@page(barNumbering="1") @set(fontsize=2px) 1 | @br() @voices(@voice(1), @voice(2), connect="[2]", gap=0px)');
    const number = firstRegion(tight, "bar-number");
    const connector = Math.min(...tight.attachments.find(attachment => attachment.kind === "voices")!.regions.map(region => region.y));
    assert(number.y + number.h <= connector + 1e-9, "bar numbers must clear every bracket of the system");
});

test("分页器按所有行边界分页，强制封页精确复用空间分配", () => {
    const page = { ...DEFAULT_PAGE_CONFIG, height: 100, marginTop: 10, marginBottom: 10 };
    const natural = { ...page, height: Infinity };
    const start = (config: typeof page, justify = true) => ({ config, justify });
    const paginate = (heights: number[], starts: (ReturnType<typeof start> | undefined)[], gaps = [5, 5, 5, 5]) =>
        paginateLayoutLines(heights.map((_, i) => ({ pageStart: starts[i] })), i => ({ height: heights[i], gap: gaps[i] }));
    for (const justify of [true, false]) {
        const fixed = paginate([10, 10, 10, 10], [start(page), undefined, start(page, justify)]);
        deepStrictEqual(fixed.lineTops, [10, justify ? 52.5 : 25, 110, 125]);
        deepStrictEqual(fixed.pages.map(item => [item.lineStart, item.lineEnd]), [[0, 2], [2, 4]]);

        const auto = paginate([10, 10, 10], [start(natural), undefined, start(natural, justify)]);
        deepStrictEqual(auto.lineTops, [10, 25, 55]);
        deepStrictEqual(auto.pages.map(item => item.bounds.h), [45, 30]);
    }

    const overflow = paginate([40, 40, 10], [start(page), start(page, false)]);
    deepStrictEqual(overflow.pages.map(item => [item.lineStart, item.lineEnd]), [[0, 1], [1, 3]]);
    deepStrictEqual(overflow.lineTops, [10, 110, 155]);

    const negPage = { ...page, height: 60 };
    const negResult = paginate([10, 10, 10], [start(negPage)], [0, -30, -30]);
    deepStrictEqual(negResult.pages.map(({ lineStart, lineEnd }) => [lineStart, lineEnd]), [[0, 2], [2, 3]]);
    for (const { bounds, lineStart, lineEnd } of negResult.pages) {
        assert(negResult.lineTops.slice(lineStart, lineEnd).every(y =>
            y >= bounds.y + 10 && y + 10 <= bounds.y + bounds.h - 10), "no line may spill into another page");
    }

    const { hosts: [a, b, c, d] } = compileValid(
        "@page(height=250px) @set(page.justify=false, br.gap=5px) 1 @br() 2 @page() 3 @br() 4 @page(justify=true) 5",
    ).layout;
    assert(nearly(b.box.y - a.box.y - a.box.h, 5) && d.box.y - c.box.y - c.box.h > 5,
        "justify uses the preset or explicit override on the page being closed");
});

test("page 严格保留空白页、并行归并，并包含在分页绘制中", () => {
    for (const [source, expected] of [
        ["@stack({1 @page() 2}, {3 @page(justify=false) 4})", 2],
        ["@stack({1 @page() 2 3}, {4 5 @page() 6})", 3],
    ] as const) {
        const { layout } = compileValid(`@page(height=200px, top=10px, bottom=10px) @set(br.gap=5px) ${source}`);
        assert(layout.pages.length === expected, `${source} must produce ${expected} pages`);
    }

    const { layout } = compileValid(`
@page(height=200px, top=10px, bottom=20px, numbering="1 / 1")
@page() N: 1 @page(justify=false) 2 @page()
L: 甲乙`);
    assert(layout.pages.length === 4, "leading and trailing blank pages must be counted");
    const painters = layout.pages.map(() => new RecordingPainter());
    paintLayoutPages(layout, painters);
    for (const [index, painter] of painters.entries()) {
        const texts = painter.commands.filter(command => command.kind === "text").map(command => command.text);
        assert(texts.includes(`${index + 1} / 4`), "each page must receive its own updated number");
        assert(texts.includes("甲") === (index === 1) && texts.includes("乙") === (index === 2),
            "lyrics must follow their notes across the explicit boundary");
    }
});

test("page 沿用跨持续事件、刚性复合体和单行溢出的校验", () => {
    expectLayoutError("@stack({1.}, {2 @page() 3})", "E_BREAK_INSIDE_EVENT");
    expectLoweringError("@up({1 @page() 2}, 3)", "E_UP_INVALID_CHILD");
    expectLoweringError("@grace(3, {1 @page() 2})", "E_GRACE_INVALID_CONTENT");
    expectLayoutError("@head(center={@page()})", "E_HEAD_INTERNAL_BREAK");
    const overflow = expectLayoutError("@page(height=36px, top=10px, bottom=10px) @page() 1", "E_PAGE_OVERFLOW");
    assert(overflow.span.start === overflow.span.end - 1, "page overflow must point to the unplaceable score content");
    const empty = "@page(height=50px,top=10px,bottom=10px) 1@a @br() @br() 2@b" + " @tie(a,b)".repeat(5);
    const start = empty.indexOf("@br()");
    deepStrictEqual(expectCompileError(empty, "E_PAGE_OVERFLOW").cause.span, { start, end: start + "@br()".length });
    assert(compileValid("{1 @page(justify=false) 2}").layout.pages.length === 2, "ordinary blocks support page");
    expectDiagnostics("@pb() @pagebreak()", "W_UNKNOWN_FUNCTION", "W_UNKNOWN_FUNCTION");
    for (const name of ["justify", "once"]) expectDiagnostics(`1 @page(${name}=invalid) 2`, "E_EXPR_SYNTAX");
});

test("行首没有连谱号时，小节号也读它参照的主体：主体后置平移后按最终位置重测，与零描边的框一致", () => {
    const bottom = (note: string) => {
        const { y, h } = firstRegion(`@page(barNumbering="1") 1 | @br() ${note}`, "bar-number");
        return y + h;
    };
    const bare = bottom("@adjust(2,dx=-15px,dy=-6px)");
    assertNear(bare, bottom("@adjust(@box(2,stroke=0px),dx=-15px,dy=-6px)"));
    assert(bare < bottom("2") - 5, String(bare));
});

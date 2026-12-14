import { test } from "node:test";
import { deepStrictEqual, throws } from "node:assert/strict";

import { layoutDocument } from "../src/layout/engine.js";
import type { LayoutAttachment } from "../src/layout/types.js";
import { DEFAULT_PAGE_CONFIG, paginateLayoutLines } from "../src/layout/page.js";
import { compileScore } from "../src/pipeline.js";
import { compilePlayback } from "../src/playback/compile.js";
import { paintLayoutPages } from "../src/render/paint.js";
import { RecordingPainter } from "../src/render/recording.js";
import { renderLayoutPagesToSvg } from "../src/render/svg.js";
import {
    assert,
    attachmentCommands,
    compileValid,
    expectCompileError,
    expectDiagnostic,
    expectLayoutError,
    expectLoweringError,
    layoutContext,
    layoutOf,
    lower,
    nearly,
    playedNotes,
} from "./helpers.js";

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
    const plan = compilePlayback(lowered);
    const reference = compilePlayback(lower(source.replace("@page()", " ".repeat("@page()".length))));
    deepStrictEqual(plan.diagnostics, []);
    deepStrictEqual(plan.durationSeconds, reference.durationSeconds);
    deepStrictEqual(playedNotes(plan), playedNotes(reference));
    expectDiagnostic(() => layoutDocument(lowered, layoutContext), "E_TREMOLO_CROSS_LINE");
    deepStrictEqual(playedNotes(compilePlayback(lowered)), playedNotes(plan));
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

    const lineTwoY = (source: string) => {
        const layout = layoutOf(source);
        return layout.hosts.find(host => layout.lineOf(host.node) === 1)!.box.y;
    };
    assert(nearly(lineTwoY(`@stack({1 @br(gap=8px) 2}, {3 @br(gap=15px) 4})`), lineTwoY(`@stack({1 @br(gap=15px) 2}, {3 @br(gap=15px) 4})`)),
        "simultaneous breaks must use the larger gap");

    const em = lower(`@set(fontsize=30) @set(br.gap=1em, br.minGap=0.5em) 1 @br() 2`).columns.flat()
        .find(node => node.addon?.breakBefore)?.addon?.breakBefore;
    deepStrictEqual(em, { gap: 30, minGap: 15 }, "em must resolve with the font size at the br call");
});

test("负行距把后一行移到首行上方时，自然页完整容纳两行并正确衔接下一页", () => {
    const layout = layoutOf("1 @br(-140px) 2 @page() 3");
    const [first, second, third] = layout.hosts.map(host => host.box);
    const { marginTop, marginBottom } = DEFAULT_PAGE_CONFIG;
    assert(nearly(second.y - first.y - first.h, -140), "the requested negative gap must be preserved");
    assert(nearly(second.y, marginTop) && nearly(layout.pages[0].bounds.h, first.y + first.h + marginBottom),
        "margins must enclose the topmost and bottommost lines, regardless of score order");
    assert(nearly(third.y, layout.pages[0].bounds.h + marginTop),
        "the next page must start below the full natural page height");
});

test("并行轨的同时刻 br 归并成一列，只换一次行；跨越换行点的持续事件报错", () => {
    const lowered = lower(`@stack({1 @br() 2}, {3 @br() 4})`);
    assert(lowered.columns.filter(column => column.some(node => node.addon?.breakBefore)).length === 1,
        "simultaneous parallel br controls must merge into one column");
    const parallel = layoutDocument(lowered, layoutContext);
    assert(parallel.lineCount === 2, "simultaneous br controls on different tracks must break the score only once");
    deepStrictEqual(parallel.hosts.map(host => parallel.lineOf(host.node)), [0, 0, 1, 1]);

    assert(layoutOf(`1 @br() @br() 2`).lineCount === 3, "two br controls on one track must accumulate into two line offsets");

    // 只有一轨写了 br 时，同一合并列里的另一轨事件也要换到新行
    const singleBreak = layoutOf(`@stack({1 @br() 2}, {3 4})`);
    deepStrictEqual(singleBreak.hosts.filter(host => host.t.equals(1)).map(host => singleBreak.lineOf(host.node)), [1, 1]);

    expectLayoutError(`@stack({1.},{2 @br() 3})`, "E_BREAK_INSIDE_EVENT");
});

test("默认页面与配置归一化", () => {
    const [defaultPage, ...rest] = layoutOf("1").pages;
    assert(rest.length === 0 && defaultPage.bounds.w === 794 && defaultPage.bounds.h < Infinity,
        "default layout must create one A4-wide page with a natural finite height");

    for (const fillRatio of [0.75, -1, 2]) {
        assert(compileScore(`@page(fillRatio=${fillRatio}) 1`).layout.pages[0].config.fillRatio === fillRatio,
            "page declarations must solidify any finite fillRatio, including values outside [0, 1]");
    }
    const infiniteFill = compileScore(`@page(fillRatio=Infinity) 1`);
    assert(infiniteFill.layout.pages[0].config.fillRatio === DEFAULT_PAGE_CONFIG.fillRatio
        && infiniteFill.diagnostics.some(item => item.code === "E_EXPR_SYNTAX"),
        "page declarations must diagnose non-finite numbers and use the default");
});

test("非法页面参数指向它的声明，非正高度固化为无限", () => {
    const invalidPageSource = `@page(width=-1px, top=5px) 1 @br() 2`;
    const invalidPageDiagnostic = expectCompileError(invalidPageSource, "E_INVALID_PAGE_CONFIG");
    assert(invalidPageSource.slice(invalidPageDiagnostic.span.start, invalidPageDiagnostic.span.end)
        === "@page(width=-1px, top=5px)", "an invalid page diagnostic must point to the page declaration");

    for (const source of [
        `@page(top=-1px) 1`,
        `@page(bottom=15px, numbering="1") 1`,
    ]) {
        expectCompileError(source, "E_INVALID_PAGE_CONFIG");
    }

    const sheets = (source: string) => compileValid(source).layout.pages.map(({ bounds, lineStart, lineEnd }) => ({ bounds, lineStart, lineEnd }));
    const naturalPages = sheets(`@set(br.gap=5px) 1 @br() 2`);
    for (const height of ["0px", "-1px", "-1em"]) {
        const source = `@page(height=${height}) @set(br.gap=5px) 1 @br() 2`;
        assert(compileValid(source).layout.pages[0].config.height === Infinity, "a non-positive page height must solidify as Infinity");
        deepStrictEqual(sheets(source), naturalPages, "a non-positive page height must use natural-height layout");
    }
});

test("布局结果不能改写页面设置，自动续页沿用显式页首的设置", () => {
    for (const source of ["1", "@page(width=320px) 1"]) {
        assert(!Reflect.set(compileValid(source).layout.pages[0].config, "width", 123), "page config must reject writes");
    }

    const config = { ...DEFAULT_PAGE_CONFIG, width: 400, height: 110 };
    const { pages } = paginateLayoutLines([{ pageStart: { config, justify: true } }, {}], () => ({ height: 15, gap: 5 }));
    deepStrictEqual(pages.length, 2);
    assert(pages[0].config === config && pages[1].config === config, "automatic sheets share the explicit page config");
});

test("序列化 page 后，极小 px 和 em 长度仍可无损读回", () => {
    const source = "@set(fontsize=20px) @page(left=0.0000001px, right=0.0000001em) 1";
    const parsed = compileValid(source);
    const restored = compileValid(parsed.ast.toString(source));
    deepStrictEqual(restored.layout.pages[0].config, parsed.layout.pages[0].config);
});

test("有限高度的页面把系统分页并分配行间距", () => {
    const paged = layoutOf(`
@page(width=200px, height=80px, top=10px, bottom=10px, left=20px, right=20px) @set(br.gap=5px)
1 @br() 2 @br() 3 @br() 4
`);
    deepStrictEqual(paged.pages.map(page => [page.lineStart, page.lineEnd]), [[0, 2], [2, 4]]);
    assert(paged.pages[0].bounds.h === 80 && paged.pages[1].bounds.y === 80, "finite pages must keep exact stacked paper bounds");
    assert(paged.bounds.w === 200 && paged.bounds.h === 160, "document bounds must include both complete pages");

    const [pageLine0, pageLine1, pageLine2, pageLine3] = paged.hosts;
    const fullPageGap = pageLine1.box.y - pageLine0.box.y - pageLine0.box.h;
    const lastPageGap = pageLine3.box.y - pageLine2.box.y - pageLine2.box.h;
    const share = (80 - 10 - 10 - pageLine0.box.h - pageLine1.box.h - 5) / 2;
    const fullPageBottom = 80 - 10 - pageLine1.box.y - pageLine1.box.h;
    assert(nearly(pageLine0.box.y, 10), "a closed full page must keep its first system at the top margin");
    assert(nearly(fullPageGap, 5 + share), "a closed full page must add one share below each non-final system");
    assert(nearly(fullPageBottom, share), "a closed full page must leave the final system's share at the bottom");
    assert(nearly(lastPageGap, 5), "the final page must retain the configured minimum system gap");

    const singlePerPage = layoutOf(`
@page(width=200px, height=50px, top=10px, bottom=10px, left=20px, right=20px) @set(br.gap=5px)
1 @br() 2
`);
    assert(singlePerPage.pages.length === 2, "the sample must place one system on each page");
    assert(nearly(singlePerPage.hosts[0].box.y, 10),
        "a closed page with one system must keep it at the top instead of centering it");
});

test("首页惰性开启：配置和注释不占页，显式页、空格文本和谱头都占页", () => {
    for (const prefix of ["", "@set(fontsize=20) % 注释\n", "@program(1) "]) {
        deepStrictEqual(compileValid(`${prefix}@page(width=240px) 1`).layout.pages.map(p => p.bounds.w), [240]);
    }
    for (const prefix of ["@page()", '@text(" ")', '@head(center={@text(A)})', "1"]) {
        deepStrictEqual(compileValid(`${prefix} @page(width=240px)`).layout.pages.map(p => p.bounds.w), [794, 240]);
    }
    deepStrictEqual(compileValid("{@page(width=240px) 1 @page(left=12px) 2}").layout.pages.map(p => p.config.marginLeft), [40, 12]);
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
    const texts = layout.attachments.flatMap(attachmentCommands).filter(c => c.kind === "text").map(c => c.text);
    deepStrictEqual(texts.sort(), ["(4)", "1/4", "4/4"]);
});

test("page 与 @set 共用作用域默认值，只写回显式参数并保留长度单位", () => {
    const { pages } = compileValid(`@set(fontsize=20px, page.width=800px)
@page(30em) 1 { @page(width=400px) 2 @page() 3 }
@set(fontsize=24px) @page() 4 @set(page.once=true) @page(width=320px) 5 @page() 6`).layout;
    deepStrictEqual(pages.map(p => p.bounds.w), [600, 400, 400, 720, 320, 720]);
});

test("同列最后一条 @page 整份生效，不合并不同声部的参数", () => {
    const { pages } = compileValid("@page(width=800px) @stack({1 @page(width=600px) 2},{3 @page(left=20px) 4}) @page() 5").layout;
    deepStrictEqual(pages.map(p => [p.config.width, p.config.marginLeft]), [[800, 40], [800, 20], [800, 40]]);
});

test("歌词撑高只重排一次，自动续页沿用页高和编号，显式开页恢复默认值", () => {
    const lowered = lower(`@page(height=78px,top=4px,bottom=4px,barNumbering="(1)") 1 |
@page(once=true,height=72px,barNumbering="")
N: 2 |
L: long
L: line

3 | @br() 4 | @page() 5 | @br() 6 |`);
    const passes: number[][] = [];
    const probe: LayoutAttachment = {
        layer: "foreground",
        createGeometry({ pages }) {
            passes.push(pages.map(p => p.lineStart));
            return { regions: [], paint() {} };
        },
    };
    lowered.attachments.push(probe);
    const { pages, attachments } = layoutDocument(lowered, layoutContext);
    deepStrictEqual(passes, [[0, 1, 3, 4], [0, 1, 2, 4]]);
    deepStrictEqual(pages.map(p => p.bounds.h), [78, 72, 72, 78]);
    const numbers = attachments.find(a => a.kind === "bar-number")!.regions;
    deepStrictEqual(numbers.map(r => r.line), [4, 5]);
    const last = pages.at(-1)!;
    assert(numbers.every(r => r.y >= last.bounds.y + last.config.marginTop - 1e-6), "bar numbers must fit the restored page");
});

test("附件缩小时保留已测占用，再次增高时继续分页", () => {
    for (const [after, expected] of [[19, [3, 2]], [56, [3, 2, 1]]] as const) {
        const lowered = lower("@page(height=72px,top=4px,bottom=4px) @set(br.gap=0px) 1 @br() 2 @br() 3 @br() 4");
        const ends: number[] = [];
        const track = lowered.rootTrack;
        const probe: LayoutAttachment = {
            layer: "foreground",
            createGeometry({ pages, getVisualAxis }) {
                const end = pages[0].lineEnd;
                ends.push(end);
                assert(ends.length <= expected.length, "pagination must stop when the attachment needs no more space");
                const region = { line: 0, track, x: 0, w: 1, y: getVisualAxis(0, track) - 9, h: end === 3 ? 40 : after };
                return { regions: [region], paint() {} };
            },
        };
        lowered.attachments.push(probe);
        const layout = layoutDocument(lowered, layoutContext);
        deepStrictEqual(ends, expected);
        const { bounds, config } = layout.pages[0];
        const [mark] = layout.attachments[0].regions;
        assert(mark.y + mark.h <= bounds.y + bounds.h - config.marginBottom, "the final mark must fit its page");
    }
});

test("有后置平移时，换页后继续复测附件占用", () => {
    for (const last of ["4", "@adjust(4, dx=1px)"]) {
        const lowered = lower(`@page(height=72px,top=4px,bottom=4px) @set(br.gap=0px) 1 @br() 2 @br() 3 @br() ${last}`);
        const track = lowered.rootTrack;
        const probe: LayoutAttachment = {
            layer: "foreground",
            createGeometry({ pages, getVisualAxis }) {
                const region = { line: 0, track, x: 0, w: 1, y: getVisualAxis(0, track) - 9, h: pages[0].lineEnd === 3 ? 40 : 56 };
                return { regions: [region], paint() {} };
            },
        };
        lowered.attachments.push(probe);
        const layout = layoutDocument(lowered, layoutContext);
        deepStrictEqual(layout.pages[0].lineEnd, 1, last);
        const [mark] = layout.attachments[0].regions;
        const second = layout.hosts.find(host => layout.lineOf(host.node) === 1)!;
        assert(mark.y + mark.h <= second.box.y, `${last}: the attachment must not overlap the next line`);
    }
});

test("放不下的内容和无效的版心各自报错", () => {
    const pageOverflow = expectLayoutError(
        `@page(width=200px, height=36px, top=10px, bottom=10px, left=10px, right=10px) 1`,
        "E_PAGE_OVERFLOW",
    );
    assert(pageOverflow.span.start === pageOverflow.span.end - 1,
        "page overflow must point to the unplaceable score content");

    expectCompileError(
        `@page(width=200px, height=20px, top=10px, bottom=10px) 1`,
        "E_INVALID_PAGE_CONFIG",
    );
});

test("未请求编号时不登记附件；同列的编号设置抵消后不绘制编号", () => {
    deepStrictEqual(lower("@page(width=320px) 1 | @br() 2 |").attachments, []);
    const regions = (source: string) => compileValid(source).layout.attachments.flatMap(attachment => attachment.regions);
    const overridden = '@stack({1 | @page(numbering="1", barNumbering="(1)") 2 |}, {3 | @page(numbering="", barNumbering="") 4 |})';
    assert(!lower(overridden).attachments.some(attachment => "kind" in attachment && attachment.kind === "page-number"),
        "an overridden numbering must not register page numbers");
    deepStrictEqual(regions(overridden), []);
    deepStrictEqual(regions('@page(barNumbering="1") 1 | @page(barNumbering="") 2 |'), []);
});

test("页码是 @page 注册的 attachment，支持模板并逐页浮在下边距带内", () => {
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
        deepStrictEqual(attachmentCommands(pagedWith(pattern).attachments[0])
            .filter(command => command.kind === "text")
            .map(command => command.text), [...expected], pattern);
    }

    const paged = pagedWith("1 / 1");
    assert(paged.attachments.length === 1, "numbering must contribute exactly one attachment");
    const [numbering] = paged.attachments;
    const numbers = attachmentCommands(numbering).filter(command => command.kind === "text");
    deepStrictEqual(numbers.map(command => command.text), ["1 / 3", "2 / 3", "3 / 3"]);
    assert(numbering.regions.every(region => region.line === void 0),
        "page numbers live in the margin and must not claim any track");

    for (const [index, command] of numbers.entries()) {
        const { x, y, w, h } = paged.pages[index].bounds;
        assert(command.style.textAlign === "center" && nearly(command.x, x + w / 2),
            "page numbers must be centered on their own page");
        assert(command.y > y + h - 20 && command.y < y + h,
            "page numbers must stay inside their own bottom margin band");
    }

    const pagePainters = paged.pages.map(() => new RecordingPainter());
    paintLayoutPages(paged, pagePainters);
    assert(
        pagePainters.every((painter, index) => painter.commands
            .filter(command => command.kind === "text" && command.text === `${index + 1} / 3`).length === 1),
        "the paged painter must route each page number to its own page",
    );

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
        const layout = layoutOf([
            setting,
            "@meter(2,4) 1 2 | 3 4 |",
            "",
            "@rest(3) |",
            "",
            "5 6 |",
        ].join("\n"));
        const texts = layout.attachments.flatMap(att => attachmentCommands(att)).filter(cmd => cmd.kind === "text");
        deepStrictEqual(texts.map(cmd => cmd.text), [...expected]);
    }

    // 单行曲谱即使开启 barNumbering 也不绘制小节号
    assert(layoutOf('@page(barNumbering="(1)") 1 2 | 3 4 |').attachments.every(attachment => attachment.regions.length === 0),
        "single-line score must not emit bar numbers");

    // 单声部行首无连谱号时，小节号错开在首个音符左上方且未闭合小节跨行不重复标号
    const singleLayout = layoutOf('@page(barNumbering="(1)")\nN: 1 2 4 5 | 1 2 3 4 |\n\nN: 1 2 4 5 | 1 2 3 4\n\nN: 1 2 4 5 | 1 2 3 4');
    const singleTexts = singleLayout.attachments.flatMap(att => attachmentCommands(att)).filter(cmd => cmd.kind === "text");
    deepStrictEqual(singleTexts.map(cmd => cmd.text), ["(3)"]);
    const secondLineNote = singleLayout.hosts.find(host => singleLayout.lineOf(host.node) === 1 && !host.T.isZero())!;
    assert(singleTexts[0].x < secondLineNote.box.x && singleTexts[0].y < secondLineNote.box.y,
        "single-voice bar numbers must sit to the upper-left of the line");

    // 行首零时值文字不影响小节号的字号与高度
    const barNumberOf = (line: string) => attachmentCommands(
        layoutOf(`@page(barNumbering="1")\n1 2 | 3 4 |\n\n${line} | 5 6 |`).attachments[0],
    ).find(cmd => cmd.kind === "text")!;
    const plain = barNumberOf("123");
    const withText = barNumberOf('"(" 123")"');
    assert(plain.kind === "text" && withText.kind === "text", "bar numbers must be text commands");
    deepStrictEqual([withText.text, withText.style.fontSize, withText.y], [plain.text, plain.style.fontSize, plain.y]);

    // 多声部行首锚定在连谱号正上方居中
    const mvLayout = layoutOf([
        '@page(barNumbering="(1)")',
        "N: 1 2 | 3 4 |",
        "N: 5 6 | 1 2 |",
        "",
        "N: 2 3 | 4 5 |",
        "N: 6 7 | 1 2 |",
    ].join("\n"));
    const mvAttachment = mvLayout.attachments.find(att => att.layer === "foreground" && att.regions.length === 1)!;
    const mvTexts = attachmentCommands(mvAttachment).filter(cmd => cmd.kind === "text");
    deepStrictEqual(mvTexts.map(cmd => cmd.text), ["(3)"]);
    const topName = mvLayout.hosts.find(host => mvLayout.lineOf(host.node) === 1 && host.node.mergeKey === -2)!;
    const topNote = mvLayout.hosts.find(host => mvLayout.lineOf(host.node) === 1 && host.T.compare(0) > 0)!;
    assert(mvAttachment.regions.every(region => region.track === topNote.track),
        "multi-voice bar numbers must only claim the topmost track");
    assert(mvTexts[0].x < topNote.box.x && mvTexts[0].x > topName.box.x + topName.box.anchor,
        "multi-voice bar numbers must sit directly above the system connector (连谱号)");

    // 后面声部的方括号可能高过首声部的字身，锚点仍取整个括线的顶端
    const tight = layoutOf('@page(barNumbering="1") @set(fontsize=2px) 1 | @br() @voices(@voice(1), @voice(2), connect="[2]", gap=0px)');
    const name = tight.hosts.find(host => host.ports["bar.number"])!;
    const connector = Math.min(...tight.attachments.find(attachment => attachment.kind === "voices")!.regions.map(region => region.y));
    assert(name.box.y + name.ports["bar.number"].y <= connector + 1e-9, "bar numbers must clear every bracket of the system");
});

test("分页器按所有行边界分页，强制封页精确复用空间分配", () => {
    const page = { ...DEFAULT_PAGE_CONFIG, height: 100, marginTop: 10, marginBottom: 10 };
    const gaps = [5, 5, 5, 5];
    const start = (config: typeof page, justify = true) => ({ config, justify });
    const paginate = (heights: number[], starts: (ReturnType<typeof start> | undefined)[], gaps: number[]) =>
        paginateLayoutLines(heights.map((_, i) => ({ pageStart: starts[i] })), i => ({ height: heights[i], gap: gaps[i] }));
    for (const justify of [true, false]) {
        const result = paginate([10, 10, 10, 10], [start(page), undefined, start(page, justify)], gaps);
        deepStrictEqual(result.lineTops, [10, justify ? 52.5 : 25, 110, 125]);
        deepStrictEqual(result.pages.map(item => [item.lineStart, item.lineEnd]), [[0, 2], [2, 4]]);
    }

    const natural = { ...page, height: Infinity };
    for (const justify of [true, false]) {
        const result = paginate([10, 10, 10], [start(natural), undefined, start(natural, justify)], gaps);
        deepStrictEqual(result.lineTops, [10, 25, 55]);
        deepStrictEqual(result.pages.map(item => item.bounds.h), [45, 30]);
    }

    const overflow = paginate([40, 40, 10], [start(page), start(page, false)], gaps);
    deepStrictEqual(overflow.pages.map(item => [item.lineStart, item.lineEnd]), [[0, 1], [1, 3]]);
    deepStrictEqual(overflow.lineTops, [10, 110, 155]);

    const negPage = { ...DEFAULT_PAGE_CONFIG, height: 60, marginTop: 10, marginBottom: 10 };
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
        ["1 @page() @page() 2", 3],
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
    expectLayoutError("@grace(3, {1 @page() 2})", "E_GRACE_INVALID_CONTENT");
    expectLayoutError("@head(center={@page()})", "E_HEAD_INTERNAL_BREAK");
    expectLayoutError("@page(height=36px, top=10px, bottom=10px) @page() 1", "E_PAGE_OVERFLOW");
    assert(compileValid("{1 @page(justify=false) 2}").layout.pages.length === 2, "ordinary blocks support page");
    deepStrictEqual(compileScore("@pb() @pagebreak()").diagnostics.map(d => d.code), ["W_UNKNOWN_FUNCTION", "W_UNKNOWN_FUNCTION"]);
    for (const [source, code] of [["1 @page(justify=invalid) 2", "E_EXPR_SYNTAX"], ["1 @page(once=invalid) 2", "E_EXPR_SYNTAX"]]) {
        assert(compileScore(source).diagnostics.some(item => item.code === code), source);
    }
});

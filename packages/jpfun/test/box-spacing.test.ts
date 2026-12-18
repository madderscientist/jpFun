import { test } from "node:test";
import { deepStrictEqual } from "node:assert/strict";
import { sizeOf } from "../src/functions/temporal.js";
import { layoutDocument } from "../src/layout/engine.js";
import { assert, compileValid, expectLayoutError, layoutContext, nearly } from "./helpers.js";

function frames(layout: ReturnType<typeof compileValid>["layout"]) {
    return layout.attachments.filter(item => item.layer === "background").map(item => item.regions[0]);
}

test("box 的上下留白在 up 和 down 内参与成员间距", () => {
    for (const side of ["up", "down"]) {
        for (const content of [
            "3", "3''/", "@box(3,padding=4px,stroke=2px)", "@arp(@up(3,5))",
            "@arp(@box(@up(3,5),padding=4px,stroke=2px))", "{2}>3", "{2}>@box(3,padding=4px,stroke=2px)",
        ]) {
            const source = `@${side}(1,@box(${content},padding=10px,stroke=2px))`;
            const result = compileValid(source);
            const node = [...result.lowering.astToTemporal.values()].flat()
                .find(node => node.visual && node.ast.sourceSpan.start === source.indexOf("1,"));
            const host = node && result.layout.hostOf(node);
            assert(host, source);
            const frame = frames(result.layout).at(-1);
            assert(frame, source);
            const gap = sizeOf(node) * 0.12;
            assert(side === "up"
                ? frame.y + frame.h <= host.box.y - gap + 1e-6
                : frame.y >= host.box.y + host.box.h + gap - 1e-6, source);
        }
    }
});

test("范围框只扩外围占用，不改变跨轨内容的内部间距", () => {
    const plain = compileValid("@box(@stack(1,2),padding=0px,stroke=0px)").layout;
    const padded = compileValid("@box(@stack(1,2),padding=10px,stroke=2px)").layout;
    const axes = (layout: typeof plain) => layout.hosts.map(node => node.box.y + node.box.visualAxis);
    const [before, after] = [axes(plain), axes(padded)];
    assert(nearly(after[1] - after[0], before[1] - before[0]), "padding must not expand the internal track gap");
    assert(nearly(after[0] - before[0], 11), "the upper perimeter must reserve padding and half the stroke");
    assert(padded.attachments[0].regions[0].y >= 0, "the frame must be included in line placement");
});

test("歌词避让内层范围框，但仍能作为外层框的内容", () => {
    for (const content of ["{1 2}", "@stack(1,2)", "1"]) {
        const result = compileValid(`@voice(@box(${content},padding=20px,stroke=2px),,ha ha)`).layout;
        const frame = result.attachments.find(item => item.layer === "background")?.regions[0];
        const lyrics = result.attachments.find(item => item.layer === "foreground" && item.regions.length);
        assert(frame && lyrics, content);
        assert(lyrics.regions[0].y > frame.y + frame.h, `lyrics must stay outside ${content}`);
        assert(lyrics.regions.slice(1).every((right, index) => {
            const left = lyrics.regions[index];
            return left.x + left.w <= right.x || right.x + right.w <= left.x
                || left.y + left.h <= right.y || right.y + right.h <= left.y;
        }), "lyric rows must not overlap");
    }
    const outer = compileValid("@box(@voice({1 2},,ha ha),padding=20px,stroke=2px)").layout;
    const frame = outer.attachments.find(item => item.layer === "background")?.regions[0];
    const lyrics = outer.attachments.find(item => item.layer === "foreground" && item.regions.length)?.regions[0];
    assert(frame && lyrics, "the outer box must include lyrics");
    assert(frame.y + frame.h > lyrics.y + lyrics.h, "lyrics declared inside stay inside");
});

test("嵌套框的每层 padding 只计入一次", () => {
    const [inner, outer] = frames(compileValid("@box(@box(1,padding=4px,stroke=2px),padding=7px,stroke=2px)").layout);
    assert(nearly(inner.y - outer.y, 8), "outer top padding must not be doubled");
    assert(nearly(outer.h - inner.h, 16), "outer padding must be applied once per edge");
});

test("只有关系或一个主体加关系的框保留完整范围和布局占用", () => {
    for (const content of ["@tie(a,b,height=60px)", "{3 @tie(a,b,height=60px)}"]) {
        const result = compileValid(`1@a 2@b @box(${content},padding=10px,stroke=2px)`).layout;
        const baseline = compileValid(`1@a 2@b @box(${content},padding=0px,stroke=0px)`).layout;
        const frame = result.attachments.find(item => item.layer === "background")?.regions[0];
        const tie = result.attachments.find(item => item.layer === "foreground")?.regions[0];
        assert(frame && tie, content);
        assert(frame.y >= -1e-6, "relationship padding must reserve space above the line");
        assert(nearly(tie.y - frame.y, 11), "the frame must contain the complete relation");
        assert(nearly(tie.y - baseline.attachments.find(item => item.layer === "foreground")!.regions[0].y, 11),
            "relation-only padding must participate in layout");
    }
});

test("带跨轨关系的范围框按关系轨道归属稳定占位", () => {
    const [frame] = frames(compileValid(`
@stack(1@a,4@b)
@box({2 3 @tie(a,b,height=60px)},padding=10px,stroke=2px)
`).layout);
    assert(frame.y >= -1e-6, "the relation's upper track must own the upper perimeter");
});

test("box 的后置平移不被占用重排抵消，也不移动邻轨", () => {
    const neighbor = (result: ReturnType<typeof compileValid>) => result.layout.hosts.find(({ node }) =>
        "name" in node.ast && node.ast.name === "3")!.box.y;
    for (const content of ["1", "{1 2}", "@up(1,2)", "{2}>1"]) {
        const source = (offset: number) => `@stack(@adjust(@box(${content},padding=10px,stroke=2px),dy=${offset}px),3)`;
        const baseline = compileValid(source(0));
        const [before] = frames(baseline.layout);
        for (const dy of [-15, 15]) {
            const shifted = compileValid(source(dy));
            const [after] = frames(shifted.layout);
            assert(nearly(after.y - before.y, dy), `${content}: the frame must follow dy exactly`);
            assert(nearly(neighbor(baseline), neighbor(shifted)), `${content}: dy must not move the other track`);
            const repeated = layoutDocument(shifted.lowering, layoutContext);
            deepStrictEqual(repeated.attachments.map(item => item.regions), shifted.layout.attachments.map(item => item.regions));
        }
    }
});

test("各轨的多行歌词排在本轨内容与框之下，下方的轨让出空间", () => {
    const { layout } = compileValid(
        '@stack(@voice(@box({1 2},padding=4px),Lead,"la la",Row="ho ho"),@voice(@box({3 4},padding=15px),,"la la","ho ho"))',
    );
    const [lower, upper] = frames(layout);
    const [above, below] = layout.attachments.filter(item => item.kind === "lyrics")
        .sort((left, right) => left.regions[0].y - right.regions[0].y).map(item => item.regions);
    assert(above.length === 4 && below.length === 5, "each track draws its own words; the row name follows the voice name");
    for (const [first, second, third, fourth] of [above, below]) {
        assert(nearly(first.y, second.y) && nearly(third.y, fourth.y), "words of a row share a baseline");
        assert(third.y > first.y, "lyric rows keep their order");
    }
    assert(above.every(region => region.y >= upper.y + upper.h && region.y + region.h <= lower.y), "upper lyrics sit between the rows");
    assert(below.every(region => region.y >= lower.y + lower.h), "lower lyrics sit below their frame");
});

test("歌词不把 voice 作用域外的框当成自己的避让对象", () => {
    const plain = compileValid('1 @voice(2,Lead,la)').layout;
    const framed = compileValid('@box(1,padding=40px) @voice(2,Lead,la)').layout;
    const gap = (layout: typeof plain) => {
        const target = layout.hosts.at(-1)!;
        const lyrics = layout.attachments.find(item => item.layer === "foreground" && item.regions.length);
        assert(lyrics, "lyrics must be measured");
        return lyrics.regions[0].y - target.box.y;
    };
    assert(nearly(gap(plain), gap(framed)), "only frames declared inside the voice affect relative lyric placement");
});

test("只有跨行关系的框仍报告自己的跨行错误", () => {
    const source = '1@a @br() 2@b @box(@tie(a,b),padding=4px)';
    const error = expectLayoutError(source, "E_BOX_CROSS_LINE");
    assert(source.slice(error.span.start, error.span.end).startsWith("@box"), "the error points to the enclosing box");
});

test("子域成员分别微调时，外层位移仍只作用一次且不移动邻轨", () => {
    const graces = `{@adjust(@box(1/,padding=3px),dx=3px,dy=-7px) @adjust(@box(2/,padding=6px),dx=-2px,dy=9px)}>3`;
    const baseline = compileValid(`@stack(${graces},4)`).layout;
    const shifted = compileValid(`@stack(@adjust(${graces},dx=13px,dy=17px),4)`).layout;
    const [before, after] = [frames(baseline), frames(shifted)];
    assert(before.length === 2 && before.every((frame, index) =>
        nearly(after[index].x - frame.x, 13) && nearly(after[index].y - frame.y, 17)), "each frame follows outer dx/dy once");
    assert(nearly(shifted.hosts.at(-1)!.box.y, baseline.hosts.at(-1)!.box.y), "the other track stays fixed");
});

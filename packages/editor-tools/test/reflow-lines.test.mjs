import assert from "node:assert/strict";
import test from "node:test";
import { compileScore } from "jpfun";
import {
    applyScoreEditAction,
    applySourceEditsToText,
    createScoreEditor,
    reflowLineBreaks,
} from "../dist/index.js";
import { checkReflow } from "./reflow-helpers.mjs";

function runReflow(source, barsPerLine, options) {
    const compiled = compileScore(source);
    const edits = reflowLineBreaks(source, compiled, { barsPerLine, ...options });
    const next = applySourceEditsToText(source, edits);
    return { edits, next, compiled, nextCompiled: checkReflow(compiled, next) };
}

function assertStable(source, barsPerLine) {
    const result = runReflow(source, barsPerLine);
    assert.deepEqual(runReflow(result.next, barsPerLine).edits, [], source);
    return result;
}

test("unlabeled @tie and bare @ placeholders receive fresh labels and become explicit calls", () => {
    const { next } = runReflow("1@ 2@ @tie() 3 4 | 5 5 ^ $tr @tie(height=0.8em) 6 7 |", 1);
    assert.equal(next, "1@t1 2@t2 3 4 |\n@tie(t1, t2)\n\n5@t3 5@t4 ^ $tr 6 7 |\n@tie(t3, t4, height=0.8em)");
    assert.equal(runReflow("{1@ 2@}/ @tie() 3 4 | 5 6 |", 1).next, "{1@t1 2@t2}/ 3 4 |\n@tie(t1, t2)\n\n5 6 |");
    assert.equal(runReflow("1 text 2 | 3 4 |", 1).next, "1 text 2 |\n\n3 4 |");
    assert.ok(runReflow("@set(tie.height=20px) 1 2 @tie(height=) 3 4 | 5 6 7 1 |", 1).next.includes("height="));
    const volta = runReflow("1@v 2 | 3@a 4@b | 5 6@v @volta(a, , 1, to=b, open=a, open=v) |", 1);
    assert.deepEqual(volta.nextCompiled.diagnostics, []);
    assert.match(volta.next, /@volta\(a, , 1, to=b, open=a, open=t\d+\)/);
});

test("cross-barline unlabeled @tie inside @voice survives splitting across N: systems", () => {
    const source = '@voice({1 2 3 1 | 1 @tie() 2 3 4 |}, 主唱, "一 二 三 四 @ 五 六 七")';
    const { next } = assertStable(source, 1);
    assert.equal(next, "N(主唱): 1 2 3 1@t1 |\nL: 一二三四\n\nN: 1@t2 2 3 4 |\nL: @ 五六七\n@tie(t1, t2)");
});

const reflowCalls = (source, bars = 1) => runReflow(source, bars, { preserveCalls: true });

test("分行保留显式声部调用的别名、参数、歌词和关系端点", () => {
    const source = '@vs(@v({1 2 | 2 @tie() 4 |}, 主唱, 词="do, re mi fa", lyricGap=1em), @voice({5 6 | 7 1 |}), connect="{-}", gap=2em)';
    const { next, nextCompiled } = reflowCalls(source);
    assert.equal(next, `@vs(@v({1 2@t1 |}, 主唱, 词="do, re", lyricGap=1em), @voice({5 6 |}), connect="{-}", gap=2em)

@vs(@v({2@t2 4 |}, 主唱, 词="mi fa", lyricGap=1em), @voice({7 1 |}), connect="{-}", gap=2em)
@tie(t1, t2)`);
    assert.equal(nextCompiled.layout.lineCount, 2);
    assert.deepEqual(reflowCalls(next).edits, []);
    assert.equal(reflowCalls(next, 2).next, source.replace("2 | 2 @tie()", "2@t1 | 2@t2") + "\n@tie(t1, t2)");
    const lyrics = reflowCalls('@voice({1 | 2 |}, S, "{go(now)} do")');
    assert.deepEqual(lyrics.nextCompiled.ast.children[0].lyrics[0].tokens, lyrics.compiled.ast.children[0].lyrics[0].tokens.slice(0, 1));
});

test("声部拆合保留显式换行，歌词表达式和不同声部参数阻止合并", () => {
    for (const [source, expected] of [
        ["@voice({1 (2 | 2) 3 |})", "@voice({1 (2 |})\n\n@voice({2) 3 |})"],
        ["@voice(1) @voice(2)", "@voice({1 2})"],
        ['@voice({1 2 | @br() 3 4 |}, S, "do re mi fa")', '@voice({1 2 |}, S, "do re")\n@br()\n@voice({3 4 |}, S, "mi fa")'],
    ]) {
        assert.equal(reflowCalls(source).next, expected);
        assert.deepEqual(reflowCalls(expected).edits, []);
    }
    assert.deepEqual(reflowCalls("@voice({1 2 |}, lyricGap=1em)\n\n@voice({3 4 |}, lyricGap=2em)", 2).edits, []);
    assert.deepEqual(reflowCalls('@set(words="a b c d") @voice({1 2 | 3 4 |}, S, @words)').edits, []);
    const adjacent = "@voice({1 |}) @v({2 | 3 | 4 |})";
    assert.equal(reflowCalls(adjacent).nextCompiled.layout.lineCount, 4);
    assert.equal(reflowCalls(adjacent, 2).next, "@voice({1 |}) @v({2 |})\n\n@v({3 | 4 |})");
});

test("explicit @voices and @voice convert uniformly to V:/N:/L: sugar and split cleanly", () => {
    const source = `@voices(
    @voice({1 2 3 4 | 5 6 7 1' |}, 第一轨, 歌词="do re mi fa so la ti do"),
    @voice({5, 6, 7, 1 | 2 3 4 5 |}, , "一二三四五六七八", 副歌="{一音多字} @ @ 四 五 六 七 八"),
    connect="{1-2:钢琴}"
)`;
    const { next } = runReflow(source, 1);
    assert.equal(next, `V{钢琴}:
N(第一轨): 1 2 3 4 |
L(歌词): do re mi fa
N: 5, 6, 7, 1 |
L: 一二三四
L(副歌): {一音多字} @ @ 四

V{}:
N: 5 6 7 1' |
L: so la ti do
N: 2 3 4 5 |
L: 五六七八
L: 五六七八`);
    assert.equal(runReflow(next, 2).nextCompiled.layout.lineCount, 1);

    // Inherit @set(voices.connect=...) without injecting V[]:
    const implicit = runReflow('@set(voices.connect="{-}")\n@voices(@voice({1 2 | 3 4 |}), @voice({5 6 | 7 1\' |}))', 1);
    assert.equal(implicit.next, '@set(voices.connect="{-}")\nN: 1 2 |\nN: 5 6 |\n\nN: 3 4 |\nN: 7 1\' |');
});

test("non-isomorphic systems (varying L: counts and bare intro) pull into one line and re-cut accurately", () => {
    const source = "N(唱): 1 2 3 4 |\nL: 春眠不觉\n\nN: 5 6 7 1' |\n\nN: 2' 1' 7 6 |\nL: 处处闻啼";
    const byTwo = runReflow(source, 2);
    assert.equal(byTwo.next, "N(唱): 1 2 3 4 | 5 6 7 1' |\nL: 春眠不觉\n\nN: 2' 1' 7 6 |\nL: 处处闻啼");
    assert.equal(runReflow(byTwo.next, 1).next, source);

    // Bare intro + N:/L: verse pulls together and pads the intro's lyric slots with @
    assert.equal(
        runReflow("1 2 | 3 4 |\n\nN(唱): 5 6 | 7 1' |\nL: 啦啦啪啪", 3).next,
        "N(唱): 1 2 | 3 4 | 5 6 |\nL: @ @ @ @ 啦啦\n\nN: 7 1' |\nL: 啪啪",
    );
});

test("cross-line lyric markdown toggles and melisma spans split without corrupting styles or alignment", () => {
    assert.equal(
        runReflow("N: 1 2 | 3 4 | 5 6 |\nL: *春眠**不觉晓，*", 1).next,
        "N: 1 2 |\nL: *春眠*\n\nN: 3 4 |\nL: ***不觉***\n\nN: 5 6 |\nL: ***晓，***",
    );

    assert.equal(runReflow("N: 1 2 | 3 4 |\nL: {啊@@@}", 1).next, "N: 1 2 |\nL: {啊@}\n\nN: 3 4 |");
});

test("automatic page-width DP breaks long lines and respects unbreakable beams and selection ranges", () => {
    const eightBars = Array.from({ length: 8 }, (_, i) => `1/ 2/ 3/ 4/ 5/ 6/ 7/ ${(i % 7) + 1}'/`).join(" | ") + " |";
    const narrow = `@page(width=420px, left=20px, right=20px)\n${eightBars}`;
    assert.ok(assertStable(narrow).nextCompiled.layout.lineCount >= 3);

    // Manual @beam across a barline must never be broken at that barline
    const beamed = runReflow("1/@a 2/ 3/ 4/@b | 5/@c 6/ 7/ 1'/ | @beam(b, c)", 1);
    assert.equal(beamed.nextCompiled.layout.lineCount, 1);

    for (const last of ["@grace(1/,2)@b", "2>1/@b"]) {
        const ending = assertStable(`3/@a ${last} | 3/ 4/ | @beam(a,b)`, 1);
        assert.equal(ending.nextCompiled.layout.lineCount, 2);
    }

    // Selection range only reflows intersecting systems
    const twoSections = "1 2 | 3 4 |\n\n% === 第二段 ===\n\n5 6 | 7 1' |";
    const scoped = runReflow(twoSections, 1, {
        ranges: [{ start: twoSections.indexOf("5 6"), end: twoSections.length }],
    });
    assert.ok(scoped.next.startsWith("1 2 | 3 4 |\n\n% === 第二段 ==="));
    assert.ok(scoped.next.endsWith("5 6 |\n\n7 1' |"));

    for (const relation of ["@tie(x,y)", "@volta(x,y,1)"]) {
        const source = `|: 1@x |\n\n3 | 2@x |\n\n2@y :| ${relation}`;
        const start = source.indexOf("2@x");
        const { next } = runReflow(source, 1, { ranges: [{ start, end: start + 3 }] });
        assert.equal(next, source.replace("3 | ", "3 |\n\n"));
    }
});

test("automatic breaks measure natural widths with the given notation", () => {
    const source = Array.from({ length: 8 }, () => "1 2 3 4").join(" | ") + " |";
    // 把每个主体画宽四倍的记谱法
    const wide = () => ({
        host: node => ({
            prepareLayout(host, context) {
                node.prepareLayout(host, context);
                host.box.w *= 4;
                host.box.anchor *= 4;
            },
        }),
    });
    const lines = notation => runReflow(source, undefined, { notation }).next.split(/\n+/).length;
    assert.ok(lines(wide) > lines());
});

test("ScoreEditAction reflow-lines maps active target selection cleanly", () => {
    const reflowAt = (source, pick, barsPerLine) => {
        const score = createScoreEditor(source);
        const target = pick(score.index);
        assert.ok(target);
        const res = applyScoreEditAction(score, target, { type: "reflow-lines", barsPerLine });
        const next = applySourceEditsToText(source, res.edits);
        // 附带的编译结果与索引须对应新源码，宿主才能直接复用
        assert.equal(res.next.compiled.maskedSource.length, next.length);
        assert.ok([...res.next.index.targets, ...res.next.index.streamTargets].some(t => t.span.start === res.nextSpan.start));
        return { next, selected: next.slice(res.nextSpan.start, res.nextSpan.end) };
    };
    const noteWithPitch = pitch => index => index.streamTargets.find(t => t.kind === "note" && t.pitch === pitch);
    assert.deepEqual(reflowAt("1 2 3 4 | 5 6 7 1' |", noteWithPitch("5"), 1), { next: "1 2 3 4 |\n\n5 6 7 1' |", selected: "5" });

    // Relocating a selected relation target (@tie) and a target across collapsed track indices
    const relation = index => index.targets.find(t => t.kind === "relation");
    assert.equal(reflowAt("1@a 2@b 3 4 | 5 6 7 1' | @tie(a, b)", relation, 1).selected, "@tie(a, b)");
    assert.equal(reflowAt("1 2 |\n\n@voices(@voice({3 4 |}))", noteWithPitch("3"), 2).selected, "3");
});

test("sequential explicit @voices followed by V[]: without blank line stays sequential after sugar conversion and is CRLF-idempotent", () => {
    const crlfSource = [
        '@voices(@voice({1 2 3 4}, 第一轨, 歌词="do re mi fa"), @voice({5 6 7 8}, , "无名歌词"), connect="{1-2}")',
        "V[]:",
        "N(语法糖): 1/ 1/ 5/ 5/ 6/ 6/ 5",
        "L(歌词): 一闪一闪亮晶晶，",
        "N: 5/ 5/ 4/ 4/ 3/ 3/ 2",
        "L: 满天都是小星星。",
    ].join("\r\n");
    assertStable(crlfSource);
});

test("single-node @voice content, chord @tie(), $symbol @label spacing, and named/shadowed relations all preserve semantics", () => {
    assert.equal(runReflow('@voice(1, Solo, "ah")').next, "N(Solo): 1\nL: ah");
    assert.equal(runReflow("@meter(4, 4)\n@voice(@rest(1), Solo)").next, "@meter(4, 4)\nN(Solo): @rest(1)");
    assert.equal(runReflow('@voice({1 2 3 4}/, Solo, "a b c d")').next, "N(Solo): {1 2 3 4}/\nL: a b c d");

    for (const src of [
        "{1^3}/ {1^3}/ @tie() |", "@up(1, 3) @up(1, 3) @tie() |", "1 ^ 3 1 ^ 3 @tie() |",
        "1@a 1 @tie(a) |", "@grace(1@a,1@b,side=post) @tie() |",
        "5 ^ $tr @a 6@b | @tie(a, b)",
        "N: 1 ^ $p 2 3 4 | 5@a 6 7 1'@b |\n@dyn(from=a, to=b, dv=24)\n@ottava(a, b, 1)",
        "1@a 2@b @ottava(a, b, 1) | 3@a 4@b @ottava(a, b, 1) |",
        '1@a 2@b | 3@a 4@b | @tempoCurve(a,b,"rit.")',
        'N: 1@a 2@b | 3@a 4@b |\n@tempoCurve(from=a, to=b, text="rit.")',
    ]) runReflow(src, 1);

    const shadowedMerge = runReflow("1@a 1@b @tie(a, b) |\n\n3@a 3@b @tie(a, b) |", 2);
    assert.equal(shadowedMerge.nextCompiled.layout.lineCount, 1);
});

test("lyric escapes, backslashes, multiline strings, quotes, % headers, @ inside markdown, and punctuation slots round-trip safely", () => {
    const backslashMerge = runReflow("N: 1 2 |\nL: a \\\\\n\nN: 3 4 |\nL: c d", 2);
    assert.equal(backslashMerge.nextCompiled.layout.lineCount, 1);

    const percentHeader = runReflow('@voice({1 2 3 4 | 5 6 7 1\' |}, "100% Solo", "50% \\"off\\" a b c d e f")', 1);
    assert.equal(percentHeader.nextCompiled.ast.content[0].name, "100% Solo");

    const tokensOf = compiled => compiled.ast.content[0].lyrics[0].tokens;
    const escaped = runReflow(String.raw`@voice({1 2 | 3 4 |}, , "a \\\\\\@foo b c")`, 1);
    assert.deepEqual(tokensOf(escaped.nextCompiled), tokensOf(escaped.compiled).slice(0, 2));
    for (const [src, barsPerLine, count] of [
        ['@voice({1 2 | 3 4 |}, S, "do re\nmi fa")', 2, 4],
        ['N: 1 2 |\nL: a "b"\n\nN: 3 4 |\nL: "c d"', 2, 4],
        // Clamped melisma and standalone punctuation slots
        ["N: 1 2 |\nL: {a@@@}\n\nN: 3 4 |\nL: b c", 2, 4],
        ["N: 1 |\nL: a\n\nN: 2 |\nL: ...\n\nN: 3 |\nL: b", 3, 3],
    ]) {
        assert.equal(tokensOf(runReflow(src, barsPerLine).nextCompiled).length, count, src);
    }

    // Markdown toggles across empty @ slots
    for (const src of ["N: 1 2 | 3 4 |\nL: *@ a b c*", "N: 1 | 2 3 |\nL: *a @* b"]) {
        const res = runReflow(src, 1);
        assert.deepEqual(tokensOf(runReflow(res.next, 2).nextCompiled), tokensOf(res.compiled));
    }
});

test("distinct named sections, silent named lyric rows, custom gap, local @set, and leading |: stay intact", () => {
    const twoVoices = '@page(width=300px, left=20px, right=20px)\n@voice({1 2 | 3 4 |}, A)\n@voice({1 2 | 3 4 |}, B, "{aaaaaaaaaaaaaaaaaaaaaaaaaaaa} @ {bbbbbbbbbbbbbbbbbbbbbbbbbbbb} @")';
    assert.ok(assertStable(twoVoices).next.includes("N(B):"));

    const twoVerses = runReflow("N: 1 2 3 4 | 5 6 7 1' |\nL(1.): @ @ @ @ a b c d\nL(2.): e f g h i j k l", 1);
    assert.ok(twoVerses.next.includes("L(1.): @\nL(2.): e f g h"));

    // Keep explicit gaps and local settings intact
    for (const src of [
        '@voices(@voice({1 2 | 3 4 |}), @voice({5 6 | 7 1\' |}), gap=2em, minGap=1em)',
        '@voice({1 2 | 3 4 |}, , "a b c d", LyricRowGap=1em)',
        "@voice({@set(tie.height=2em) 1@a 2@b @tie(a, b) | 3 4 |})",
    ]) assert.deepEqual(runReflow(src, 1).edits, []);

    // Leading declarations before |: do not create a separate line
    const leadingRepeat = runReflow("@1(C) @meter(4, 4) |: 1 2 3 4 | 5 6 7 1' :|", 2);
    assert.equal(leadingRepeat.nextCompiled.layout.lineCount, 1);

    // Keep sequential @voice blocks separate across meter changes and comments
    runReflow("@set(strict=true)\n@voice({@meter(4, 4) 1 2 3 4 | 5 6 7 1' |}, A)\n@voice({@meter(3, 4) 1 2 3 | 4 5 6 |}, B)");
    runReflow("N(A): 1 2 % c1\nN(A2): 3 4 % c2\n@voice({5 6 |}, B)");

    // A partial selection still normalizes @tie() in the rest of the system
    runReflow("1 2 3 4 | 5 5 @tie() 6 7 |", 1, { ranges: [{ start: 0, end: 5 }] });
});

test("breaks with explicit gaps or forming blank lines are reflow barriers", () => {
    assert.equal(runReflow("1 2 |\n\n3 4 |", 2).next, "1 2 | 3 4 |");
    for (const source of ["1 2 | @br() @br() 3 4 |", "1 2 | @br(2em) 3 4 |", "N: 1 2 |\n@br(gap=3em)\nN: 3 4 |"]) {
        assert.deepEqual(runReflow(source, 2).edits, [], source);
    }
});

test("reflow counts lyric slots on the voice's own track only when splitting or merging stack/voices", () => {
    for (const [source, expected] of [
        ["N: 1 & 1' 2 | 3 4 |\nL: a b c d", "N: 1 & 1' 2 |\nL: a b\n\nN: 3 4 |\nL: c d"],
        ["N: 1 | 2 & 3 |\nL: a b c", "N: 1 |\nL: a\n\nN: 2 & 3 |\nL: b c"],
    ]) {
        const { next } = assertStable(source, 1);
        assert.equal(next, expected);
        assert.equal(runReflow(next, 2).next, source);
    }
    const bareMerged = runReflow("1 & 1' 2 |\n\nN: 3 4 |\nL: c d", 2);
    assert.equal(bareMerged.next, "N: 1 & 1' 2 | 3 4 |\nL: @ @ c d");
    // 前系统的尾词超出本轨槽数时禁止误合并
    assert.deepEqual(runReflow("N: 1 & 2 |\nL: a b\n\nN: 3 |\nL: c", 2).edits, []);
});

test("重排保留函数调用，按展开的音符分配歌词", () => {
    const source = '@set(m=@fun({@n(@pitch) | @n(@pitch) |}, pitch)) N: @m("2")';
    assert.equal(runReflow(source, 1).next, source);
    const lyrics = "@set(m={1 2}) N: @m() | 3 4 |\nL: a b c d";
    assert.equal(runReflow(lyrics, 1).next, "@set(m={1 2}) N: @m() |\nL: a b\n\nN: 3 4 |\nL: c d");
});

test("重排跳过动态声部和声部组，仍可分行相邻的普通声部", () => {
    for (const source of [
        "@set(f=@voices,m=@voice(2)) @f(@voice(1),@m)",
        "@set(f=@voice) @f({1})",
        "@set(f=@voice) @voices(@f({1}),@voice(2))",
    ]) {
        assert.deepEqual(reflowCalls(source).edits, [], source);
        assert.deepEqual(runReflow(source, 1).edits, [], source);
    }
    const source = "@set(f=@voice,m={1 2}) @f({1}) @voice({@m() | 3 4 |})";
    assert.equal(reflowCalls(source).next, "@set(f=@voice,m={1 2}) @f({1}) @voice({@m() |})\n\n@voice({3 4 |})");
});

test("reflow splits and merges bracket ties across N: systems without losing pairing", () => {
    const split = assertStable("N: 1 (2 | 2) 3 |", 1);
    assert.equal(split.next, "N: 1 (2 |\n\nN: 2) 3 |");
    assert.equal(split.nextCompiled.layout.lineCount, 2);
    assert.equal(split.nextCompiled.lowering.attachments.filter(a => a.kind === "tie").length, 1);
    assert.equal(runReflow(split.next, 2).next, "N: 1 (2 | 2) 3 |");

    assert.equal(runReflow("(1 2) (3 4) | 5 6 7 1' |", 1).next, "(1 2) (3 4) |\n\n5 6 7 1' |");
    assert.equal(runReflow("(1 (2) 3 4) | 5 6 |", 1).next, "(1 (2) 3 4) |\n\n5 6 |");
    assert.equal(
        runReflow("N: 1 2 3 (4 | 5) 6 7 8 |\nN: 1 2 3 4 | 5 6 7 8 |", 1).next,
        "N: 1 2 3 (4 |\nN: 1 2 3 4 |\n\nN: 5) 6 7 8 |\nN: 5 6 7 8 |",
    );

    // 紧邻括号的无标签 @tie() 改写补丁不得向相邻括号重复注入 `{` 或 `@tN`；`)` 前与多子花括号内的 `$symbol` 必须安全隔离
    for (const src of [
        "(1 2) 3 @tie() | 4 5 |",
        "(1^$tr 2) 3 @tie() | 4 5 |",
        "(1 2 ^ $tr ) | 3 4 |",
        "{(1 2^$tr ) 3}/ @tie() | 4 5 |",
    ]) {
        assert.deepEqual(assertStable(src, 1).nextCompiled.diagnostics, [], src);
    }
    assert.equal(runReflow("(1 2 ^ $tr ) | 3 4 |", 1).next, "(1 2 ^ $tr ) |\n\n3 4 |");
});

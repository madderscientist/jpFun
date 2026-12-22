import assert from "node:assert/strict";
import test from "node:test";
import { compilePlayback, compileScore } from "jpfun";
import {
    applyScoreEditAction,
    applySourceEditsToText,
    createScoreEditIndex,
    reflowLineBreaks,
} from "../dist/index.js";

function runReflow(source, options = {}) {
    const compiled = compileScore(source, { textMeasurer: options.textMeasurer });
    const edits = reflowLineBreaks(source, compiled, options);
    const next = applySourceEditsToText(source, edits);
    const nextCompiled = compileScore(next, { textMeasurer: options.textMeasurer });
    assert.deepEqual(nextCompiled.diagnostics.filter(d => d.severity === "error"), [], next);
    // Reflow only moves line breaks, so playback must stay identical
    assert.deepEqual(playbackSignature(nextCompiled.lowering), playbackSignature(compiled.lowering), next);
    return { edits, next, compiled, nextCompiled };
}

function playbackSignature(lowering) {
    const plan = compilePlayback(lowering);
    return plan.events.map(e => {
        switch (e.kind) {
            case "note-on":
            case "note-off":
                return `${e.kind}@${e.at.toString()}:t${e.track}:m${e.midi}`;
            case "program-change":
                return `prog@${e.at.toString()}:t${e.track}:p${e.program}`;
            case "tempo":
                return `tempo@${e.at.toString()}:${e.bpm}`;
            case "time-signature":
                return `meter@${e.at.toString()}:${e.numerator}/${e.denominator}`;
        }
    });
}

test("unlabeled @tie and bare @ placeholders receive fresh labels and become explicit calls", () => {
    const { next } = runReflow("1@ 2@ @tie() 3 4 | 5 5 ^ $tr @tie(height=0.8em) 6 7 |", { barsPerLine: 1 });
    assert.equal(next, "1@t1 2@t2 3 4 | @tie(t1, t2)\n\n5@t3 5@t4 ^ $tr 6 7 | @tie(t3, t4, height=0.8em)");
    assert.equal(runReflow("{1@ 2@}/ @tie() 3 4 | 5 6 |", { barsPerLine: 1 }).next, "{1@t1 2@t2}/ 3 4 | @tie(t1, t2)\n\n5 6 |");
    assert.equal(runReflow("1 text 2 | 3 4 |", { barsPerLine: 1 }).next, "1 text 2 |\n\n3 4 |");
    assert.ok(runReflow("@set(tie.height=20px) 1 2 @tie(height=) 3 4 | 5 6 7 1 |", { barsPerLine: 1 }).next.includes("height="));
    const volta = runReflow("1@v 2 | 3@a 4@b | 5 6@v @volta(a, , 1, to=b, open=a, open=v) |", { barsPerLine: 1 });
    assert.deepEqual(volta.nextCompiled.diagnostics, []);
    assert.match(volta.next, /@volta\(a, , 1, to=b, open=a, open=t\d+\)/);
});

test("cross-barline unlabeled @tie inside @voice survives splitting across N: systems", () => {
    const source = '@voice({1 2 3 1 | 1 @tie() 2 3 4 |}, 主唱, "一 二 三 四 @ 五 六 七")';
    const { next } = runReflow(source, { barsPerLine: 1 });
    assert.equal(next, "N(主唱): 1 2 3 1@t1 |\nL: 一二三四\n\nN: 1@t2 2 3 4 |\nL: @ 五六七\n@tie(t1, t2)");
    // Idempotent on second run
    assert.deepEqual(runReflow(next, { barsPerLine: 1 }).edits, []);
});

test("explicit @voices and @voice convert uniformly to V:/N:/L: sugar and split cleanly", () => {
    const source = `@voices(
    @voice({1 2 3 4 | 5 6 7 1' |}, 第一轨, 歌词="do re mi fa so la ti do"),
    @voice({5, 6, 7, 1 | 2 3 4 5 |}, , "一二三四五六七八", 副歌="{一音多字} @ @ 四 五 六 七 八"),
    connect="{1-2:钢琴}"
)`;
    const { next } = runReflow(source, { barsPerLine: 1 });
    assert.equal(
        next,
        [
            "V{钢琴}:",
            "N(第一轨): 1 2 3 4 |",
            "L(歌词): do re mi fa",
            "N: 5, 6, 7, 1 |",
            "L: 一二三四",
            "L(副歌): {一音多字} @ @ 四",
            "",
            "V{}:",
            "N: 5 6 7 1' |",
            "L: so la ti do",
            "N: 2 3 4 5 |",
            "L: 五六七八",
            "L: 五六七八",
        ].join("\n"),
    );

    // Re-merging back to 2 bars per line pulls both systems onto one line cleanly
    assert.equal(runReflow(next, { barsPerLine: 2 }).nextCompiled.layout.lineCount, 1);

    // Implicit connect (@voices without connect= or bare N:\nN:) keeps @set(voices.connect=...) inheritance without injecting V[]:
    const implicit = runReflow('@set(voices.connect="{-}")\n@voices(@voice({1 2 | 3 4 |}), @voice({5 6 | 7 1\' |}))', { barsPerLine: 1 });
    assert.equal(implicit.next, '@set(voices.connect="{-}")\nN: 1 2 |\nN: 5 6 |\n\nN: 3 4 |\nN: 7 1\' |');
});

test("non-isomorphic systems (varying L: counts and bare intro) pull into one line and re-cut accurately", () => {
    const source = [
        "N(唱): 1 2 3 4 |",
        "L: 春眠不觉",
        "",
        "N: 5 6 7 1' |",
        "",
        "N: 2' 1' 7 6 |",
        "L: 处处闻啼",
    ].join("\n");

    const byTwo = runReflow(source, { barsPerLine: 2 });
    assert.equal(
        byTwo.next,
        [
            "N(唱): 1 2 3 4 | 5 6 7 1' |",
            "L: 春眠不觉",
            "",
            "N: 2' 1' 7 6 |",
            "L: 处处闻啼",
        ].join("\n"),
    );

    // Split at every 6 beats isn't possible (bars are 4 beats), but re-splitting back to 1 bar/line omits the silent middle L:
    assert.equal(runReflow(byTwo.next, { barsPerLine: 1 }).next, source);

    // Bare intro + N:/L: verse pulls together and pads the intro's lyric slots with @
    assert.equal(
        runReflow("1 2 | 3 4 |\n\nN(唱): 5 6 | 7 1' |\nL: 啦啦啪啪", { barsPerLine: 3 }).next,
        "N(唱): 1 2 | 3 4 | 5 6 |\nL: @ @ @ @ 啦啦\n\nN: 7 1' |\nL: 啪啪",
    );
});

test("cross-line lyric markdown toggles and melisma spans split without corrupting styles or alignment", () => {
    assert.equal(
        runReflow("N: 1 2 | 3 4 | 5 6 |\nL: *春眠**不觉晓，*", { barsPerLine: 1 }).next,
        [
            "N: 1 2 |",
            "L: *春眠*",
            "",
            "N: 3 4 |",
            "L: ***不觉***",
            "",
            "N: 5 6 |",
            "L: ***晓，***",
        ].join("\n"),
    );

    assert.equal(runReflow("N: 1 2 | 3 4 |\nL: {啊@@@}", { barsPerLine: 1 }).next, "N: 1 2 |\nL: {啊@}\n\nN: 3 4 |");
});

test("automatic page-width DP breaks long lines and respects unbreakable beams and selection ranges", () => {
    const eightBars = Array.from({ length: 8 }, (_, i) => `1/ 2/ 3/ 4/ 5/ 6/ 7/ ${(i % 7) + 1}'/`).join(" | ") + " |";
    const narrow = `@page(width=420px, left=20px, right=20px)\n${eightBars}`;
    const autoBroken = runReflow(narrow);
    assert.ok(autoBroken.nextCompiled.layout.lineCount >= 3);
    assert.deepEqual(runReflow(autoBroken.next).edits, []);

    // Manual @beam across a barline must never be broken at that barline
    const beamed = runReflow("1/@a 2/ 3/ 4/@b | 5/@c 6/ 7/ 1'/ | @beam(b, c)", { barsPerLine: 1 });
    assert.equal(beamed.nextCompiled.layout.lineCount, 1);

    // Selection range only reflows intersecting systems
    const twoSections = "1 2 | 3 4 |\n\n% === 第二段 ===\n\n5 6 | 7 1' |";
    const scoped = runReflow(twoSections, {
        barsPerLine: 1,
        ranges: [{ start: twoSections.indexOf("5 6"), end: twoSections.length }],
    });
    assert.ok(scoped.next.startsWith("1 2 | 3 4 |\n\n% === 第二段 ==="));
    assert.ok(scoped.next.endsWith("5 6 |\n\n7 1' |"));

    for (const relation of ["@tie(x,y)", "@volta(x,y,1)"]) {
        const source = `|: 1@x |\n\n3 | 2@x |\n\n2@y :| ${relation}`;
        const start = source.indexOf("2@x");
        const { next } = runReflow(source, { barsPerLine: 1, ranges: [{ start, end: start + 3 }] });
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
    const lines = options => runReflow(source, options).next.split(/\n+/).length;
    assert.ok(lines({ notation: wide }) > lines());
});

test("ScoreEditAction reflow-lines maps active target selection cleanly", () => {
    const reflowAt = (source, pick, barsPerLine) => {
        const compiled = compileScore(source);
        const index = createScoreEditIndex(source, compiled);
        const target = pick(index);
        assert.ok(target);
        const res = applyScoreEditAction(source, compiled, index, target, { type: "reflow-lines", barsPerLine });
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
    const lfSource = [
        '@voices(@voice({1 2 3 4}, 第一轨, 歌词="do re mi fa"), @voice({5 6 7 8}, , "无名歌词"), connect="{1-2}")',
        "V[]:",
        "N(语法糖): 1/ 1/ 5/ 5/ 6/ 6/ 5",
        "L(歌词): 一闪一闪亮晶晶，",
        "N: 5/ 5/ 4/ 4/ 3/ 3/ 2",
        "L: 满天都是小星星。",
    ].join("\r\n");

    assert.deepEqual(runReflow(runReflow(lfSource).next).edits, []);
});

test("single-node @voice content, chord @tie(), $symbol @label spacing, and named/shadowed relations all preserve semantics", () => {
    // 1. Unwrapped single-node @voice arguments (NoteNode, RestNode, DivNode)
    assert.equal(runReflow('@voice(1, Solo, "ah")').next, "N(Solo): 1\nL: ah");
    assert.equal(runReflow("@meter(4, 4)\n@voice(@rest(1), Solo)").next, "@meter(4, 4)\nN(Solo): @rest(1)");
    assert.equal(runReflow('@voice({1 2 3 4}/, Solo, "a b c d")').next, "N(Solo): {1 2 3 4}/\nL: a b c d");

    // 2. Implicit @tie() on wrapped and explicit chords without overlapping SourceEdits
    // 3. Space preserved between greedy $symbol and trailing @label
    // 4. Named relation args (@dyn(from=a, to=b, dv=24)) + multi-line trailing relations
    // 5. Shadowed/duplicate @label declarations across split do not rebind relations
    // (runReflow asserts identical playback)
    for (const src of [
        "{1^3}/ {1^3}/ @tie() |", "@up(1, 3) @up(1, 3) @tie() |", "1 ^ 3 1 ^ 3 @tie() |",
        "1@a 1 @tie(a) |", "@grace(1@a,1@b,side=post) @tie() |",
        "5 ^ $tr @a 6@b | @tie(a, b)",
        "N: 1 ^ $p 2 3 4 | 5@a 6 7 1'@b |\n@dyn(from=a, to=b, dv=24)\n@ottava(a, b, 1)",
        "1@a 2@b @ottava(a, b, 1) | 3@a 4@b @ottava(a, b, 1) |",
    ]) runReflow(src, { barsPerLine: 1 });

    const shadowedMerge = runReflow("1@a 1@b @tie(a, b) |\n\n3@a 3@b @tie(a, b) |", { barsPerLine: 2 });
    assert.equal(shadowedMerge.nextCompiled.layout.lineCount, 1);
});

test("lyric escapes, backslashes, multiline strings, quotes, % headers, @ inside markdown, and punctuation slots round-trip safely", () => {
    // 1. Trailing \\ in L:, % in voice/group names, multiline lyrics, escaped quotes, mixed quotes
    const backslashMerge = runReflow("N: 1 2 |\nL: a \\\\\n\nN: 3 4 |\nL: c d", { barsPerLine: 2 });
    assert.equal(backslashMerge.nextCompiled.voices?.[0] ?? backslashMerge.nextCompiled.layout.lineCount, 1);

    const percentHeader = runReflow('@voice({1 2 3 4 | 5 6 7 1\' |}, "100% Solo", "50% \\"off\\" a b c d e f")', { barsPerLine: 1 });
    assert.equal(percentHeader.nextCompiled.ast.content[0].name, "100% Solo");

    const tokensOf = compiled => compiled.ast.content[0].lyrics[0].tokens;
    for (const [src, barsPerLine, count] of [
        ['@voice({1 2 | 3 4 |}, S, "do re\nmi fa")', 2, 4],
        ['N: 1 2 |\nL: a "b"\n\nN: 3 4 |\nL: "c d"', 2, 4],
        // 2. Clamped melisma + standalone punctuation slots
        ["N: 1 2 |\nL: {a@@@}\n\nN: 3 4 |\nL: b c", 2, 4],
        ["N: 1 |\nL: a\n\nN: 2 |\nL: ...\n\nN: 3 |\nL: b", 3, 3],
    ]) {
        assert.equal(tokensOf(runReflow(src, { barsPerLine }).nextCompiled).length, count, src);
    }

    // Markdown toggles across empty @ slots
    for (const src of ["N: 1 2 | 3 4 |\nL: *@ a b c*", "N: 1 | 2 3 |\nL: *a @* b"]) {
        const res = runReflow(src, { barsPerLine: 1 });
        assert.deepEqual(tokensOf(runReflow(res.next, { barsPerLine: 2 }).nextCompiled), tokensOf(res.compiled));
    }
});

test("distinct named sections, silent named lyric rows, custom gap, local @set, and leading |: stay intact", () => {
    // 1. Sequential named @voice sections never lose section B's name on repeated reflow
    const twoVoices = '@page(width=300px, left=20px, right=20px)\n@voice({1 2 | 3 4 |}, A)\n@voice({1 2 | 3 4 |}, B, "{aaaaaaaaaaaaaaaaaaaaaaaaaaaa} @ {bbbbbbbbbbbbbbbbbbbbbbbbbbbb} @")';
    const pass1 = runReflow(twoVoices);
    assert.deepEqual(runReflow(pass1.next).edits, []);
    assert.ok(pass1.next.includes("N(B):"));

    // 2. Silent first bar on a named lyric row preserves L(1.): @ and keeps L(2.): on row 1
    const twoVerses = runReflow("N: 1 2 3 4 | 5 6 7 1' |\nL(1.): @ @ @ @ a b c d\nL(2.): e f g h i j k l", { barsPerLine: 1 });
    assert.ok(twoVerses.next.includes("L(1.): @\nL(2.): e f g h"));

    // 3. Explicit @voices(gap=...), @voice(lyricGap=...) and @voice({@set(tie.height=...) ...}) are preserved without losing layout options
    for (const src of [
        '@voices(@voice({1 2 | 3 4 |}), @voice({5 6 | 7 1\' |}), gap=2em, minGap=1em)',
        '@voice({1 2 | 3 4 |}, , "a b c d", LyricRowGap=1em)',
        "@voice({@set(tie.height=2em) 1@a 2@b @tie(a, b) | 3 4 |})",
    ]) assert.deepEqual(runReflow(src, { barsPerLine: 1 }).edits, []);

    // 4. Leading @key/@meter before |: at t=0 does not create a musicless line or off-by-one bar count
    const leadingRepeat = runReflow("@1(C) @meter(4, 4) |: 1 2 3 4 | 5 6 7 1' :|", { barsPerLine: 2 });
    assert.equal(leadingRepeat.nextCompiled.layout.lineCount, 1);

    // 5. Strict-mode sequential @voice blocks with different meters stay sequential in draft measurement
    // 6. Trailing comment after N: before sequential @voice does not merge @voice into parallel track
    runReflow("@set(strict=true)\n@voice({@meter(4, 4) 1 2 3 4 | 5 6 7 1' |}, A)\n@voice({@meter(3, 4) 1 2 3 | 4 5 6 |}, B)");
    runReflow("N(A): 1 2 % c1\nN(A2): 3 4 % c2\n@voice({5 6 |}, B)");

    // 7. Partial selection on a multi-bar system still normalizes unlabeled @tie() in the rest of that system
    const partialSelSource = "1 2 3 4 | 5 5 @tie() 6 7 |";
    const partialSel = runReflow(partialSelSource, { barsPerLine: 1, ranges: [{ start: 0, end: 5 }] });
    assert.deepEqual(playbackSignature(partialSel.nextCompiled.lowering), playbackSignature(partialSel.compiled.lowering));
});

test("breaks with explicit gaps or forming blank lines are reflow barriers", () => {
    assert.equal(runReflow("1 2 |\n\n3 4 |", { barsPerLine: 2 }).next, "1 2 | 3 4 |");
    for (const source of ["1 2 | @br() @br() 3 4 |", "1 2 | @br(2em) 3 4 |", "N: 1 2 |\n@br(gap=3em)\nN: 3 4 |"]) {
        assert.deepEqual(runReflow(source, { barsPerLine: 2 }).edits, [], source);
    }
});

test("reflow counts lyric slots on the voice's own track only when splitting or merging stack/voices", () => {
    const split = runReflow("N: 1 & 1' 2 | 3 4 |\nL: a b c d", { barsPerLine: 1 });
    assert.equal(split.next, "N: 1 & 1' 2 |\nL: a b\n\nN: 3 4 |\nL: c d");
    const merged = runReflow(split.next, { barsPerLine: 2 });
    assert.equal(merged.next, "N: 1 & 1' 2 | 3 4 |\nL: a b c d");

    const bareMerged = runReflow("1 & 1' 2 |\n\nN: 3 4 |\nL: c d", { barsPerLine: 2 });
    assert.equal(bareMerged.next, "N: 1 & 1' 2 | 3 4 |\nL: @ @ c d");

    // 超出本轨槽数的尾词在重复重排时不丢失，前系统带超槽词时不与后系统误合并
    const excess = runReflow("N: 1 | 2 & 3 |\nL: a b c", { barsPerLine: 1 });
    assert.equal(excess.next, "N: 1 |\nL: a\n\nN: 2 & 3 |\nL: b c");
    assert.deepEqual(runReflow(excess.next, { barsPerLine: 1 }).edits, []);
    assert.equal(runReflow(excess.next, { barsPerLine: 2 }).next, "N: 1 | 2 & 3 |\nL: a b c");
    assert.deepEqual(runReflow("N: 1 & 2 |\nL: a b\n\nN: 3 |\nL: c", { barsPerLine: 2 }).edits, []);
});

test("重排保留函数调用，按展开的音符分配歌词", () => {
    const source = '@set(m=@fun({@n(@pitch) | @n(@pitch) |}, pitch)) N: @m("2")';
    assert.equal(runReflow(source, { barsPerLine: 1 }).next, source);
    const lyrics = "@set(m={1 2}) N: @m() | 3 4 |\nL: a b c d";
    assert.equal(runReflow(lyrics, { barsPerLine: 1 }).next, "@set(m={1 2}) N: @m() |\nL: a b\n\nN: 3 4 |\nL: c d");
});

test("reflow splits and merges bracket ties across N: systems without losing pairing", () => {
    const split = runReflow("N: 1 (2 | 2) 3 |", { barsPerLine: 1 });
    assert.equal(split.next, "N: 1 (2 |\n\nN: 2) 3 |");
    assert.equal(split.nextCompiled.layout.lineCount, 2);
    assert.equal(split.nextCompiled.lowering.attachments.filter(a => a.kind === "tie").length, 1);
    assert.deepEqual(runReflow(split.next, { barsPerLine: 1 }).edits, []);
    assert.equal(runReflow(split.next, { barsPerLine: 2 }).next, "N: 1 (2 | 2) 3 |");

    assert.equal(runReflow("(1 2) (3 4) | 5 6 7 1' |", { barsPerLine: 1 }).next, "(1 2) (3 4) |\n\n5 6 7 1' |");
    assert.equal(runReflow("(1 (2) 3 4) | 5 6 |", { barsPerLine: 1 }).next, "(1 (2) 3 4) |\n\n5 6 |");
    assert.equal(
        runReflow("N: 1 2 3 (4 | 5) 6 7 8 |\nN: 1 2 3 4 | 5 6 7 8 |", { barsPerLine: 1 }).next,
        "N: 1 2 3 (4 |\nN: 1 2 3 4 |\n\nN: 5) 6 7 8 |\nN: 5 6 7 8 |",
    );

    // 紧邻括号的无标签 @tie() 改写补丁不得向相邻括号重复注入 `{` 或 `@tN`；`)` 前与多子花括号内的 `$symbol` 必须安全隔离
    for (const src of [
        "(1 2) 3 @tie() | 4 5 |",
        "(1^$tr 2) 3 @tie() | 4 5 |",
        "(1 2 ^ $tr ) | 3 4 |",
        "{(1 2^$tr ) 3}/ @tie() | 4 5 |",
    ]) {
        const res = runReflow(src, { barsPerLine: 1 });
        assert.deepEqual(res.nextCompiled.diagnostics, [], src);
        assert.deepEqual(runReflow(res.next, { barsPerLine: 1 }).edits, [], src);
    }
    assert.equal(runReflow("(1 2 ^ $tr ) | 3 4 |", { barsPerLine: 1 }).next, "(1 2 ^ $tr ) |\n\n3 4 |");
});

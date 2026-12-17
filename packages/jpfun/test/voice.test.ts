import { test } from "node:test";
import { deepStrictEqual, strictEqual } from "node:assert";

import { compileScore } from "../src/pipeline.js";
import { pathBounds } from "../src/layout/path.js";
import { ASTFunctionNode, type ASTNodeBase } from "../src/functions/ASTtypes.js";
import { parseConnections } from "../src/functions/voice/connections.js";
import type { VoiceNode } from "../src/functions/voice/voice.js";
import { parseString, quoteSourceString } from "../src/parser/parse-utils/string-utils.js";
import { assert, attachmentCommands, commandsOfKind, compileValid, expectCompileError, expectDiagnostic, layoutContext, layoutOf, nearly, parse, recordCommands } from "./helpers.js";
import { sizeOf } from "../src/functions/temporal.js";

const axisOf = (object: { box: { y: number; visualAxis: number } }) => object.box.y + object.box.visualAxis;
/** 无名声部的名称占位盒只为括线预留横向空间，高度为 0；纵向断言只关心真正可见的对象 */
const drawn = (source: string) => layoutOf(source).hosts.filter(object => object.box.h > 0);

test("nested voices collect only their direct name hosts", () => {
    for (const source of [
        "@voices(@voice({1}), @voice({@voices(@voice({2}))}))",
        "@voices(@voice({1}, A), @voice({@voices(@voice({2}, B), @voice({3}, C))}, D))",
    ]) {
        const result = compileScore(source);
        assert(result.diagnostics.length === 0, "nested voices must compile without diagnostics");
        assert(result.layout.attachments.every(attachment => attachment.regions.every(region => Number.isFinite(region.y))),
            "nested braces must have finite geometry");
    }
});

test("quoted voice names and lyrics share Unicode escapes, supplementary characters stay single slots", () => {
    for (const source of [
        String.raw`@voice({1 2}, "\u004Cead", row="\uD842\uDFB7\u91CE")`,
        String.raw`N("\u004Cead"): 1 2` + "\n" + String.raw`L("\u0072ow"): "\uD842\uDFB7\u91CE"`,
        `@voice({1 2}, Lead, row=${quoteSourceString("\u{20bb7}\u91ce")})`,
    ]) {
        const node = compileValid(source).ast.content[0];
        assert("name" in node && node.name === "Lead" && "lyrics" in node, "voice name must decode");
        deepStrictEqual(node.lyrics, [{ name: "row", tokens: [[{ text: "\uD842\uDFB7", mask: 0 }], [{ text: "野", mask: 0 }]] }]);
    }
});

test("voice serialization roundtrips names, lyric slots and nested LF/tab", () => {
    const plainTokens = (items: string[]) => items.map(text => text ? [{ text, mask: 0 }] : []);
    const lyric = String.raw`{你好} {hello world} @ \@ {你\}好} {\{brace\}} {back\\slash} {hel\-lo} {"quoted",word} @`;
    const multiline = "{line\n\tbreak} {tab\tinside} {back\\\\slash\nline} @";
    const tokens = plainTokens(["line\n\tbreak", "tab\tinside", "back\\slash\nline", ""]);
    const cases: [string, string, { name: string; tokens: { text: string; mask: number }[][] }[]][] = [
        ["", "", []],
        ['Lead "quoted", \\', "", []],
        ['Lead "quoted", {name} \\ @ -', `, ${quoteSourceString(lyric)}, "", row="{named row}", other="@"`, [
            { name: "", tokens: plainTokens(["你好", "hello world", "", "@", "你}好", "{brace}", "back\\slash", "hel-lo", '"quoted",word', ""]) },
            { name: "", tokens: [] },
            { name: "row", tokens: plainTokens(["named row"]) },
            { name: "other", tokens: plainTokens([""]) },
        ]],
        ['Lead\\name\n\t"quoted"\n', `, ${quoteSourceString(multiline)}, row=${quoteSourceString(multiline)}`, [
            { name: "", tokens }, { name: "row", tokens },
        ]],
    ];
    for (const [name, args, lyrics] of cases) {
        strictEqual(parseString(quoteSourceString(name)), name);
        const voice = `@voice({1 2}, ${quoteSourceString(name)}${args})`;
        const check = (node: ASTNodeBase): number => {
            if ("name" in node && node.name === name && "lyrics" in node) {
                deepStrictEqual(node.lyrics, lyrics);
                return 1;
            }
            return (node.children ?? []).reduce((count, child) => count + check(child), 0);
        };
        const sources = name.includes("\n")
            ? [voice, `@voices(${voice})`, `@voices(@voice({@voices(${voice})}))`] : [voice];
        for (const source of sources) {
            const original = parse(source).content[0];
            const serialized = original.toString(source);
            const restored = parse(serialized).content[0];
            strictEqual(check(original), 1);
            strictEqual(check(restored), 1);
            strictEqual(restored.toString(serialized), serialized);
        }
    }
});

test("voice font preserves positional lyrics and reaches row labels", () => {
    const result = layoutOf('@set(font="Voice Font") @voice({1 2}, Lead, "hello world", "one two", Row="la la", font="three four")');
    const texts = recordCommands(result)
        .filter(command => command.kind === "text").filter(command =>
        ["Lead", "Row", "hello", "world", "la", "one", "two", "font", "three", "four"].includes(command.text));
    assert(texts.some(command => command.text === "hello"), "first positional lyric must remain a lyric");
    assert(texts.length === 11, "all four lyric rows and their names must be preserved");
    assert(texts.every(command => command.style.fontFamily === "Voice Font"), "all voice text must use its frozen font");
});

test("歌词标点附着正文，不单独消耗音符槽", () => {
    const cases: [string, string[]][] = [
        ["你好，世界！", ["你", "好，", "世", "界！"]],
        ["“你好！”", ["“你", "好！”"]],
        ["（你）【好】", ["（你）", "【好】"]],
        ["你……好？！", ["你……", "好？！"]],
        ["{你好，}啊", ["你好，", "啊"]],
        ["“{你好}！”", ["“你好！”"]],
        ["hello, world!", ["hello,", "world!"]],
        ["don't stop", ["don't", "stop"]],
        ["hel-lo 你 @ 好", ["hel-", "lo", "你", "好"]],
        ["你， @ “好”", ["你，", "“好”"]],
    ];
    for (const [text, expected] of cases) {
        for (const source of [
            `@voice({1 2 3 4 5 6 7 1 2 3 4 5}, , "${text}")`,
            `N: 1 2 3 4 5 6 7 1 2 3 4 5\nL: ${text}`,
        ]) {
            const actual = attachmentCommands(layoutOf(source).attachments[0])
                .filter(command => command.kind === "text")
                .map(command => command.text);
            deepStrictEqual(actual, expected, source);
        }
    }
});

test("歌词首尾标点悬挂，不改变正文中心和音符间距", () => {
    const cases: [string, string, string[]][] = [
        ["你好世界", "你好，世界！", ["", "", "", ""]],
        ["你好", "“你”“好！”", ["“", "“"]],
        ["你好", "（你）【好】", ["（", "【"]],
        ["{你好}世界", "“{你好，}”世界……", ["“", "", ""]],
        ["internationalization characterization", "internationalization, characterization!", ["", ""]],
        ["don't stop", "don't stop!", ["", ""]],
        ["{你，好}啊", "“{你，好}！”啊", ["“", ""]],
    ];
    for (const [plain, punctuated, prefixes] of cases) {
        for (const notes of ["1 2 3 4", "1 @br() 2 3 4"]) {
            const baseline = layoutOf(`@voice({${notes}}, , ${JSON.stringify(plain)})`);
            const result = layoutOf(`@voice({${notes}}, , ${JSON.stringify(punctuated)})`);
            assert(result.hosts.length === baseline.hosts.length
                && result.hosts.every((object, index) => nearly(object.box.x, baseline.hosts[index].box.x)),
            `${punctuated}: punctuation must not add or move notes`);
            const plainRegions = baseline.attachments[0].regions;
            const regions = result.attachments[0].regions;
            const texts = attachmentCommands(result.attachments[0]).filter(command => command.kind === "text");
            assert(regions.length === plainRegions.length, "punctuation must not consume lyric slots");
            for (let index = 0; index < regions.length; index++) {
                const prefixWidth = prefixes[index]
                    ? layoutContext.textMeasurer.measureText(prefixes[index], texts[index].style).w : 0;
                assert(nearly(regions[index].x + prefixWidth, plainRegions[index].x),
                    `${punctuated}: lyric body ${index} must remain aligned`);
                assert(nearly(regions[index].w,
                    layoutContext.textMeasurer.measureText(texts[index].text, texts[index].style).w),
                    "drawing regions must include punctuation");
                assert(result.bounds.x <= regions[index].x + 1e-6
                    && result.bounds.x + result.bounds.w >= regions[index].x + regions[index].w - 1e-6,
                    "document bounds must include hanging punctuation");
            }
        }
    }
});

test("歌词分组内部标点保留间距，多行歌词按正文宽度避让", () => {
    const plain = layoutOf(`@voice({1 2}, , "{你好}啊")`);
    const internal = layoutOf(`@voice({1 2}, , "{你，好}啊")`);
    assert(internal.hosts[1].box.x - internal.hosts[0].box.x
        > plain.hosts[1].box.x - plain.hosts[0].box.x,
        "internal punctuation must still contribute to grouped lyric spacing");

    const baseline = layoutOf(`@voice({1 2}, , "{你好}啊", "internationalization characterization")`);
    const result = layoutOf(`@voice({1 2}, , "“{你好}！”啊", "internationalization, characterization!")`);
    assert(result.hosts.every((object, index) => nearly(object.box.x, baseline.hosts[index].box.x)),
        "multiple lyric rows must reserve only their widest body");
});

test("声部的名称不推进时间，歌词行归一个附件并计入文档边界", () => {
    const voiceResult = layoutOf(`@voice({1 2 3}, 主, 男="你 好 啊", 女="我 也 是")`);

    assert(voiceResult.hosts.length === 4, "voice name and three notes must create four visible objects");
    assert(voiceResult.hosts[0].node.T.isZero(), "voice name must not advance musical time");
    assert(voiceResult.attachments.length === 1, "all lyric rows must belong to one voice attachment");

    const regions = voiceResult.attachments[0].regions;
    const lastVoiceNote = voiceResult.hosts[3];
    const top = Math.min(...regions.map(region => region.y));
    const bottom = Math.max(...regions.map(region => region.y + region.h));
    assert(top > lastVoiceNote.box.y, "lyrics must be placed below the note row");
    assert(bottom - top > sizeOf(voiceResult.hosts[0].node) * 1.5, "two lyric rows must reserve more than one text line");
    assert(voiceResult.bounds.y + voiceResult.bounds.h >= bottom, "document bounds must include all lyrics");
});

test("歌词行共用基线且随声部字号缩放", () => {
    const lyricBaselines = commandsOfKind(`@voice({1/ 2 3}, , "一 二 三")`, "text")
        .filter(command => /[一二三]/.test(command.text))
        .map(command => command.y);
    assert(lyricBaselines.length === 3, "the lyric row must contain all three tokens");
    assert(lyricBaselines.every(y => nearly(y, lyricBaselines[0])), "all tokens in one lyric row must share a baseline");

    const scaledLyric = commandsOfKind(`@voice({1}, , "词")`, "text", 40)
        .find(command => command.text === "词");
    assert(scaledLyric !== undefined, "scaled voice must emit its lyric");
    assert(nearly(scaledLyric.style.fontSize, 40 * 0.88), "voice lyric size must use the voice parse-time font size");
});

test("歌词只跟随它的目标音符平移，同轨的小节线等非目标不牵连它", () => {
    const wordY = (source: string) => layoutOf(source).attachments.find(item => item.kind === "lyrics")!.regions[0].y;
    const alone = wordY(`@voice({@adjust(1,dy=14px)},,"A") |`);
    assert(nearly(wordY(`@voice({@adjust(1,dy=14px) |},,"A")`), alone) && alone > wordY(`@voice({1 |},,"A")`), `${alone}`);
    // 不画歌词行名称时声部名不是歌词的锚：普通声部名与括号的留白都不牵连它
    for (const source of [`@voice(@adjust(1,dy=14px),S,"A")`, `@voices(@voice(@adjust(1,dy=14px),,"A"),@voice(2))`]) {
        assert(nearly(wordY(source), wordY(`@voice(@adjust(1,dy=14px),,"A")`)), source);
    }
});

test("长英文歌词把宽度折算到对应音符", () => {
    const result = layoutOf(`@voice({1/ 2/}, , "internationalization characterization")`);
    const regions = result.attachments[0].regions;

    assert(regions.length === 2, "both lyric tokens must produce regions");
    assert(regions[0].x + regions[0].w <= regions[1].x,
        "adjacent long lyric tokens must not overlap");
});

test("一词多音 {a@@} 左对齐首音符并按比例撑开覆盖的音符与增时线", () => {
    const parsed = compileValid(
        String.raw`@voice({1 2 3 4 5 6 7 1 2 3 4 5}, , "{a@@} {your @ @} {hello world @} {b @ c} {d\@} {e\@@@}")`,
    ).ast.content[0];
    assert("lyrics" in parsed, "voice node must carry lyrics");
    const run = (text: string) => [{ text, mask: 0 }];
    deepStrictEqual(parsed.lyrics, [{
        name: "",
        tokens: [run("a"), null, null, run("your"), null, null, run("hello world"), null, run("b @ c"), run("d@"), run("e@"), null, null],
    }]);
    const serialized = parsed.toString("");
    assert(serialized.includes(String.raw`"{a@@} {your@@} {hello world@} {b \\@ c} {d\\@} {e\\@@@}"`), serialized);
    deepStrictEqual((parse(serialized).content[0] as typeof parsed).lyrics, parsed.lyrics);

    // 左对齐到首音符数字左沿，首尾静音标点悬挂，增时线 - 占槽并参与跨槽覆盖
    const aligned = layoutOf(`@voice({#1 - - 2}, , "{forever@@} end")`);
    const punctuated = layoutOf(`@voice({#1 - - 2}, , "“{forever@@}！” end")`);
    const [firstRegion, secondRegion] = aligned.attachments[0].regions;
    assert(nearly(firstRegion.x, aligned.hosts[0].box.x + aligned.hosts[0].ports["body.left"].x),
        "melisma lyric body must left-align with the first note digit");
    assert(nearly(secondRegion.x + secondRegion.w / 2, aligned.hosts[3].box.x + aligned.hosts[3].ports["lyric"].x),
        "token after 3-slot melisma over #1 - - must land on note 2");
    assert(aligned.hosts.every((obj, i) => nearly(obj.box.x, punctuated.hosts[i].box.x)),
        "hanging punctuation on melisma lyric must not alter note positions");

    // 词宽未超出时不改变音符位置；超出或整行压缩时按原间距比例撑开，不重叠
    const base = layoutOf(`@voice({1 2/ 3/ 4}, , "@ @ @ next")`);
    const short = layoutOf(`@voice({1 2/ 3/ 4}, , "{love@@} next")`);
    const long = layoutOf(`@voice({1 2/ 3/ 4}, , "{internationalization@@} next")`);
    assert(base.hosts.every((obj, i) => nearly(obj.box.x, short.hosts[i].box.x)),
        "melisma narrower than covered notes must not change note positions");
    const gapRatio = (res: typeof base) => (res.hosts[1].box.x - res.hosts[0].box.x) / (res.hosts[2].box.x - res.hosts[1].box.x);
    assert(nearly(gapRatio(long), gapRatio(base)) && long.attachments[0].regions[0].x + long.attachments[0].regions[0].w <= long.attachments[0].regions[1].x,
        "long melisma must stretch covered notes proportionally without overlapping the next lyric");

    const crowded = layoutOf(`@voice({1 2 3 4 ${"1/ ".repeat(18)}}, , "{forever@@} next")`);
    assert(crowded.attachments[0].regions[0].x + crowded.attachments[0].regions[0].w <= crowded.attachments[0].regions[1].x,
        "melisma in a compressed line must keep rigid lower bounds to avoid overlapping");
});

test("跨行歌词在每个含词的系统各用一条基线", () => {
    const crossLineVoiceResult = layoutOf(`@voice({1 2 @br() 3 4}, , "一 二 三 四")`);
    const crossLineLyrics = crossLineVoiceResult.attachments[0];
    const lyricBaselines = new Set(attachmentCommands(crossLineLyrics)
        .filter(command => command.kind === "text")
        .map(command => command.y.toFixed(6)));

    assert(lyricBaselines.size === 2, "voice lyrics must use one baseline in each system containing tokens");
    assert(crossLineLyrics.regions[0].y > crossLineVoiceResult.hosts[0].box.y, "cross-line lyrics must remain below their first note row");
    const lastRegion = crossLineLyrics.regions.at(-1)!;
    assert(lastRegion.y + lastRegion.h > crossLineVoiceResult.hosts[3].box.y + crossLineVoiceResult.hosts[3].box.h,
        "lyric bounds must include the final system tokens");

    // 只在首页有词的声部，歌词不被后页的内容拉走
    const paged = layoutOf(`@voice({1 @page() @voices(@voice(2),@voice(3))}, , la)`);
    const [word] = paged.attachments.find(attachment => attachment.kind === "lyrics")!.regions;
    assert(word.line === 0 && word.y < paged.hosts[0].box.y + 40, "the lyric stays under its own system");
});

test("和弦各轨的歌词排在本轨之下，下方的轨让出空间", () => {
    const { attachments, hosts } = layoutOf(`@voice({1&2}, , a b)`);
    const [upper, lower] = [...hosts].sort((left, right) => left.box.y - right.box.y);
    const [word] = attachments.filter(attachment => attachment.kind === "lyrics")
        .map(attachment => attachment.regions[0]).filter(region => region.y < lower.box.y + lower.box.h);
    assert(word && word.y >= upper.box.y + upper.box.h && word.y + word.h <= lower.box.y, "the upper word sits between the rows");

    // 包住整个和弦的框只在它那一行把两轨的歌词推到框外，其他行照常各排在本轨之下
    const framed = layoutOf(`@voice({@box(@stack(1,2),padding=20px) @br() @stack(3,4)}, , a b c d)`);
    const [frame] = framed.attachments.find(attachment => attachment.kind === "box")!.regions;
    const words = framed.attachments.filter(attachment => attachment.kind === "lyrics").flatMap(attachment => attachment.regions);
    assert(words.filter(region => region.line === 0).every(region => region.y >= frame.y + frame.h), "lyrics clear the chord frame");
    const [high, low] = framed.hosts.filter(host => framed.lineOf(host.node) === 1).sort((left, right) => left.box.y - right.box.y);
    assert(words.some(region => region.line === 1 && region.y >= high.box.y + high.box.h && region.y + region.h <= low.box.y),
        "on the next system the upper word still sits between the rows");
});

/** 各歌词词元基线减去所配音符顶部；要求每行歌词的词元数与音符数相同 */
const lyricRowOffsets = (source: string, fontSize?: number) => {
    const layout = layoutOf(source, fontSize);
    const lyrics = layout.attachments.find(attachment => attachment.kind === "lyrics")!;
    const notes = layout.hosts.filter(object => object.box.h > 0);
    return attachmentCommands(lyrics).filter(command => command.kind === "text")
        .map((command, index) => command.y - notes[index % notes.length].box.y);
};

test("lyricGap / lyricRowGap 默认保持原排版，显式、@set、简写与负值按调用处字号生效", () => {
    const rows = `"一 二", "三 四"`;
    const [first, , second] = lyricRowOffsets(`@voice({1 2}, , ${rows})`);
    assert(nearly(second - first, 18 * 0.88 + 18 * 0.25), "default row advance must keep lyric size + 0.25em");

    for (const [args, gap, rowGap, fontSize] of [
        ["lyricGap=1em", 1, 0.25, 18],
        ["lyricRowGap=1em", 0.4, 1, 18],
        ["lyricGap=-0.2em, lyricRowGap=-0.1em", -0.2, -0.1, 18],
        ["LyricGap=20px", 20 / 36, 0.25, 36],
    ] as const) {
        const [defaultFirst] = lyricRowOffsets(`@voice({1 2}, , ${rows})`, fontSize);
        const [top, , next] = lyricRowOffsets(`@voice({1 2}, , ${rows}, ${args})`, fontSize);
        assert(nearly(top - defaultFirst, (gap - 0.4) * fontSize), `${args}: first row must shift by the gap delta`);
        assert(nearly(next - top, fontSize * (0.88 + rowGap)), `${args}: row advance must use lyricRowGap`);
    }

    const explicit = recordCommands(layoutOf(`@voice({1 2}, , ${rows}, lyricGap=1em, lyricRowGap=0.5em)`));
    for (const source of [
        `@set(voice.lyricGap=1em, v.lyricRowGap=0.5em)\nN: 1 2\nL: 一 二\nL: 三 四`,
        `@set(voice.lyricGap=3em)\n@voice({1 2}, , ${rows}, lyricGap=1em, lyricRowGap=0.5em)`,
    ]) deepStrictEqual(recordCommands(compileValid(source).layout), explicit, source);
    deepStrictEqual(lyricRowOffsets(`{ @set(voice.lyricGap=3em) }\nN: 1 2\nL: 一 二\nL: 三 四`), [first, first, second, second],
        "@set inside a block must not leak into later voices");
});

test("歌词间距参数不占位置、覆盖同名歌词行，函数式行名保留大小写并按绝对值序列化", () => {
    const node = compileValid(`@voice({1 2}, , "一 二", Male="三 四", LyricGap=1em)`).ast.content[0] as VoiceNode;
    deepStrictEqual(node.lyrics.map(lyric => lyric.name), ["", "Male"]);
    strictEqual(node.lyricGap, 18);

    const invalid = compileScore(`@voice({1 2}, , "一 二", lyricGap=啊 啊)`);
    assert(invalid.diagnostics.some(item => item.code === "E_EXPR_SYNTAX"), "a lyric named like the parameter must warn");
    strictEqual((invalid.ast.content[0] as VoiceNode).lyrics.length, 1);

    const source = `@set(voice.lyricGap=1em, voice.lyricRowGap=-2px)\nN: 1 2\nL: 一 二\nL(Male): 三 四`;
    const configured = compileValid(source);
    const serialized = configured.ast.toString(source);
    assert(serialized.includes("Male=") && serialized.includes("lyricGap=18px") && serialized.includes("lyricRowGap=-2px"), serialized);
    deepStrictEqual(recordCommands(compileValid(`@set(voice.lyricGap=5em)\n${serialized}`).layout), recordCommands(configured.layout));
    assert(!compileValid(`@voice({1 2}, A)`).ast.toString("").includes("lyricGap"), "voices without lyrics must omit lyric spacing");
});

test("歌词间距参与跨行歌词的逐行定位、行高与分页", () => {
    const notes = `{1 2 @br() 3 4}, , "一 二 三 四"`;
    const base = lyricRowOffsets(`@voice(${notes})`);
    const shifted = lyricRowOffsets(`@voice(${notes}, lyricGap=1em)`);
    assert(shifted.length === 4 && shifted.every((offset, index) => nearly(offset - base[index], 18 * 0.6)),
        "every system must apply lyricGap below its own notes");
    const noteTop = (source: string) => layoutOf(source).hosts.filter(object => object.box.h > 0)[2].box.y;
    assert(nearly(noteTop(`@voice(${notes}, lyricGap=1em)`) - noteTop(`@voice(${notes})`), 18 * 0.6),
        "a larger lyric gap must push the next system down by the same amount");

    const paged = (gap: string) => layoutOf(`@page(height=260px) @voice({1 2 @br() 3 4 @br() 5 6}, , "一 二 三 四 五 六", lyricGap=${gap})`);
    strictEqual(paged("0.4em").pages.length, 1);
    const tall = paged("3em");
    assert(tall.pages.length > 1, "taller lyric lines must trigger pagination");
    for (const region of tall.attachments.find(attachment => attachment.kind === "lyrics")!.regions) {
        const page = tall.pages.find(item => region.line! >= item.lineStart && region.line! < item.lineEnd)!;
        assert(region.y + region.h <= page.bounds.y + page.bounds.h, "lyrics must stay on their system's page");
    }
});

test("stack 的分支各自占轨，同时刻音符共享横向对齐点", () => {
    const stacked = compileScore(`@stack({1 2}, {3 4})`);
    const [firstUpper, firstLower] = stacked.layout.hosts;
    assert(stacked.layout.hosts.length === 4, "two stack branches with two notes must create four visible objects");
    assert(firstUpper.node.track === stacked.lowering.rootTrack, "the first stack member must stay on the host track");
    assert(firstUpper.node.track !== firstLower.node.track, "later stack branches must use their own tracks");
    assert(nearly(firstUpper.box.x + firstUpper.box.anchor, firstLower.box.x + firstLower.box.anchor),
        "simultaneous stack notes must share one horizontal anchor");
    assert(firstLower.box.y < firstUpper.box.y, "later stack branches must be placed above the host track");
});

test("stack 的 gap 决定相邻分支的间隙，同一宿主上的 stack 取最大值", () => {
    const spacing = (source: string) => {
        const [host, branch] = drawn(source);
        return axisOf(host) - axisOf(branch);
    };
    const base = spacing(`@stack({1}, {2}, gap=0px)`);
    assert(nearly(spacing(`@stack({1}, {2}, gap=10px)`) - base, 10), "gap must widen the branch spacing by its own length");
    assert(nearly(spacing(`{1} & {2} @stack({3}, {4}, gap=10px)`) - base, 10), "stacks sharing a host lane must use the largest gap");
    expectCompileError(`@stack({1}, {2}, gap=-1px)`, "E_INVALID_STACK_GAP");
});

test("voices 块把首末声部基线的中点对齐到宿主轴", () => {
    const twoVoices = drawn(`1 @voices(@voice({2}), @voice({3})) 4`);
    assert(nearly((axisOf(twoVoices[1]) + axisOf(twoVoices[2])) / 2, axisOf(twoVoices[0])),
        "a voices block must center the first and last voice baselines on the host axis");
    assert(twoVoices[1].node.track !== twoVoices[0].node.track && twoVoices[2].node.track !== twoVoices[0].node.track,
        "no voice may reuse the host track");

    const threeVoices = drawn(`1 @voices(@voice({2}), @voice({3}), @voice({4})) 5`);
    assert(nearly((axisOf(threeVoices[1]) + axisOf(threeVoices[3])) / 2, axisOf(threeVoices[0])),
        "an odd voices block must still center on the first and last baselines");
    assert(nearly(axisOf(threeVoices[2]), axisOf(threeVoices[0])),
        "a symmetric three-voice block must put the middle voice on the host axis");
});

test("嵌套 stack 只撑开相邻基线，不移动 voices 的语义中心", () => {
    const nestedVoices = drawn(`1 @voices(@voice({2}), @voice({@stack({3},{9})}), @voice({4})) 5`);
    const [nestedHost, nestedFirst, nestedMiddle, nestedBranch, nestedLast] = nestedVoices;
    assert(nearly((axisOf(nestedFirst) + axisOf(nestedLast)) / 2, axisOf(nestedHost)),
        "a nested stack must not move the semantic center of its voices block");
    assert(axisOf(nestedBranch) < axisOf(nestedMiddle), "a stack nested in a voice must stay above that voice");
    assert(axisOf(nestedMiddle) - axisOf(nestedFirst) > axisOf(nestedLast) - axisOf(nestedMiddle),
        "a nested stack must widen the gap towards the previous voice");
});

test("声部内的普通连音线借用声部间距，超高外扩与 gap/minGap 参数按行生效", () => {
    const gapOf = (source: string) => {
        const notes = drawn(source);
        return notes[1].box.y - (notes[0].box.y + notes[0].box.h);
    };
    assert(nearly(gapOf(`@voices(@voice({1 2}), @voice({3@a 4@b @tie(a,b)}))`), 18 * 0.75),
        "an ordinary tie in the lower voice must not widen voice spacing");
    const tall = layoutOf(`@voices(@voice({1 2}), @voice({3@a 4@b @tie(a,b,height=30px)}))`);
    const upper = tall.hosts.find(object => object.box.h > 0)!;
    const tie = tall.attachments.find(attachment => attachment.layer === "foreground")!.regions[0];
    assert(nearly(tie.y - (upper.box.y + upper.box.h), 18 * 0.2),
        "an oversized tie in the lower voice must keep minimum voice clearance");

    for (const [source, expected] of [
        [`@voices(@voice({1}), @voice({2}), gap=30px)`, 30],
        [`@set(voices.gap=28px)\nN: 1\nN: 2`, 28],
        [`@set(vs.gap=2em) @vs(@voice({1}), @voice({2}))`, 36],
        [`@voices(@voice({1}), @voice({3^4}), gap=20px, minGap=14px)`, 14],
        [`@set(voices.minGap=12px)\nN: 1\nN: 3^4`, 12],
    ] as const) {
        assert(nearly(gapOf(source), expected), `${source}: expected ${expected}`);
    }
    const configured = compileValid(`@set(voices.gap=32px, voices.minGap=12px)\nN: 1\nN: 2`);
    const serialized = configured.ast.toString("");
    deepStrictEqual(recordCommands(compileValid(serialized).layout), recordCommands(configured.layout));
    expectCompileError(`@voices(@voice({1}), @voice({2}), gap=-1px)`, "E_INVALID_VOICES_GAP");
    expectCompileError(`@voices(@voice({1}), @voice({2}), minGap=-1px)`, "E_INVALID_VOICES_GAP");

    // 同一宿主下同声部数的 voices 共用音轨；间距不一致时取较大值并报警
    for (const pair of [
        `{\n@set(voices.gap=2em)\nN: 1\nN: 2\n}{\n@set(voices.gap=20em)\nN: 3\nN: 4\n}`,
        `{\n@set(voices.gap=20em)\nN: 1\nN: 2\n}{\n@set(voices.gap=2em)\nN: 3\nN: 4\n}`,
    ]) {
        const sameLine = compileScore(pair);
        assert(sameLine.diagnostics.some(item => item.code === "W_VOICES_GAP_CONFLICT"), pair);
        const [u1, l1, u2, l2] = sameLine.layout.hosts.filter(object => object.box.h > 0);
        assert(u1.node.track === u2.node.track && l1.node.track === l2.node.track
            && nearly(u1.box.y, u2.box.y) && nearly(l1.box.y, l2.box.y)
            && nearly(l1.box.y - (u1.box.y + u1.box.h), 360), pair);
    }
});

test("空声部保留一个默认高度的槽位并参与居中", () => {
    const emptyVoice = drawn(`1 @voices(@voice({}), @voice({3})) 4`);
    const namedEmpty = drawn(`1 @voices(@voice({}, A), @voice({3}, B)) 4`).filter(node => !node.node.T.isZero());
    assert(axisOf(emptyVoice[1]) > axisOf(emptyVoice[0])
        && nearly(axisOf(namedEmpty[1]), axisOf(emptyVoice[1])),
        "an empty first voice (with or without a name) must occupy a full default slot");
});

test("成员数相同的块共用音轨，不同的各自占轨", () => {
    const mixedArity = drawn(
        `1 @voices(@voice({2}), @voice({3})) 4 @voices(@voice({5}), @voice({6}), @voice({7})) 8`,
    );
    assert(nearly((axisOf(mixedArity[1]) + axisOf(mixedArity[2])) / 2, axisOf(mixedArity[0]))
        && nearly((axisOf(mixedArity[4]) + axisOf(mixedArity[6])) / 2, axisOf(mixedArity[0])),
        "voices blocks with different arities must each center on the host axis");
    assert(mixedArity[1].node.track !== mixedArity[4].node.track,
        "voices blocks with different arities must not share lanes");

    const sameArity = drawn(
        `1 @voices(@voice({2}), @voice({3})) 4 @voices(@voice({5}), @voice({6})) 7`,
    );
    assert(sameArity[1].node.track === sameArity[4].node.track && sameArity[2].node.track === sameArity[5].node.track,
        "voices blocks with the same arity must reuse the same lanes");
    assert(nearly(axisOf(sameArity[1]), axisOf(sameArity[4])), "reused lanes must keep one baseline per line");

    const twoStacks = drawn(`@stack({1},{2}) 3 @stack({4},{5})`);
    assert(twoStacks[1].node.track === twoStacks[4].node.track, "stacks on one host must reuse their branch lanes");
    assert(nearly(axisOf(twoStacks[1]), axisOf(twoStacks[4])), "reused stack lanes must share one baseline");
});

test("stack 与 voices 不串轨，分支始终在宿主整块之上", () => {
    const mixedTopology = compileScore(`@voices(@voice({1}), @voice({@stack({2},{3})}))`);
    const mixedTracks = new Set(
        mixedTopology.layout.hosts.filter(object => object.box.h > 0).map(object => object.node.track),
    );
    assert(mixedTracks.size === 3 && !mixedTracks.has(mixedTopology.lowering.rootTrack),
        "voices(A, stack(B, C)) must create three content tracks plus an empty host track");

    type Drawn = ReturnType<typeof drawn>;
    const aboveRest = (objects: Drawn, branch: Drawn[number]) => branch.box.y + branch.box.h
        <= Math.min(...objects.filter(object => object !== branch).map(object => object.box.y));

    const voicesAsStackHost = drawn(`@stack({@voices(@voice({1}), @voice({2}))}, {3})`);
    const voicesStackAnchors = voicesAsStackHost.map(object => object.box.x + object.box.anchor);
    assert(voicesStackAnchors.every(anchor => nearly(anchor, voicesStackAnchors[0])),
        "a stack branch must align with the first note column after a voices label column");
    const voicesStackBranch = voicesAsStackHost.reduce((latest, object) =>
        object.node.ast.sourceSpan.start > latest.node.ast.sourceSpan.start ? object : latest);
    assert(aboveRest(voicesAsStackHost, voicesStackBranch), "a stack branch must stay above the complete voices host block");

    const completeStackHost = drawn(`1&2 3^4`);
    const completeStackBranch = completeStackHost.find(object => object.node.ast.sourceSpan.start === 2);
    assert(completeStackBranch !== undefined && aboveRest(completeStackHost, completeStackBranch),
        "a stack branch must stay above the complete host track");
});

test("多声部括线画在声部名与音符之间，纵向跨足首末声部", () => {
    const bracketed = layoutOf(`@voices(@voice({1}, 上), @voice({2}, 中), @voice({3}, 下))`);
    const bracket = bracketed.attachments.find(item => item.layer === "background")?.regions[0];
    assert(bracket !== undefined && bracket.h > 0, "a multi-voice block must draw one bracket");
    const bracketVoices = bracketed.hosts.filter(object => !object.node.T.isZero());
    assert(bracket.y < axisOf(bracketVoices[0]) && bracket.y + bracket.h > axisOf(bracketVoices[2]),
        "the bracket must span from the first voice to the last voice");
    const bracketName = bracketed.hosts.find(object => object.node.T.isZero());
    assert(bracketName !== undefined
        && bracket.x > bracketName.box.x + bracketName.box.anchor
        && bracket.x + bracket.w < bracketVoices[0].box.x,
        "the bracket must sit between the voice names and the notes");
    assert(layoutOf(`@voices(@voice({1}, 上))`).attachments.length === 0,
        "a single-voice block without lyrics must not register empty attachments");
});

const fourVoices = '@voice({1 2}, A), @voice({3 4}, B), @voice({5 6}, C), @voice({7 1}, D)';
const connectionSpecsOf = (source: string) => parseConnections(source, { start: 0, end: source.length });

test("voice connections parse, validate, serialize and render partial braces", () => {
    for (const [connect, expanded] of [
        ["[3]", "[3-3]"],
        ["{1-2}[3]", "{1-2}[3-3]"],
    ]) {
        deepStrictEqual(connectionSpecsOf(connect), connectionSpecsOf(expanded));
        const result = compileValid(`@voices(${fourVoices}, connect=${quoteSourceString(connect)})`);
        deepStrictEqual(recordCommands(result.layout),
            recordCommands(compileValid(`@voices(${fourVoices}, connect=${quoteSourceString(expanded)})`).layout));
    }

    for (const connect of ["[]", "{}", "[0-2]", "[2-1]", "[1-5]", "{1.5-2}", "[1-2}", "[1-2]oops", "[1 2-3]"]) {
        expectDiagnostic(() => compileScore(`@voices(${fourVoices}, connect=${quoteSourceString(connect)})`, {
            variables: { strict: true },
        }), "E_VOICES_CONNECT");
    }

    const emptyConn = layoutOf(`@voices(${fourVoices}, connect="")`);
    const emptyCmds = attachmentCommands(emptyConn.attachments.find(a => a.layer === "background")!);
    strictEqual(emptyCmds.length, 1);
    strictEqual(emptyCmds[0].kind, "rect");

    const members = Array.from({ length: 5 }, (_, i) => `@voice({${i + 1}}, Voice${i + 1})`).join(",");
    const partial = layoutOf(`@voices(${members}, connect="{2-4}")`, 22);
    const partialCmds = attachmentCommands(partial.attachments.find(a => a.layer === "background")!);
    const curves = partialCmds.filter(c => c.kind === "path");
    const notes = partial.hosts.filter(o => !o.node.T.isZero());
    const curveBounds = pathBounds(curves[0].commands);
    assert(nearly(curveBounds.y, axisOf(notes[1]) - 11) && nearly(curveBounds.y + curveBounds.h, axisOf(notes[3]) + 11),
        "partial brace must span voices 2..4");
});

test("V declarations group simultaneous voices, handle inline/CRLF syntax and reject empty groups", () => {
    const source = "V{}:\nN(A): 1 2\nN(B): 3 4\nV[]:\nN(C): 5 6\nL: la la\nN(D): 7 1";
    const result = compileValid(source);
    strictEqual(result.ast.content[0].children!.length, 4);
    assert(result.lowering.duration.equals(2), "group markers must not sequence voice groups");
    const serialized = result.ast.content[0].toString(source);
    assert(serialized.includes('connect="{1-2}[3-4]"'), serialized);
    deepStrictEqual(recordCommands(compileValid(serialized).layout), recordCommands(result.layout));

    for (const [inline, expanded] of [
        ["1 V{}: N:2 N:3", '1 @voices(@voice(2), @voice(3), connect="{1-2}")'],
        ["V{}:N:1 N:2 V[]:N:3 N:4 V|:N:5",
            '@voices(@voice(1), @voice(2), @voice(3), @voice(4), @voice(5), connect="{1-2}[3-4]")'],
    ]) {
        const res = compileValid(inline, { variables: { strict: true } });
        deepStrictEqual(recordCommands(res.layout), recordCommands(compileValid(expanded).layout), inline);
    }

    const crlf = 'V{}:\r\nN:1\r\nL:"la"\r\nV[]:\r\nN:2\r\nN:3';
    deepStrictEqual(recordCommands(compileValid(crlf).layout),
        recordCommands(compileValid(crlf.replaceAll("\r\n", "\n")).layout));

    for (const empty of ["V{}:", "V{}:\n\nN: 1", "V{}:\nV[]:\nN: 1"]) {
        expectCompileError(empty, "E_VOICES_GROUP_EMPTY");
    }
    expectCompileError("N: 1\nV{}:\nL: la\nN: 2", "E_LYRICS_WITHOUT_VOICE_NOTES");
});

test("connect group names parse, validate and roundtrip with V sugar", () => {
    deepStrictEqual(connectionSpecsOf('{1-2:钢琴}[ 3 - 4 : Mixed Choir 1 ]{-:总谱}[2:"Solo: [I]"]'), [
        { kind: "brace", from: 1, to: 2, name: "钢琴" },
        { kind: "bracket", from: 3, to: 4, name: "Mixed Choir 1" },
        { kind: "brace", from: undefined, to: undefined, name: "总谱" },
        { kind: "bracket", from: 2, to: 2, name: "Solo: [I]" },
    ]);
    for (const invalid of [
        "{钢琴}", "{:钢琴}", "[合唱]", "[:合唱]", "{1-2:}", "{1-2:   }", '{1-2:""}',
        "{1-2:钢琴", "[1-2:钢琴}", "{1-2:a:b}", '{1-2:"unclosed}', '{1-2:"\\u12"}', "{1-2}钢琴",
    ]) {
        expectDiagnostic(() => compileScore(`@voices(${fourVoices}, connect=${quoteSourceString(invalid)})`, {
            variables: { strict: true },
        }), "E_VOICES_CONNECT");
    }

    const sugarSource = 'V{钢琴}:\nN(右手): 1 2\nN(左手): 3 4\nV["Mixed: [I]"]:\nN(女高): 5 6\nN(女低): 7 1';
    const explicitSource = `@voices(@voice({1 2}, 右手), @voice({3 4}, 左手), @voice({5 6}, 女高), @voice({7 1}, 女低), connect=${quoteSourceString('{1-2:钢琴}[3-4:"Mixed: [I]"]')})`;
    const sugarResult = compileValid(sugarSource, { variables: { strict: true } });
    const explicitResult = compileValid(explicitSource, { variables: { strict: true } });
    const serialized = sugarResult.ast.toString(sugarSource);
    assert(serialized.includes(`connect=${quoteSourceString('{1-2:钢琴}[3-4:"Mixed: [I]"]')}`), serialized);
    deepStrictEqual(recordCommands(sugarResult.layout), recordCommands(explicitResult.layout));
    deepStrictEqual(recordCommands(compileValid(serialized).layout), recordCommands(sugarResult.layout));
});

test("connector group names center on their own connector and offset left of inner voice labels", () => {
    // 组内无声部名时，分组总名称紧贴大括号左侧；组内有声部名时向左错开
    const mixed = compileValid(`@set(font="Group Font") @voices(
        @voice({1 2}, 右手),
        @voice({3 4}, 左手),
        @voice({5 6}),
        @voice({7 1}),
        connect="{1-2:钢琴}[3-4:伴奏][-:总谱]"
    )`);
    const connector = mixed.layout.attachments.find(attachment => attachment.layer === "background")!;
    const connectorTexts = attachmentCommands(connector).filter(command => command.kind === "text");
    deepStrictEqual(connectorTexts.map(command => command.text), ["钢琴", "伴奏", "总谱"]);
    assert(connectorTexts.every(command => command.style.fontFamily === "Group Font"), "group names must use frozen voices font");

    const nameHosts = mixed.layout.hosts.filter(object => object.node.T.isZero());
    const notes = mixed.layout.hosts.filter(object => !object.node.T.isZero());
    const anchorX = nameHosts[0].box.x + nameHosts[0].box.anchor;
    const innerRight = Math.max(
        layoutContext.textMeasurer.measureText("右手", connectorTexts[0].style).w,
        layoutContext.textMeasurer.measureText("左手", connectorTexts[0].style).w,
    );
    const [piano, accomp, tutti] = connectorTexts;

    // "伴奏" 所在 3-4 声部无声部名，直接对齐到 anchorX；"钢琴" 与 "总谱" 包含有名称的 1-2 声部，向左错开 0.5em
    assert(nearly(accomp.x, anchorX), "group without inner voice names must align to the label anchor");
    assert(nearly(piano.x, anchorX - innerRight - 18 * 0.5), "group with inner voice names must sit left of those names");
    assert(nearly(tutti.x, piano.x), "overlapping group must offset only by its own inner voice names without extra avoidance");

    // Y 坐标各自取所属连接范围首末声部视觉轴的中点，重叠谱号不做纵向避让
    const expectedBaselineY = (firstIndex: number, lastIndex: number, text: string) => {
        const metrics = layoutContext.textMeasurer.measureText(text, piano.style);
        const centerY = (axisOf(notes[firstIndex]) + axisOf(notes[lastIndex])) / 2;
        return centerY - metrics.h / 2 + metrics.baseline;
    };
    assert(nearly(piano.y, expectedBaselineY(0, 1, "钢琴")), "piano label must center on voices 1-2");
    assert(nearly(accomp.y, expectedBaselineY(2, 3, "伴奏")), "accompaniment label must center on voices 3-4");
    assert(nearly(tutti.y, expectedBaselineY(0, 3, "总谱")), "overlapping tutti label must center on voices 1-4");

    // 文档边界与横向布局必须完整容纳最左侧分组总名称
    const pianoWidth = layoutContext.textMeasurer.measureText("钢琴", piano.style).w;
    const connectorLeft = Math.min(...connector.regions.map(region => region.x));
    assert(connectorLeft <= piano.x - pianoWidth + 1e-6, "connector bounds must include the leftmost group name");
    assert(mixed.layout.bounds.x <= connectorLeft + 1e-6 && connectorLeft >= 0,
        "horizontal layout must reserve left space so group names stay inside positive document bounds");

    // 同一行前序声部在上方轨道有长尾内容时，后续多声部块的所有轨道都必须预留分组总名称宽度，不能重叠
    const inline = layoutOf(`
        @voices(@voice({1 "这是一段非常非常长的行内文字"}), @voice({1 2}))
        @voices(@voice({3}, 右手, 男声="词"), @voice({4}, 左手), connect="{1-2:非常长的分组总名称}")
    `);
    const inlineText = inline.hosts.find(({ node }) => node.ast instanceof ASTFunctionNode && node.ast.callName === "text")!;
    const secondBrace = inline.attachments.filter(attachment => attachment.layer === "background")[1]!;
    assert(Math.min(...secondBrace.regions.map(region => region.x)) >= inlineText.box.x + inlineText.box.w,
        "group name on the following voices block must not overlap trailing content on upper tracks");

    // 组名纵跨所连的声部：前面下方声部的长文字、宿主轨上的框都要让开它，不论组名从哪个声部名起画
    for (const source of [
        `@voices(@voice({1 2}),@voice({1 "abcdefghijklmnop"})) @voices(@voice(1),@voice(2),connect="{2:LongGroup}")`,
        `@box(1,padding=8px) @voices(@voice(1),@voice(2),connect="{1-2:LongGroup}")`,
    ]) {
        const layout = layoutOf(source);
        const before = Math.max(...layout.hosts.filter(({ node }) => node.ast instanceof ASTFunctionNode && node.ast.callName === "text").map(({ box }) => box.x + box.w),
            ...layout.attachments.filter(item => item.kind === "box").map(({ regions: [frame] }) => frame.x + frame.w));
        const label = layout.attachments.filter(item => item.kind === "voices").at(-1)!.regions.at(-1)!;
        assert(label.x >= before - 1e-6, `${source}: ${before} ${label.x}`);
    }
});

test("歌词跨音符槽 Markdown 包裹、标点悬挂与往返序列化", () => {
    const source = `V{_合唱_}:\nN(女高): 1 2 3 4 5\nL(*领*): *春眠* **不觉** ^晓^\nN(**女低**): 1 2 3 4 5\nL: _hel-lo_ *你 @ ^好^*`;
    const compiled = compileValid(source);
    const serialized = compiled.ast.toString(source);
    const restored = compileValid(serialized);
    deepStrictEqual(recordCommands(restored.layout), recordCommands(compiled.layout),
        "lyrics and voice names with Markdown must roundtrip losslessly");

    // 槽内相邻不同掩码切换、有无双引号的转义规则与末尾反斜杠闭合花括号往返不失真
    const escapedCases = [
        String.raw`@voice({1 2 3 4 5}, , "hel\-lo \@ {你\}好} {\*字面\*} {a\\b}")`,
        String.raw`N: 1 2 3 4 5` + "\n" + String.raw`L: "hel\-lo \@ {你\}好} {\*字面\*} {a\\b}"`,
        String.raw`N: 1 2 3 4 5` + "\n" + String.raw`L: hel\-lo \@ {你\}好} {\*字面\*} {a\\b}`,
    ];
    for (const tricky of [
        `@voice({1 2}, , "*a_b_* c")`,
        `@voice({1 2}, , "a\\\\ b")`,
        `@voice({1 2}, , "{a\\\\\\\\} b")`,
        ...escapedCases,
    ]) {
        const orig = compileValid(tricky);
        const rt = compileValid(orig.ast.toString(tricky));
        deepStrictEqual(recordCommands(rt.layout), recordCommands(orig.layout), tricky);
    }
    for (const src of escapedCases) {
        const tokens = attachmentCommands(layoutOf(src).attachments[0])
            .filter(cmd => cmd.kind === "text")
            .map(cmd => cmd.text);
        deepStrictEqual(tokens, ["hel-lo", "@", "你}好", "*字面*", String.raw`a\b`], src);
    }

    const textCmds = recordCommands(compiled.layout).filter(cmd => cmd.kind === "text");
    const sopranoLabel = textCmds.find(cmd => cmd.text === "女高")!;
    const altoLabel = textCmds.find(cmd => cmd.text === "女低")!;
    const lyricRowLabel = textCmds.find(cmd => cmd.text === "领")!;
    assert(!sopranoLabel.style.fontWeight, "声部名默认不应加粗");
    strictEqual(altoLabel.style.fontWeight, "bold", "**包裹的声部名应加粗");
    strictEqual(lyricRowLabel.style.fontStyle, "italic", "*包裹的歌词行名应为斜体");
    assert(!lyricRowLabel.style.fontWeight, "歌词行名默认不应加粗");

    for (const ch of "春眠你好") strictEqual(textCmds.find(t => t.text === ch)!.style.fontStyle, "italic", `${ch} 应继承跨音符槽斜体`);
    for (const ch of "不觉") strictEqual(textCmds.find(t => t.text === ch)!.style.fontWeight, "bold", `${ch} 应继承跨音符槽粗体`);

    for (const src of [
        String.raw`V{\*}:` + "\nN:1\nN:2",
        String.raw`@voices(@voice({1}), @voice({2}), connect="{1-2:\*}")`,
    ]) {
        const res = compileValid(src);
        const label = recordCommands(res.layout).find(cmd => cmd.kind === "text" && cmd.text === "*");
        assert(label !== undefined, `${src}: escaped * in connector label must render as literal *`);
        const rt = res.ast.toString(src);
        assert(rt.includes(String.raw`connect="{1-2:\\*}"`), rt);
        deepStrictEqual(recordCommands(compileValid(rt).layout), recordCommands(res.layout));
    }

    // 富文本歌词与首尾静音标点悬挂组合时，不改变正文对齐中心与音符间距
    const plainLayout = layoutOf(`@voice({1 2}, , "你好")`);
    for (const lyric of [`"“*你好*！”"`, `"*“你好！”*"`, `"_**你好**！_"`]) {
        const richLayout = layoutOf(`@voice({1 2}, , ${lyric})`);
        assert(plainLayout.hosts.every((object, i) => nearly(richLayout.hosts[i].box.x, object.box.x)),
            `${lyric}: note positions must match plain lyric`);
    }
});

test("L: 仅整段为单个引号字符串时剥引号，行内多段引号或孤立引号按整行保留", () => {
    const lyricTexts = (source: string) => attachmentCommands(layoutOf(source).attachments[0])
        .filter(cmd => cmd.kind === "text")
        .map(cmd => cmd.text);
    deepStrictEqual(lyricTexts('N: 1 2\nL: "1" 2'), ['"1"', "2"]);
    deepStrictEqual(lyricTexts('N: 1 2\nL: "1" "2"').join(""), '"1""2"');
    deepStrictEqual(lyricTexts('N: 1 2\nL: "一 二" % comment'), ["一", "二"]);
    deepStrictEqual(lyricTexts('N: 1 2\nL: "一\n二"'), ["一", "二"]);
    deepStrictEqual(lyricTexts('N: 1 2\nL: "abc 2'), ['"abc', "2"]);
});

test("歌词词元的源码区间：字面量逐字定位，表达式求值的歌词指向整个参数", () => {
    const spansOf = (source: string, count: number) => {
        const voice = compileValid(source).ast.content.at(-1) as VoiceNode;
        return Array.from({ length: count }, (_, i) => {
            const span = voice.lyricTokenSpan(0, i)!;
            return source.slice(span.start, span.end);
        });
    };
    deepStrictEqual(spansOf(String.raw`@voice({1 2}, , "一 \u4e8c")`, 2), ["一", String.raw`\u4e8c`]);
    deepStrictEqual(spansOf('@set(h="ab cd ef") @voice({1 2 3}, , @h)', 3), ["@h", "@h", "@h"]);
    deepStrictEqual(spansOf('@voice({1 2}, , "1 "+"3")', 2), ['"1 "+"3"', '"1 "+"3"']);
});


test("单主体框也申报所在的行与轨，歌词排版收敛，其他行的歌词不被它压低", () => {
    for (const source of [`@voice({1 @br() @box(2)}, , "la la")`, `@voice(@stack(@box(1),2), , "la la")`]) {
        const layout = compileScore(`@page(height=500px) ${source}`).layout;
        deepStrictEqual(layout.diagnostics, [], source);
        const [frame] = layout.attachments.find(item => item.kind === "box")!.regions;
        const lyrics = layout.attachments.filter(item => item.kind === "lyrics").flatMap(item => item.regions);
        assert(lyrics.every(region => region.y >= frame.y + frame.h || region.y + region.h <= frame.y), `${source}: 歌词不能压在框上`);
        assert(!source.includes("@br()") || lyrics.some(region => region.y + region.h <= frame.y), `${source}: 上一行的歌词应排在框之上`);
    }
});
test("歌词逐行排版：别行的框不牵连本行，匿名倚音块里的歌词排在块内", () => {
    const source = (volta: string) => `@voice({@box(@stack(1,2),padding=20px) @br() @stack(3@a,4) 5@b ${volta}}, , "a b c d e")`;
    const offsets = (layout: ReturnType<typeof layoutOf>) => {
        const top = Math.min(...layout.hosts.filter(host => layout.lineOf(host.node) === 1).map(host => host.box.y));
        return layout.attachments.filter(item => item.kind === "lyrics").flatMap(item => item.regions)
            .filter(region => region.line === 1).map(region => Math.round((region.y - top) * 1e3));
    };
    deepStrictEqual(offsets(layoutOf(source("@volta(a,b,1)"))), offsets(layoutOf(source(""))), "第二行歌词相对本行主体的位置不受第一行的框影响");

    const layout = layoutOf(`@grace(1, {@voice({2}, , "啊")})`);
    const [word] = layout.attachments.filter(item => item.kind === "lyrics").flatMap(item => item.regions);
    const { box } = layout.hosts.find(host => host.box.w > 0)!;
    assert(word && word.y + word.h <= box.y + box.h + 1e-6, "匿名倚音块里的歌词必须排在块内");
});
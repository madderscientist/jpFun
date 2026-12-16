import { readdirSync, readFileSync } from "node:fs";

import type { CompileScoreOptions } from "../src/pipeline.js";

export interface CorpusCase {
    name: string;
    source: string;
    options?: CompileScoreOptions;
}

const root = new URL("../../../apps/", import.meta.url);
// 动态路径避开 test/tsconfig 的 rootDir，tsx 照常加载 TS 源码
const { PLAYGROUND_EXAMPLE: example } = await import(new URL("playground/example.ts", root).href) as { PLAYGROUND_EXAMPLE: string };
const docs = new URL("docs/src/data/", root);

/** 真实谱例覆盖常见组合，小样例覆盖它们没有触及、又最容易在架构调整中出错的嵌套 */
export const corpus: readonly CorpusCase[] = [
    { name: "example", source: example },
    { name: "example/horizontal", source: example, options: { horizontalOnly: true } },
    { name: "example/natural", source: example, options: { horizontalOnly: "natural" } },
    ...readdirSync(docs).filter(file => file.endsWith(".jpfun")).sort().map(file => ({
        name: file.slice(0, -".jpfun".length),
        source: readFileSync(new URL(file, docs), "utf8"),
    })),
    { name: "up/box", source: "@up(@box(1),3) 2" },
    { name: "up/slide", source: "@up(@slide(1),3) 2" },
    { name: "up/tremolo", source: "@up(@tremolo(1, n=3),3) 2" },
    { name: "up/tie", source: "@up(1,3)@a @up(1,3)@b @tie(a,b)" },
    { name: "arpeggio/tie", source: "@arpeggio({1 ^ 3})@a 1@b @tie(a,b)" },
    { name: "grace/box", source: "@grace(1,{@box(2,padding=2px)}) 3" },
    { name: "box/tuplet", source: "@box(@tuplet({1/ 2/ 3/},2)) 4" },
    { name: "adjust", source: "@adjust({1 2}, dx=5px, dy=-2px, dl=1px, dr=2px, dt=1px, db=2px) @adjust(@adjust(3, dr=-4px), dl=2px)" },
    { name: "stack/rhythm", source: "@stack({1 2},{#3/ 4/ 5})" },
    { name: "voices/stack", source: "1 @voices(@voice({2}), @voice({@stack({3},{9})}), @voice({4})) 5" },
    { name: "voices/lyrics", source: `@voices(@voice({1 2}, A, "你 好"), @voice({3 4}, B, "啊 呀"), connect="{-:钢琴}")` },
    { name: "head", source: "@head(left={@text(L)}, center={@text(C)}, right={@text(R)}) @br() 1 2" },
    { name: "tie/break", source: "1@a @br() 2@b @tie(a,b)" },
];

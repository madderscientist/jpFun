<img src="apps/docs/public/logo.svg" alt="jpFun" width="320" />

# jpFun —— 函数式简谱脚本
[![npm: jpfun](https://img.shields.io/npm/v/jpfun?label=jpfun)](https://www.npmjs.com/package/jpfun)

`jpFun` 是一个使用 TypeScript 编写的简谱 DSL 编译器与排版引擎。

它借鉴 Typst 的设计思路：底层能力由函数表达，常用写法则通过语法糖保持简洁。项目遵循一个核心原则：

> 框架实现机制，函数定义行为；函数之间解耦，注册到框架中被调用。

[在线编辑器](https://madderscientist.github.io/jpFun/playground) [文档](https://madderscientist.github.io/jpFun/docs/)

![编辑器实拍](apps/docs/public/inEditor.png)

## 起因
乐谱排版 DSL 并不是一个新鲜玩意。早在 1996 年，LilyPond 就已经实现了一个功能完备的五线谱排版系统（简直是乐谱界的 Latex）。同一时期还有 ABC 记谱法等 DSL 方案。

即使细化到简谱，也已经有了很多优秀的实现：
- [`jianpu-ly`](https://github.com/ssb22/jianpu-ly)：对 LilyPond 的深度拓展，功能和 LilyPond 一样强大；
- [番茄简谱](http://zhipu.lezhi99.com/Zhipu-index.html)：老牌的简谱编辑器，语法简单，谱面美观；
- [`Sparks NMN`](https://github.com/yezhiyi9670/sparks-notation-1)：新兴的开源简谱 DSL，可设置性较强，功能颇为丰富。

那为什么有了本项目呢？主要是因为现有的简谱 DSL 都有一些问题：
- `LilyPond` 功能强大，但过于复杂。这就好比大家对 Latex 的诟病。
- `番茄简谱` 简单，但定制性不强、功能有限，且不更新。这就好比大家对 Markdown 的诟病。
- `Sparks NMN` 像番茄简谱的超级升级版，但是为了支撑更多的功能，用到了各种奇怪的语法。我深入查看了源码，发现这些语法和解析过程深度绑定，要修改也无从下手。此外还有一些很想吐槽的点：
    - 一行的小节数要提前指定，要不同的宽度还得自己分配。排版效果不如番茄简谱
    - 不支持“柱状音符”（即和弦）和“临时多声部”

本项目的目标是：
- 语法简单、易于理解和使用；
- 高度拓展性：新功能可以很容易加上；

于是，本项目的语法设计借鉴了 `Typst`：
- 底层都是“函数调用”，一个功能就是一个函数
- 常用函数提供“语法糖”，以满足“简单语法”的需求

但是“函数式”其实也带来了一些设计的困难，比如“连音线”这种有跨度的多元素关系。具体怎么做的……看看[语法](./packages/jpfun/grammar.md)吧！

## npm 包
- [`jpfun`](./packages/jpfun/README.md)：核心包，负责编译、排版、基础渲染和播放计划。
- [`@jpfun/convert`](./packages/convert/README.md)：MIDI JSON 和 MusicXML 根节点到 jpFun 源码的转换，不包含文件解析库。
- [`@jpfun/editor-tools`](./packages/editor-tools/README.md)：宿主无关的函数文档、参数查询和源码/谱面导航，可用于 Playground 和 VS Code 插件。
- [`@jpfun/staff`](./packages/staff/README.md)：五线谱记谱法，作为 `notation` 选项传给排版即可把同一份谱排成五线谱，或排成五线谱在上的简线谱对照。

都单向依赖 `jpfun`。

> [!NOTE]
> 项目仍然在迭代，API 一直都在发生变化，开发中建议固定一个版本，隔几个月再更新。
> 迁移版本的时候可以让 AI 阅读 tag message，里面记录了每个版本的改动和注意事项。

## 开发
项目使用 pnpm workspace：
```sh
pnpm install
pnpm run build
pnpm test
```

常用命令：
```sh
pnpm dev                   # 一起启动文档、编辑器及核心编译监听
pnpm dev:playground        # 只启动编辑器
pnpm dev:docs              # 只启动文档
pnpm run build:core        # 构建核心包
pnpm run build:packages    # 按依赖顺序构建全部 npm 包
pnpm run build:playground  # 构建 Playground
pnpm run typecheck         # 构建包依赖后检查包和编辑器类型（tsx 跑测试时不检查类型）
```

`pnpm dev` 的统一入口默认是 `http://127.0.0.1:4321/`：

- `/`：首页
- `/docs/`：文档
- `/examples/`：示例列表
- `/playground/`：编辑器

## 仓库结构
- `packages/jpfun/`：可独立发布的 `jpfun` npm 包、源码与测试
- `packages/convert/`：`@jpfun/convert` 的源码、转换测试和浏览器转换脚本
- `packages/editor-tools/`：不依赖 DOM、CodeMirror 或 VS Code 的编辑器工具
- `packages/staff/`：`@jpfun/staff` 的源码、Bravura 字形表与生成脚本
- `apps/playground/`：通过 `workspace:*` 使用四个包公开入口的 Vite 网页应用；负责文件读写、MIDI/XML 文件解析和音频调度
- `apps/docs/`：基于 Starlight 的文档网站，包含教程、函数速查和开发者文档
- `scripts/`：仓库开发脚本

## 应用
1. 从五线谱制作工具到简谱：导出为 MusicXML 再导入本项目。
2. 从图片到简谱：用 Audiveris 等工具得到 MusicXML，再导入本项目。
3. 作为大模型操作音乐的工具。比如将 [grammar.md](./packages/jpfun/grammar.md) 交给多模态大模型，直接根据图片谱生成 jpFun 脚本。
4. 将简谱嵌入自己的网站！就像本项目的教程一样。

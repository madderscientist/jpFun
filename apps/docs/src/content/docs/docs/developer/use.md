---
title: 在项目中使用
description: 使用公共 API 编译、渲染、生成播放计划和导入乐谱。
sidebar:
  order: 1
---

jpFun 的核心编译 API 不依赖 UI 框架，可用于浏览器、Node.js 和静态站点构建。输入是 jpFun 源码，输出包括诊断、谱面布局和供播放使用的音乐时间数据。

编辑器组件、文件读取和音频调度由宿主应用实现，并通过公共 API 调用核心编译能力。

## 安装与最小调用

使用 npm 或项目现有的包管理器安装：

```bash
npm install jpfun
```

```ts
import { compileScore, renderLayoutPagesToSvg } from "jpfun";

const source = `1,/ 2/ 3//`;
const result = compileScore(source);
const pages = renderLayoutPagesToSvg(result.layout);
```

`pages` 是按页排列的 SVG 字符串数组。浏览器可以将其插入页面，Node.js 可以写入文件，静态站点可以在构建时嵌入 HTML。编译成功后，应用仍应检查 `result.layout.diagnostics` 中的可恢复问题。

不使用打包器时，可以通过 classic script 加载浏览器核心包，API 暴露在全局变量 `jpfun` 上：

```html
<div id="score"></div>
<script src="https://unpkg.com/jpfun/dist/jpfun.min.js"></script>
<script>
  const { compileScore, renderLayoutPagesToSvg } = jpfun;
  const compiled = compileScore("1 2 3 | 4 -");
  document.getElementById("score").innerHTML =
    renderLayoutPagesToSvg(compiled.layout).join("");
</script>
```

生产部署应固定 CDN 包版本，避免依赖更新改变编译或排版结果。

## 按任务选择 API

| 目标 | 使用的入口 |
| --- | --- |
| 显示或导出谱面 | `compileScore` + `renderLayoutPagesToSvg` |
| 绘制到浏览器画布 | `compileScore` + `renderLayoutPagesToCanvas` |
| 只生成播放计划，不排版 | `lowerScore` + `compilePlayback` |
| MIDI JSON 转为 jpFun | `@jpfun/convert/midi` |
| MusicXML 根节点转为 jpFun | `@jpfun/convert/musicxml` |
| 扩展或覆盖乐谱符号 | `SymbolNode.with` + `symbols` |
| 编辑器即时语法反馈 | `analyzeScoreSyntax` |
| 函数文档与当前参数查询 | `@jpfun/editor-tools/language` |
| 源码、谱面与播放位置映射 | `@jpfun/editor-tools/navigation` |
| 自定义绘制后端 | `compileScore` + `paintLayout` / `Painter` |

渲染和播放是两条独立的输出路径：渲染消费布局，播放消费音乐时间数据。`compileScore` 提供两者所需的结果，但不会自动绘制或发声。

## `compileScore` 的输入与输出

```ts
compileScore(input: string | Grammar, options?: CompileScoreOptions): CompileScoreResult
```

`input` 可以是完整的 jpFun 源码，也可以是 `parseGrammar` 返回的 `Grammar`。传入 `Grammar` 时，`compileScore` 直接复用语法树，从求值开始，再固化音乐时间并排版。

| 字段 | 内容 | 常见用途 |
| --- | --- | --- |
| `rawSource` | 本次解析的原文 | 保存源码、核对快照 |
| `commentSpans` | 注释区间 | 定位注释 |
| `callsByStart` | 按起点索引全部显式调用，含未选分支 | 读取实参和分隔符 |
| `contextAt(pos)` | 光标所在的实参或乐谱块，顶层为 `undefined` | 判断参数类型、插入位置和补全作用域 |
| `lineStarts` | 每个原始行（含续行）在源码中的起始偏移 | 把诊断位置换算成行列号 |
| `maskedSource` | 用空格遮盖注释、续行等区间的等长源码 | 按原始偏移检查有效源码字符 |
| `diagnostics` | 解析和固化阶段共享的诊断 | 展示语法、参数和音乐时间问题 |
| `layout.diagnostics` | 上述诊断数组的副本和本轮布局诊断 | 展示本次编译和排版的全部问题 |
| `ast` | 求值后的乐谱树根节点 | 遍历展开后的乐谱、分析节点关系 |
| `lowering` | 记谱时间、音高、轨道和关系对象 | 播放、MIDI 或时间分析 |
| `layout` | 页面、对象位置和最终几何 | SVG、Canvas 或自定义渲染 |

所有源码区间都使用原文的 UTF-16 偏移，左闭右开。

编译选项用于设置应用级默认值和替换引擎依赖：

```ts
const compiled = compileScore(source, {
  variables: { fontsize: 16, font: "sans-serif" },
});
```

`variables` 直接传给根 `EvalContext`，覆盖系统默认值。`fontsize` 使用 px 数值。也可以传入自定义变量，值为数字、字符串、布尔或长度，乐谱中在参数里写 `@名字` 读取，也可参与表达式，例如 `@text(@title)`、`@text("《" + @title + "》")`。

- `textMeasurer` 替换默认文本测量器，适合需要匹配特定字体度量的应用。
- `functions` 在解析源码时替换内置函数注册表。扩展默认能力时，将 `defaultFunctions` 和自定义函数组成新数组。传入 `Grammar` 时沿用解析时的函数表。
- `solver` 替换横向求解算法，默认是 `solveSpring`。它的第 5 个参数可调 `damping`、`maxIter`、`eps` 和 `crossPunish`，例如 `solver: (...args) => solveSpring(...args, { maxIter: 200 })`，通常不需要。自定义算法见[替换求解算法](../layout-algorithm/#替换求解算法)。

页面尺寸、边距和页码属于乐谱内容，通过源码中的 `@page(...)` 设置。

## 处理诊断

能够恢复的问题会进入 `compiled.layout.diagnostics`，编译仍然返回可用的 AST 和布局。每条诊断都包含稳定的 `code`、说明文字 `message`、源码偏移 `span` 以及可选的结构化参数 `params`。这些字段都是只读的。

```ts
import { ErrorDiagnostic, compileScore } from "jpfun";

const compiled = compileScore(source);

for (const diagnostic of compiled.layout.diagnostics) {
  const range = diagnostic.toLineCol(compiled.lineStarts);
  console.log({
    severity: diagnostic instanceof ErrorDiagnostic ? "error" : "warning",
    code: diagnostic.code,
    message: diagnostic.message,
    params: diagnostic.params,
    range,
  });
}
```

需要自定义多语言提示时，可在解析源码前替换静态格式化函数 `Diagnostic.format(code, message, params)`。完整的占位符说明与全部 `E_*` / `W_*` 列表见 [错误与警告码参考](../../reference/diagnostics/)。`toLineCol` 返回从 1 开始的行号和列号，适合没有文本编辑器模型的环境。CodeMirror 可以直接使用 `doc.lineAt(diagnostic.span.start)`，VS Code 则可使用 `document.positionAt(...)`，不必再做一次行起点查找。

遇到致命诊断时，`compileScore`、`lowerScore` 和 `compilePlayback` 会抛出 `CompilationError`，其他异常原样抛出。`error.cause` 是中断编译的那条 `Diagnostic`。只读数组 `error.diagnostics` 包含本次编译收集的诊断，最后一条是 `error.cause`。编辑器仍可用 `analyzeScoreSyntax` 查看整份源码的语法诊断。

```ts
import { CompilationError, compileScore } from "jpfun";

try {
  const compiled = compileScore(source);
  showScore(compiled.layout);
  showDiagnostics(compiled.layout.diagnostics);
} catch (error) {
  if (error instanceof CompilationError) showDiagnostics(error.diagnostics);
  else showInternalError(error);
}
```

## 渲染结果

SVG 接口直接返回每页对应的字符串，适合服务端生成、静态站点构建和浏览器预览：

```ts
import { compileScore, renderLayoutPagesToSvg } from "jpfun";

const { layout } = compileScore(source);
const pages = renderLayoutPagesToSvg(layout, { background: "#fff" });
```

Canvas 接口消费同一份 `layout`。调用方负责为每页创建画布，并设置 CSS 尺寸和设备像素比：

```ts
import {
  compileScore,
  layoutPageBounds,
  renderLayoutPagesToCanvas,
} from "jpfun";

const compiled = compileScore(source);
const pixelRatio = window.devicePixelRatio || 1;
const canvases = layoutPageBounds(compiled.layout).map(page => {
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(page.w * pixelRatio);
  canvas.height = Math.ceil(page.h * pixelRatio);
  canvas.style.width = `${page.w}px`;
  canvas.style.height = `${page.h}px`;

  const context = canvas.getContext("2d")!;
  context.scale(pixelRatio, pixelRatio);
  return { canvas, context };
});

renderLayoutPagesToCanvas(
  compiled.layout,
  canvases.map(item => item.context),
);
```

传入的 context 数量必须与布局页数一致。SVG 和 Canvas 不会重新解析源码；切换后端时可以复用原来的编译结果。更详细的分页、绘制顺序和自定义 `Painter` 接口见[渲染后端](../render/)。

## 生成播放计划

布局和播放并列消费 `lowering`。只需要播放、导出 MIDI 或分析演奏顺序时，用 `lowerScore` 跳过布局。它也接受源码或 `Grammar`，返回上表中除 `layout` 外的字段。

```ts
import { compilePlayback, Fraction, lowerScore, performanceTimeToBpm, performanceTimeToSeconds } from "jpfun";

const score = lowerScore(source);
const plan = compilePlayback(score.lowering);
const initial = plan.score.stateAt(new Fraction(0));
console.log(initial.bpm, initial.timeSignature, initial.velocity, initial.program, initial.pitchShift);

console.log(score.diagnostics, plan.diagnostics);
console.log(plan.durationSeconds);
for (const event of plan.events) {
  if (event.kind !== "note-on") continue;
  const qn = event.at.toNumber();
  const seconds = performanceTimeToSeconds(plan.tempoMap, qn);
  const bpm = performanceTimeToBpm(plan.tempoMap, qn);
  console.log(event.midi, event.velocity, seconds, bpm);
}
```

如果已经用 `compileScore` 显示谱面，直接复用 `compiled.lowering` 即可，不要再调用 `lowerScore`。两个入口都不会自动生成播放计划或发声。

`plan.score.stateAt(time, track?)` 接受反复展开前的记谱位置（`Fraction`），返回该处的只读快照。速度、累计秒数与拍号全谱共享。连续力度、音色和以半音计的音高偏移取自指定轨道，省略轨道时取正文根轨。`plan.score.timeline(track?)` 可查询各属性的折点。实际起音力度见 NoteOn 的 `event.velocity`，其中已计入取整和重音等局部修饰。[演奏状态与插件示例](../playback/#读写演奏状态)

`plan.events` 按演奏位置排列拍号、音色、NoteOff 和 NoteOn 事件。`plan.tempoMap` 提供瞬时速度和时间换算。按秒定位时用 `secondsToPerformanceTime` 反查演奏位置。

`flowEnd` 是演奏路线终点，`performanceDuration` 是含休止与余音的总时值，两者都用 QN 表示。`durationSeconds` 是总秒数。`tracks` 只包含实际发声的轨道。播放器可用 `secondsToScoreTime(plan, seconds)` 显示谱面进度。Fine 后若有余音，播放进度停在路线终点。点击谱面时，`scoreTimeToSeconds(plan, qn)` 定位到最早演奏的一遍。

应用负责音频设备、实时调度和 MIDI 字节编码。检查 `score.diagnostics` 中的谱面诊断，并合并 `plan.diagnostics` 中的演奏诊断（包括速度曲线重叠等警告）。`compilePlayback` 抛出 `CompilationError` 时，`error.diagnostics` 只包含本次播放编译的诊断。

异常庞大的反复结构可以通过 `{ maxFlowSteps }` 显式提高默认的 65,536 列访问预算；超过预算会抛出错误，而不会返回截断的计划。时间映射、区间协议与事件结构见[播放](../playback/)，浏览器中的计划缓存和设备适配见[编辑器集成](../editor/)。

## 导入 MIDI

先安装 `jpfun` 和 `@jpfun/convert`。`midiJsonToJpFun` 接收满足 `MidiJson` 接口的数据并生成可继续编辑的 jpFun 源码；[midi.js](https://madderscientist.github.io/noteDigger/lib/midi.js) 的 `JSON()` 结果符合这一接口，也可以使用其他解析器并适配为相同结构，其中每轨的 `channel` 须为真实的零基 MIDI 通道（多端口时加 `16 × 端口`）。MIDI 字节解析属于应用边界，不进入这两个 npm 包：

```ts
import { midiJsonToJpFun } from "@jpfun/convert/midi";

const source = midiJsonToJpFun(parsedMidiJson, {
  title: "My Score",
  pitchMode: "absolute",
  alignRate: 4,
  barsPerLine: 0,
});
```

- `pitchMode` 默认为 `"absolute"`；使用 `"relative"` 可生成以 C 为基准的数字谱。
- `alignRate` 控制二进制时值的自适应量化精度。
- `barsPerLine` 默认为 `0`，表示依据真实排版宽度自动换行；正整数表示每行固定小节数。
- `title` 覆盖 MIDI 文件头中的名称。

转换器会保留音符、和弦、重叠声部、轨道名、速度、拍号和 MIDI program，并识别常见的 3:2 四分、八分与十六分三连音。鼓通道（`channel % 16 === 9`，即 MIDI 通道 10）整轨跳过，控制器、弯音等目前也不会进入生成的源码。

## 导入 MusicXML

`musicXmlToJpFun` 接收已经解析好的 XML 根元素。浏览器可以直接使用原生 `DOMParser`：

```ts
import { musicXmlToJpFun } from "@jpfun/convert/musicxml";

const xml = await file.text();
const document = new DOMParser().parseFromString(xml, "application/xml");
const parseError = document.querySelector("parsererror");
if (parseError) throw new SyntaxError(parseError.textContent || "Invalid MusicXML");

const { script, diagnostics } = musicXmlToJpFun(document.documentElement, {
  pitchMode: "absolute",
  barsPerLine: 4,
});
```

返回对象包含源码 `script` 和结构化诊断数组 `diagnostics`。调用方读取 `.script` 并检查 `.diagnostics`；转换失败仍抛异常，不返回部分结果。

每条 `MusicXmlDiagnostic` 包含稳定编号 `code`、级别 `severity: "warning"`、说明 `message` 和原始 MusicXML 位置 `location`：

| 编号 | 报告内容 |
| --- | --- |
| `W_MUSICXML_PERCUSSION_SKIPPED` | channel 10 音符被跳过 |
| `W_MUSICXML_APPROXIMATED` | 无固定音高音符按显示音高转换、后倚音改为前倚音、渐强线按起音端点和固定力度变化近似 |
| `W_MUSICXML_UNSUPPORTED_ELEMENT` | 和声及记号容器中被舍弃的踏板、连奏线、演奏记号、装饰音记号和力度等 |
| `W_MUSICXML_UNATTACHED_CONTENT` | 倚音、文字或力度没有可附着目标 |
| `W_MUSICXML_UNRESOLVED_RELATION` | 连音线、滑音线、渐强线、变速线或房子未配对、被覆盖、未闭合或无法生成端点 |

`location.element` 是去掉命名空间前缀的元素名；可取得的位置还包含 `partId`、从 1 开始的声部内小节序号 `measureIndex`、原始字符串编号 `measureNumber`、`staff` 和 `voice`。这些位置属于原始 XML，不是生成源码的偏移；最小 DOM 接口不提供 XML 行列号。诊断按转换阶段的处理顺序输出，多次转换的顺序一致，不保证与 XML 全文顺序相同。

没有已覆盖的问题时 `diagnostics` 为 `[]`，这不代表完全无损转换。默认值补齐、纯雕版坐标和未覆盖的 MusicXML 特性不在诊断保证范围内；程序应按 `code` 分类，不解析 `message` 文本。

文字、力度和楔形线严格匹配所属 part 和 staff；省略 voice 时，力度和楔形线作用于该 staff 的匹配声部，文字只附着一次。目标不存在时报告诊断，不会改写其他 staff 或 voice。连音组标记只有被最终事件的节奏状态保留才算确认，和弦成员上的等价重复声明不会误报。

`<words>` 中的 `rit.`、`accel.`、渐慢、渐快等术语按 `@tempoCurve` 的预设导入。同刻多个声部的变速标记只生成一条全谱曲线。导入器按 part、staff、线型和 number 配对 `dashes` 或 `bracket`。新速度标记会结束前一段变速。仅有文字时，后续的延长记号也可以作为终点。缺少这些终点时，曲线延伸到下一小节或曲末可用的音符、休止符或增时线。无法放置两个端点时保留原文字并报告诊断。

终点的 `sound tempo` 或 `metronome` 与变速方向一致时，导入器用目标速度减去起速生成 BPM 增量。例如从 120 BPM 渐慢到 90 BPM 会生成 `@tempoCurve(mx0, mx1, "rit.", -30)`。其余情况沿用文字预设。若预设会使速度降至零或负数，导入器保留原文、报告诊断，并重新确定前一段变速的终点。单独的 `a tempo` 或“原速”恢复最近一次定速，同刻指定的 BPM 优先。

速度和力度可以复用调号、拍号等已切出的位置。新增切分会保留前倚音的借时、后倚音的起点和琶音的起奏间距。调号、拍号、定速和跳转记号优先放在能保留起奏时序的声部，指定声部的力度无法安置时会报告诊断。

连音组按最短书面时值计算单位。必要时，转换器会把一个音拆成起音与增时线，连音数字可能随之变大。若所有可选切分都会改变倚音或琶音的起奏时序，且原组无法满足 `@tuplet` 的整数比例要求，转换器会抛出 `RangeError`。

和弦成员指定了不同的 MIDI 音色时，转换器按乐器 id 分到并行声部。各轨共享原声部的渐强渐弱区间，用等时休止补齐缺少的连音组成员或倚音。跨音色的琶音在其他声部发声的位置写入休止符，保留完整的起奏顺序和间距。

同一音符的所有 `notations` 容器都会检查。速度和力度标记只有实际进入生成源码才算输出，曲末等未输出的标记会报告无法附着。琶音若在和弦合并及声部拆分后无法表达，例如跨 staff 分组被拆成单音事件，会报告未支持的内容。

双音 `<slide>` 和 `<glissando>` 按 part、元素种类和 number 配对为 `@gliss`，可跨声部与谱面行；同时刻的端点报告未解决关系并省略。波浪线或带文字的滑音线近似为直箭头并报告 `W_MUSICXML_APPROXIMATED`。单音 articulations 中的 `scoop/plop/doit/falloff` 分别转换为前上行、前下行、后上行、后下行 `@slide`；曲线外观近似为直箭头。这些记号只影响视觉，不增加滑音播放。

在 Node.js 中可使用任意兼容 DOM 实现，并传入满足 `MusicXmlElement` 接口的根元素。转换器支持 partwise/timewise、part/staff/voice、休止与和弦、倚音、连音、连音组、歌词、速度、调号、拍号、力度、反复与房子，以及基本的分页和谱头信息。

压缩的 `.mxl` 不在支持范围内；应先解压，或者从制谱软件导出 `.musicxml`。

### 让转换器按需分包

两个转换器可以从 `@jpfun/convert` 根入口导入，也各自提供 `/midi` 和 `/musicxml` 子路径；核心 `jpfun` 不再导出转换器。应用始终需要某个转换器时，优先静态导入对应子路径；这样入口依赖更明确，也避免把另一个转换器带进同一模块图。

对于“点击导入后才需要”的功能，使用动态 `import()` 可以让 Vite、Rollup、webpack 等构建工具把转换器生成独立 chunk：

```ts
async function importScore(file: File) {
  if (/\.musicxml$/i.test(file.name)) {
    const { musicXmlToJpFun } = await import("@jpfun/convert/musicxml");
    const document = new DOMParser().parseFromString(
      await file.text(),
      "application/xml",
    );
    return musicXmlToJpFun(document.documentElement).script;
  }

  if (/\.midi?$/i.test(file.name)) {
    const { midiJsonToJpFun } = await import("@jpfun/convert/midi");
    const parsedMidiJson = await parseMidiFile(file);
    return midiJsonToJpFun(parsedMidiJson);
  }

  return file.text();
}
```

异步 chunk 由应用构建工具生成。`import("@jpfun/convert")` 会以转换包的整个根入口作为异步边界；分别延迟加载 MIDI 和 MusicXML 时，应使用上面的两个子路径。未配置打包器的原生 ESM 环境仍会按模块加载，但不会自动生成可部署的 chunk 文件。

## 扩展乐谱符号

`@symbol`（简写 `$name`）按编译选项 `functions` 中 `SymbolNode` 类自带的符号表查找名称。不同乐器的专属符号包可以独立于 `symbols.core` 维护，用 `SymbolNode.with` 派生带自己符号表的函数类，替换函数列表里的 `SymbolNode`：

```ts
import { compileScore, defaultFunctions, symbols, SymbolNode, type SymbolDefinition } from "jpfun";

const dieyinSymbol: SymbolDefinition = {
  name: "dizi.dy",
  description: "竹笛叠音：本音前带出上方二度",
  text: { content: "又", fontFamily: "serif" },
  emitPlayback: emitter =>
    emitter.affectFollowing(symbols.ornament({ body: [1, 0] })),
};

// 符号表恰由传入的定义构成；同名时后者覆盖前者（含内置符号）
const DiziSymbol = SymbolNode.with([...symbols.core, dieyinSymbol]);
const functions = [...defaultFunctions.filter(fn => fn !== SymbolNode), DiziSymbol];

const compiled = compileScore("1 ^ $dizi.dy", { functions });
```

相关 API：

| 成员 | 作用 |
| --- | --- |
| `SymbolNode.with(definitions)` | 返回以 `definitions` 为完整符号表的 `SymbolNode` 子类，仍注册为 `@symbol` / `$`；名称忽略大小写，同名时后者覆盖前者，`pattern` 正则自动忽略大小写，带 `g` 或 `y` 标志时抛错 |
| `SymbolNode.table` | 该类的符号表，冻结、无原型的字典（`Readonly<Record<string, SymbolDefinition>>`），键为小写名称；`SymbolNode` 本身的表由 `symbols.core` 建成，派生类读自己的表 |
| `symbols.core` | 内置符号的只读列表（`readonly SymbolDefinition[]`），扩展时通常展开在自定义定义之前 |
| `symbols.ornament(pattern)` | 按调内音级偏移序列生成装饰音 `PlaybackTransform` |
| `symbols.bounds(shapes)` | 计算 `SymbolShape[]` 在符号自身坐标系中的固有包围盒，用于自定义 `anchor` 或组合图形 |

符号表在建类时生成，之后不再改变；没有全局注册表，所以同一进程里用不同 `functions` 的编译互不影响，切换曲谱或乐器时换一份函数列表即可。所有符号平铺在同一命名层级中，名称前缀（如 `dizi.dy`、`guitar.p`）或是否覆盖内置短名（如用吉他指法覆盖 `$p`）由符号包与宿主自行决定。每个类的函数文档 `def.details` 列出它自己的符号表。

## 只分析编辑器语法

`analyzeScoreSyntax` 为编辑器提供词元、调用区间和语法诊断，也能处理尚未输入完整的调用。

```ts
import { analyzeScoreSyntax } from "jpfun";

const { syntax, diagnostics } = analyzeScoreSyntax(source);
```

需要同时高亮和预览时，先用 `parseGrammar(source, { functions })` 解析一次，把结果分别传给 `analyzeScoreSyntax` 和 `compileScore`。只调整变量或排版选项时可以复用这份 `Grammar`。[编辑器集成](../editor/)

## 进一步阅读

实现自定义函数、编译阶段或渲染后端时，需要进一步理解 AST、Lowering 和 Layout 的契约。下一篇[架构总览](../architecture/)介绍这些表示之间的关系与职责边界。

仓库中的文档网站在构建时调用核心库生成谱例；[在线编辑器](../../../playground/)展示浏览器中编译、诊断、预览、播放和导出的完整集成，其应用层设计见[编辑器集成](../editor/)。

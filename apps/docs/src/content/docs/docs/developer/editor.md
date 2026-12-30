---
title: 编辑器集成
description: 从一条选区升八度命令开始，用同一份源码接入文本编辑、谱面交互、预览和播放。
sidebar:
  order: 9
---

```mermaid
flowchart TB
  Doc(["宿主 · 当前源码"])
  Doc -->|parseGrammar| Grammar["Grammar<br/>语法树与源码索引"]
  Grammar -->|analyzeScoreSyntax| Syntax["词元与调用区间"]
  subgraph Compile["compileScore"]
    direction LR
    Music["lowerScore<br/>AST 与时间流"] --> Layout["layoutDocument<br/>排版坐标"]
  end
  Grammar --> Compile
  Syntax --> Language["/language<br/>补全与提示"]
  Doc -->|source| Score["/edit<br/>createScoreEditor"]
  Syntax -.->|syntax| Score
  Compile -.->|compiled| Score
  Compile --> Nav["/navigation<br/>源码与谱面定位"]
  Score --> Query["score.select<br/>按选区查询对象"]
  Query --> Edit["score.edit<br/>生成局部补丁"]
  Edit --> Commit(["宿主 · 一次提交<br/>写回并恢复选区"])
```

## 设计理念

以「升八度」按钮为例，用户可以拖选 `2/ @n(3, octave=0)` 这段源码，也可以在谱面上选中这两个音。两种操作都应得到 `2'/ @n(3, octave=1)`，按一次撤销就能还原。

**保留用户的写法。** `jpfun` 解析音符，`@jpfun/editor-tools` 依据源码区间生成局部补丁。上例只给 `2` 加八度点、把 `octave` 的值改为 `1`，保留原来的减时线、空格和函数别名。

**同一次编辑共用一份快照。** `createScoreEditor` 按需解析源码，高亮和编译共用一份 `Grammar`。图中的虚线表示宿主可以传入同一版本的分析和编译结果。

**命令决定改什么，宿主负责提交。** 同一条命令接收源码或谱面选区，返回补丁和选区映射。CodeMirror、VS Code 等宿主验证并一次写入所有补丁，恢复选区和记录撤销历史。[Playground 实现](https://github.com/madderscientist/jpFun/tree/HEAD/apps/playground/)

## API

### 跑通第一条编辑命令

在 ESM 项目中执行 `pnpm add jpfun @jpfun/editor-tools`。本节示例可按顺序写进同一个 TypeScript 文件运行。

```ts
import {
    applySourceEditsToText, createScoreEditor, shiftOctave,
    type ScoreEditor, type ScoreSelectionInput,
} from "@jpfun/editor-tools/edit";

function raiseOctave(score: ScoreEditor, input: ScoreSelectionInput) {
    const selection = score.select(input);
    return score.edit(edit => {
        for (const note of selection.notes()) shiftOctave(edit, note, 1);
    });
}

const source = "1 2/ @n(3, octave=0) 4";
const score = createScoreEditor(source);
const range = { start: 2, end: 20 };
const change = raiseOctave(score, { ranges: [range] });

const next = applySourceEditsToText(source, change.edits);
const mapped = change.mapSpan(range);
console.log(next); // 1 2'/ @n(3, octave=1) 4
console.log(next.slice(mapped.start, mapped.end)); // 2'/ @n(3, octave=1)
```

`SourceSpan` 使用 JavaScript 的 UTF-16 偏移，区间左闭右开。`change.edits` 中的 `[2, 3)` 和 `[18, 19)` 都指向原文。第一处多写了一个字符，`change.mapSpan` 将原选区 `[2, 20)` 映射为 `[2, 21)`。下一次编辑用 `createScoreEditor(next)` 建立新快照。

### 把同一条命令接到谱面

仍用原来的 `score`，模拟从第二个音选到第三个音。

```ts
import { continuousSelection } from "@jpfun/editor-tools/edit";

const notes = score.structure.items.filter(item => item.name === "note");
const items = continuousSelection(notes[1], notes[2]);
const fromPage = raiseOctave(score, { items });
console.log(applySourceEditsToText(source, fromPage.edits) === next); // true
```

实际点击时，用 `scoreObjectAt(score.structure.items, x, y, tolerance)` 找出两端的对象。`continuousSelection` 在同一轨道的共同容器内取连续对象，跨声部时返回空数组。已有 `ScoreEditIndex` 的宿主也可以把选中的目标交给 `raiseOctave(score, { targets })`。[将鼠标坐标换成谱面坐标](#源码与谱面定位)

- **文本选区**用 `{ ranges }`。只碰到 `@n(3, octave=0)` 中的 `3`，默认就能选中整枚音符。加上 `match: "contained"` 后要完整覆盖。`ranges: []` 选中零个音符，处理整谱可直接遍历 `score.notes()`。
- **谱面选区**用 `{ items }` 或 `{ targets }`。查询沿正文槽深入，选中 `@div({2 3})` 能取到两个音。只选中 `(2 3)` 上的弧线时，`notes()` 为空。自定义函数调用作为一个整体，便于独立修改调用参数。

上例的 `selection.notes()` 找到两个音，`selection.calls()` 只找到显式的 `@n(...)`。用 `selection.objects()` 访问外层容器和子项，用 `selection.targets()` 获取增时线、小节线或关系端点。

要判断选区是否恰好覆盖一个完整的乐谱块，用 `@jpfun/editor-tools/language` 的 `isScoreBlock(syntax, start, end)`。选中整个 `{1 2}` 返回 `true`，选中 `{1} {2}` 返回 `false`。

### 组合音高、颜色与时值操作

只把选区内低于中央 C 的音符升八度并标红。最后的低音 `7,` 在选区外。

```ts
const bass = createScoreEditor("1, 2 @n(C3) 0 7,");
const part = { start: 0, end: bass.source.indexOf(" 7,") };
const lifted = bass.edit(edit => {
    for (const note of bass.select({ ranges: [part] }).notes()) {
        if (!note.instances.every(t => t.resolvedMidi !== null && t.resolvedMidi < 60)) continue;
        shiftOctave(edit, note, 1);
        edit.call(note).setArg("color", "#c33");
    }
});
console.log(applySourceEditsToText(bass.source, lifted.edits));
// @n("1", "", 0, color=#c33) 2 @n(C4, color=#c33) 0 7,
```

每个 `NoteSite` 对应一处源码，`note.ast` 指向首个音符节点，`note.instances` 列出它在时间流中的展开实例。例如 `@set(m={1}) @1(B3) @m() @1(D4) @m()` 中的 `1` 分别读成 MIDI 59 和 62。改写定义会影响两次调用，所以用 `every` 确认所有实例都低于 60。

`edit.call(note)` 在同一事务中复用该调用的 `FunctionDraft`。加颜色需要将 `1,` 展开成函数，已有的 `@n(C3)` 则沿用原调用。`draft.arg(key)` 按形参名或从零开始的位置查字段。`draft.setArg(key, value)` 写入 jpFun 实参源码，传 `undefined` 省略参数，传 `""` 复位具名参数，传 `'""'` 写入空字符串。

`setRhythm` 合并同一音符的时值请求。选中 `@div({1 2}, n=1)` 中的两个音，传入 `{ div: 2 }` 就只改共享的 `n`。要同时加连梁，用 `edit.add` 合入关系命令的补丁。

```ts
import { applyRelationCommand, setRhythm } from "@jpfun/editor-tools/edit";

const pair = createScoreEditor("1 2");
const targets = pair.index.streamTargets;
const beamed = pair.edit(edit => {
    setRhythm(edit, targets, { div: 1 });
    edit.add(applyRelationCommand(pair.source, { kind: "beam", targets }).edits);
});
console.log(applySourceEditsToText(pair.source, beamed.edits));
// 1/@b1 2/@b2
// @beam(b1, b2)
```

已知精确位置时，用 `edit.insert(at, text)`、`edit.replace(span, text)` 或 `edit.remove(span)` 操作原文。同一位置先写时值后缀，再按调用顺序插入标签或正文，最后追加外层参数。

### 提交修改并保留撤销历史

`score.edit` 返回 `ScoreChange`。Playground 先用补丁构造 CodeMirror 事务，复用新文档的语法树编译。`compiled.diagnostics` 中没有 `ErrorDiagnostic` 才提交事务，并复用编译结果渲染。[提交实现](https://github.com/madderscientist/jpFun/blob/HEAD/apps/playground/main.ts)

CodeMirror 把 `{ span, text }` 转为 `{ from: span.start, to: span.end, insert: text }`，用一次 `dispatch` 提交。用 `change.mapSpan` 恢复选区并保留方向，空光标沿用编辑器的位置映射。谱面选区在新索引中找回两端对象。[文本事务](https://github.com/madderscientist/jpFun/blob/HEAD/apps/playground/editor.ts) · [谱面控制器](https://github.com/madderscientist/jpFun/blob/HEAD/apps/playground/visual/controller.ts)

遇到 `E_EDIT_SNAPSHOT` 时，从当前版本重新查询目标。遇到 `E_EDIT_CONFLICT` 时，检查是否同时替换了整个调用和内部参数，尽量在同一草稿上改字段。`E_EDIT_RANGE` 表示偏移越界，`E_EDIT_CALL` 表示目标缺少可写的调用位置。

### 补全与双向定位

输入到 `@voices(@voice(1), con` 时，调用 `@jpfun/editor-tools/language` 的 `completionsAt(source, syntax, pos)` 取得候选 `connect`。用户接受候选时，用最新的 `syntax` 和编辑器映射后的范围调用 `parameterCompletionEdit(syntax, range, "connect")`，保留原有等号和值。[补全规则](#补全)

要从源码跳转到谱面，用 `@jpfun/editor-tools/navigation` 的 `createPreviewNavigationMap(score.compiled)` 建立映射。`sourceTargetAt(navigation, offset)` 返回目标及其矩形，点选谱面时，`previewHitAt(navigation, x, y, tolerance)` 返回的 `hit.target.span` 指向原文。[坐标换算与点击处理](#源码与谱面定位)

## 实现细节

### 文档更新与宿主适配

`score.syntax` 和 `score.calls()` 来自 `analyzeScoreSyntax`，调用尚未闭合时仍能查询实参。先读 `score.notes()` 会调用 `lowerScore`，再访问 `score.compiled` 只需继续排版。两次读取共享同一棵 AST，`score.compiled.ast === score.ast`。[解析流程](../parser/)

已有分析结果时，用 `createScoreEditor(source, { syntax, compiled })` 复用它们。缓存的 `index` 要和生成它的 `compiled` 一起传入。自定义函数表、字体测量器和记谱法也要与预览一致。异步排版结束后，先核对文档版本再发布结果。

Playground 随输入更新高亮，清空旧 AST 和导航映射，停止旧播放计划。预览编译时复用高亮时的 `Grammar`，编译成功后源码页和交互页共享同一个 `ScoreEditor`。

#### 在 VS Code 中复用命令

扩展主进程可以直接加载 ESM 版 `jpfun` 和 `@jpfun/editor-tools`。TypeScript 项目在 `compilerOptions.lib` 中加入 `"DOM"`，例如 `["ES2022", "DOM"]`，用于解析公开的 Canvas 类型。运行前面的选区命令只需要 Node.js 环境。

要把 `raiseOctave` 做成一个 VS Code 命令，先记录 `document.version`，用 `document.offsetAt` 将每个 `Selection` 的 `start` 和 `end` 换成 UTF-16 偏移。把这些范围交给 `raiseOctave(score, { ranges })`。提交前核对版本，用原文档的 `document.positionAt` 将每条补丁转为 `Range`，加入同一个 `WorkspaceEdit`。写入成功后，用新文档的 `positionAt` 恢复映射后的选区。

悬浮文档可用 `MarkdownString` 展示。把「替换为函数调用」做成 `CodeActionProvider`，即可复用相同的补丁提交流程。标签重命名则先在 `prepareRename` 中限定名字范围，再用 `labelSymbolAt` 的声明和引用构造 `WorkspaceEdit`。

| 功能 | 数据来源 | VS Code 对应 |
| --- | --- | --- |
| 语法着色 | `syntax.tokens` | `DocumentSemanticTokensProvider` |
| 函数、符号、变量、标签与参数补全 | `completionsAt`、`parameterCompletionEdit` | `CompletionItemProvider`，可用 `@`、`$` 触发 |
| 参数提示 | `parameterDocAt` | `SignatureHelpProvider` |
| 回车自动格式化 | `syntax.tokens` | `OnTypeFormattingEditProvider`（触发字符 `\n`） |
| 函数与简写悬浮 | `functionDoc`、`functionNodeAt`、`expandFunction` | `HoverProvider` |
| 去糖替换、音高变换 | `score.edit`、`shiftOctave`、`transformNotes` | `CodeActionProvider`、`WorkspaceEdit` |
| 自动断行重排 | `reflowLineBreaks(source, compiled, options)` | `DocumentRangeFormattingEditProvider` / `CodeActionProvider` |
| 标签跳转与重命名 | `labelJumpAt`、`labelSymbolAt` | `DefinitionProvider`、`RenameProvider` |
| 诊断 | `compiled.diagnostics` + `plan.diagnostics` + 编译中断时的 `error.diagnostics` | `DiagnosticCollection` |
| 谱面预览 | `paintLayoutPages` + `RecordingPainter`，按页重放到 SVG / Canvas | Webview |
| 源码 / 谱面双向定位 | `node.ast.sourceSpan` + 主体内容框、`region.sourceSpan ?? attachment.sourceSpan` + 区域 | Webview 消息 + `TextEditor.selection` |
| 分页、缩放与打印 | `layout.pages` + 前端页面组装 | Webview / Webview 打印 |
| 实际播放 | `compilePlayback(lowering)` + Web Audio 适配器 | Webview |
| MIDI 导出 | `PlaybackPlan.events`、`tempoMap`、`performanceDuration` + SMF 适配器 | Webview 下载 |
| 注释/括号 | `languageData` | `language-configuration.json` |

#### 工作台状态

Playground 的左侧面板在源码、播放、交互、设置之间切换，右侧面板展示谱面或诊断。桌面左右拆分和移动端上下布局共享文档、播放状态和选区。上下布局中，底部面板默认占一半高度，工具栏右侧的箭头可以折叠面板，拖动可以调整所有标签共用的高度。

布局选择、编辑器宽度、主题等偏好保存在 `localStorage` 中，存储不可用时退化为会话内状态。编译状态与统计来自当前结果，播放状态来自独立的计划和调度器。持久化失败或设备不可用不应阻断源码编辑与排版。

### 交互制谱与属性

交互页和源码页共用一份文档和撤销历史。初次接入可以直接用 `score.structure`。它由 `createScoreStructure` 生成，保留函数的嵌套关系、正文槽和空位。`scoreObjectAt` 取得指针下的对象，`objectPath(item)` 给出从外到内的路径。Playground 用这条路径显示面包屑，按 Esc 向外选一层，按住 Shift 点选另一音符建立连续选区。

需要单音操作或步进输入时，从 `item.target` 取得 `ScoreEditTarget`。`score.index` 返回 `createScoreEditIndex(source, compiled)` 的结果。宿主也可通过 `editTargetAt` 按源码位置查找，或用 `editHitAt` 按谱面坐标查找。以 `#1'/.@a` 为例，改音高只需定位 `target.ast.sourceSpan` 中的 `#1'`。`target.span` 还覆盖减时线和附点，`target.unitSpan` 进一步包含尾随标签。

用 `applyScoreEditAction(score, target, action)` 执行单步命令，直接复用当前快照。用 `score.index.defaultInsertSlot` 在谱尾续写，用 `insertSlotAfter` 在指定对象后续写。结果的 `nextMode` 和 `nextSpan` 指示提交后要选中对象还是进入插入态。Playground 点按音高键原位改音，按数字键改音后步进，下一目标可由 `adjacentEditTarget` 查找。

删除连续选区时，直接把 `continuousSelection` 返回的同层对象交给 `deleteScoreSelection(score, items)`。它会清理失去端点的关系。删除声部的最后一个音会留下空位，继续删除空位会移除声部并调整连谱号，最后一个声部被移除时整组一起删除。

多选时，给整组加一层减时线与指定每个音符的时值有不同的效果。例如 `1 2/` 包成 `@div({1 2/}, 1)` 后，两个音的时值都减半。调用 `setRhythm` 把两者的 `div` 设为 1，则两个音的减时线都变成一条。若局部解除共享减时会使 `autobeam=false` 失效，工具会报告 `E_EDIT_RHYTHM`，此时可以改为选中整组操作。

#### 音高变换

Playground 工具栏的音高菜单在源码页和交互页都使用当前页的选区，无选区时处理整谱。源码页支持多个范围，升降八度处理与选区相交的音符，绝对与相对音高互转、升降半音只处理选区完整覆盖的音符。交互页从选中的谱面对象取音。只有插入光标时，↑ / ↓ 和面板八度按钮设置下一音的八度。[音高命令](https://github.com/madderscientist/jpFun/blob/HEAD/apps/playground/pitch.ts)

`shiftOctave` 接受整数偏移，按书写音高改写八度，保留变音号、`!` 和原有音名体系。Playground 用 ↑ / ↓ 或八度按钮升降选中音符的八度，点中间的图标归零。面板按简谱显示的点数限制步进，达到三点后只能向内收。遇到由表达式生成的音名，`shiftOctave` 会报告 `E_NOTE_TRANSFORM`。

绝对与相对音高互转、升降半音使用 `jpfun` 的 `transformNotes(score.lowered, operation, ranges, relower)`。互转保持实际音高，升降半音沿用原来的音名体系和调号。休止符、占位符和打击音会被跳过，颤音等派生音继续按原调号生成。低八度逗号可能需要引号或花括号保护，例如 `@n(C3)` 转相对音高得到 `@n("1,")`，`@div(C3, 1)` 得到 `@div({1,}, 1)`。

开启 `note.carry` 后，要区分改写八度与升降半音。改写八度后按新位置的变音记忆读谱。转相对音高时使用字母音名推导出的显示记号，转绝对音高时使用按记忆读出的音高。同一小节内混用不同的 `carry` 设置可能使互转改变实际音高。

升降半音遇到开启 `carry` 的数字音名时，传入 `relower = candidate => lowerScore(candidate, options).lowering`，并沿用原函数表和变量。每轮重新计算后，工具给每个小节、每个音名与八度组合中第一个读法发生意外变化的音补写显式记号。例如 `1 1` 只升高第一个音，结果是 `#1 n1`。缺少 `relower` 或多个实例要求的修改互相冲突时，会报告 `E_NOTE_TRANSFORM`。点按变音号则相当于手写一个记号。

#### 包裹选区与编辑函数

用 `functionDefinitionsAt(source, syntax, pos)` 获取当前位置可见的内置函数、自定义函数和乐谱变量。新建函数时用 `new FunctionDraft(score, { def })`，调用 `draft.prepareContent(selectedSource)` 将选区放进第一个正文参数。已有调用可用 `functionSite(score, item)` 定位，再以返回的 `site` 建立草稿。创建和修改可以共用同一套表单。

按 `draft.fields` 生成控件。`fieldType(field)` 给出控件类型，`fieldInput` 和 `setFieldInput` 转换普通值，`draft.content(field)` 和 `draft.setContent(field, source)` 读写正文。变长参数用 `addField()` 追加，变长正文用 `setContentCount(n)` 调整层数。用户确认后，`draft.build()` 返回调用文本 `callText`、调用起点 `callStart`、源码补丁及下一步选区。

创建倚音、叠层或声部时，可以让用户点选空位继续输入，用 Tab 在内容位置间切换。编译时传入 `{ functions: editorFunctions }`，空字符串 `""` 会占据数字 0 大小的位置，时值为零。再次打开源码时可用 `emptyContentSlots` 找回空位。已有叠层可通过 `appendFoldLayer` 增加一层。

在 Playground 选中 `1` 点「上叠」会得到 `@up({1}, "")`。在「基础输入」里输入「轻柔」并按 Enter，结果是 `@up({1}, "轻柔")`。点选已有文字可直接修改，Shift+Enter 可换行。

关系函数需要 `label` 端点。点选音符、增时线或整休时调用 `draft.toggle(target)`，重复点选可移除。`@volta` 的第三个端点对应可选的 `open`，`@tie` 与 `@beam` 可继续添加端点。若已经有完整的端点列表，也可直接用 `applyRelationCommand(source, { kind: "tie", targets })` 生成补丁。

`@tie` 按点选或传入顺序连接。依次点选 `1 → 2 → 4 → 3`，得到 `1@t1 2@t2 3@t3 4@t4` 和 `@tie(t1, t2, t4, t3)`。`@beam` 要求相邻，按谱面顺序排列。新调用的位置由源码中最靠后的端点决定，编辑器会复用标签并处理同名遮蔽。

点击纸面空白时，`pageStartAt(score.compiled, pageIndex)` 可以定位当前页生效的页首。自动续页沿用所在分段的设置。首次修改时，若文档缺少显式页首，Playground 会在谱首写入 `@page`。

#### 自定义 Playground 属性面板

Playground 的 `createVisualEditController` 接受 `functionForms`，以函数主名注册参数区的画法。回调可以通过 `renderFields` 给指定参数提供下拉选项，也可以直接向 `container` 添加自定义控件。调用 `editContent(field, title)` 可从自定义控件定位到谱面内容。创建与修改共用参数控件。下例为渐强渐弱的方向提供下拉框，用滑块选择 MIDI 音色编号。

```ts
import { fieldInput, setFieldInput } from "@jpfun/editor-tools/edit";
import type { FunctionFormRenderer } from "./visual/function-editor.js";

const functionForms: Record<string, FunctionFormRenderer> = {
    dyn({ renderFields }) {
        renderFields({ side: { up: "上方", down: "下方" } });
    },
    program({ draft, container, refresh }) {
        const program = draft.fields[0];
        const slider = document.createElement("input");
        slider.type = "range";
        slider.min = "0";
        slider.max = "127";
        slider.setAttribute("aria-label", "MIDI 音色编号");
        slider.value = fieldInput(program) || "0";
        if (!draft.site.call) setFieldInput(program, slider.value);
        slider.oninput = () => {
            setFieldInput(program, slider.value);
            refresh();
        };
        container.append(slider);
    },
};
```

### 自动断行重排

调用 `reflowLineBreaks(source, compiled, options)` 可以取得基于原文偏移的 `SourceEdit[]`。传入 `barsPerLine: 4` 按每行四小节切分，省略该选项时按页面宽度自动选择。传入非空 `ranges` 时，处理与任一范围相交的谱面系统。这里的空数组按全文处理，和 `score.select({ ranges: [] })` 的行为不同。

默认格式化会将显式声部写为 `V{}:`、`V[]:`、`V|:`、`N:`、`L:`。Playground 传入 `preserveCalls: true`，分行时沿用 `@voice`、`@voices` 的调用模板、别名、参数与显式换行形式。源码页和交互页的 `↵` 共用这套规则，交互页还会恢复谱面游标。[断行实现](https://github.com/madderscientist/jpFun/blob/HEAD/packages/editor-tools/src/edit/reflow-lines.ts)

#### 选择断点

各并行声部在同一记谱时刻都有小节线，且两侧都有正时值音乐事件，才构成候选切点。普通线 `|`、双线 `||`、终止线 `|||`、后反复 `:|` 和双向反复 `:|:` 留在上一行末尾，前反复 `|:` 随起音进入下一行。跨过切点的持续事件和连梁必须保持完整，`@tuplet`、`@box`、`@grace`、双音 `@tremolo` 与共享 `@div` 等整体参与重排。

固定小节数模式在合法切点中计数。自动模式使用与预览相同的 `textMeasurer`、`notation` 等选项，以 `horizontalOnly: "natural"` 横排草稿。按记谱时间将布局对象归入各段，测量时计入实际字体、临时记号、倚音、歌词和行首名称占位。

动态规划以当前页版心宽度 `contentWidth` 为基准，每行最多向前枚举 16 段。目标宽度是 `1.03 × contentWidth`，多段行上限是 `1.25 × contentWidth`，单段超宽时允许独占一行。低于版心宽度的平方误差按四倍计入，减少过短的末行。

#### 跨行保留关系与歌词

相邻系统可以先合并再切分。关系节点从编译结果读取端点，给隐式 `@tie`、`@beam` 补充标签，消解同名覆盖，最后把关系调用放在最晚端点所在系统的末尾。

歌词按各声部带 `lyric` 端口的时间切分。汉字可紧凑连写，ASCII 词以空格分隔，多字词和一字多音用 `{...}` 分组。跨行或跨 `@` 空槽的 `*`、`**`、`_`、`^` 样式会闭合再重开。缺词处按需要补 `@`，保留后续歌词和音符的对应关系。

遇到页首、带参数或连续的换行、顶层 `@set`、注释、无小节线的说明行、终止线或声部结构变化时，重排会分段处理。声部时长没有对齐或后段出现不同的组名、声部名、词行名时也会停止合并。含局部 `@set` 的声部块会保留原文。默认格式化跳过显式指定间距的声部，保留调用模式会沿用间距设置，遇到无法安全切分的歌词表达式时保留该段。

### 源码编辑

#### 语法着色

按顺序遍历 `syntax.tokens`，将每个 `{ kind, span }` 转成编辑器的着色区间。词元按起点升序排列且互不重叠。`syntax.commentSpans` 和 `syntax.callsByStart` 分别提供注释区间和按起点查询的调用，偏移可直接用于原文。

| kind | playground CSS 变量 | VS Code semantic token type |
| --- | --- | --- |
| `comment` | `--syntax-comment`（斜体） | `comment` |
| `string` | `--syntax-string` | `string` |
| `function` | `--syntax-function`（粗） | `function` |
| `variable` | `--syntax-variable` | `variable` |
| `label` | `--syntax-variable` | `label` |
| `property` | `--syntax-type` | `property` |
| `number` | `--syntax-number` | `number` |
| `boolean` | `--syntax-keyword` | `keyword` |
| `length` | `--syntax-number` | `number` |
| `atom` | `--syntax-number`（粗） | 需自定义 type，或 `number` 加 modifier |
| `operator` | `--syntax-keyword` | `operator` |
| `punctuation` | `--syntax-comment` | 无标准类型，可省略 |

VS Code 的 semantic tokens 异步提供。若首次打开文档时需要立即着色，可用一份只识别 `%` 注释和 `@name` 的最小 TextMate 语法提供初始高亮，再用词法结果覆盖。

#### 补全

用 `syntax.contextAt(pos)` 判断光标所在的语法层。需要参数提示时，用 `argumentAt(syntax, pos)` 穿过乐谱块找到最近的实参，读取 `call`、`index` 和 `type`。例如 `@up(1, ▮)` 的第二个参数还没写，已经可以查到 `index` 为 `1`、`type` 为 `"content"`。已有实参的名字、等号和值的区间在 `call.args[index]` 中。

`completionsAt` 提供函数、参数、标签、符号和变量候选。Playground 的 `complete()` 把它们接入 CodeMirror，宿主负责过滤、显示说明和插入 snippet。选择函数时插入 `@name()` 并把光标放进括号。`$` 触发的符号候选取自 `SymbolNode.table`，使用 `SymbolNode.with` 扩展符号时需要在宿主补充候选。表达式中的 `@` 还能列出系统变量、可见的自定义变量和形参。[补全实现](https://github.com/madderscientist/jpFun/blob/HEAD/apps/playground/jpfun-language.ts)

`content` 参数可以直接写乐谱。在参数开头的空白或名称前缀处，补全只提供匹配的仅命名选项。开始输入乐谱后，嵌套调用、`@` 和 `$` 继续触发自己的补全。下表用 `▮` 表示光标。

| 光标位置 | 候选行为 |
| --- | --- |
| `@voices(@voice(1), con▮)` | 提供仅命名参数 `connect` |
| `@voices(1 ▮)`、`@voices({▮})` | 不提供外层参数名 |
| `@voices(@voice(1), connect=▮)` | 已进入字符串值，不再提供参数名 |
| `@voices(@voice(@n(▮)))` | 根据最内层 `@n` 的声明提供候选 |
| `1@a 2@b @tie(a, ▮)` | 保留标签候选，也可选择尚未使用的 `height`、`level` 参数 |
| `1@a 2@b @tie(a, b, hei▮ght=1em)` | 只提供匹配的参数名，不加入标签候选 |

接受参数候选时按光标前的前缀过滤，再用 `parameterCompletionEdit` 生成实际替换区间。例如在 `@voices(@voice(1), con▮nect  =  "[-]")` 中接受 `connect`，替换范围覆盖完整的 `connect`，保留原有空白、等号和值。新增参数会插入 `name=`。在 `@set` 内先选函数会插入 `函数名.`，第二次补全只替换点号后的参数名。

Playground 接受补全时按最新的语法分析结果生成多光标事务。内容位置的参数边界可能随输入变化，每次键入都要重新计算候选。

#### 自动格式化

Playground 默认开启回车格式化。`insertFormattedNewline` 先调用 CodeMirror 的 `insertNewlineAndIndent`，再检查刚离开的上一行。扫描相邻的 `atom`、`operator` 和参数逗号 `punctuation`，只在缺少空格的位置插入空格。保留缩进、已有空白、字符串和注释。换行与补空格合为一笔撤销记录。

| 输入 | 回车后上一行 |
| --- | --- |
| `6#3` | `6 #3` |
| `1^3` | `1 ^ 3` |
| `1/2` | `1/ 2`（减时线与附点仍紧贴前面的音符） |
| `1,,2` | `1,, 2`（低八度逗号属于音符，不拆开） |
| `@up(1,3)` | `@up(1, 3)`（参数逗号只在后面补空格） |
| `@div(6#3,1)` | `@div(6 #3, 1)`（内容参数内同样处理） |
| `@tempo(120)` | 不变（函数名、括号保持紧凑） |
| `V{}:`、`V[]:`、`V\|:` | 不变（完整声明 token 不拆开） |
| `@set(voices.connect="[1-2]{3-}")` | 不变（字符串中的括号和范围不格式化） |

行中回车后，移入下一行的内容保留原文。关闭「设置」页的「自动格式化」后，回车只执行普通换行。粘贴、导入和保存各自沿用输入文本。

#### 悬浮

CodeMirror 给出的是离鼠标最近的字符边界。先按 `side < 0 ? pos - 1 : pos` 算出实际字符，保证 `/`、`.` 这类单字符简写的左右两半都能命中。

命中 `call.nameSpan` 时，直接用函数声明显示名称、别名、参数和 `def.details` 文档。其他位置要等当前版本的 AST 就绪，再用 `functionNodeAt` 查找命中路径上最深的函数节点。

若节点和 `syntax.calls` 中某个调用的起止位置完全相同，原文已经写出了这个调用。判断时要同时比较两端，例如 `@note(1) ^ @note(3)` 的整个叠层也从 `@note` 开始，但其范围一直延伸到第二个音。

对于简写，用 `expandFunction(source, syntax, node)` 取得展开文本。「替换」按钮写入的范围是整个 `node.sourceSpan`。例如在 `@div(1, n=2)/` 中，显式去糖会把尾随的 `/` 折算为 `n=3`。如果只想修改 `autobeam`，用 `edit.call` 改实参即可保留尾随简写。

有些简写无法等价展开。例如 `L(Part A): hi` 的行名含空格，不能用作 `@voice` 的参数名。这时 `expandFunction` 返回原文，悬浮框只显示文档。

```
1/  的 /   ->  @div({1}, 1)
1^3^5 的 ^ ->  @up({1}, {3}, {5})
2>3 的 >   ->  @grace({3}, {2}, side=pre)
|          ->  @bar(0, 22.5px)
```

悬浮在 `V{}:`、`V[]:`、`V|:` 声部组声明上时，词法层把声明识别为一个 `operator`，后面的 `N:` 单独着色。语义层把声明和成员归入同一个 `voices` 节点，所以替换覆盖整个连续声部块。`VoicesNode.toString` 会显式写出 `connect`、`gap`、`minGap`，继承的预设随之固定。只有 `V|:` 时也会保留 `connect=""`，各声部继续作为 `@voices` 的直接成员。

Playground 在悬浮框顶部单独显示去糖行，使用 `--syntax-function` 和等宽字体。长内容可横向滚动，「替换」按钮保持可见。悬浮框优先放在行上方，保留 4px 间距。鼠标离开词元后延迟 250ms 关闭，进入悬浮框或其外扩 8px 区域时取消关闭。点击编辑器后，下一次移动鼠标才重新触发悬浮。

#### 标签跳转与重命名

`labelJumpAt` 和 `labelSymbolAt` 共用同一条绑定规则，引用指向所属函数调用之前最近的同名声明。按住 Ctrl/Cmd 点击第二个 `@tie` 的 `x`，即可跳到第三个音。

```
1@x 2@y @tie(x,y) 3@x 4@y @tie(x,y)
```

按 F2 时，从 `labelSymbolAt` 取得同一声明和它的所有引用，使用 `EditorState.allowMultipleSelections` 同步编辑这组名字。区间已经排除了前缀 `@`。

词法层比较声明起点与调用的 `span.start`。正式解析则通过 `labelCutoff` 判断对象在调用前是否已经登记。两种情况需要额外留意。

- 对象和标签之间插入了引用，例如 `1 @tie(x) @x`，会触发 `W_UNKNOWN_LABEL`，严格模式下为 `E_UNKNOWN_LABEL`。
- 内容变量的定义和展开位置不同。例如 `@set(m={@tie(a, b)}) 1@a 2@b @m()` 在展开处查找标签，词法层仅凭定义处的源码无法确定这个跳转目标。

当前 AST 可用时，`labelJumpAt` 通过 `ASTLabelNode.target` 跳到被标注对象。`parent` 表示容器，构造外层节点时可能改变。刚输入或编译失败时，可以直接跳到声明 `@x`。重命名只需要词法结果。

Playground 在 `mousedown` 阶段处理 Ctrl/Cmd 加点击，调用 `preventDefault` 阻止 CodeMirror 添加多光标。它在跳转事务中加入 `labelJumped` effect，由 `updateListener` 通知预览显示波纹。这样即使浏览器省略后续 `click`，谱面仍会跟随跳转。

#### 编辑约定

CodeMirror 通过 `EditorState.languageData` 声明 `%` 行注释以及 `(`、`{`、`[`、`"` 自动闭合。VS Code 对应 `language-configuration.json` 中的 `comments.lineComment` 和 `autoClosingPairs`。Playground 用 Tab 接受补全，回车插入换行。要在 VS Code 中沿用这套按键，可在 `[jpfun]` 作用域下设置 `editor.acceptSuggestionOnEnter: "off"`。

行号、括号匹配、多光标、搜索、Alt+Z 折行和选中空白可视化都可以复用宿主已有的功能。

### 诊断

- **非致命诊断**包括警告和允许继续编译的错误。Playground 读取 `compiled.diagnostics`，`compiled.layout.diagnostics` 另含本轮布局诊断。
- **致命错误**会让 `compileScore` 抛出 `CompilationError`。Playground 展示 `error.diagnostics` 中的全部诊断，最后一条 `error.cause` 就是中断编译的诊断。单行页面溢出在布局入口转换为带 span 的 `E_PAGE_OVERFLOW`。其他异常由前端用一条「排版中断」文本行表示。
- `Diagnostic` 提供 `code`、`message`、`span`（offset）和 `toLineCol(lineStarts)`。没有编辑器时可用 `lineStarts` 转换行列；playground 直接使用 `doc.lineAt(offset)`，VS Code 使用 `document.positionAt(offset)`。后两种方式也适用于致命错误，此时无法取得 `compileScore` 的 `lineStarts`。
- 空 span（`start === end`）在显示时扩展为 1 个字符，使波浪线可见。

点击带位置的诊断行可选中对应源码。音高变换等编辑操作也可能直接抛出 `Diagnostic`。编译中断或源码页的音高变换失败时，Playground 打开诊断面板。普通输入中的非致命诊断只更新徽标。

播放计划的 `diagnostics` 也进入统一列表。警告允许继续播放，`compilePlayback` 抛出 `CompilationError` 时会禁用走带，点击播放页摘要可查看详情。远程音源、AudioContext 和 MIDI 下载错误由设备适配器在播放页或状态栏报告。

### 播放与 MIDI 导出

浏览器实时播放和 MIDI 导出都从 `compilePlayback(lowering)` 取得 `PlaybackPlan`。在已有快照上，直接把 `score.lowering` 传进去即可。演奏事件与记谱时间的转换见 [播放](../playback/)。

#### 计划生命周期

首次切到播放标签时，工作台要求当前源码的谱面已成功排版，再用其 `lowering` 生成 `PlaybackPlan`。播放游标和点击起播都依赖这份谱面的坐标。

MIDI 导出不需要谱面或音频设备。优先使用当前播放计划；没有计划时，复用当前编译结果的时间流，或直接用 `lowerScore` 解析当前源码，再生成仅供导出的计划。排版失败不会阻断 MIDI 导出，也不会因为导出成功而启用走带或清除排版诊断。源码本身无法生成时间流时，导出仍会报错。

播放标签保持打开时，源码变化会立即停止声音并使旧计划失效，下一次 `compileScore` 成功后重建计划。其他情况下，普通编辑和排版不会触发播放编译。

#### 浏览器实时播放

[tiny-synth.ts](https://github.com/madderscientist/jpFun/blob/HEAD/apps/playground/tiny-synth.ts) 按需加载远程 tinySynth，打开播放页时提供 128 个 GM 风格的旋律音色，点击播放时才创建并恢复 `AudioContext`。

适配器按 `noteId` 配对 NoteOn/NoteOff，用 `performanceTimeToSeconds(plan.tempoMap, qn)` 分别计算起音和收音的秒数。调度器每 100ms 补足约 1 秒的绝对 AudioContext 时间窗口。暂停时停止已排程节点。恢复播放、跳转或播放中调整速度倍率、移调、音色覆盖时，从当前位置重建窗口。

`PlaybackPlan.tracks[index]`、混音设置与 tinySynth 的 `channel[index]` 一一对应。这里的 channel 标识浏览器内的混音输出，MIDI 通道编号由导出适配器另行分配。音量、Mute 和 Solo 直接作用于原声部的输出增益，无需重建计划。

`secondsToScoreTime(plan, seconds)` 先通过 `tempoMap` 反查演奏 QN，再通过 `scoreMap` 映射回原谱 QN。右侧 SVG/Canvas 共用 overlay，以半透明矩形标示当前时间列，并行声部合并成一个区域。跨行或跨页时，只在列变化时滚动。暂停保留矩形，停止或源码变化时清除矩形。

#### 打击音 X 的两种输出

`X` 与 `9` 等价，谱面均显示 `X`。它们产生真实的 NoteOn/NoteOff。NoteOn 携带 `percussion: true`、`midi: 37` 和原声部身份，NoteOff 通过 `noteId` 配对。`37` 是 GM Side Stick 的打击键号。`0/Z` 和 `8` 跳过音符事件。

| 项目 | 浏览器播放 | MIDI 导出 |
| --- | --- | --- |
| 声音来源 | tinySynth 额外注册的单一木击近似音色 | 接收端 GM 音源的 Side Stick，实际听感由音源决定 |
| 音色与键号 | 内部音色槽 `128`，固定频率的短促波形；不加入乐器下拉框 | 打击键 `37`，不导出内部音色槽 `128` |
| 通道与归属 | 保留原声部的 tinySynth channel，共用该声部增益 | 所有打击音汇入额外的打击 `MTrk`，使用 MIDI channel 10（零基编号 `9`） |
| 增时线 | `X - -` 只触发一次短包络，调度参数 `last` 固定为 25ms，尾音自然衰减 | 保留延长后的 NoteOff 时刻，不把记谱时值改成 25ms |
| 音色覆盖与移调 | 忽略旋律 program、乐器选择和移调，打击音不变 | 不向鼓通道写入旋律 Program Change，键号保持 `37` |
| 原声部音量 | 通过原声部 gain 控制，Mute/Solo 同样生效 | 音量折算到每个打击 NoteOn 的 velocity；Mute/Solo 不参与导出 |

例如 `X - - 1` 中，`X` 在 `QN=0` 起音，NoteOff 和旋律音 `1` 的起音都在 `QN=3`。浏览器开头敲击一次，进度仍按三拍推进，MIDI 保存完整的三拍事件对。从延续区间中途定位或恢复播放时，播放器会跳过已经敲过的打击音。

#### MIDI 文件与设置边界

[midi-export.ts](https://github.com/madderscientist/jpFun/blob/HEAD/apps/playground/midi-export.ts) 使用同一事件计划，按需加载远程 midi.js，导出 format 1 的 Standard MIDI File，固定为 480 PPQ：

- conductor 轨保存 Tempo、拍号和曲末时长标记，因此尾部休止不会丢失；
- 含旋律音的原声部各有一个 `MTrk`，保存旋律音符、Program Change 和音量 CC7；旋律通道在每个 port 中避开 channel 10，超过 15 个旋律通道时沿用 MIDI Port 元事件扩展；
- 按需新增一条打击 `MTrk`，NoteOn/NoteOff 都按 `noteId` 路由到 channel 10。它只是导出文件的轨道，不会增加 `PlaybackPlan.tracks` 或播放页的声部数量。

多个原声部的 `X` 共用 MIDI channel 10，不能分别向这个共享通道写不同的 CC7。导出器将鼓通道的 CC7 固定为 `127`，再按各原声部音量缩放打击力度；音量为零时整对省略 NoteOn/NoteOff，不产生空鼓轨。`MTrk` 是文件中的轨道块，MIDI channel 是事件中的通道编号，两者独立分配。

| 设置 | 浏览器播放 | MIDI 导出 |
| --- | --- | --- |
| 按谱面 / 乐器覆盖 | 普通音使用谱面 program，或整声部覆盖；`X` 除外 | 同样决定旋律 Program Change；打击轨不写 program |
| 声部音量 | 修改原声部输出增益 | 旋律写 CC7；打击音缩放 velocity |
| Mute / Solo | 决定各声部是否听得到 | 忽略，不因静音或独奏筛除音符 |
| 速度倍率 | 缩放播放时间，`X` 的短包络参数不变 | 按 `tempoMap` 和记谱时值导出 |
| 移调 | 只改变旋律音高 | 忽略，保留计划中的音符键号 |

导出器将音符、拍号、速度边界和曲末位置统一四舍五入到整数 tick。每个音至少保留 1 tick。极短音的起音若落在曲末，就提前 1 tick 起音。全曲时长为正且不足 1 tick 时按 1 tick 导出。

导出器按 `tempoMap` 分段，变速段每 QN 取 16 步，单段最多 1,024 步。每步查询两端的累计秒数，用时间差算出等耗时恒速。落到同一 tick 的边界只取样一次。

SMF 每个 Tempo 用三字节编码每个四分音符的微秒数。导出器逐步检查舍入后的值是否在 `1..16,777,215`，即使两个端点速度都能表示，段内速度越界仍会报错。拍号分母须为 2 的幂，分子须在 `1..255`。音符键号和力度由适配器整数化并限制到设备可接受的范围。

MIDI/MusicXML 导入器仍跳过鼓通道，导出的 `X` 再导入后会丢失。tinySynth 与 midi.js 均从 `https://madderscientist.github.io/noteDigger/lib/` 按需加载，网络失败只影响对应的播放或 MIDI 操作。

### 预览、定位与打印

#### 预览渲染

将 `score.compiled.layout` 传给 `renderLayoutPagesToSvg`，每页得到一个 SVG 字符串。缩放时只需修改根元素的 CSS 尺寸。使用 `renderLayoutPagesToCanvas(layout, contexts)` 时，函数内部按页执行 `translate(-bounds.x, -bounds.y)`，宿主负责每页的 2D 上下文、尺寸、缩放和 `devicePixelRatio`。

playground 使用「全量布局与指令缓存、按需创建绘图表面」：`paintLayoutPages` 一次将全曲绘制指令路由到各页 `RecordingPainter`，保留跨页元素和绘制层级；页面进入视口后，再重放到 `SvgPainter` 或 `CanvasPainter`。这减少 SVG 序列化、DOM 和 Canvas 像素缓冲开销，不减少全曲解析、布局和指令生成。

页面生命周期由 `preview-pages.ts` 统一管理：所有页保留尺寸占位，`IntersectionObserver` 以滚动容器为根、上下各预留 600px 缓冲区，绘制更新合并到一个 animation frame。离屏表面移除，Canvas 同时缩至 1 × 1 释放像素缓冲，指令缓存保留；源码和播放定位可临时绘制目标页，再由观察器接管。

要让 Webview 预览与扩展主进程中的诊断共用编译结果，可以在主进程生成 SVG，通过 `postMessage` 传递文档版本、SVG 字符串和定位区间。含类实例、Map 和方法的 `CompileScoreResult` 留在创建它的进程里。

#### 分页与缩放

Playground 将 `layout.pages[i].bounds` 展示为独立纸张，纵向排列，页间距固定。默认适应宽度，容器或页面宽度变化时重算倍率。手动选择倍率或使用 Ctrl 加滚轮后退出适宽模式。菜单提供 50%～200% 的常用倍率，内部限制为 25%～300%。

缩放时保存指针所在页面及页内归一化坐标，更新所有占位尺寸后再恢复滚动位置。这样固定页间距就不会被计入缩放比例。SVG 更新已挂载页面的 CSS 尺寸，Canvas 根据最终缩放和像素比重绘附近页面。编译中断时清空当前结果，防止缩放时显示过期页面。

#### 源码与谱面定位

在 `@jpfun/editor-tools/navigation` 中，所有命中函数都使用全局布局坐标。以横坐标为例，取当前页绘图表面的内容框 `rect` 和 `layout.pages[pageIndex].bounds`，计算 `x = bounds.x + (clientX - rect.left) * bounds.w / rect.width`，纵坐标同理。

源码与谱面共用一份不依赖渲染后端的映射：可见 Temporal 使用 `ast.sourceSpan` 和 `getLayoutBounds(host, true)`，最终 `PlacedAttachment` 使用 `regions` 和 `region.sourceSpan ?? attachment.sourceSpan`。

除顶层 `layout.hosts` 外，前端还遍历 `lowering.astToTemporal`，经 `layout.hostOf` 取得折叠成员的本轮主体，因此 grace/up 内部音符与各层复合体均可分别命中。`regions` 来自最终 attachment geometry，不包含试测轮的几何结果。自动 beam 的 span 取首末端点及其生效 div 作用域的并集。

函数包装只有在以下条件全部满足时，才会并入对象范围：仅有一个可见后代，且父 AST 本身既没有可见 Temporal，也没有独立 attachment。因此，`1/` 的音符和减时线都对应完整的 `1/`；grace 操作符不会覆盖内部音符各自的 span；`@box` 仍通过自身 attachment 定位。

反向定位时，`sourceTargetAt` 按偏移查找目标。Playground 在点击源码或标签跳转时移动预览，点击空白、注释或没有可见输出的声明时清除强调。只更新预览容器的 `scrollLeft` 和 `scrollTop`，目标中心显示双层波纹。文档变化后，等本次编译完成再恢复映射。

- 源码标签激活时，第一次 click 将光标放到 span 起点；500ms 内同一位置的第二次 click 选中完整 span。第二次点击的选区处理在 document 捕获层完成，因此即使布局变化使点击落在其他 DOM 元素上，也能保留原 range。
- 交互标签激活时，`scoreObjectAt(score.structure.items, x, y, tolerance)` 返回可编辑的对象，按住 Shift 可以扩展连续选区。
- 播放标签激活时，用 `playbackTimeAt` 取得记谱位置并跳转，反向用 `playbackRegionAt` 查找游标矩形。

Playground 把 6 个 CSS 像素的容差换算成布局单位。命中时先比较区域面积，再比较距离和源码范围长度，使细连梁、连音线也能被选中。[点击处理](https://github.com/madderscientist/jpFun/blob/HEAD/apps/playground/preview.ts)

#### 打印与图片导出

导出前先检查文档版本。Playground 复用启动导出时的完整分页指令缓存，后续编辑不会混入这批页面。SVG 按页序列化，PNG/JPEG 在独立 Canvas 上按导出 PPI 重放并编码，预览缩放和屏幕像素比只影响显示。

打印时，把全部页面重放为白底 SVG，组装独立打印树。动态 `@page size` 与布局纸张尺寸一致，打印媒体中隐藏工作台，每个 SVG 后强制分页。打印结束后清空临时节点和样式。若重新编译失败，打印树保持为空。

### 当前限制

Playground 目前提供同组标签重命名，引用列表仍需宿主根据 `labelSymbolAt` 的结果呈现。语法着色基于词元，标记未知函数、未绑定标签还需要检查语义结果。回车格式化只处理上一行，全文格式化和代码折叠需要另行实现。

每次文档变更都会重新扫描全文。若要实现增量解析，需要处理 `span` 的绝对偏移，以及关系型语法糖在构造 AST 时对节点范围的扩展。文档变更到下一次编译成功之间，词法层的函数说明仍可用，去糖悬浮等待新 AST。

---
title: 源码解析
description: 从源码到 AST 的解析流程、参数绑定，以及前向消费和后向解析的语法糖实现。
sidebar:
  order: 3
---

解析器负责识别源码结构、按函数声明读取参数，并将显式调用和语法糖构造成 AST（语法树）。实现入口是 [ParserContext](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/parser/parserContext.ts)；编辑器的语法分析也复用其中的结构识别过程。

## 从文本到 AST 的处理流程

解析使用 `ParserContext`，通过 `parse()` 方法将源码解析为 AST，分两轮工作：`parseGrammar()` 划分当前层的语法结构，`makeNodes()` 按顺序构建 AST。内容参数和大括号通过子上下文递归解析。

```mermaid
flowchart TB
  Source["源码"] --> Preprocess["preprocessSource：等长预处理"]
  Preprocess --> Grammar["parseGrammar：基础语法与 deSugarAtom"]
  Grammar --> Nodes["GrammarNode 与字符位置"]
  Nodes --> Make["makeNodes"]
  Make --> Call["parseCallNode：参数解析与节点构造"]
  Make --> Relation["sugar.relation：组合或修饰节点"]
  Make -->|大括号| Child["子 ParserContext"]
  Call -->|content 参数| Child
  Child --> Grammar
  Call --> AST["AST"]
  Relation --> AST
```

1. **预处理**：等长屏蔽注释、处理续行，并将字符串外的 CRLF 转成 ` \n`。
2. **识别结构（第一阶段）**：`parseGrammar` 只认识 jpFun 的几个核心语法：`@func(...)` 表示函数调用、`@label` 表示打标签、`{...}` 表示内容块，完成当前层级的识别，分为一块一块。对于不认识的文本，尝试注册的语法糖识别，并记录为语法糖块。最终结果为 `(GrammarNode | number)[]`，其中数字保存剩余字符的源码位置，包括用于划分内容的换行。
3. **构建节点（第二阶段）**：`makeNodes` 将识别到的分块依次构造成 AST 节点，包括：依次构造调用、递归解析内容块、绑定标签、处理语法糖关系，并把剩余字符合并成 `ASTTextNode`。

> 之所以分为两个阶段，是为了覆盖语法糖的复杂性：有的语法糖是对前后节点处理的，因此需要先识别结构，再在构建节点阶段处理语法糖关系。详见后文。

## 函数声明与参数绑定

函数类或值函数会被注册到引擎中供解析器和编辑器使用。每个函数节点都是 `ASTFunctionNode` 的派生类实例，保存一次具体调用的信息。

函数类的静态 `def` 定义调用名、参数类型和默认值。以 [DivNode](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/div/index.ts) 为例：

```ts
static override def: FunctionDef = {
    name: ["div", "/"],
    description: "减时线",
    details: "@div(1, 2) 等价于 1//",
    args: [
        {
            type: "content" as const,
            default: null
        },
        {
            name: "n",
            type: "number" as const,
            default: 1
        },
        {
            name: "autobeam",
            type: "boolean" as const,
            default: true
        },
    ],
};
```

`name` 注册主名和别名，`@div(...)` 与 `@/(...)` 因而对应同一个类。`args` 按声明顺序列出固定参数：

| 声明 | 绑定方式 |
| --- | --- |
| 省略 `name` | 按位置传入 |
| 指定 `name` | 按位置或名称传入 |
| 指定 `name` 和 `namedOnly: true` | 仅按名称传入 |

`default` 决定参数的必填性与默认值：`null` 表示**必填**（缺参抛 `E_MISSING_REQUIRED_ARG`），`undefined` 或省略表示**选填**（无静态默认值，省略时传入 `undefined` 由函数动态决定，适用于 `label` / `content` 等无字面量零值的参数），其余值为静态默认值。调用中具名空值（`arg=`）在 `resolveArgs` 记为 `undefined`，使 `argValues` 跳过 `@set` 直接回落到 `default`；`@set` 中对系统选项和函数参数写空右值（如 `@set(note.color=)`、`@set(fontsize=)`）时，由 `setVariable(name, undefined)` 恢复系统默认或删除函数参数的局部覆盖，自定义变量留空仍报 `W_SET_INVALID_VALUE`。

**AST 解析、语法着色和编辑器提示都使用这份类型信息。** 更多信息，请参看 [源码](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/ASTtypes.ts) 类型定义处的注释。

`def` 统一标注为 `FunctionDef`，继承内置函数的子类才能覆盖它。内置函数类直接导出，并用 `DivNode satisfies ASTFunctionClass;` 校验构造契约：下游写 `node instanceof DivNode` 即可收窄并读取 `n` 等字段，不必先比较 `callName` 再强转。

### 参数类型解析

由于函数定义已经规定了每个参数的类型，解析实参时会**带上有色眼镜**——先用既定类型的字面量规则去读实参；如果读不出（或属于 `any` / `function`），就退回当作表达式自底向上求值（表达式的结果类型完全由操作数和运算决定，不受目标参数限制），再核对算出的类型是否符合参数声明，相当于**隧道两头开工，看看能不能接上**。

这两条路径的分流都在 `parseArgWithType` 中（`raw` 在 `resolveArgs` 直接原样保留，不进入 `parseArgWithType`）：

| `paramType` | 策略 | 不进表达式（直接返回） | 进入 `evalArg → evalExpr` 的条件 |
| --- | --- | --- | --- |
| `number` | 试错回落 | `Number.isFinite(Number(text))`（如 `2`、`-0.5`） | 不是合法有限数字字面量（如 `@count`、`1 + 2`、`@fact(5)`、错写 `abc`） |
| `boolean` | 试错回落 | 严格小写 `true` / `false` | 除此之外一切（如 `!@c`、`@k < 2`、错写 `1`） |
| `length` | 试错回落 | `parseLength(text)` 成功（有限数字 + 可选 `px` / `em`，如 `80`、`2em`） | 不是长度字面量（如 `@fontsize * 2`、`@gap + 4px`、错写 `10pt`） |
| `string` | 白名单触发 | 其余一律按普通文字走 `parseText`（如 `red`、`#f00`、`a+b`、孤立 `"`、单独未定义变量 `@foo` 与裸内置名 `@note`） | 仅两种情况：<br/>1. 以成对 `"` 开头且闭合引号后还有内容（如 `"第" + @count`）；<br/>2. 以 `@标识符` 开头，且后面还有内容 **或** 该变量已定义（如 `@s`、`@s + "x"`、`@f()`） |
| `any` / `function` | 总是求值 | 无字面量快路径 | 一律进入；`any` 不查出口类型 |
| `content` | 永不求值 | 直接 `expandContent` 展开为节点（只有节点函数声明 `content` 参数，不产生内容值） | 永不进入 |
| `label` | 查表 | 按 `labelCutoff` 在 `labelableNodes` 匹配整段文本；找不到时严格模式抛 `E_UNKNOWN_LABEL`，非严格模式记录 `W_UNKNOWN_LABEL`（必填或额外标签参数丢弃该调用节点，选填标签参数退回 `undefined`） | 永不进入 |
| `raw` | 原样透传 | `resolveArgs` 直接保留 `CallArgumentInfo`（如 `@set` 与额外命名歌词） | 永不进入 |

### 一次调用如何变成节点

以 `@div({1}, n=2.8)` 为例：

1. 第一阶段被识别到是函数调用，`readCall` 提取函数名和参数区间：
```ts
// 节选自 packages/jpfun/src/parser/grammarType.ts
interface CallInfo {
    /** 调用名（不包含 `@` 前缀），例如 `note`、`set` */
    name: string;
    /** 整个调用表达式在源码中的范围 */
    span: SourceSpan;
    /** 调用名在源码中的范围，包含 `@` 前缀 */
    nameSpan: SourceSpan;
    /** 左括号 `(` 在源码中的范围 */
    openParenSpan: SourceSpan;
    /** 右括号 `)` 在源码中的范围；调用未闭合时不存在 */
    closeParenSpan?: SourceSpan;
    /** 按源码顺序排列的调用参数 */
    args: CallArgumentInfo[];
}
```
2. 第二阶段进行具体调用：`parseCallNode` 转交 `invoke(this, callNode, true)` 命中 `DivNode`，由 `resolveArgs` 按槽位去重、匹配声明并逐个解析实参（多余的位置参数和未知的命名参数在这里给出警告）：
   - 第 0 个参数声明为 `content`，因此会新建一个子 `ParserContext`，对参数区间 `{1}` **调用 `ParserContext.parse()`**，把解析结果作为参数值（语法树在此长出子树）；
   - 命名参数 `n=2.8` 声明为 `number`，直接解析为数字 `2.8`。
3. 解析器将这一轮得到的 `FunctionArgs` 映射 `{ 0 → ASTBraceNode, "n" → 2.8 }`、调用区间、上下文和可选原始 `CallInfo` 交给 `DivNode` 构造函数。
4. 构造函数用 `getArgValue(args, ctx)` 取齐参数，把递归解析出来的 `ASTBraceNode`（内含 `NoteNode`）保存为自己的子节点并设置 `parent`，同时固定上下文信息、完成自身校验（此例将 `n` 修正为 `2` 并记录 `W_DIV_INVALID_N`）。`getArgValue` 按声明顺序返回值，优先级为：**显式命名值 → 显式位置值 → 作用域中的 `函数主名.参数名` → 声明的默认值**。

## 作用域、变量与表达式求值

### 子上下文与作用域

每一个上下文 `ParserContext` 只负责解析自己这一层。`{...}` 划分的内容块（包括函数参数里要传递的 `{...}`）是语法树的分叉点，树形结构每颗子树对应一个子上下文，从父上下文继承变量和设置。

子上下文复制变量表、增加 `scopeDepth`，并独立保存自己层级的语法节点；函数注册表、诊断和标签候选表由父子上下文共享。这样，局部设置沿嵌套作用域继承，标签和诊断则在整个文档中收集。

注意，`ParserContext` 只负责语法树的某一层，树形结构的形成依赖这个上下文的使用者，比如 `DivNode` 构造函数会把子上下文解析出的节点挂到自身的子节点列表。

### 变量与内容值

系统选项、`函数主名.参数名` 预设与自定义变量共用 `ParserContext.variables` 一张表，随子上下文浅拷贝继承。`ASTtypes.ts` 的 `resolveSetting` 负责把 `函数.参数` 的别名归一为主名，供 `@set` 写入与 `getVariable` 读取共用；`fontsize` 内部以 px 数值存储，读取时还原为长度值。表达式读取 `@名字` 时若 `getVariable` 未命中，会回落查 `ctx.functions`，使内置函数也能作为一等值传递。

**值域与参数契约的分界**：表达式与变量的值域（`ValueMap`、`Value`、`ContentValue`、`Callable`、`isContentValue`）集中在 `evalExpr.ts`；`ASTtypes.ts` 只保留 AST 与函数参数契约（`ParamValueMap extends Omit<ValueMap, "content">`，重新定义 `content`，另加 `label`、`any`、`raw`），并转导出值类型。节点函数构造器收到的 `FunctionArgs` 为 `Map<string | number, paramValue | undefined>`（`content` 槽位已展开为 `ASTNodeBase`）。

**惰性内容值**：`ContentValue = { kind: "content", start, end, params? }` 只保存源码区间，不提前构造 AST 节点；每次放置时经 `expandContent` 在新子上下文中重新解析，因而产出全新节点并动态继承展开处的设置与变量（乐谱中展开包成 `ASTBraceNode`，节点函数的 `content` 槽位在单节点时解包）。

为了解决函数形参的生命周期，`ParserContext.params` 维护当前及外层调用的形参名列表（由 `enter(span, params)` 写入）：`ctx.quote` 打包内容值时拍下这些形参的值存入 `params`（经变量调用内置节点函数时也会把此刻选中的节点类一并锁进 `params`），展开时再注入子上下文。由此形成**形参按调用处固化、其余变量与设置按展开处动态查找**的混合作用域。

### 表达式求值与错误恢复

求值全部收口在 `evalExpr.ts`（值域、`evalExpr`、`getVariable`、`evalArg`、`invoke`）。`ParserContext` 只通过两个窄入口接入：非字面量参数走 `evalArg`，乐谱中的函数调用经 `parseCallNode` 走 `invoke(this, callNode, true)`。

**统一的错误恢复（`skipArg`）**：`evalArg` 求值/类型校验失败与 `expandContent` 展开失败共用同一套恢复边界——非严格模式下，可选参数记录诊断、回滚本次登记的 `labelableNodes` 并跳过该参数（退回默认值）；必填参数、严格模式、预算与栈耗尽错误一律直接抛出，防止被下游缺参错误掩盖真因。

**语法糖文字隔离**：正文 `"…"`、`L:` 歌词与 `N(…):` 等简写中的名称不经 `parseArgWithType`，直接调用 `parseText` 解码，永不触发求值；显式 `@voice(...)` 的位置歌词走常规 `extraArgs: "string"`，命名歌词由 `VoiceNode` 将 `raw` 实参按字符串求值。

### 函数值与调用

所有可调用对象统一实现 `Callable { evaluate(ctx, call): Value; span?: SourceSpan }`，由 `typeof value?.evaluate === "function"` 判别，使内置函数与用户函数在求值层完全同构：

- **内置函数（`BuiltinFunction extends Callable`）** 包括节点函数类与值函数（`@fun`、`@if`），二者同表登记，共用 `def` 与 `evaluate`。`ASTFunctionNode` 默认提供 `static evaluate`（返回调用原文的惰性 `ContentValue`）和 `static parse`（构造节点）。`parse` 对显式调用执行 `resolveArgs(def, call)`，对 `typed: true` 的调用直接使用语法糖提供的 `FunctionArgs`。
- **用户函数（`@fun`）**：在 `fun/index.ts` 内部直接构造闭包 `Callable`，`evalExpr.ts` 不感知其内部结构。调用时在其 `evaluate` 内完成 `resolveArgs` 匹配、`argValues` 取值与 `enter(span, bound)` 建子上下文求值，函数体得到的内容值自动拍下本次形参快照。

乐谱和表达式中的显式调用共用 `invoke`，先查函数注册表，未命中时再查同名变量。

| 调用位置 | 入口 | 节点函数（含变量传入） | 其他（值函数 / 用户函数 / 内容变量） |
| --- | --- | --- | --- |
| 乐谱 | `parseCallNode` → `invoke(..., true)` | `target.parse` 直接构造节点，不绕道内容值 | 求值后内容经 `expandContent` 展开，非内容值发出 `W_UNUSED_VALUE` 并返回透明占位 `ASTFunctionNode` |
| 表达式 | `evalExpr` → `invoke(..., false)` | 返回调用原文的惰性 `ContentValue` | 直接返回 `Value` |

**执行预算**：所有用户函数调用与内容值展开都经过 `enter`，计入根上下文共享的总步数（上限 10 万），拦住“宽而不深”的爆炸式计算；节点函数的 `content` 参数与 `{…}` 一样是普通乐谱，不计步数，也不因深度报错；但所有嵌套共用同一个调用栈，深层乐谱中的元编程可用深度相应减少。

**嵌套深度**：不设固定上限，只受宿主调用栈限制——所有递归都是真实的 JS 递归，无限递归必然耗尽调用栈。栈耗尽（V8/JavaScriptCore 的 `RangeError`、SpiderMonkey 的 `InternalError`，由 `isStackOverflow` 识别）时，由仍有余量的最内层边界转为 `E_EXPANSION_TOO_DEEP`：乐谱嵌套在 `ParserContext.parse`，表达式嵌套在 `evalArg`，AST 建成后的固化与排版在 `pipeline.ts` 兜底，编辑器的 `collectSyntax` 保留已收集的 token。与预算错误一样不可降级，直接终止编译。

解析阶段保存节点结构和参数值，后续的 Lowering、布局与绘制分别处理时间关系和视觉结果。

## 语法糖解析

语法糖直接参与两轮解析，通常生成与显式调用相同的 AST 结构（括号连音线生成两个 `TieMarkNode`，在 Lowering 时配对），`sourceSpan` 指向原来的简写。处理范围由当前内容层级决定，例如 `@div(1/, 2)` 中的 `1/` 在第一个参数的子上下文中解析。

### 函数注册与两轮钩子

函数类通过静态钩子 `deSugarAtom` 参与解析。`registerFunctions()` 注册函数名及别名，`getDeSugarFns()` 按函数去重并收集钩子。需要第二轮处理的语法糖，由 `deSugarAtom` 在产出的 `GrammarSugarNode` 上挂 `relation` 回调：

| 入口 | 调用阶段 | 可用信息 | 返回值 |
| --- | --- | --- | --- |
| `deSugarAtom(source, start, end, depth)` | `parseGrammar` 扫描当前位置时 | 源码、扫描区间、作用域深度 | `{ node, next }`；`next` 是下一个字符位置 |
| `GrammarSugarNode.relation(ctx, nodes, at)` | `makeNodes` 遇到该 sugar 节点时 | 解析上下文、当前层中间节点序列、已构造的 AST | 下一个待处理的节点下标；`null` 表示放弃，标记保留为文本 |

`deSugarAtom` 按注册顺序尝试，采用第一个匹配结果；`relation` 由引擎直接调用，不再逐个尝试。第一轮的 `next` 是**源码字符位置**，第二轮返回的是**中间节点下标**。要改写内置语法糖，可把自定义类注册在默认函数之前，让它的 `deSugarAtom` 先匹配。

两轮之间通过 `GrammarSugarNode` 传递标记、数据、源码区间和 `relation`。第二轮同时持有 `ctx.nodes`（已构造的 AST）与 `nodes`（当前层的中间节点），因此可以处理标记两侧的内容。节点定义见 [grammarType.ts](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/parser/grammarType.ts)。

正文双引号由 `TextNode.deSugarAtom` 标记范围。第二轮的 `relation` 调用 `parseText` 解码并记录转义诊断，再将字符串作为位置参数 `0`，通过 `parseCallNode` 调用注册的 `text`。

**替换内置函数时保留原主名、别名、语法糖钩子和参数约定。** 新名字可以追加为别名。下面的 `MyText` 继承双引号钩子，`"进入"`、`@text(进入)`、`@mytext(进入)` 和谱头裸值 `H.title: 进入` 都由它的 `parse` 处理。

```ts
import { compileScore, defaultFunctions, TextNode } from "jpfun";

class MyText extends TextNode {
    static override def = { ...TextNode.def, name: ["text", "mytext"] };
}
const functions = defaultFunctions.map(fn => fn === TextNode ? MyText : fn);
compileScore('"进入" @text(进入) @mytext(进入)', { functions });
```

把 `text` 放在首位，节点的 `callName`、展开简写写出的函数名和宿主传入的 `variables["text.size"]` 都沿用原主名。

### 原子解析：`1`

音符钩子仅凭字符就能确定参数，直接返回 `kind: "call"`、`typed: true` 的调用节点。第二轮的 `parseCallNode` 只在注册表中查找 `note`，将调用交给它的 `parse`。替换音符实现时，插件需要接受简写提供的参数名和类型。

自定义函数表需要配齐语法糖调用的节点函数。例如 `H.tempo: 94` 依赖注册的 `tempo`。目标未注册或缺少 `parse` 时，`invoke` 会抛出带目标函数名的 `TypeError`。

### 前向消费：`1/`

这里的“前方”指源码中标记左侧、已经构造的节点。[DivNode](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/div/index.ts) 的处理分两步：

1. `deSugarAtom` 统计连续 `/` 的数量，将层数写入 `GrammarSugarNode.data`。
2. `relation` 通过 `ctx.findLastOperandIndex()` 定位前一个内容节点（若末尾带有标签，会将被标注节点连同标签原位打包为 `ASTBraceNode`），再将它包装成 div；目标已经是 div 时，直接累加层数并扩展 `sourceSpan.end`。

结果是 div 包含 note，包装节点的 `sourceSpan` 覆盖音符和减时标记。`relation` 更新 `ctx.nodes` 后，返回标记之后的节点下标。

### 后向解析：`1 ^ 3/`

`^` 同时需要左右两侧的 AST。[UpNode](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/up/index.ts) 的处理顺序是：

1. 第一轮识别 `^`，生成关系标记。
2. 第二轮用 `ctx.takeLeftOperand()` 摘出左操作数（若带标签则一并打包）。
3. 调用 `ctx.deferRightOperand(combine)` 登记合成函数，然后 `relation` 返回标记之后的下标，让 `makeNodes` 继续扫描。
4. 当前层解析完后，`makeNodes` 由内向外处理挂起的合成：取剩余序列的首个非文本节点作为右操作数（此例中 `3/` 已经组合成完整的 div 节点），交给 `combine`，再把结果连同余下的 AST 接回左侧节点之后。没有右操作数时 `combine` 收到 `undefined`，由函数自己报错。

挂起合成默认右结合：`1 ^ 3 ^ 5` 先合成 `3 ^ 5`，`1 < 2 < 3` 即 `1 < {2 < 3}`。`^`、`_`、`&` 同种连写会展平成同一个容器，结合方向不影响结果；不同算符混写按右结合，如 `1 ^ 3 & 5` 即 `1 ^ {3 & 5}`。需要左结合的 `>` 在两处传入同一个 `chain` 标记，即 `takeLeftOperand(chain)` 与 `deferRightOperand(combine, chain)`：读到下一个同 chain 的中缀时，若末尾操作数恰是上一帧唯一的右操作数，`takeLeftOperand` 先合成上一帧，再把结果作为左操作数返回，于是 `1 > 2 > 3` 得到 `{1 > 2} > 3`。不同 chain 混写仍向右结合，如 `1 > 2 < 3` 即 `1 > {2 < 3}`。提前合成的结果不经过节点序列，所以用 chain 的 `combine` 不应有登记标签候选之类的副作用。这样，同层平放的中缀标记不会让扫描递归解析整个后缀。

### 有界消费：`N: 1 2 3`

有明确终止条件的简写可以先划定区间，再解析内容。[VoiceNode](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/voice/voice.ts) 的第一轮记录 `N:` 起点和名称；第二轮扫描到当前层的换行、下一条声部声明或序列末尾，截取这段中间节点，交给子上下文的 `makeNodes`，最后构造 voice。

这几种方式分别适合：参数由文本直接确定、修饰前方节点、组合后方节点，以及收集有边界的内容。

## 编辑器语法视图

`analyzeScoreSyntax(source)` 通过 [syntax.ts](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/parser/syntax.ts) 的 `collectSyntax` 产出编辑器所需的结构：

```ts
interface SyntaxAnalysis {
    tokens: SyntaxToken[];   // 着色区间
    calls: CallInfo[];       // 调用与参数边界，供补全定位
}
```

它与 `compileScore(source)` 共用 `parseGrammar`：前者作为观察者在扫描时收集调用和着色区间，不构造 AST；后者通过 `makeNodes` 构造 AST，再继续 Lowering 和布局。`ParserContext` 只负责识别与构造 AST，不持有语法视图。观察者在每个节点识别后、校验前收到该节点；返回 `true` 表示接管该节点，其语法错误只记录诊断并继续扫描，例如 `@div(1, n=` 可以提供已有的函数名和参数边界。不传观察者或返回 `false` 时照常抛出。

### token 与调用区间

观察者将识别出的结构映射为编辑器 token，内容参数和大括号通过子上下文递归收集：

| 来源 | 产出 |
| --- | --- |
| `readCall` 的 `CallInfo` | `function`、`punctuation`、`property` 和按类型分类的参数值 |
| `readLabel` | `label` |
| 大括号节点 | `punctuation` |
| 语法糖节点与 typed 调用 | `operator`，或节点声明的 `syntaxKind` |

参数值使用声明类型着色，动态参数通过 `Number()`、`parseLength()` 等判断字面量类型。语法糖可设置 `GrammarNodeBase.syntaxKind`，例如普通音符使用 `atom`，关系标记使用默认的 `operator`；给出多段 token 时须按源码顺序、互不重叠，且落在 `deSugarAtom` 本次消费的 `[start, next)` 内。

`CallInfo` 保存调用名、括号和各参数的 `span`、`nameSpan`、`equalsSpan`、`commaSpan`、`valueSpan`。正在输入的调用允许 `closeParenSpan` 缺失。

节点按源码顺序发出、子区间就地递归，所有层级写入同一份结果，因此 tokens 天然按起点升序且互不重叠，calls 按起点严格递增，不需要排序。注释在预处理阶段已被掩码，`ParserContext` 看不到；`collectSyntax` 最后把 `preprocessSource` 的 `commentSpans` 线性归并为 `comment` token，跨越注释的 token（如未加引号的歌词行）在注释处切开。结果供高亮、补全和参数提示使用；具体接入见[编辑器](../editor/)。

### 解析结果的生命周期

每次 AST 解析和语法分析各自创建上下文与中间节点。`collectSyntax` 直接引用识别阶段的 span，语法糖构建 AST 时则会调整节点范围；分别调用 `compileScore` 和 `analyzeScoreSyntax`，即可让两类结果各自持有对应的源码区间。

## 总结：完整解析与求值流

把乐谱扫描、语法糖去糖、参数绑定、表达式求值与内容展开拼在一起，整个解析器的完整数据流如下：

```mermaid
flowchart TD
    Start(["parse(start, end)"]) --> G["parseGrammar<br/>扫描 call / brace / label / sugar / 字符"]
    G --> M["makeNodes<br/>逐节点构造 AST"]

    M -->|"brace {…}"| Brace["new ParserContext(this).parse<br/>→ ASTBraceNode"]
    M -->|"label @a"| Label["绑定到 labelableNodes.at(-1)<br/>→ ASTLabelNode"]
    M -->|"sugar"| Sugar["node.relation(ctx, …)<br/>组装 AST 或生成函数调用"]
    M -->|"call"| PCN["parseCallNode → invoke(ctx, call, inScore=true)<br/>查 ctx.functions，显式调用可回落到 getVariable"]
    Sugar -->|"引号文本等生成的 typed 调用"| PCN

    subgraph ScoreBoundary ["乐谱落地边界（仅此处将内容实例化为 ASTNodeBase）"]
        PCN -->|"命中节点函数 target.parse"| NParse["ASTFunctionNode.parse"]
        NParse -->|"call.typed"| NewNode["new Ctor(span, args, ctx, null)"]
        NParse -->|"普通调用"| RArgsN["resolveArgs(def, call)<br/>① 按槽位去重保胜出序 → ② 锁定 labelCutoff 求值与展开"]
        RArgsN -->|"传可选 call?: CallInfo"| NewNode

        PCN -->|"显式调用值函数、用户函数或内容变量"| EvalS["target.evaluate(ctx, call) 或取 ContentValue"]
        PCN -->|"显式调用的目标缺失或不可调用"| Unused["诊断 → 占位 ASTFunctionNode"]
        EvalS -->|"得到 ContentValue"| ExpScore["expandContent(val, span, true, unwrap=false)<br/>→ ASTBraceNode"]
        EvalS -->|"其他值（W_UNUSED_VALUE）"| Unused
    end

    Expand["expandContent → sub.parse<br/>内容值：enter 计入预算并注入 params<br/>参数原文：普通子上下文，同 {…}"]
    ExpScore -.->|"unwrap=false"| Expand
    Expand -.->|"递归进入子上下文"| Start

    subgraph ValueLayer ["参数解析层（“有色眼镜”字面量快路径）"]
        RArgsN -->|"raw"| RawArg["原样保留 CallArgumentInfo"]
        RArgsN -->|"其他类型"| PAT["parseArgWithType(span, type)"]
        PAT -->|"number / boolean / length / string 字面量<br/>（裸内置名如 @text(@note) 保留原文）"| LitVal["直接返回基础值"]
        PAT -->|"label"| FindLbl["按 labelCutoff 查 labelableNodes → ASTFunctionNode"]
        PAT -->|"非字面量 / any / function"| EArg["evalArg → evalExpr<br/>出口校验 typeOf(val) === type"]
    end
    PAT -.->|"content 原文<br/>unwrap=true"| Expand

    subgraph ExprLayer ["表达式求值（evalExpr，产出纯 Value）"]
        EArg --> Bin["binary → unary → primary<br/>数值 / 长度 / 布尔 / 字符串拼接，含短路"]
        Bin -->|"数字 / 长度 / 布尔 / 字符串"| PrimVal["基础值"]
        Bin -->|"{…}"| QuoteB["ctx.quote → ContentValue"]
        Bin -->|"@名字"| GetVar["getVariable ?? ctx.functions<br/>（支持内置函数作一等值）"]
        Bin -->|"@名字(…)"| InvE["invoke(ctx, call, inScore=false)"]

        InvE -->|"Callable（内置或 @fun 用户函数）"| CallEval["target.evaluate(ctx, call)<br/>• 节点函数：quote 并在经变量调用时锁定目标类<br/>• @if：惰性 evalExpr 命中分支<br/>• @fun：返回闭包 Callable（内含 resolveArgs + enter）"]
        InvE -->|"内容变量 ContentValue"| RetCV["resolveArgs 检多参 → 返回 ContentValue"]
    end
```

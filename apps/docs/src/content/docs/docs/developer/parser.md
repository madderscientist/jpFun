---
title: 源码解析
description: 从源码到 AST 的解析流程、参数绑定，以及前向消费和后向解析的语法糖实现。
sidebar:
  order: 3
---

解析器负责识别源码结构、按函数声明读取参数，并将显式调用和语法糖构造成 AST。实现入口是 [ParserContext](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/parser/parserContext.ts)；编辑器的语法分析也复用其中的结构识别过程。

## 从文本到 AST 的处理流程

`ParserContext.parse()` 分两轮工作：`parseGrammar()` 划分当前层的语法结构，`makeNodes()` 按顺序构建 AST。内容参数和大括号通过子上下文递归解析。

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

1. **预处理**：等长屏蔽注释、处理续行，并将字符串外的 CRLF 转成 ` \n`。字符串内的 CRLF 保持原样，`lineStarts` 记录原文行首位置，所有 `SourceSpan` 与原文对齐。
2. **识别结构**：`parseGrammar` 用 `readCall`、`readBrace`、`readLabel` 识别调用、内容块和标签，并尝试语法糖钩子。结果为 `(GrammarNode | number)[]`，其中数字保存剩余字符的源码位置，包括用于划分内容的换行。
3. **构建节点**：`makeNodes` 依次构造调用、递归解析内容块、绑定标签、处理语法糖关系，并把剩余字符合并成 `ASTTextNode`。

## 函数声明与参数绑定

函数类的静态 `def` 定义调用名、参数类型和默认值。以 [DivFunction](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/div/index.ts) 为例：

```ts
static override def = {
    name: ["div", "/"],
    allowExtraArgs: false,
    args: [
        { type: "content" as const, default: null },
        { name: "n", type: "number" as const, default: 1 },
        { name: "autobeam", type: "boolean" as const, default: true },
    ],
};
```

`name` 注册主名和别名，`@div(...)` 与 `@/(...)` 因而对应同一个类。`args` 按声明顺序列出固定参数：

| 声明 | 绑定方式 |
| --- | --- |
| 省略 `name` | 按位置传入 |
| 指定 `name` | 按位置或名称传入 |
| 指定 `name` 和 `namedOnly: true` | 仅按名称传入 |

位置编号只计算普通参数，`default: null` 表示必填。`allowExtraArgs` 控制额外参数，`extraArgType` 指定额外位置参数的类型。例如 `@tie(a, b, height=0.5em)` 的端点使用额外位置参数，`height` 使用仅命名参数。

[ASTtypes.ts](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/ASTtypes.ts) 提供共享查询：

- `resolveArgDef(def, name, index)` 按名称或零基位置索引返回参数声明，名称匹配忽略大小写。
- `resolveArgType(def, name, index)` 返回声明类型，额外位置参数按 `extraArgType` 处理。

AST 解析、语法着色和编辑器提示都使用这份类型信息。`content` 参数递归解析，其他参数按对应类型读取；`any` 不检查类型（自定义变量和用户函数的形参）。允许的动态参数以 `CallArgumentInfo` 保留源码区间，交给构造函数处理，例如 `@set` 的设置项。

### 一次调用如何变成节点

以 `@div(1, n=2.8)` 为例：

1. `readCall` 提取函数名和参数区间。
2. `parseCallNode` 查询声明，由 `resolveArgs` 匹配实参并调用 `parseArgWithType`：将 `1` 递归解析为音符节点，将 `2.8` 转为数字。多余的位置参数和未知的命名参数在这里给出警告。
3. 解析器把 `FunctionArgs` 映射 `{ 0 → 音符节点, "n" → 2.8 }`、调用区间和上下文交给构造函数。
4. 构造函数用 `getArgValue(args, ctx)` 取齐固定参数，完成自身校验并设置子节点的 `parent`。此例将 `n` 修正为 `2`，同时记录 `W_DIV_INVALID_N`。

`getArgValue` 按声明顺序返回值，优先级为：**显式命名值 → 显式位置值 → 作用域中的 `函数主名.参数名` → 声明默认值**。仅命名参数跳过位置查找；仅位置参数查询位置值和默认值。取值保留 `0`、`false` 和空字符串，必填项缺失时给出诊断。

### 子上下文与作用域

内容参数和 `{...}` 各自创建子 `ParserContext`。子上下文复制变量表、增加 `scopeDepth`，并独立保存待构建的 AST；函数注册表、诊断和标签候选表由父子上下文共享。这样，局部设置沿嵌套作用域继承，标签和诊断则在整个文档中收集。

子上下文创建时记下标签候选表的当前长度（`labelFloor`），本层的标签只绑定此后登记的承载者，不越过所在层的开头向前绑定。外层的后缀标签使用外层的下限，仍可落到刚结束的内层，如 `{2 3}@m`。按名引用标签不受此限制。`N:`、`H.*:` 等自建子上下文的语法糖同样适用；层活动期间不得删除其下限之前的候选。

`label` 参数按名查找时，只看本次调用开始前已登记的承载者：`resolveArgs` 先记下候选表长度，作为 `labelCutoff` 传给 `parseArgWithType`，从这里向前找最近的同名标签。这样，同一次调用中先解析的内容参数不会影响标签查找；按登记顺序而不按源码位置截断，展开内容变量时也能找到调用处之前的标签。

### 变量

`@set` 把变量写入作用域的 `variables`，系统变量、`函数主名.参数名` 和不带点号的自定义变量共用这张表，作用域规则相同。自定义变量的名字须是标识符（字母、数字、下划线，不以数字开头，`__proto__` 除外），否则记录 `W_SET_INVALID_NAME`；也不能与内置函数或别名相同。`函数.参数` 由 `ASTtypes.ts` 的 `resolveSetting` 解析，`@set` 写入与 `getVariable` 读取共用：别名换成主名，内容和标签参数不能作默认值，不是设置，`@set` 记录 `W_SET_UNKNOWN_TARGET`。

- **存储**：自定义变量以 `any` 类型调用 `parseArgWithType`，直接按表达式求值并存入结果；内容变量存未展开的内容值。
- **读取**：表达式中的 `@名字` 由 `evalExpr.ts` 的 `getVariable` 取值。它也能读取系统变量和 `函数.参数` 的当前值（未设置时取声明的默认值）；`fontsize` 以 px 数值存储，读出时还原为长度。读不到时报 `E_UNDEFINED_NAME`。
- **展开**：内容变量写 `@名字()`，或整段传给 `content` 参数时展开。`expand` 在展开处新建子上下文，重新解析原文，因此每次都得到全新的节点，并使用展开处的设置和变量。对数据变量调用 `@名字()` 记录 `W_NOT_A_FUNCTION`（严格模式下为 `E_NOT_A_FUNCTION`）。

**内容值**是乐谱原文片段的数组 `ContentValue = ContentPart[]`，`typeOf` 凭 `Array.isArray` 判为 `content`。片段来自两处：`{…}` 字面量（不含花括号）和表达式中对节点函数的调用（见下节，整段调用原文）。`+` 只在两侧都是内容值时有定义，结果是片段相连。`expand` 在同一个子上下文中依次解析各片段，节点连续累积，作用域相通，如同原文拼接；结果包成一个位于展开处的 `ASTBraceNode`。失败时与 `parseContent` 一样交给 `skipArg`，后者撤销参数内登记的标签承载者。

片段还记下创建处的形参：`ParserContext.params` 是所在函数调用的形参名（含外层，子上下文继承），`bind` 写入；创建片段时把这些形参的当前值存进 `ContentPart.params`，展开时先代入，解析完该片段再恢复，不影响后续片段。于是形参在调用时就确定了，其他名字和设置仍在展开处查找。

**值与参数值**：`Value`（数、字符串、布尔、长度、内容值、函数值）是表达式的结果，变量、形参、参数默认值和片段记下的形参都是它。`paramValue = Value | ASTNodeBase` 是解析后的参数，多出的节点只来自 `content` 与 `label` 参数，因此只有节点函数会拿到节点。`variables` 仍是 `Record<string, any>`：节点函数按各自设置的类型读取，只在写入的边界（`setVariable`、`bind`）标注 `Value`。

### 参数表达式

求值全部在 `evalExpr.ts` 中：表达式 `evalExpr(ctx, span)`、名字 `getVariable`、调用和用户函数。`ParserContext` 只有两个入口：参数不是字面量时调用 `evalArg`，乐谱中调用的不是节点函数时调用 `callInScore`（见下节）。

`parseArgWithType` 先按参数类型解析字面量，不是字面量时交给 `evalArg` 求值。

| 参数类型 | 何时求值 |
| --- | --- |
| `number` / `boolean` / `length` | 不是该类型的字面量时。因此 `80` 仍是 80px 长度 |
| `string` | 以配对的 `"` 开头且后面还有内容，或以 `@标识符`（可带 `.段`）开头时；单独一个未定义的 `@名字` 和未闭合的引号仍是文字，兼容 `@text(@foo)`。其他写法照旧按字符串解析 |
| `content` | 以 `@标识符`（可带 `.段`）开头且其后不是 `(` 时，如 `@a + @b`；乐谱开头的 `@名字` 只能是没有目标的标签，不会冲突。单独一个未定义的 `@名字`、以调用开头（`@note(1) 2`）和其他写法按乐谱解析 |
| `label` | 不求值，按名查找 |
| `any` | 总是求值，不查类型；内容值不展开 |

`evalArg` 用 `typeOf` 判断结果的类型，必须与参数类型一致，否则为 `E_VALUE_TYPE`；内容参数得到内容值时 `expand`。求值失败时 `evalExpr` 抛出它的诊断。两种失败的处理与 `parseContent` 相同（`skipArg`）：非严格模式下，可选参数记录诊断并忽略该参数；必填参数或 `strict=true` 时直接抛出，因为返回 `null` 只会换来掩盖原因的 `E_MISSING_REQUIRED_ARG`。超出执行预算的诊断总是抛出。调用方（如 `@set`、`@voice`）只在没有具体诊断时（值为空）才补报自己的警告。

语法糖产生的文字（正文 `"…"`、`L:` 歌词、`N(…):` / `L(…):` / `V{…}:` / `V[…]:` 中的名称）永不求值，由函数代码直接调用 `parseText`：去掉成对的引号并解码转义，不读变量。显式 `@voice(...)` 的歌词则是普通的 `string` 额外参数（`extraArgType: "string"`），照常求值。求值得到的歌词与原文不对应，`lyricTokenSpan` 无法逐字定位，每个词元的源码区间都指向整个参数。

表达式中的 `@名(...)` 交给 `invoke`，见下节。

### 函数值与调用

`@fn`、`@if` 是**值函数**：普通对象 `ValueFunction { def, evaluate(ctx, call) }`，不是节点类。`evaluate` 自己解析原始参数并返回值，不构造节点，也不经过 `resolveArgs`。`@fn` 要读形参名的原文，`@if` 只对命中的分支求值，所以都自己处理参数。值函数与节点函数（`ASTFunctionClass`）同表登记，表的成员类型是 `BuiltinFunction`，共用名字查找与 `def`（补全、悬停、文档）。两类以 `"evaluate" in fn` 区分，不依赖具体函数：值函数没有 `deSugarAtom`、`layoutDecorationHandler`，收集语法糖和排版处理器时跳过。

`@fn(body, a, b=1)` 返回 `FunctionValue { body, args, span }`：`body` 是函数体的原文区间；`args` 是形参，类型都是 `any`，没有默认值的为 `null`；`span` 供 `@set` 的 `toString` 输出原文。`typeOf` 把它判为 `function`。默认值在定义时求值。`resolveArgs` 只读参数声明（`ArgsDef`），所以函数值本身就能当定义用，内容变量则传 `{ args: [] }`。

调用用户函数时，`bind`：

1. 在调用处 `resolveArgs(fn, call)`，实参照常求值，多参、未知参给出警告；
2. 用与 `getArgValue` 相同的 `argValues` 按声明取值，缺参报 `E_MISSING_REQUIRED_ARG`；
3. 由 `enter` 新建子上下文，`withParams` 写入形参，并把形参名追加到子上下文的 `params`，函数体在其中 `evalExpr`。函数体中的名字和设置因此都按调用处查找（动态作用域），递归直接按名调用；函数体得到的内容值记下形参。

**调用都有值**，两种语境共用 `invoke`：值函数返回 `evaluate` 的结果，用户函数返回函数体的值，内容变量返回它此刻的内容（与 `@m` 相同）；节点函数产生乐谱，在表达式中的值是这次调用的原文片段（惰性，放置时才解析，参数错误也到那时才报）。两种语境只在不能调用的名字上不同：表达式中未知名字报 `E_UNKNOWN_FUNCTION`、数据变量报 `E_NOT_A_FUNCTION`；乐谱中给出同名警告（严格模式下报错）后跳过。语言里没有“无值”：`@if` 的三个参数都必填。

| 调用位置 | 入口 | 节点函数 | 其他 |
| --- | --- | --- | --- |
| 乐谱 | `parseCallNode` | 直接构造节点，不绕道内容值 | `callInScore`：放置 `invoke` 的值 |
| 表达式 | `evalExpr` | 调用原文 | `invoke` 的值 |

`callInScore` 放置值：内容值在调用处 `expand`；其他值警告 `W_UNUSED_VALUE`，跳过的调用也一样，返回无定义的占位 `ASTFunctionNode`，与未知函数相同，对标签透明。

**执行预算**：调用用户函数和展开内容值都经过 `enter`。`scopeDepth` 达到 128 时抛出 `E_EXPANSION_TOO_DEEP`。根上下文共享的计数由 `spend` 累加：调用计 1，展开与拼接内容值按片段数计（拼接能让片段数逐次翻倍，只数调用拦不住），超过 10 万时抛出 `E_BUDGET_EXCEEDED`。两者在任何参数中都不降级为警告，直接终止编译。深度上限受 JS 调用栈限制：表达式递归每层约 4.5 KB 栈，128 层约需 550 KB。

解析阶段保存节点结构和参数值，后续的 Lowering、布局与绘制分别处理时间关系和视觉结果。

## 语法糖解析

语法糖直接参与两轮解析，生成与显式调用相同的 AST 结构，`sourceSpan` 指向原来的简写。处理范围由当前内容层级决定，例如 `@div(1/, 2)` 中的 `1/` 在第一个参数的子上下文中解析。

### 函数注册与两轮钩子

函数类通过静态钩子 `deSugarAtom` 参与解析。`registerFunctions()` 注册函数名及别名，`getDeSugarFns()` 按函数去重并收集钩子。需要第二轮处理的语法糖，由 `deSugarAtom` 在产出的 `GrammarSugarNode` 上挂 `relation` 回调：

| 入口 | 调用阶段 | 可用信息 | 返回值 |
| --- | --- | --- | --- |
| `deSugarAtom(source, start, end, depth)` | `parseGrammar` 扫描当前位置时 | 源码、扫描区间、作用域深度 | `{ node, next }`；`next` 是下一个字符位置 |
| `GrammarSugarNode.relation(ctx, nodes, at)` | `makeNodes` 遇到该 sugar 节点时 | 解析上下文、当前层中间节点序列、已构造的 AST | 下一个待处理的节点下标；`null` 表示放弃，标记保留为文本 |

`deSugarAtom` 按注册顺序尝试，采用第一个匹配结果；`relation` 由引擎直接调用，不再逐个尝试。第一轮的 `next` 是**源码字符位置**，第二轮返回的是**中间节点下标**。要改写内置语法糖，可把自定义类注册在默认函数之前，让它的 `deSugarAtom` 先匹配。

两轮之间通过 `GrammarSugarNode` 传递标记、数据、源码区间和 `relation`。第二轮同时持有 `ctx.nodes`（已构造的 AST）与 `nodes`（当前层的中间节点），因此可以处理标记两侧的内容。节点定义见 [grammarType.ts](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/parser/grammarType.ts)。

### 原子解析：`1`

音符钩子仅凭字符就能确定参数，直接返回 `kind: "call"`、`typed: true` 的调用节点。第二轮将这些参数交给构造函数，得到音符 AST。普通显式调用的参数则由 `parseCallNode` 按声明解析。

### 前向消费：`1/`

这里的“前方”指源码中标记左侧、已经构造的节点。[DivFunction](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/div/index.ts) 的处理分两步：

1. `deSugarAtom` 统计连续 `/` 的数量，将层数写入 `GrammarSugarNode.data`。
2. `relation` 通过 `ctx.findLastOperandIndex()` 定位前一个内容节点（若末尾带有标签，会将被标注节点连同标签原位打包为 `ASTBraceNode`），再将它包装成 div；目标已经是 div 时，直接累加层数并扩展 `sourceSpan.end`。

结果是 div 包含 note，包装节点的 `sourceSpan` 覆盖音符和减时标记。`relation` 更新 `ctx.nodes` 后，返回标记之后的节点下标。

### 后向解析：`1 ^ 3/`

`^` 同时需要左右两侧的 AST。[UpFunction](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/up/index.ts) 的处理顺序是：

1. 第一轮识别 `^`，生成关系标记。
2. 第二轮用 `ctx.takeLeftOperand()` 摘出左操作数（若带标签则一并打包）。
3. 调用 `ctx.deferRightOperand(combine)` 登记合成函数，然后 `relation` 返回标记之后的下标，让 `makeNodes` 继续扫描。
4. 当前层解析完后，`makeNodes` 由内向外处理挂起的合成：取剩余序列的首个非文本节点作为右操作数（此例中 `3/` 已经组合成完整的 div 节点），交给 `combine`，再把结果连同余下的 AST 接回左侧节点之后。没有右操作数时 `combine` 收到 `undefined`，由函数自己报错。

挂起合成默认右结合：`1 ^ 3 ^ 5` 先合成 `3 ^ 5`，`1 < 2 < 3` 即 `1 < {2 < 3}`。`^`、`_`、`&` 同种连写会展平成同一个容器，结合方向不影响结果；不同算符混写按右结合，如 `1 ^ 3 & 5` 即 `1 ^ {3 & 5}`。需要左结合的 `>` 在两处传入同一个 `chain` 标记，即 `takeLeftOperand(chain)` 与 `deferRightOperand(combine, chain)`：读到下一个同 chain 的中缀时，若末尾操作数恰是上一帧唯一的右操作数，`takeLeftOperand` 先合成上一帧，再把结果作为左操作数返回，于是 `1 > 2 > 3` 得到 `{1 > 2} > 3`。不同 chain 混写仍向右结合，如 `1 > 2 < 3` 即 `1 > {2 < 3}`。提前合成的结果不经过节点序列，所以用 chain 的 `combine` 不应有登记标签候选之类的副作用。这样，同层平放的中缀标记不会让扫描递归解析整个后缀。

### 有界消费：`N: 1 2 3`

有明确终止条件的简写可以先划定区间，再解析内容。[VoiceFunction](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/voice/voice.ts) 的第一轮记录 `N:` 起点和名称；第二轮扫描到当前层的换行、下一条声部声明或序列末尾，截取这段中间节点，交给子上下文的 `makeNodes`，最后构造 voice。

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

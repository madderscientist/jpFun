---
title: 源码解析
description: 从源码到 AST 的两轮解析、参数绑定和语法糖扩展。
sidebar:
  order: 3
---

源码解析分两轮。[`GrammarParser`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/parser/grammar.ts) 根据源码和函数声明识别语法，[`ParserContext`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/parser/parserContext.ts) 在当前作用域中求值，构造 AST。编辑器只做高亮和补全时，第一轮就够了。

## 从文本到 AST 的处理流程

```mermaid
flowchart TD
    Source["源码与函数注册表"] -->|parseGrammar| Grammar["Grammar<br/>语法节点与索引"]
    Grammar -->|analyzeScoreSyntax| Syntax["词元、调用区间<br/>与语法诊断"]
    Grammar --> Eval["ParserContext.makeNodes"]
    Variables["变量与设置"] --> Eval
    Eval --> AST["AST<br/>函数调用树"]
    AST --> Lowering["Lowering<br/>固化音乐时间"]
    Lowering --> Layout["Layout<br/>排版"]
```

[`analyzeScoreSyntax`、`lowerScore` 和 `compileScore`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/pipeline.ts) 都接受源码或 `Grammar`。需要同时高亮和排版时，先用 `parseGrammar` 解析一次。

```ts
import { analyzeScoreSyntax, compileScore, parseGrammar } from "jpfun";

const grammar = parseGrammar("@if(@boxed, {@box(1)}, {1})");
const { syntax } = analyzeScoreSyntax(grammar);
const compiled = compileScore(grammar, { variables: { boxed: false } });
```

两条分支都能高亮，`syntax.calls` 里有 `if` 和 `box`。编译时只对选中的分支求值，所以上例的音符没有外框。改变 `boxed` 可以复用这份 `Grammar`，修改源码或函数注册表后需要重新解析。

### GrammarParser 内部结构

每次 `readScore` 读取一层乐谱。遇到 `@` 先试函数调用，再试标签。嵌套调用和乐谱块在乐谱、表达式中共用同一套读法。

```mermaid
flowchart TD
    Parse["parse"] --> Score["readScore<br/>读取一层乐谱"]
    Score --> Call["readCall<br/>按声明读取实参"]
    Score --> Brace["readBrace<br/>读取乐谱块"]
    Score -->|标签| Token["readToken"]
    Score --> Atom["readAtom<br/>尝试语法糖"]
    Brace -->|块内正文| Score
    Call -->|content| Score
    Call -->|裸文字、标签、形参名| Text["readText"]
    Call -->|表达式| Expr["readExpr"]
    Expr -->|嵌套调用| Call
    Expr -->|乐谱块| Brace
```

**每层只处理自己遇到的结束符。** 裸写的乐谱实参读到 `,` 或 `)` 就停，花括号内的乐谱读到本层的 `}`。语法糖已经读走的字符不会再结束外层调用。

- `@up(1,2)` 有两个参数。`@up({1,},2)` 中第一个逗号表示低八度。
- `@box(1"a,b"2)` 中，文字糖读完整个 `"a,b"`，逗号也在文字里。
- `@box((1)2)` 中，连音线的左括号只标记起点，第一个 `)` 就结束调用。要框住整条连音线，写 `@box({(1 2)})`。

注释和续行也在读取时处理。例如 `@text("50%")` 中的百分号属于字符串，`H.title: "50%"` 中的引号是普通字符，百分号开始注释。

### ParserContext 内部结构

`makeNodes` 按顺序处理一层语法节点。在乐谱中，节点函数直接构造 AST。值函数和用户函数返回的乐谱值在调用处展开，其他返回值会被忽略并给出警告。

```mermaid
flowchart TD
    M["makeNodes<br/>构造本层 AST"] -->|乐谱块| Child["子作用域<br/>makeNodes"]
    M -->|标签| Label["绑定目标"]
    M -->|语法糖标记| Sugar["relation"]
    M -->|显式调用、音符、双引号文字| Invoke["invoke"]
    Sugar -->|减时线| Combine["直接组合节点"]
    Invoke -->|节点函数| Parse["parse<br/>构造节点"]
    Invoke -->|值函数或用户函数| Eval["evaluate"]
    Invoke -->|乐谱变量| Expand["expandContent"]
    Eval -->|返回乐谱值| Expand
    Parse -->|content 实参| Expand
    Expand --> Child
```

[表达式中的调用](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/parser/evalExpr.ts) 也走 `invoke`，此时返回的是值。例如 `@set(m=@note(1)) @m() @m()` 先把调用存为乐谱值 `ContentValue`，两次展开共用语法记录，各自构造一个音符节点。

子作用域继承变量和设置，内部的修改只在本层及其子作用域生效。用户函数返回的乐谱值会记住本次调用的形参，其他变量和设置在展开处查找。[作用域示例](../../tutorial/fun/#作用域形参与外层设置)

## 函数声明与参数绑定

`parseGrammar` 默认使用 `defaultFunctions`，可通过 `{ functions }` 替换注册表。节点函数（如 `@div`）和值函数（如 [`@if`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/if/index.ts)）都用 [`def`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/ASTtypes.ts) 声明名称和参数，供解析器和编辑器共用。

**第一轮根据声明决定实参怎么读。** `readCall` 按名称或位置查形参。`@box({123})` 里的 `{` 开启乐谱块，`@text({123)` 里的 `{` 是普通字符，显示为 `{123`。

| 参数类型 | 读法 |
| --- | --- |
| `content` | 递归读取乐谱 |
| `string` | 以双引号、变量或调用开头时读表达式，其余读裸文字 |
| `label` | 读取标签名，求值时查找调用前已登记的标签 |
| `number`、`boolean`、`length`、`function`、`any` | 读取表达式，长度参数中的数字字面量按 px 处理 |
| `raw` | 由 `rawArgSyntax` 指定读法，默认读表达式。函数自行处理 `GrammarArgument` |

例如 `@set` 用 `rawArgSyntax` 按设置项的类型读取右值。通过变量调用函数时，第一轮还不知道目标函数，实参统一按表达式读取，如 `@set(f=@box) @f({1 2})`。

**第二轮只对生效的实参求值。** 节点函数默认用 `resolveArgs` 绑定显式实参。同一形参以最后一次赋值为准，例如 `@div(1, @bad(), n=2)` 中的 `@bad()` 不会执行。构造器用 `getArgValue` 取值，依次采用显式传参、`@set` 设置、声明的默认值。写 `n=` 可跳过设置，`default: null` 表示必填。

## 语法糖解析

第一轮按注册顺序尝试 `deSugarAtom(parser, start)`，采用第一个匹配结果，从 `node.span.end` 继续读取。可以直接返回参数已定的调用（`typed: true`），也可以返回带 `relation` 的标记，留到第二轮处理。

| 简写 | 第一轮识别 | 第二轮构造 AST |
| --- | --- | --- |
| `1` | 读出音名、八度等参数 | 交给注册的 `note`，跳过显式实参绑定 |
| `"进入"` | 解码文字，作为第一个参数 | 交给注册的 `text`，跳过显式实参绑定 |
| `1/` | 记录连续 `/` 的数量 | 把左侧音符包进减时节点 |
| `1 ^ 3/` | 识别 `^` 标记 | 取出左侧的 `1`，等 `3/` 组合完成再上叠 |
| `N: 1 2 3` | 识别声部声明 | 收集到本层换行、下一条声明或层末，在子作用域构造声部内容 |

如果 `deSugarAtom` 需要读取嵌套调用或乐谱块，按源码顺序调用 `readCall` 或 `readBrace`，每处只读一次。返回 `null` 时，本次试读登记的区间会一起撤回。

`relation(ctx, nodes, at)` 可以同时访问左侧已构造的 `ctx.nodes` 和本层语法序列 `nodes`。它返回下一个待处理的**节点下标**，返回 `null` 则将标记保留为文本。[减时线](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/div/index.ts) · [上叠](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/up/index.ts) · [声部](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/voice/voice.ts)

### 替换内置函数

**替换内置函数时保留原主名、别名、语法糖钩子和参数约定。** 新名字可以追加为别名。下面的 `MyText` 继承双引号钩子，`"进入"`、`@text(进入)`、`@mytext(进入)` 和谱头裸值 `H.title: 进入` 都由它的 `parse` 处理。

```ts
import { compileScore, defaultFunctions, TextNode } from "jpfun";

class MyText extends TextNode {
    static override def = { ...TextNode.def, name: ["text", "mytext"] };
}
const functions = defaultFunctions.map(fn => fn === TextNode ? MyText : fn);
compileScore('"进入" @text(进入) @mytext(进入)', { functions });
```

函数名和别名可用英文字母、数字、下划线和点号，`-`、`/`、`$`、`|` 只能出现在首位。调用和引用按同一规则读取名字，例如 `@-foo()` 和 `@-foo`。名字非法或重复时注册会抛错，所以上例在原位置替换 `TextNode`。保留 `text` 为主名，`@set(text.size=1em)` 和节点序列化仍沿用原名。

## 编辑器语法视图

[`analyzeScoreSyntax`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/parser/syntax.ts) 遍历所有分支，返回 `{ syntax, diagnostics }`。即使只输入了 `@div(1, n=`，编辑器也能取得函数名、参数区间和未闭合诊断。

- `syntax.tokens` 按原文顺序排列，区间互不重叠。语法糖通过 `syntaxKind` 指定着色，也可以给出多段词元。
- `syntax.calls` 按源码顺序列出显式调用，`syntax.callsByStart` 可按 `@` 的位置查找。编译结果也保留这份索引。
- `syntax.contextAt(pos)` 返回光标所在的最内层实参或乐谱块，沿 `parent` 可逐层向外查找。顶层返回 `undefined`。

例如在 `@up(1 2, {3})` 中，`1` 和 `2` 之间的光标位于第一个 `content` 实参。逗号前仍是第一个实参，逗号后进入第二个。`3` 位于乐谱块内，`type` 为 `"brace"`，它的 `parent` 是第二个实参。

同一份 `Grammar` 可以反复使用。插件应把语法节点、源码区间和语法糖的参数表视为只读数据。[语法类型](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/parser/grammarType.ts) · [编辑器集成](../editor/)

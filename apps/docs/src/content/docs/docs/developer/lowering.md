---
title: Lowering
description: 从乐谱树到时间列，介绍多轨归并、小节线对齐和函数参与 Lowering 的方式。
sidebar:
  order: 4
---

[源码解析](../parser/) 后我们得到了一棵乐谱树。Lowering 负责把这棵树按时间展平，得到一串事件，形成真正的音乐语义，供后续的布局和播放使用。

## 时间模型
jpFun 的时间模型就和编曲软件一样，一个曲子有多个音轨（Track），每个音轨内有互不重合的音乐事件，每个事件有自己的开始时间 `t` 和时长 `T`，所有轨道共享一个时间轴。

![三条轨道归并成五列。A、B 轨分别等待 1/4、1/2 QN，在 t = 2 与 C 轨对齐。三条小节线合成一列，紧接着的三个音符合成下一列。](../../../../assets/lowering.svg)

横着看，每条轨道上音符的宽度表示时长 `T`。竖着看，把**同一刻开始**的事件收进一个时间列（`columns`），实际存储便是时间列的列表。例如 `t = 1/2` 时，B 轨的 `3.` 和 C 轨的 `5` 还在持续，这一列只有 A 轨的 `2/`。

### 从乐谱树到事件流
以下面的脚本为例：
```jpfun
@div({1 2}) 3
```

parse 后得到如下乐谱结构树：
```text
ASTBraceNode
├── DivNode
│   └── ASTBraceNode
│       ├── NoteNode(1)
│       └── NoteNode(2)
└── NoteNode(3)
```

展平后，花括号和 `@div` 这两层嵌套都消失了，只剩三个音符事件：

| 事件 | `1` | `2` | `3` |
| --- | ---: | ---: | ---: |
| 开始时间 `t` | 0 | 1/2 | 1 |
| 时长 `T` | 1/2 | 1/2 | 1 |

每个事件（[`TemporalNodeBase`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/temporal.ts)）都有开始时间 `t`、时长 `T` 和所在轨道 `track`。`t` 和 `T` 都用分数（`Fraction`）表示，以四分音符为单位（1 QN）。`t` 从乐谱开头算起，反复尚未展开（反复的展开由“播放”阶段负责）。

**同一轨道上串行展开的事件首尾相接，互不重叠。** 沿一条轨道（`Track`）展开时，用一个时间游标记录下一个事件从哪里开始。写完一个音，游标就移到 `t + T`。小节线、换行、换页等事件的时长为 0，游标停在原处。例如 `1 @br() 2` 中，`@br()` 和 `2` 都从 `t = 1` 开始。

### 从多条轨道到时间列
在上例的 `3` 前面加一条小节线，再用 `@stack` 叠一条轨道：
```jpfun
@stack(
  {@div({1 2}) | 3},
  {4 5 | 6}
) 7
```

两条轨道从同一时刻开始，各自计时。第一轨的 `1` 和 `2` 加起来只有 1 QN，而第二轨的 `4` 和 `5` 加起来有 2 QN，导致第一个小节的时长不同。jpFun 用**小节线强制多轨对齐**，即把所有轨道的小节线事件强制安排在未来最近的同一个时刻，这样下一小节就可以同时开始。

上例最终得到 6 列：

| 开始时间 `t` | 0 | 1/2 | 1 | 2 | 2 | 3 |
| --- | --- | --- | --- | --- | --- | --- |
| 第一轨 | `1` | `2` | | `\|` | `3` | `7` |
| 第二轨 | `4` | | `5` | `\|` | `6` | |

**同一时刻可以有多列。** `t = 2` 时，两条小节线合成一列，两个音符合成下一列。`@stack` 结束后，外层从两轨中**最晚**的结束时刻继续，所以 `7` 从 `t = 3` 开始。

## 对齐算法
遍历乐谱树时，每条轨道内的事件就已经按书写顺序排好了。剩下的问题是，如何把多条轨道上各自有序的时间列归并成一个有序的列表？在前文对齐思想的指导下，本章将具体介绍多音轨对齐的算法实现。

要做的事很简单：每次试图将所有 track 最前头的事件打包为一组，打包条件是开始时刻相同。于是，[`anchorAlign`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/lowering/loweringContext.ts) 设置了一个“打包候选区”，存放每一个轨道的当前列（所以候选区的容量就是轨道数）。为了每次打包都取用最早的事件，需要对事件进行排序，因此实现上直接用一个优先队列（最小堆）作为候选区的存储结构，这样，队首的永远就是剩下事件中最早的那一个事件了。从哪条轨道取走一列，就从哪条轨道补下一列。

实际实现的时候，“候选人”并不是一个个事件，而是“已经对齐好的时间列”。这样的设计允许在多轨对齐时，整列事件可以作为一个整体进行处理。

### 有条件合列的归并
熟悉算法的朋友肯定看出来了，这不就是“多路归并”算法吗？那有什么必要继续介绍呢？

问题的根源在于有“零时长事件”。“合为一列”的事件，在最终渲染时是横坐标对齐的。零时长使得轨道内同一时刻的事件有多个，但真正应该和其他轨道对齐的事件，很可能排在后面。例如：
```
@stack(
  {1 @tempo(100) 2},
  {3 4}
)
```

如果直接归并，那么 `@tempo(100)` 就会和 `4` 形成一列（时刻都为 1）：

| 开始时间 `t` | 0 | 1 | 1 |
| --- | --- | --- | --- |
| 第一轨 | `1` | `tempo` | `2` |
| 第二轨 | `3` | `4` | |

而实际应该后面的 `2` 与 `4` 合列（时刻同样为 1）：

| 开始时间 `t` | 0 | 1 | 1 |
| --- | --- | --- | --- |
| 第一轨 | `1` | `tempo` | `2` |
| 第二轨 | `3` | | `4` |

因此，“合列”是有条件的，形成列也是有先后顺序的（比如上面 t=1 时，`tempo` 比 `4` 早成列）。解决方法是给事件加一个数字 [`mergeKey`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/temporal.ts)，同时解决两个问题：
- **哪些可以合列？** 堆里 `t` 和 `mergeKey` 都相同的列可以合并。
- **同一时刻谁先出堆？** `mergeKey` 小的先出堆。键也相同，就按轨道的书写顺序出堆。

实际使用的 `mergeKey` 以及含义如下：

| `mergeKey` | 事件 |
| --- | --- |
| `MERGE_KEY_ANCHOR`（`-Infinity`） | 小节线等同步锚点 |
| `-4`、`-3`、`-2` | 依次为音色、换行或换页、声部名。换行和换页共用一个键 |
| 未指定，按创建顺序分配 `[0, 1)` 内的唯一值 | 各自独占一列，如谱头各槽的边界 |
| `1` 到 `5` | 文字、普通符号、速度、调号、拍号各自合列 |
| `MERGE_KEY_FLOW`（`6`） | D.C.、Fine、Segno 等控制反复和跳转的符号 |
| `MERGE_KEY_INSERTION`（`7`） | 整小节休止，排在拍号之后 |
| `MERGE_KEY_DEFAULT`（`Infinity`） | 音符、普通休止符和增时线 |

`tempo` 的 `mergeKey` 是 3，小于音符 `4` 的 `Infinity`，因此先出队成列。

### 归并与小节线对齐
小节线比较特殊。各轨道的小节线即使开始时间不同，也要合成一列。怎么让先到小节线的轨道等一等？**把小节线取出来，暂时不给这条轨道补下一列。** 等到堆空了，每条轨道就要么停在小节线处，要么已经结束了。

```text
每条轨道的第一列入堆，累计等待时间初始为 0

只要堆里还有列，或者还有小节线在等：
    如果堆空了：
        对齐时刻 = max(暂存的小节线的 t，已结束轨道的终点)
        对每条等待的轨道：
            累计等待时间 += 对齐时刻 - 这条轨道的小节线的 t
        把暂存的小节线合成一列，在对齐时刻输出
        从刚才等待的轨道各补一列
        清空暂存区
    否则，如果堆顶是小节线：
        取出这条小节线，暂存起来
    否则：
        取出堆顶，再依次取出与它的 t 和 mergeKey 都相同的列
        把取出的列合成一列输出
        从刚才取过的轨道各补一列
```

每次补下一列时，给它的 `t` 加上这条轨道累计的等待时间，这样小节线后面的事件就都跟着后移了。

## 处理流程与 hook
[`LoweringContext.lowerDocument`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/lowering/loweringContext.ts) 先递归展开 AST，再按归并后的列固化时间状态，最后执行本轮登记的收尾回调。

```mermaid
flowchart TD
    AST["AST"] --> Enter
    subgraph Walk["trackedEvents · 每个 AST 节点"]
        Enter["loweringEnter<br/>可开启分组"] --> Before["appendEvents<br/>建立索引<br/>onTemporal<br/>推进游标"]
        Before --> Model["timeFlowModel"]
        Model -->|sequence| Seq["共用游标<br/>依次展开子节点"]
        Model -->|parallel| Par["各用一个游标<br/>分别展开子节点"]
        Par --> Merge["anchorAlign<br/>归并与对齐"]
        Model -->|null| Exit["loweringExit<br/>可结束分组"]
        Seq --> Exit
        Merge --> Exit
        Exit --> After["appendEvents<br/>追加返回的事件"]
        Enter -.-> Attach["addAttachment<br/>通知分组<br/>onAttachment"]
        Exit -.-> Attach
    end
    After -->|根节点展开完毕| State["solidifyColumns<br/>逐列访问事件<br/>state.visit<br/>onTimeState"]
    State --> Final["按 order 执行<br/>deferFinalize<br/>登记的收尾回调"]
    Final --> Result["LoweringResult"]
```

### 展开 AST
[`ASTNodeBase`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/ASTtypes.ts) 提供三个 hook。进入和离开节点时都可以返回一串事件，默认返回空数组。

| hook | 作用 | 例子 |
| --- | --- | --- |
| `loweringEnter(ctx, track)` | 在子节点之前产生事件，或开始收集子树的内容 | `@note` 返回音符事件，`@div` 开启减时分组 |
| `timeFlowModel(ctx)` | 决定如何展开子节点。默认按 `sequence` 串行展开，`parallel` 并行展开，`null` 跳过自动展开 | [`@stack`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/stack/index.ts) 和 `@voices` 并行展开，`@up` 在入口自行展开成员并返回宿主事件 |
| `loweringExit(ctx, track, timeOffset)` | 子节点处理完后结束分组、调整时间或追加事件 | [`@tuplet`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/tuplet/index.ts) 同步缩放组内事件的 `t`、`T` 和结束游标 `timeOffset`，`@head` 的各槽在末尾追加边界 |

`parallel` 还要声明[分轨方式](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/lowering/track.ts)。`hostIndex` 指定哪个分支留在当前轨道，默认是第一个。时间模型的例子中，`@stack` 的第一轨就是外层 `7` 所在的轨道，第二轨与它同属一个[分部](../layout/#记谱法)（`samePart: true`）。`@voices` 指定 `hostIndex: null`，所有分支都另取轨道。

同一宿主上，`laneKey` 相同的并行节点复用同一组分支轨，排列方式和分部归属以首次注册为准。`memberOffset` 指定从组内第几条分支轨开始取，默认是 0。例如 `@head` 的左、中、右三槽各自归并，在同一组里各取一段轨道。

### 观察事件与附件
每追加一个事件，`appendEvents` 先补齐来源 `ast`、轨道 `track` 和创建序号 `order`，建立从 AST 到事件的索引，再依次通知文档级观察者和由内到外的活动分组。**所有 `onTemporal` 都在推进游标之前执行。** 开头的例子里，`@div` 在这里把 `1` 的时长改成 1/2，`2` 自然就从 `t = 1/2` 开始。

| 接口 | 作用 | 例子 |
| --- | --- | --- |
| `ctx.useTemporalObserver(factory)` | 同一轮 Lowering 中，相同的工厂函数共用一个观察者，从登记起接收事件 | [连音线括号](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/tie/sugar.ts)按轨道和作用域配对，收集括号内的端点 |
| `ctx.beginLoweringGroup`、`ctx.endLoweringGroup` | 成对开启、结束 `LoweringGroup`，组内用 `onTemporal` 观察事件 | [`@div`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/div/index.ts) 减时，`@dot` 延长时值 |
| `ctx.getTemporalNodes(ast)` | 查找这个 AST 节点自己已经产生的事件 | `@tie` 根据标签查找连音线端点 |
| `ctx.addAttachment(attachment)` | 登记不推进时间的附件，立即通知分组的 `onAttachment` | [`@box`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/box/index.ts) 收集框内的事件和附件，结束分组后再登记自己的外框 |
| `ctx.isolateFromLoweringGroups(run, expose?)` | 隔离内部事件和附件，让外层分组只看到宿主事件 | [`@up`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/up/index.ts) 分别展开各行，折叠成一个事件，歌词只占一个位置 |

`expose(attachment)` 可以指定哪些附件传给外层。返回一组事件时，覆盖这些事件的外层分组也会收到该附件。返回 `undefined` 则止于当前作用域。

### 固化时间状态与收尾
展开 AST 时，各分支先后处理。例如上面的 `@stack` 会先展开完整的第一轨，再展开第二轨。拍号可能写在另一轨，整小节休止要占多久，得等归并之后按列读谱才能知道。

| 接口 | 作用 | 例子 |
| --- | --- | --- |
| `event.onTimeState(state)` | 读写当前的调性、变音记忆和小节时长，可返回要插入的时长 | `@meter` 写入 `state.meter`，[`@rest`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/rest/index.ts) 据此计算时值，`@note` 确定音高 |
| `state.visit(member)` | 按读谱顺序访问折叠成员，调用成员的 `onTimeState` | `@up` 和 `@grace` 访问各成员，按需传出插入时长 |
| `ctx.deferFinalize(fn, order)` | 展开时登记回调，所有列固化后按 `order` 从小到大执行。同一函数只执行一次，取最小的 `order`，默认 0 | `@grace` 分配借时，`@rest(3)` 补两条不可见的小节线，`@meter` 再检查每小节是否满拍 |

`state.keySignature` 保存调性，`state.accidentals` 按 `track.voiceRoot` 记录小节内的变音，每列结束时统一结算。`onTimeState` 返回的非负 `Fraction` 表示要把后续列推迟多久。**同一列只取最大的插入时长。**

```jpfun
@stack(
  {@rest(1) |},
  {@meter(4,4) @rest(1) |}
)
```

这里拍号写在第二轨。拍号的 `mergeKey` 为 5，整小节休止的为 7，所以先处理拍号。两轨的 `@rest(1)` 各返回 4 QN，小节线只推迟 4 QN。

### Lowering 的结果
[`LoweringResult`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/lowering/types.ts) 提供两种遍历方式。看不同轨道的事件如何对齐，用 `columns`。要逐个访问事件，包括折叠成员，用 `timeOrder`。

| 字段 | 用途 |
| --- | --- |
| `columns`、`duration` | 归并后的时间列、反复展开前的谱面总时长 |
| `timeOrder` | 按最终起点排列的事件，同刻保留读谱顺序 |
| `rootTrack`、`tracks` | 轨道树的根，以及按首次承载事件的顺序收集的轨道 |
| `forks` | 记录在哪个事件前分出了哪些新轨，播放编译据此确定继承父轨状态的时刻 |
| `astToTemporal` | AST 到本轮事件的一对多索引，供关系函数和编辑器定位 |
| `attachments` | 布局和播放需要的关系或声明 |
| `diagnostics` | 与解析器共享的诊断数组 |

例如后倚音折叠在宿主内，通过成员的 `rootHost` 可以找到占据全局列的宿主。分配借时后，后倚音的 `t` 落在宿主区间末段，`playDuration` 记录分到的发声时长。

折叠成员也可以作为关系端点。`@tempoCurve` 在展开时登记带 `playbackSetup` 的附件，收尾时根据两个端点借时后的 `t` 判断方向和跨度。到[编译播放计划](../playback/#跨节点规划)时才执行 `playbackSetup`，写入速度变化。

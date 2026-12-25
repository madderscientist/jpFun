---
title: Lowering
description: 从 AST 到音乐时间列：事件如何串行、并行、对齐，以及如何为函数接入时间行为。
sidebar:
    order: 4
---

Lowering 回答三个问题：**事件何时开始、持续多久、属于哪条轨道**。`lowerScore(source).lowering` 是[布局](../layout/)和[播放](../playback/)的共同输入；只需要演奏计划时，不必先排版。

例如 `1 @br() 2 @page() 3`，以四分音符为 1 QN：

| 事件 | `1` | `@br()` | `2` | `@page()` | `3` |
| --- | ---: | ---: | ---: | ---: | ---: |
| 起点 `t` | 0 | 1 | 1 | 2 | 2 |
| 时长 `T` | 1 | 0 | 1 | 0 | 1 |

换行、换页的时值为零。同一声部连写两次 `@page()`，布局需要读到两次指令。Lowering 保存这些时间列。行号和页号由布局分配，演奏状态和实际秒数由播放计划确定。

## 时间模型

- **Temporal 是事件。** `TemporalNodeBase` 用 `Fraction` 保存 `t` 和 `T`，用 `ast` 指回源码。音符通常占时值，小节线和排版指令可以是零时值。
- **Column 是对齐单位，不是时间戳。** 并行分支的事件要同时发生且 `mergeKey` 相同才合列。因此，同一时刻可以有多列。
- **Track 是轨道，不是 y 坐标。** 串行子节点沿用当前轨；并行时，`hostIndex` 指定哪个分支留在宿主轨（默认第一个，`null` 表示全部另取轨道）。同一宿主可用 `laneKey` 复用分支轨，排列（含 `samePart`）以首次注册的为准；`samePart` 让分支与宿主同属一个分部（`Track.part`，见[记谱法](../layout/#记谱法)）；每行的纵向位置由布局另算。`parallel` 的 `memberOffset` 指定本次从分组的第几条分支轨开始取（默认 `0`）：例如 `@head` 的三槽各自并行合列，却在同一分组里各取一段轨道。

| `mergeKey` | 何时使用 |
| --- | --- |
| `MERGE_KEY_ANCHOR`（`-Infinity`） | 小节线等同步锚点。先到的分支等待，后续内容整体后移 |
| `-4`、`-3`、`-2` | 依次为音色、换行或换页、声部名。换行和换页共用一组 |
| 未指定，取 `order / (Number.MAX_SAFE_INTEGER + 1)` | 每个事件在 `[0, 1)` 内获得唯一键，按创建顺序独占一列，如谱头各槽的边界 |
| `1` 到 `5` | 文字、普通符号、速度、调号、拍号各自合列 |
| `MERGE_KEY_FLOW`（`6`） | 声明了 `onVisit` 或 `playbackMarks` 的符号，如 D.C.、Fine、Segno |
| `MERGE_KEY_INSERTION`（`7`） | 整小节休止，在拍号生效后确定时值，同列只插入一次 |
| `MERGE_KEY_DEFAULT`（`Infinity`） | 音符、普通休止符和增时线按起拍对齐 |

归并只比较各分支当前的队首。同刻键值小的先出队，同一分支内保持书写顺序。自定义事件可直接复用 `temporal.ts` 的共享键，独占列的 `[0, 1)` 区间由引擎分配。

锚点只对齐**当前并行子树**。例如两个分支分别在第 2 拍和第 3 拍遇到对应小节线，两条小节线在第 3 拍会合；整个并行段结束后，外层序列从最晚的分支末尾继续。

## 输出契约

| `LoweringResult` 字段 | 用途 |
| --- | --- |
| `columns`、`duration` | 归并后的时间列、反复展开前的谱面总时长 |
| `timeOrder` | 含折叠成员，按最终起点排列，同刻保留读谱顺序 |
| `forks` | 记录各节点前分出的新轨，播放编译据此确定继承父轨状态的时刻 |
| `rootTrack`、`tracks` | 轨道树的根，以及按首次承载事件的顺序收集的轨道 |
| `astToTemporal` | AST 到本轮事件的一对多索引，用于解析标签端点和编辑器定位 |
| `attachments` | 不推进时间的关系或声明；布局和播放各按自己支持的接口消费 |
| `diagnostics` | 与解析器共享的诊断数组 |

折叠成员仍可作为关系端点。`node.rootHost` 指向占据全局列的宿主。例如后倚音与宿主同列，`node.t` 在借时后落到宿主区间末段，`node.playDuration` 记录分到的发声时长。谱面行在布局完成后用 `layout.lineOf(node)` 查询。

## 处理流程

1. **展开 AST。** 每个节点依次执行 `loweringEnter` → `timeFlowModel` → `loweringExit`。新事件补齐来源、轨道和创建顺序，加入索引，再交给活动分组修改，最后推进时间游标。
2. **归并分支。** `sequence` 共用一个游标；`parallel` 从同一起点分别计时，在当前子树内合列、对齐锚点；返回 `null` 则不自动展开子节点。
3. **确定音高与时值。** 引擎按记谱列调用 `onTimeState(state)`。节点可根据拍号确定时值，访问折叠成员，或返回非负 `Fraction` 插入时长。同列取最大偏移，只推迟后续列一次。
4. **执行收尾回调。** `ctx.deferFinalize(fn, order)` 按函数引用去重，按 `order` 升序执行。倚音分配借时，`@rest(3)` 补两个不可见小节边界，`@meter` 再做满拍校验。

## 函数接入

| 要实现的行为 | 接入位置 | 参考实现 |
| --- | --- | --- |
| 产生有时值或零时值的事件 | 从 `loweringEnter` 或 `loweringExit` 返回 Temporal | `note`、`br` |
| 修饰一段内容，不自己占列 | 用 `LoweringGroup` 观察组内事件或附件 | [`div`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/div/index.ts)、`dot`、`box` |
| 并行展开，或把成员折叠成一个宿主 | 声明 `parallel` 分轨策略，或自行展开并隔离内层分组 | [`stack`](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/functions/stack/index.ts)、`voices`、`grace` |
| 建立关系或读取最终时间流 | `addAttachment` 登记关系；只有依赖最终时序才用 `deferFinalize` | `tie`、`meter` |
| 按记谱列处理音高、时值或折叠成员 | 实现 `onTimeState(state)` | `note`、`meter`、`up`、`grace`、`rest` |
| 登记跨节点的演奏状态编辑 | 用 `ctx.addAttachment` 登记带 `playbackSetup` 的附件，在编译播放计划时执行 | `dyn`、`tempoCurve`、`ottava` |

关系函数用 `ctx.getTemporalNodes(ast)` 查询标签对应的事件，自行决定如何选取宿主和判断跨度。例如 `@ottava(a,a)` 覆盖一个音符，`@tempoCurve` 则要等倚音借时确定后，按两个端点的最终起点判断方向和跨度。

`onTimeState` 接收 `TimeState`。`state.meter` 是当前小节时长，`state.keySignature` 是调性，`state.accidentals` 按 `track.voiceRoot` 保存小节内的变音记忆，在每列结束时结算。复合节点按读谱顺序调用 `state.visit(member)`，并按需传递成员返回的插入时长。

`@div({1 2}) 3` 中，`onTemporal` 在游标推进前把前两个音的时值减半，`3` 从 `t = 1 QN` 开始。`@tuplet` 在 `loweringExit` 同步缩放 `t`、`T` 和结束游标 `timeOffset`。

分组通过 `beginLoweringGroup` / `endLoweringGroup` 成对开关，由内到外接收事件。容器先结束自己的分组，再用 `addAttachment` 登记附件。

`isolateFromLoweringGroups(run, expose?)` 让外层只观察宿主事件，默认也隔离附件。`expose(attachment)` 返回一组事件时，覆盖全部事件的外层分组也会收到同一附件。返回 `undefined` 则止于当前作用域。

`@grace` 用 `div` 为可见且有时值的成员加一层减时。`beam` 分声部连梁，跳过显式梁已占用的端点。可见的零时值标记只截断本声部的自动梁。

播放编译按记谱位置调用 `onPlaybackState(state)`，处理速度、拍号、力度、音色和移调。[读写演奏状态](../playback/#读写演奏状态) · [跨节点规划](../playback/#跨节点规划)

函数注册方式见[源码解析](../parser/#函数声明与参数绑定)。[事件展开与归并](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/lowering/loweringContext.ts) · [结果类型](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/lowering/types.ts) · [轨道与分组策略](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/lowering/track.ts)

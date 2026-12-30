---
title: 架构总览
description: 从语法树到乐谱树、时间列和谱面坐标，理解函数如何参与编译。
sidebar:
  order: 2
---

jpFun 先把源码解析为**语法树**，再求值得到**乐谱树**。Lowering 将乐谱组织成**时间列**，Layout 据此确定**谱面坐标**。播放从时间列分出独立路径，生成实际演奏的事件计划。函数定义每种记号的规则，引擎负责将这些规则组合成完整乐谱。

## 整体结构

图中实线表示数据转换，虚线表示函数向各阶段提供的规则。

```mermaid
flowchart TB
  Functions["函数定义"]
  Source["源码"] -->|parseGrammar| Grammar["Grammar<br/>语法树与源码索引"]
  Grammar -->|analyzeScoreSyntax| Syntax["高亮与补全"]
  Grammar -->|EvalContext.makeNodes| AST["AST<br/>求值后的乐谱树"]
  AST -->|Lowering| Columns["时间列与轨道"]
  AST -->|Lowering| Attachments["Attachment<br/>关系与附属对象"]
  Columns --> Layout["Layout<br/>测量、对齐与排版"]
  Attachments --> Layout
  Layout --> Geometry["带坐标的谱面对象"]
  Geometry -->|Paint| Output["SVG / Canvas"]
  Columns --> State["Playback<br/>演奏状态与控制流"]
  Attachments --> State
  State --> Playback["展开反复与跳转<br/>组织演奏区间"]
  Playback --> Plan["播放计划<br/>事件与时间映射"]
  Functions -.->|参数声明与语法糖| Grammar
  Functions -.->|构造节点| AST
  Functions -.->|时间行为| Columns
  Functions -.->|附属规则| Attachments
  Functions -.->|测量与布局规则| Layout
  Functions -.->|播放规则| Playback
```

### 从 Grammar 到 AST

`Grammar` 保留源码中的调用、实参和表达式，编辑器据此提供高亮与补全。`EvalContext` 在当前作用域中求值，每次展开乐谱都构造新的 AST 节点。例如 `@set(m={@note(C)}) @m() @m()` 只写了一次 `@note(C)`，乐谱树里却有两个音符节点。

AST 节点保存求值后的参数、子节点和源码位置。树的结构表达“谁包含谁、谁修饰谁”。例如 `1/` 和 `@div(1)` 都由减时节点包含音符节点。

### Lowering：将元素组织成时间列

Lowering 遍历乐谱树，执行各节点的时间行为。音符等节点产生时间事件 `TemporalNode`（基类为 `TemporalNodeBase`）。范围函数修饰内部事件，声部函数组织顺序或并行关系。

事件在这一阶段获得开始时间、持续时间和所属轨道 `Track`，再按时间与对齐规则归并成一列一列。每列提供一个横向对齐基准，Track 表达纵向基线及其层级关系。多声部中同时发生的音符由此可以在谱面上对齐。

连音线等关系通过 attachment 保留下来。归并时间列后，引擎按列调用 `onTimeState(state)` 确定记谱音高和时值，收尾时分配倚音借时。Lowering 记录成员顺序和轨道分叉位置，供播放编译使用。

### Layout：确定坐标

Layout 测量可见对象的尺寸，根据时间列求横向位置，根据 Track 和对象占用求纵向位置，再放入页面。音乐时值影响间距，实际坐标同时受符号尺寸、对齐和页面空间约束。

纵向排轨时，附属对象逐行生成连线、包围框等几何，参与行高和分页计算。输出包含各对象的位置、尺寸和分页结果，绘制阶段按这些结果输出 SVG 或 Canvas。

### Playback：生成演奏计划

每次调用 `compilePlayback`，引擎按记谱位置遍历节点，在同一轮中调用 `onPlaybackState(state)` 并建立控制流索引。插件可以在渐强途中直接写 `state.velocity += 10`。编译后用 `plan.score.stateAt(time, track?)` 查询反复展开前的状态。[读写演奏状态](../playback/#读写演奏状态)

`src/playback/` 中，`state.ts` 负责按位置和轨道读写属性，`timeline.ts` 负责查找折点和截断旧计划，`time.ts` 统一处理谱面与演奏时钟的分段积分和时间换算。

Playback 把反复和跳转决定的路线分成连续的列区间，逐段访问时间列，收集有声与无声区间。音段结构与连接确定后，编译器沿路线读取谱面时钟，合并本次访问的改速和延长记号等区间倍率。装饰音按最终速度展开，连接处的同音合并后生成音符事件。拍号和各发声轨的音色沿同一条路线生成事件。

区间是播放编译中的中间表示：休止符可以承载速度效果，增时线可以延长同一个音段，连音线可以连接保留各自装饰的独立音段。输出计划保存事件与时间映射，设备适配器据此调度声音。谱面布局与播放各自处理空间和演奏时间。

## 函数如何贯穿各阶段

一个函数的实现可以涵盖语法、时间、布局、绘制和播放。相关行为由不同阶段调用，运行数据保存在相应对象中：

| 对象 | 生成时机 | 后续作用 |
| --- | --- | --- |
| 函数 AST 节点 | 在乐谱中执行调用或组合语法糖时 | 在 Lowering 中产生事件、修饰内容或建立关系 |
| TemporalNode | AST 节点在 Lowering 中产生 | 保存记谱时间，按自身能力参与布局与绘制，或发布演奏区间、修改已发布的音段和写入演奏速度 |
| Attachment | Lowering 建立关系或汇总事件时 | 按自身能力参与布局、绘制、演奏状态编辑、播放控制或音段连接 |
| 局部装饰 | Layout 根据主体携带的装饰信息创建 | 扩展主体的尺寸、连接位置或绘制内容 |

以 `1/` 为例：解析建立“减时函数包含音符函数”的树；Lowering 中音符节点产生 TemporalNode，减时函数将其时长减半，并记录减时线信息；Layout 为音符及减时线准备几何、确定位置；Paint 绘制数字和减时线。播放使用同一事件的减半时值。

函数按需要参与各阶段：音符产生主体事件，减时函数修饰内部事件，连音线函数建立附属关系。AST 在解析后保持只读；每次 Lowering 创建本轮事件与附属对象，供后续布局和播放使用。

## 函数提供规则，引擎组织整体

函数解释记号的参数，定义时值、图形与演奏行为。例如 `@tempoCurve` 自己计算分段插值和每段耗时。引擎遍历乐谱树、归并时间列、求解坐标并调度绘制。编译播放计划时，引擎负责按演奏路线裁剪和拼接时钟、换算时间并汇总事件。

这种分工让每种记号的规则集中在自己的实现中，同时共享多声部对齐、分页和渲染等通用能力。新增记号时，先确定它产生或修饰哪些对象，再接入对应阶段。

具体协议与算法见[源码解析](../parser/)、[Lowering](../lowering/)、[布局](../layout/)、[渲染](../render/)和[播放](../playback/)。公共 API 的用法见[在项目中使用](../use/)。
---
title: 简谱布局
description: 从时间列到谱面几何：切行、分页、附件占用，以及自定义记号的布局接口。
sidebar: { order: 5 }
---

`layoutDocument` 把 [Lowering](../lowering/) 的时间列排成谱面。**同列决定横向对齐，同轨决定共用哪条视觉轴；实际坐标取决于记号尺寸和页面空间，不是把拍数直接换算成像素。**

以 `1 @br() 2 @page() 3` 为例：三个音符分别在第 0、1、2 行，`3` 强制从新页开始。查询时用 `layout.lineOf(node)`，不要从时间节点读行号。折叠成员归入宿主所在行；不属于这份布局的事件会抛 `RangeError`。

## 布局执行顺序

| 步骤 | 引擎做什么 | 函数在哪一步参与 |
| --- | --- | --- |
| 1. 切行 | 读取 `@br`、`@page`，同列只切一次，把显式页首设置挂在新行上。自动连梁、页码和小节号已在 Lowering 收尾时登记为普通附件 | 时间流中的边界只读，不绘制、不删除 |
| 2. 准备主体 | 为每个可见节点新建主体，测量固有尺寸、排列装饰，建立每行的列和轨道视图 | `prepareLayout` 准备盒子；`finalizeLayout` 发布依赖最终尺寸的端口；`prepareHorizontal` 注册横向约束 |
| 3. 横排与分页 | 按显式页首的版心求 `box.x`；沿 Track 树求行高、按整行分页，再用轨道视觉轴求 `box.y` | `onPlaced` 根据当前宿主坐标同步成员 |
| 4. 测量附件 | 按登记顺序调用 `createGeometry`。若附件超出主体与已预留的空间，把超出部分并入该行预留后重新放置，直到不再增长（正文有后置平移时，重排后分页不变就不再复测） | 每次都从当前坐标生成几何，不在上轮结果上累加 |
| 5. 收尾 | 施加后置平移，保留最终附件和画布边界，交给[渲染后端](../render/) | `paint` 只画已经算好的几何，可重复调用 |

为什么有时要再排一次？例如首轮按音符高度能放下三行，第二行的两排歌词却占了更多空间，第三行便可能移到下一页。**词的宽度不变，位置变了**：同一轮布局里，歌词复用横向准备时测好的词元尺寸，只重算坐标。重新调用 `layoutDocument` 才按新的测量器重测。

只测宽度时，`horizontalOnly: true` 按显式页首的版心横排，`horizontalOnly: "natural"` 测不受版心约束的自然宽度。两者都不执行正文的纵向放置，`pages` 和 `attachments` 为空，不能拿来绘制完整谱面。

`LayoutResources`（字体测量器、装饰处理器）可复用；传给钩子的 `LayoutPrepareContext` 带有**本次**布局的 `lineOf`。

**Lowering 结果在布局期只读，几何归本轮布局所有。** 每次 `layoutDocument` 为每个可见节点新建一个主体 `LayoutHost`：盒子、弹簧、端口、装饰和本轮私有数据 `data` 都在主体上。结果的 `hosts` 是正文顶层主体，`hostOf(node)` 查任意节点（含折叠成员）在本轮的主体。主体只在准备阶段创建，之后查询未参与排版的节点会抛错。因此同一份 lowering 可以反复排版，多份结果互不影响。

实现了 `prepareLayout` 的节点才可见，并且是自己主体的缺省画法：引擎以 `host.painter` 调用 `prepareLayout(host, ctx)`、`finalizeLayout`、`prepareHorizontal(host, line, ctx)`、`onPlaced(host)` 与 `paint(host, painter)`。需要改变别的节点排版的函数（如 tie 留白、slide 让出横向空间、`@adjust` 增减尺寸）在 Lowering 时用 `hookHost(node, key, run, owner?)` 给目标节点的主体追加行为：钩子在画法的同名方法之后执行，不论本轮由哪种记谱法负责这个节点；登记它的附件 `owner` 被记谱法替换或丢弃时，钩子随之失效。本轮中间量写进 `host.data`；多个主体或附件共享的中间量用 `ctx.scratch(owner, init)`，排版结束即丢弃。节点和附件上只保存 Lowering 冻结的语义，不缓存任何布局结果。

`@div`、`@dot` 等函数修饰的语义留在节点的 `addon` 上，复合体（`up`、`grace`、`arpeggio`）也不例外。本轮由主体的 `host.addon` 交给装饰处理器生成装饰；复合体画法在准备成员前把它转交给宿主成员，减时线因此画在宿主数字下方；画法也可以把 `host.addon` 换成去掉若干键的副本，不画它已用别的方式表达的装饰（如五线谱用符尾表达减时线）。

## 记谱法

节点与附件自带的画法就是简谱。选项 `notation` 传入工厂 `(lowering) => Notation`，每次排版调用一次，返回的对象覆盖默认画法，闭包就是本轮状态。未覆盖的部分沿用默认，同一份 lowering 因此可以按不同记谱法各排一次：

| 成员 | 作用 |
| --- | --- |
| `host(node)` | 主体画法，返回 `undefined` 沿用节点。接管复合体时仍用 `ctx.hostOf` 为成员建主体，成员的画法同样经过这里，成员上的关系与钩子照常工作 |
| `relation(attachment)` | 附件画法 `{ createGeometry, prepareHorizontal? }`，返回 `undefined` 沿用附件，`null` 表示不画。端点、平移、测量顺序都留在附件上，`getAttachmentBox`、`getContentBounds` 等依赖它的查询读到新几何 |
| `attachments` | 记谱法自己的附件（如谱线），先于文档附件测量，后者因此能避让它们 |
| `staffExtent(track)` | 轨道谱表相对视觉轴的上下沿，经 `ctx.staffExtent` 交给连谱号、行首小节号等跨谱表对齐的附件：细线贯通谱表，方括号端钩的内角与谱表左上角成 45°，大括号与谱表同高；返回 `undefined` 时它们按简谱的单行估计 |

[`@jpfun/staff`](https://github.com/madderscientist/jpFun/tree/HEAD/packages/staff) 是一个完整的例子：一个主体画法接管谱面元素及其复合体，连梁与连音线只换画法，谱线与行首记号是它自己的附件。

## 几何模型

新增记号时，先判断它依附于什么：

| 类型 | 何时用 | 几何约定 |
| --- | --- | --- |
| 主体 `LayoutHost` | 音符、文字或作为整体对齐的复合体 | `LayoutBox` 的 `x/y/w/h` 是定位矩形；`anchor` 从盒左边起算，`visualAxis` 从盒顶起算 |
| 装饰 `LayoutDecoration` | 只依附一个主体，如附点、减时线 | `above` / `below` 按 `order` 从内向外排列，`gap` 可为负，`place(y)` 接收局部坐标。没有 `paint` 就只留白 |
| 附件 `LayoutAttachment` | 依赖已放置的主体、跨轨或跨行，如歌词、括线、页码 | `createGeometry` 返回绘制区域及可选占用；页码不依附任何谱面行 |

**盒子、内容和占用不是一回事。** 高音点可伸到盒顶以外，纯留白则不应被当作可见内容。叠放、算行高用 `getLayoutBounds(host)`；外框只包可见内容时用 `getLayoutBounds(host, true)`。

### 命名端口

端口是相对盒子左上角的点，读取方按语义选择，不必判断对象是不是音符：

| 要定位什么 | 端口 | 缺省行为 |
| --- | --- | --- |
| 主体核心的左右边缘 | `body.left` / `body.right` | 取盒边缘 |
| 下方装饰起点、倚音肩线 | `decoration.below`、`shoulder` | 分别取盒底、盒顶 |
| 连音线端点、附点 | `tie.top`、`dot` | 分别取对齐点与内容上沿、右边缘与视觉轴 |
| 第 n 层减时线、歌词对齐点 | `div.n.left` / `div.n.right`、`lyric` | 只使用提供相应端口的主体 |

## 横向准备

`HorizontalLineView` 描述一条行的列序：`index` 是当前行号；`columns` 与 `trackRuns` 存放主体，`columnOf(node)` 与 `trackIndexOf(node)` 按节点查询，找不到时返回 `-1`。显式连梁在这里检查端点是否同轨、同行、相邻，而不在 Lowering 校验。

要改变一段内容的间距，用 `registerHorizontalLayoutHook(from, to, hook)` 注册约束，不改列序。例如定宽 `@box` 锁定框内间距，再给首末列留出 `padding + stroke / 2`。同一行的约束先解短区间，再解长区间；固定区间可嵌套，不能交叉或声明冲突宽度。弹簧求解、`fillRatio` 和相邻行的小节线对齐见[横向排版算法](../layout-algorithm/)。

## 纵向布局与分页

每条轨道用相对视觉轴的 `Extent { top, bottom }` 表示占用。引擎自底向上合并 Track 树：分组的 `measure` 算成员之间的偏移；若整组位置还依赖宿主，等宿主占用完整后再调用 `place`。行高覆盖从最高上沿到最低下沿的整段空间，不利用横向空隙让两行穿插。

`@voices` 和 `@br` 都以**上一单元下沿到下一单元主旋律上沿**为标准间距 `gap`。设下一行的高音点、连音线等向上超出主旋律的高度为 $h$，两行完整边界之间的间距就是 $\max(\mathrm{gap} - h,\ \min(\mathrm{gap}, \mathrm{minGap}))$。负行距允许后一行高于前一行，所以分页看所有行的最高和最低点，而不是只看末行。

### 分页

- 页高为正时按整行分页；放不下下一行就自动换页，把剩余高度均分到已放入的各行下方。末页保留自然行距；`height <= 0` 时只手动换页，纸张随内容增高。
- `@page(justify=false)` 决定**上一页**不拉伸；其余页面设置作用于新页。并行声部的页首若合在同一列，只开一次页，直接取该列最后一条指令。
- `once` 和配置校验都由 `@page` 在解析时处理：尺寸非法、边距占满纸张或下边距放不下页码时报 `E_INVALID_PAGE_CONFIG`。显式页首替换配置，自动续页共享同一份只读配置。附件撑高后只重排纵向位置，不必重做横排。单行高于可用高度是布局错误 `E_PAGE_OVERFLOW`。
- **尾部边界有区别**：`1 @br()` 只有一条渲染行，末尾标记的 `lineOf` 等于 `lineCount`，表示插入位置，不可用作行下标。`1 @page()` 则保留一张真实的空白尾页。

纸张尺寸、边距和页码的谱例见[谱面与页面排版](../../tutorial/page/)。

## 附属对象

### 几何与占用

`regions` 是绘制、命中和画布边界用的矩形。`occupancy` 才是申请的空间：省略时沿用 `regions`，显式 `[]` 表示不申请；只有带 `line` 和 `track` 的区域才撑高谱面行。例如跨轨连线不必为两轨之间的整块空白申请高度。

同一域内，附件只能看到**本轮在它之前测过的附件**。这决定了避让顺序，但不决定内容归属：`@box({1@a 2@b @tie(a,b)})` 的框包含连音线；把 `@tie(a,b)` 写到框外，即使端点没变，也不属于框的内容。

| 需要什么 | 接口 |
| --- | --- |
| 本行本轨的主体占用，不含附件 | `getHostExtent(line, track)`；无主体返回 `undefined` |
| 两端点之间的列或占用 | `getRangeColumns`、`getRangeExtents`；端点闭区间可逆序、可跨行，省略范围表示整行 |
| 与实际 x 区间相交的占用 | `getHorizontalExtents`；仅接触边缘不算相交 |
| 某个已测附件的外框或有效占用 | `getAttachmentBox`、`getAttachmentOccupancy`；尚未测量时前者抛错，后者返回 `undefined` |
| 整个内容作用域的几何并集 | `getContentBounds`，合并可见主体和已测附件，不把纯留白算作内容 |

轨道占用以本轨视觉轴为原点；跨轨比较前用 `getVisualAxis(line, track)` 换算。函数选择自己需要避让的对象：`tie` 可以只看主体，让连音线彼此重叠；歌词要看所属声部中已测的外框，把字排在框底之下。

### 写一个跨行 attachment

先用 `context.lineOf(endpoint)` 排好首末端点。首行画到 `lineRightX(context, line)`；末行从 `lineEntryX(context, line, track)` 开始，跳过声部名等前缀。中间行是否续画取决于记号：连音线和反复房子经过空行也要延续，力度渐变只画本轨有内容的行。每段分别标明 `line` 和 `track`。

### 后置平移

`@adjust` 的 `dw/dh` 改变尺寸，参与占用；`dx/dy` 通过 `placementOffset` 在占用确定后由引擎施加，不推开邻轨。复合体的 `onPlaced` 必须从**本轮宿主坐标和成员的局部偏移**计算绝对位置，不得在旧坐标上累加。跟随端点移动的附件也不要再平移一次。

## 子域

倚音在正文中只占一个主体，但内部可以有多声部、歌词和括线。`GraceTemporal.layoutGraces(context)` 调用 `context.layoutSubdomain(...)`，用私有的时间列和轨道树先排好内部内容，得到块宽、块高和成员的局部坐标；简谱与五线谱的倚音画法都经它排块，只负责放置整个块；`up/down` 只是叠放成员，不另建子域。

子域按两条规则认领附件：

- **内容附件跟声明**：框、歌词、声部括号等在它们声明的域内测量。
- **关系附件跟端点**：同时包含全部端点的最内层子域负责排版。例如 `{2@a 3@b}>1 @tie(a,b)` 的连音线仍在倚音内部；若另一端在正文，则交给外层。

附件只在所属域的行视图上注册横向约束，因此倚音内的显式连梁也按本轨列序校验。正文查询折叠端点时沿 `foldedInto` 找本域的宿主，不会深入另一块倚音。

源码入口：[布局调度](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/layout/engine.ts)、[布局接口](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/layout/types.ts)、[记谱法与主体钩子](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/layout/notation.ts)；按阶段依次为[主体准备](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/layout/host.ts)、[横向](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/layout/horizontal.ts)、[纵向](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/layout/vertical.ts)、[附件测量](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/layout/measure.ts)、[子域](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/layout/subdomain.ts)、[分行与分页](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/layout/page.ts)，另有[范围查询](https://github.com/madderscientist/jpFun/blob/HEAD/packages/jpfun/src/layout/range.ts)。绘制阶段见[渲染后端](../render/)。

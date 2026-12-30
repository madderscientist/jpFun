---
title: 播放
description: 从谱面时钟和演奏路线生成播放计划，处理音段连接、速度效果和声音展开。
sidebar:
    order: 8
---

Playback 从 `LoweringResult` 编译播放计划。它与 Layout 使用相同的输入：Layout 计算页面几何，Playback 生成与设备无关、可转换为 MIDI 的定时事件。

## 三种时间坐标

| 坐标 | 含义 | 典型用途 |
| --- | --- | --- |
| 记谱时间（score） | 对象在原谱中的音乐位置，以 QN 为单位 | 关联 Lowering 事件与谱面位置 |
| 演奏时间（performance） | 按实际演奏顺序展开后的位置，以 QN 为单位 | 编排反复、房子与演奏事件 |
| 秒时间 | 按演奏速度分段累计的实际耗时 | 设备调度与播放进度 |

记谱时间和演奏时间的边界使用 `Fraction`。同一记谱位置在反复中可能对应多个演奏位置。`scoreMap` 保存两者之间的分段映射。`scoreTimeToSeconds(plan, qn)` 定位到最早的一遍，`secondsToScoreTime(plan, seconds)` 把播放进度映射回谱面。

`tempoMap` 中每个边界记录演奏位置 `performance`（QN）、累计秒数 `seconds` 和瞬时速度 `bpm`。变速段还带有从该边界计时的函数 `clock`，止于下一个边界。下列查询接受数值坐标，负值按 0 处理。空表使用默认的 120 BPM，超过计划末尾按末速外推。

| 查询 | 用途 |
| --- | --- |
| `performanceTimeToBpm(tempoMap, qn)` | 读取含区间倍率的瞬时 BPM |
| `performanceTimeToSeconds(tempoMap, qn)` | 将段内耗时加到段首的累计秒数上 |
| `secondsToPerformanceTime(tempoMap, seconds)` | 按累计秒数定位所在段。精确命中边界时直接返回边界位置，恒速段直接反算，变速段在有限区间内二分求逆 |

## 计划与设备的边界

`PlaybackPlan` 保存完整编译结果，包括事件、轨道、时间映射与诊断，可以同时服务于实时播放和文件导出。

Web Audio、Web MIDI 和 Standard MIDI File 适配器消费同一事件计划。设备选择、PPQ 量化、实时调度和文件编码属于适配器，不应重新解释反复、房子或装饰音。布局几何也不参与事件生成，只有应用层的播放指示需要把时间映射回谱面。

## 编译入口与输出

`compilePlayback(lowering, options?)` 返回 `PlaybackPlan`。

`options.maxFlowSteps` 限制反复、房子等控制流访问时间列的次数，默认 65,536，必须是正安全整数。超过上限时抛出 `CompilationError`，`error.cause.code` 为 `E_PLAYBACK_FLOW_LIMIT`。

| `PlaybackPlan` 字段 | 内容 |
| --- | --- |
| `events` | 按演奏时间排序的定时事件 |
| `score` | 本轮按记谱位置建立的演奏状态，提供 `stateAt(time, track?)` 和 `timeline(track?)` |
| `scoreMap` | 演奏位置到原谱位置的映射 |
| `tempoMap` | 演奏位置与秒数互换的分段速度表 |
| `tracks` | 最终实际发声的轨道 |
| `flowEnd` | 演奏路线终点，单位 QN。余音可持续到此位置之后 |
| `performanceDuration` | 包含余音的总演奏时值，单位 QN |
| `durationSeconds` | 全部演奏区间的总秒数 |
| `diagnostics` | 播放编译产生的可恢复诊断 |

## 事件与轨道

事件的 `at` 是演奏位置。每个实际发声的音符对应一对共享 `noteId` 的 NoteOn 和 NoteOff。

```text
TimeSignature(at, numerator, denominator)
ProgramChange(at, track, program)
NoteOff(at, noteId, track, midi)
NoteOn(at, noteId, track, midi, velocity, sourceSpans, percussion?)
```

同刻事件按 `time-signature → program-change → note-off → note-on` 排序，同类事件保持来源顺序。用 `performanceTimeToBpm(plan.tempoMap, note.at.toNumber())` 读取起音速度。

含 `clock` 的速度表适合在进程内查询。Playground 导出 MIDI 时先量化到整数 tick，再用相邻边界的实际耗时求该小段的等耗时恒速。[编辑器集成](../editor/)

普通 NoteOn 的 `midi` 是计入本轨偏移后的实际音高，`percussion: true` 时则表示打击键号。MIDI 适配器负责取整并限制到目标设备接受的范围。

音段和展开后的子音与布局共用 `Track` 对象。`lowering.tracks` 按首次承载事件的顺序列出轨道，包括谱头槽位、纯休止声部等无声轨。

同音配对后，`plan.tracks` 按此顺序只保留实际发声的轨道。音符和音色事件的 `track` 是该数组中从 0 开始的索引。

## 编译流程

```mermaid
flowchart LR
    L[LoweringResult] --> A[建立演奏状态和控制流索引]
    A --> F[按连续列区间展开路线]
    F --> N[区间与音段结构处理]
    N --> R[连接及效果范围]
    R --> S[沿演奏路线生成速度表]
    S --> E[声音展开]
    E --> J[连接处的同音合并]
    J --> V[生成音符、拍号和音色事件并排序]
    V --> P[PlaybackPlan]
```

1. 编译器先调用附件的 `playbackSetup` 安排跨节点编辑，再按记谱位置执行这些编辑和节点的 `onPlaybackState(state)`，同时收集控制流规则和标记。
2. 编译器将反复和跳转展开为连续的列区间。每次实际访问时，节点在 `emitPlayback(emitter)` 中同步发布有声与无声区间，并可修改已经发布的区间。
3. 结构确定后，编译器冻结区间。附件在 `applyPlayback(ctx)` 中匹配并连接音段。沿连接延长的速度效果在此时确定终点。
4. 编译器沿演奏路线读取谱面速度，合并实际访问中的改速与区间倍率，生成 `tempoMap`。
5. 各音段使用最终速度展开声音。编译器在连接处将时间相接的实际同音一对一配成链。
6. 每条链和每个独立子音各生成一对 NoteOn/NoteOff。编译器沿同一条路线读取全谱的拍号和各发声轨的音色，生成相应的变化事件，再对全部事件稳定排序。

## 读写演奏状态

每次调用 `compilePlayback`，引擎都按 `lowering.timeOrder` 建立本轮状态。`TemporalNodeBase.onPlaybackState` 和 `SymbolDefinition.onPlaybackState` 都接收 `PlaybackState`。每个节点的回调执行一次，`state.time` 是借时后的 `node.t`，`state.track` 是 `node.rootHost.track`。同刻按读谱顺序执行，后一个记号可以读到前一个记号刚写入的值。

例如 `node.onPlaybackState = state => { state.bpm = 90; }` 从节点起奏时改为 90 BPM。赋值从写入位置起替换该属性已经安排的后续变化，同值写回也会截断渐变。

反复和跳转按落点查询已经建立的状态。即使跳过渐变起点，演奏到区间中途也能读到该处的速度或力度。需要逐遍改变速度时，在 `emitPlayback` 中调用 `emitter.setTempo`。[按实际访问改速](#按实际访问改速)

| 属性 | 作用范围与取值 |
| --- | --- |
| `state.bpm` | 全谱共享，默认 120。读取瞬时 BPM，写入数值设为恒速，写入 `Clock` 从当前位置变速 |
| `state.timeSignature` | 全谱共享的拍号 `{ numerator, denominator }`，未指定或散板时为 `undefined` |
| `state.velocity` | 当前轨的连续力度，默认 80。可写数字或 `(time: Fraction) => number`，函数接收绝对记谱位置 |
| `state.program` | 当前轨的 MIDI 音色，范围为 0～127，默认 0 |
| `state.pitchShift` | 当前轨的发声音高偏移，单位为半音，默认 0。新轨从 0 开始 |
| `state.timeline` | 当前轨道已经安排的属性折点，与 `plan.score.timeline(track)` 结构相同。每个点包含 `at` 与 `value` |
| `state.seconds` | 谱面时钟从谱首到当前位置的累计秒数 |
| `state.clock` | 从当前位置重新计时的时钟快照。[谱面时钟与演奏速度](#谱面时钟与演奏速度) |

新轨继承分叉时父轨的实际力度和音色，之后独立变化。`state.stateAt(time, track?)` 返回绑定到指定位置和轨道的 `PlaybackState`，默认取当前轨。过去的位置只读，当前位置及未来可读写。读未来位置时只能看到已经安排的变化，后续编辑仍可改写。

下面的 `$boost` 在第三个音上读到渐强中的力度 `65`，加 10 后保持 `75`。五个音的起音力度依次为 `49、57、75、75、75`。

```ts
import { compilePlayback, defaultFunctions, Fraction, lowerScore, SymbolNode, symbols } from "jpfun";

const WithBoost = SymbolNode.with([...symbols.core, {
    name: "boost",
    description: "力度增加 10",
    text: { content: "boost", fontFamily: "serif" },
    onPlaybackState(state) {
        state.velocity += 10;
    },
}]);
const functions = [...defaultFunctions.filter(fn => fn !== SymbolNode), WithBoost];
const { lowering } = lowerScore("1@a ^ $p 2 3 ^ $boost 4@b 5 @dyn(a,b,24)", { functions });
const plan = compilePlayback(lowering);
console.log(plan.score.stateAt(new Fraction(2)).velocity); // 75
```

## 跨节点规划

跨节点的函数用 `ctx.addAttachment` 登记带 `playbackSetup` 的附件。每次编译播放计划时，引擎按附件顺序调用 `playbackSetup(result, time)`，同一个函数引用只执行一次。所有 `@dyn` 附件共用一个函数来处理全谱渐变。`@ottava` 和 `@tempoCurve` 各实例用箭头函数访问自己的端点。空文字的 `@tempoCurve` 只提供播放能力。

回调从 `result` 读取最终的节点位置，用 `time.edit(anchor, apply, span?)` 安排编辑。到达锚点时，`apply` 与节点的 `onPlaybackState` 一样接收该位置的 `PlaybackState`。移除附件后，下一次编译就会去掉它安排的编辑。

- 节点锚点使用 `node.rootHost.track`。引擎先执行 `onPlaybackState` 并取样该节点的起音力度，再执行挂在该节点上的编辑。
- `Fraction` 锚点指定绝对记谱位置，在同刻所有节点之后执行，默认使用根轨。可传入 `span` 定位诊断。

同一锚点的编辑按登记顺序执行。下例在首音起奏一拍后给该轨换音色。对于 `1 - 2`，换音色的时刻落在延音期间。

```ts
ctx.addAttachment({
    playbackSetup: ({ timeOrder }, time) => {
        const note = timeOrder.find(node => node.kind === "note");
        if (!note) return;
        time.edit(note, state => {
            state.stateAt(state.time.add(1)).program = 40;
        });
    },
});
```

## 编译期区间与音段

`PlaybackSpan` 保存 `start`、`end`、Track 与来源，承载有声和无声目标的结构边界及速度效果。`PlaybackNote` 在这个区间上增加 `midi`、`velocity` 与可选的调内移调函数。每次发布产生一个独立对象，有声音段同时出现在区间集合中。连接保留两个音段对象，不提前合并它们的时值或装饰。

发布时只需提供区间与发声数据，轨道和来源由编译器补齐：

```ts
interface PlaybackSpanInput {
    start: Fraction;
    end: Fraction;
}

interface PlaybackNoteInput extends PlaybackSpanInput {
    midi: number;
    velocity: number;
    percussion?: true;
    transpose?: (steps: number) => number;
}
```

`start` 与 `end` 位于演奏 QN 轴，发布时复制传入的 `Fraction`。结构完成后的每个区间都必须具有有限的非负起点和正时值。无声区间与有声音段遵循同一套时间约束，结构扩展后的终点也计入 `performanceDuration`。

发布区间时冻结来源，结构确定后再冻结区间边界。声音变换接收有声音段及其起止时间的独立副本。无声区间参与结构和速度效果计算，实际发声的区间才产生 NoteOn/NoteOff 并占用播放通道。

`1 ^ $tr -` 的增时线扩展同一个音段，`1 ^ $tr 1 @tie()` 的无修饰连音后继并入前段，两者都在完整两拍内持续颤音。`1 1 ^ $tr @tie()` 的第二段带有独立装饰，因此第一拍保持普通长音，从第二拍开始颤音。

## 控制流

`preparePlayback` 调用 `playbackFlow(columnOf)` 返回的 `run(cursor)`，把实际演奏的连续列合并为左闭右开的 `[first, stop)` 区间。顺序演奏整谱时只需一个区间。游标先计数再决定跳转，因此 `cursor.visits(column)` 包括本次到达，即使随后跳过该列。反复遍数由 bar 根据反复线和到达记录计算。

反复结束线回到此前最近的反复开始线。例如 `|: 1 |: 2 :| 3 :|` 展开为 `1 2 2 3 2 3`。每次实际访问都有独立的 origin，同一个 Temporal 也会产生新的事件和 `noteId`。

`playbackMarks` 由 Temporal 声明，折叠成员的标记映射到宿主所在列。attachment 可以通过 `playbackFlow(columnOf)` 用自身端点声明区间，但不能单独声明标记。

显式 flow 的 `range` 必须是时间列内的升序闭区间，`jump` 目标必须位于 `0..columns.length`，其中 `columns.length` 表示跳到文末。不符合要求时分别报告 `E_PLAYBACK_FLOW_RANGE` 或 `E_PLAYBACK_FLOW_JUMP`。

`scoreMap` 把连续访问的列组织成左闭右开的区间。区间内演奏位置与记谱位置等速前进。每次跳转先取目标记谱位置的速度、曲线相位、拍号和各轨音色，再读取区间内的变化。例如后倚音在谱面 7/8 QN 处把速度从 120 改成 60 BPM。D.S. 回到 1/2 QN 时恢复 120 BPM，再次经过 7/8 QN 时改为 60 BPM。

路线止于 `plan.flowEnd`。若跳到 Fine 后立即结束，基础速度和谱面进度取最后一个正时值区间的终点。余音期间已有的倍率继续按区间结算，`secondsToScoreTime` 和 `scoreTimeToSeconds` 把定位范围限制在路线内。纯零时长谱使用初始位置的速度。

## PlaybackEmitter

每次实际访问节点时调用一次 `emitPlayback(emitter)`。`start`、`end` 是演奏 QN 轴上的 `Fraction`，`track` 是发声轨道。

`emitter.stateAt()` 返回当前成员的只读状态，`velocity` 按同刻成员顺序取样，`pitchShift` 等其余属性取借时后起点的最终值。`emitter.stateAt(node)` 也能查询力度记号本身。例如 `$p $f 1` 中，按节点查询两个记号的力度依次得到 49、96，按记谱时间查询该拍得到 96。

传入记谱位置 `Fraction` 时，`emitter.stateAt(time, track?)` 查询同刻编辑全部完成后的状态，默认取当前发声轨道。例如 `$p ^ 5` 中，`5` 在 `$p` 之前起音，`emitter.stateAt().velocity` 为默认力度 80，`emitter.stateAt(node.t).velocity` 为同刻编辑完成后的 49。

`spans` 是已发布的全部区间，`notes` 是其中的有声子集。两个列表只读，音段对象共享。节点可向 `diagnostics` 添加诊断。

| `PlaybackEmitter` 方法 | 用途 |
| --- | --- |
| `stateAt(target?, track?)` | 查询当前成员、指定成员或记谱位置的状态 |
| `span(span)` | 为无声目标发布区间，参与结构和速度效果处理 |
| `note(note)` | 发布完整音段，声音展开后统一生成 NoteOn/NoteOff 和 `noteId` |
| `extend(span)` | 用当前访问接续已有区间，保留目标身份，从新增部分继承速度效果 |
| `setTempo(at, value)` | 从演奏位置 `at` 开始使用恒速 BPM 或 `Clock` |
| `scaleFollowingBpm(key, numerator, denominator?, options?)` | 为后续有声及无声区间设置速度倍率和作用范围 |
| `affectFollowing(transform)` | 为后续音段登记声音变换 |
| `transform(note, transform)` | 为一个已发布的音段追加声音变换 |
| `play(child)` | 同步发布折叠成员。成员沿用当前 Track，按 Lowering 分配的区间发声 |

例如，要把本次 `play` 新增区间的起点推迟各自时长的四分之一，先记下已有区间数。

```ts
const first = emitter.spans.length;
emitter.play(child);
for (let i = first; i < emitter.spans.length; i++) {
    const span = emitter.spans[i];
    span.start.add(span.end.clone().sub(span.start).div(4));
}
```

增时线调用 `extend` 时会直接修改已有区间。处理这种变化时，从完整的 `spans` 或 `notes` 中按轨道、来源和边界查找目标。

每个 play frame 维护局部 transform 链和速度效果声明。后续兄弟目标共享当前效果快照，只在追加修饰时复制对应列表。已经发布的目标保留原有快照。子 frame 继承当前快照，内部新增修饰只作用于本层后续目标。每个叶区间保存继承的速度效果，有声音段另行保存声音变换链；复合父节点不会再次展开同一叶音。

## 谱面时钟与演奏速度

### 在谱面上编辑速度

`@tempo(90)` 在 `onPlaybackState` 中写入 `state.bpm = 90`。`@tempoCurve` 在播放编译时按起点的 `t` 登记编辑，同刻定速生效后读取 `state.bpm`，再用 `state.stateAt(at).bpm` 依次写入各段和末速。[跨节点规划](#跨节点规划)

每次写入都从该处替换已安排的速度变化，同值写回也会截断渐变。后续独立登记的编辑仍按各自起点执行。下例从当前节点的起点开始，用两拍把速度降到一半，之后保持末速。

```ts
import { TemporalNodeBase, type PlaybackState } from "jpfun";

class SlowDown extends TemporalNodeBase {
    override onPlaybackState(state: PlaybackState) {
        const start = state.bpm;
        state.bpm = qn => ({
            bpm: start / (1 + qn / 2),
            seconds: 60 * (qn + qn * qn / 4) / start,
        });
        state.stateAt(state.time.add(2)).bpm = start / 2;
    }
}
```

### Clock 与分段积分

`Clock` 是纯函数 `(qn: number) => { seconds: number, bpm: number }`。`qn` 从段首计起，允许重复、乱序求值。瞬时 BPM 必须是有限正数。累计秒数从 0 开始，连续且严格递增，在平滑区间内满足 `dSeconds/dQN = 60 / bpm`。

`plan.score.timeline().bpm` 的 `TempoPoint` 保存记谱起点、速度值或时钟、源码位置和后续折点标记。读取 `state.seconds` 时，`time.ts` 按需计算谱面累计秒数，后续查询复用计算结果，直到速度改写。生成 `plan.tempoMap` 时，同一套分段积分按演奏路线和倍率累计各边界的实际秒数。

`@tempoCurve` 按记谱时值等分区间，自行计算各段的线性插值和积分。起速为 `b`，斜率为 `m` 时，经过 `q` 拍的耗时是 `60 * Math.log1p(m * q / b) / m`。零斜率用恒速 `b`，耗时为 `60 * q / b`。

Lowering 校验 `@tempoCurve` 的端点和跨度。播放编译时，`@tempoCurve` 从 `state.timeline.bpm` 判断重叠。若起点落在函数段内，或下一折点的 `continuation` 表示它属于同一次编辑，前一条曲线仍在进行。重叠或控制点无效时保留可见标记，`plan.diagnostics` 中会出现 `W_TEMPO_CURVE_OVERLAP` 或 `W_TEMPO_CURVE_INVALID`。每条曲线在本轮播放编译中最多警告一次。

读取 `state.clock` 可保存当前的时钟快照。它从当前位置重新计时，保留已经写入的后续折点。下面的编辑将原曲线速度减半，耗时相应加倍。

```ts
const previous = state.clock;
state.bpm = qn => {
    const { bpm, seconds } = previous(qn);
    return { bpm: bpm / 2, seconds: seconds * 2 };
};
```

### 按实际访问改速

在 `emitPlayback` 中调用 `emitter.setTempo(at, value)`。`at` 是演奏位置，须从 `emitter.start` 起向后写入。`value` 可以是恒速 BPM 或 `Clock`。同刻先应用谱面编辑，再按访问顺序应用演奏写入。同一次访问中的多次写入共同编排一条曲线。下一次独立改速或跳转会截断这条曲线和预先写入的末速。

例如 `1 |: 2 3 :| 4` 中的 `2` 分别在演奏 1、3 QN 起音。下例保留原音符的发布逻辑，在每次起音半拍后改速。

```ts
import { compilePlayback, lowerScore } from "jpfun";

const { lowering } = lowerScore("1 |: 2 3 :| 4");
const note = lowering.columns.flat().find(n => n.t.equals(1) && !n.T.isZero())!;
const emit = note.emitPlayback!.bind(note);
note.emitPlayback = emitter => {
    emit(emitter);
    const bpm = emitter.start.equals(1) ? 90 : 110;
    emitter.setTempo(emitter.start.clone().add(1, 2), bpm);
};
const plan = compilePlayback(lowering);
```

演奏位置 0、1.5、3、3.5 QN 的速度依次为 120、90、120、110 BPM。3 QN 是回跳位置。这里用 `emitter.start` 判断已知的演奏位置。若插件需要统计节点的实际访问次数，应在每次编译开始时重置自己的计数器。

### 区间倍率

编译器在基础速度上应用区间倍率。设 `S(q)` 和 `B(q)` 是原时钟的累计秒数与瞬时速度。从偏移 `a` 截取一段，乘以正倍率 `k` 后，经过 `q` 拍的耗时为 `(S(a + q) - S(a)) / k`，速度为 `k * B(a + q)`。拼接时累加前段耗时。同一演奏位置只记录最终速度。

fermata 用模块私有 key 指定比例，并选择沿音段连接延续作用范围。

```ts
const FERMATA_BPM_SCALE = {};
emitter.scaleFollowingBpm(FERMATA_BPM_SCALE, 1, 2, { followConnections: true });
```

同 key 的重叠、相邻区间取并集，只贡献一次比例；不同 key 的比例相乘。因此多个声部的 fermata 重叠时仍只减半一次。同 key 必须使用固定比例，非法比例或冲突声明抛出带源码位置的 `E_PLAYBACK_BPM_SCALE`。

效果默认覆盖结构确定后的本区间，包括休止符等无声目标。`followConnections: true` 将有声音段的终点延续到连接链尾，起点仍保留标记音段自己的起点。例如 tie 链中第二段的 fermata 从第二段开始，不会向前覆盖第一段。装饰音的子音数量及物理合并结果不参与效果范围计算。

`extend` 继承的效果从当前访问的新增部分开始。起点保存为所属区间内的相对位置，后续整体缩放时随之变换；再次扩展会重新计算这个比例，保持原起点。它保留原区间身份，因此后续延音与逻辑连接仍作用于同一目标。不属于当前计划、时间不相接或扩展时值非正时抛出 `E_PLAYBACK_EXTEND_RANGE`。

## Origin 与局部变换

每次调用 `play(node)` 都会创建一个独立的 origin 对象：

```ts
interface PlaybackOrigin {
    readonly node: TemporalNodeBase;
}
```

同一个 Temporal 在反复中的不同访问通过对象身份区分，不使用额外的 occurrence 数字。音段保存自身与复合祖先的 origin lineage；声音展开继承这份来源，连接保留各段身份。最终物理音符合并时才汇总 source spans。

最终速度确定后，局部 transform 接收目标音段及前一层展开结果。

```ts
type PlaybackTransform = (
    context: PlaybackTransformContext,
    notes: PlaybackNote[],
) => PlaybackNote[] | void;
```

accent 原地修改 velocity；ornament 返回多个子音段，下一层 transform 继续处理这些派生音。因此局部修饰只处理自己的输入，无需扫描全篇。

| 阶段与上下文 | 可读取的数据 | 可执行的修改 |
| --- | --- | --- |
| 结构 `PlaybackEmitter` | 已发布的 `spans` 与有声子集 `notes`，两者共享对象 | 修改区间边界与音段属性，通过 `extend` 接续已有区间，或用 `transform` 为已发布音段追加声音变换 |
| 关系 `PlaybackRelationContext` | 全部冻结的有声音段 `notes` | 通过 `connect(from, to)` 建立连接 |
| 声音 `PlaybackTransformContext` | 输入音段的副本及 `stateAt(time)` 返回的只读快照 | 修改或替换自己的音段列表，保持原起点且不超出原音段终点 |

声音变换中用 `context.stateAt(note.start)` 查询**演奏位置**的速度快照。`bpm` 是基础速度，`bpmScale` 是区间倍率的独立副本，`effectiveBpm` 是两者的乘积。例如 120 BPM 上的延长记号和 60 BPM 的普通音都以 60 BPM 演奏，插件仍可通过倍率区分它们。

`plan.score.stateAt(time, track?)` 查询反复展开前的**记谱位置**，返回该处的只读快照。省略轨道时取 `lowering.rootTrack`。`plan.score.timeline(track?)` 返回全谱的 `bpm`、`timeSignature` 和指定轨的 `velocity`、`program`、`pitchShift` 折点，按记谱位置排列。[读写演奏状态](#读写演奏状态)

各阶段都可以向 `diagnostics` 追加诊断。声音变换共享已经冻结的来源对象和数组。

每个音段至多一个前驱和后继，首次连接或重复声明同一连接返回 `true`。候选与既有配对冲突时返回 `false`，原连接保持不变，声明者可以继续尝试其他候选。

声音展开必须保持原音段最早起点，每个子音位于原区间内且时值为正；断奏等奏法可提前结束子音，但不能改变已确定的结构边界与速度效果范围。

具体函数决定匹配规则、速度曲线和发声算法。编译器通过音段、连接、时钟和声音变换协议组合这些规则。

## 协议诊断

遇到致命诊断时，`compilePlayback` 抛出 `CompilationError`。`error.cause` 是带源码位置的原始诊断，也是本轮播放诊断 `error.diagnostics` 的最后一条。区间与速度写入使用以下诊断。

| 代码 | 触发条件 |
| --- | --- |
| `E_PLAYBACK_NOTE_RANGE` | 有声或无声区间出现非有限时间、负起点或非正时值 |
| `E_PLAYBACK_EXTEND_RANGE` | 扩展目标不属于当前计划、目标末端不等于当前访问起点，或扩展时值非正 |
| `E_PLAYBACK_CONNECTION` | 连接端点不属于当前计划，或前后区间不相接 |
| `E_STATE_TIME` | 状态编辑位置为负或非有限值，或写入早于当前谱面编辑起点或演奏访问起点 |
| `E_PLAYBACK_BPM_SCALE` | 比例的分子或分母不是正安全整数，或同 key 声明不同的比例 |
| `E_PLAYBACK_BPM` | BPM 非正或非有限值，时钟的累计秒数无效或速度表中的秒数未严格递增 |
| `E_PLAYBACK_TRANSFORM_TARGET` | `emitter.transform` 的目标不属于当前计划已发布的有声音段 |
| `E_PLAYBACK_TRANSFORM_RANGE` | 声音展开越界、移动起点、生成非正时值子音或返回空结果 |

函数还可以向上下文的 `diagnostics` 添加可恢复问题。例如 `@tempoCurve` 遇到重叠的速度曲线时，会向 `time.diagnostics` 添加 `W_TEMPO_CURVE_OVERLAP`，保留图形。增时线找不到可接续区间时添加 `W_PLAYBACK_SUSTAIN_WITHOUT_TARGET`。这些警告随本轮的 `plan.diagnostics` 返回，应用将它们与编译、排版诊断一起展示。

## 各函数的播放行为

### Note

音符在 `onTimeState` 中按调性和变音记忆确定音高。播放编译按同刻成员顺序取样力度。发布旋律音段时，把 `emitter.stateAt().pitchShift` 加到记谱音高和装饰音的调内移调结果上。休止符 `0/Z` 和占位符 `8` 调用 `emitter.span`，保留结构边界与速度效果。

节拍记号 `9/X` 使用 `percussion: true` 和固定打击键 `midi=37`，忽略音高偏移。它保留原 Track 和力度，重音生效，颤音和波音不展开。

浏览器合成和 MIDI 打击通道路由属于设备适配，详见[编辑器集成](../editor/)。它们不改变核心计划中的原声部身份。

### Ottava

`@ottava` 从首音起到末音结束，给本轨叠加 `shift * 12` 个半音。它先从 `state.timeline.pitchShift` 取出后续折点，再按时间写回叠加后的偏移和各自的恢复点。显式赋值 `state.pitchShift` 会截断旧计划，包括后续恢复点。

写在倚音组内的八度号使用借时后的成员区间。例如 `1<{2@a 3@b @ottava(a,b)} 4` 在 3/4 QN 升高八度，到 1 QN 恢复。

### Program

`@program(0..127)` 在 `onPlaybackState` 中写入当前轨的 `state.program`，默认值为 0。编译器沿路线读取 `plan.score.timeline(track).program`，为发声轨的初始音色和后续变化生成 `program-change`。音色变化可以落在两个起音之间。跳转后使用落点的音色。

### Meter

`@meter` 在 `onTimeState` 中设置小节时长 `state.meter`，在 `onPlaybackState` 中写入全谱拍号 `state.timeSignature`。编译器沿路线读取 `plan.score.timeline().timeSignature`，为有效拍号生成 `time-signature` 事件。散板时拍号为 `undefined`，连续相同的拍号只输出一次。

core 保留任意正整数分母。Standard MIDI File 只能表示以 2 为幂的分母，MIDI 适配器在导出时检查这一限制。

### Up 与 Grace

up 先访问零时长附属成员，再访问有时长附属成员，最后访问宿主。读谱时的 `state.visit(member)` 与播放时的 `emitter.play(member)` 使用相同顺序。

grace 在宿主区间内借用 `min(倚音最长分支时长 / 4, 宿主区间时长 / 2)`。前倚音借开头，后倚音借末尾。Lowering 从外向内分配各成员的起点和发声时长，播放时直接取用。借时以增时线和 tie 延长前的区间为准。

折叠成员沿用宿主 Track 发声。谱面状态按成员借时后的 `t` 读写。例如 `1<{@tempo(60) 2} 3` 从后倚音起奏的 `7/8 QN` 开始改为 60 BPM。

### Accent、Staccato 与 Ornament

accent、staccato、tr 和波音使用 `affectFollowing`。结构和最终速度确定后，编译器依次执行目标音段保存的 transform 链。accent 修改 velocity，staccato 将子音区间等比压缩到前半段，tr/波音将目标音段展开为多个子音段。

后一个 transform 继续处理前一个 transform 的派生音，包括各自的调内移调位置，因此书写顺序会影响结果。

ornament 用 `context.stateAt(note.start).effectiveBpm` 决定极端速度下的密度。增时线与无修饰连音改变的完整时值，以及起音时刻其他声部的速度效果都会参与计算。持续音沿用起音时确定的展开结果。

### Arpeggio

琶音先记录 `emitter.spans.length`，再同步 `play` 宿主。它只处理本次新增区间，按方向错开成员起点，并将各成员的内部区间等比压缩到共同终点。无声成员也占用延迟槽。速度倍率使用缩放后的区间边界，定速记号保留原时刻。

### Tremolo

`@tremolo(content, n=3)` 先调用被包装节点的原 `emitPlayback`，再从 `emitter.spans` 选取本次访问的区间，用 `emitter.transform` 挂载声音变换。

- **单音震音**：将目标音段（含后续增时线或无修饰连音合并后的完整时值）以 $1/2^n$ 四分音符为目标间隔（子音数四舍五入并限制在 2～256），等分为同音重复子音。
- **双音震音**：在第二个目标发布完成后，结合紧邻的前一目标将两段区间扩展到共同总窗口 $[t_0, t_2]$（第二段起点置于 $t_0 + \text{step}$），再分别以奇偶槽位展开为交替子音（交替次数四舍五入并限制在 2～128 对）。

### Gliss

`@gliss(from, to)` 按记谱音高决定连线方向，按两端各自起奏位置的 `pitchShift` 计算发声音高。两端发声音高相差超过一个半音时，用 `emitter.transform` 将滑音区间按半音阶等分为 $|midi_{to} - midi_{from}|$ 个子音。起点标在增时线上时，滑音从延长部分开始，本音与第一个同音子音连续发声。

### Dyn

`@dyn(from, to, dv)` 按两个标签所在宿主的记谱位置 `t` 确定方向和跨度，计入 `@rest` 插入的偏移。倚音内部的渐变若投影到同一宿主时刻，只绘制楔形。

`@dyn` 在播放编译时用 `time.edit` 将编辑挂在本轨起点所在宿主的最后一个成员上，等力度记号生效后读取 `state.velocity`。渐变可以从首音之前的休止处开始。自定义发音节点通过 `emitter.stateAt().velocity` 读取起音力度。

给 `state.velocity` 赋值会截断同轨此前的渐变和保持值，同值写回也生效。下一条独立渐变从改写后的力度起步。

- 普通渐变的力度增量从 0 线性变化到 `dv`，终点后保持。多条渐变按起止位置累加斜率变化。中途写入力度记号时，此前的斜率仍按原跨度计算。
- 只有内置力度记号的固定值可预先作为目标。起点后第一个同轨内置记号恰在终点时，用目标力度减去终点写入前的连续力度，沿区间线性补足差值。多条渐变指向同一目标时，从最早起点补差一次。插件记号在轮到该成员时执行一次，按当时的力度计算新值。

音符把读到的力度限制在 1～127 并取整。例如 `5 ^ $p` 中记号先于 `5` 生效，`$p ^ 5` 中 `5` 在记号前取样。增时线延续已有起音。重音等局部修饰在声音展开时调整最终 NoteOn 力度。

### Dash

dash 从 `emitter.spans` 末尾回查同轨上一组区间，对恰在当前起点结束的区间调用 `extend`，同时承接当前位置的速度效果。有声与无声目标遵循同一规则。

- `1 - -` 将同一个音段延长到三拍
- `0 ^ $fermata -` 将无声区间和减速范围一起延长到两拍
- `1 - ^ $fermata -` 持续发声三拍，减速从第二拍开始并覆盖后续延音
- `9 - -` 同样延长音段，但短促打击音的包络自然衰减，不重复敲击
- `1^3 -` 同时延长和弦的全部音段
- `1^$tr -` 在完整两拍内持续颤音，默认速度下生成 16 个子音

### Tie

区间结构确定后，tie 在附件的 `applyPlayback(ctx)` 中按同轨、同种类、同逻辑音高且时间相接的规则一对一匹配音段，调用 `ctx.connect` 建立连接。增时线沿用已有音段，因此涉及增时线端点的 tie 只绘制连音线。

声音展开前，未声明独立声音变换的连音后继直接并入前驱音段（沿用首段的力度与调内移调函数，仅延伸终点并汇总 source spans），使首段标记的颤音、波音或断奏覆盖整条无修饰连音。带独立声音变换的后继从自身起点分段展开，并在连接处合并时间连续的实际同音，保留前音的 `noteId` 与完整 source spans。

反复中的各次访问独立匹配。重叠声明复用既有配对，遇到已被其他连接占用的候选时继续尝试剩余成员；已建立的配对不被后续声明改写。交叉声明的连接通过音段对象串联，不依赖此前物理音符是否已经合并。

## 应用集成

应用可以按源码版本缓存播放计划，在源码变化后使旧计划失效。实时播放与 MIDI 导出复用同一计划，分别完成设备调度与文件编码；暂停、跳转、音量和音色覆盖等交互状态由应用管理。

playground 的计划生命周期、tinySynth 调度与 MIDI 编码策略见[编辑器集成](../editor/)。